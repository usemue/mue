package com.usemue.phone.walk

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.usemue.phone.walk.core.Identity
import com.usemue.phone.walk.core.Mue
import com.usemue.phone.walk.core.Server
import com.usemue.phone.walk.core.Sessions
import com.usemue.phone.walk.core.pairingIdFor
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.URI
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Session tokens encrypted with an AES-GCM key that never leaves the Android Keystore. */
object Vault {
    private const val ALIAS = "mue-walk-sessions"

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun b64(b: ByteArray) = Base64.encodeToString(b, Base64.NO_WRAP)

    fun seal(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        return b64(c.iv) + ":" + b64(c.doFinal(plain.toByteArray()))
    }

    /** Null when it can't be opened (the key was lost, e.g. after a restore): the server must be paired again. */
    fun open(sealed: String): String? = runCatching {
        val (iv, data) = sealed.split(":").map { Base64.decode(it, Base64.NO_WRAP) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        c.doFinal(data).decodeToString()
    }.getOrNull()
}

/**
 * One paired server: its own ID (made when paired; the walk state's remembered lead and queued replies belong to it),
 * its short spoken name, its URL, the member it signed in as (null for a pairing made before IDs), its sealed session,
 * and whether it signed this phone out.
 */
data class Pairing(val id: String, val name: String, val url: String, val member: String?, val sealed: String, val unpaired: Boolean) {
    val identity get() = member?.let { Identity(url, it) }
}

/** The paired servers, in the order they were paired; stored in private preferences, tokens sealed by the Vault. */
class Pairings(context: Context) {
    private val prefs = context.getSharedPreferences("pairings", Context.MODE_PRIVATE)
    private val sessions = Sessions() // each pairing's live Server: keeps its `me` between refreshes, and tells a stale 401
    val listeners = mutableListOf<() -> Unit>()

    init {
        // A pairing saved before pairing IDs gets one now, once: none of the walk state belongs to it (see FileStore).
        if (read().any { it.first == null }) save(read().map { (id, p) -> p.copy(id = id ?: newId()) })
    }

    /** The saved pairings, with their saved ID (null before IDs). */
    private fun read(): List<Pair<String?, Pairing>> {
        val arr = runCatching { Json.parseToJsonElement(prefs.getString("servers", "[]")!!) as JsonArray }.getOrDefault(JsonArray(emptyList()))
        return arr.mapNotNull { e ->
            val o = e as? JsonObject ?: return@mapNotNull null
            fun s(k: String) = (o[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
            val p = Pairing(s("id") ?: "", s("name") ?: return@mapNotNull null, s("url") ?: return@mapNotNull null, s("member"),
                s("token") ?: return@mapNotNull null, (o["unpaired"] as? JsonPrimitive)?.content == "true")
            s("id") to p
        }
    }

    private fun save(all: List<Pairing>) {
        val arr = JsonArray(all.map {
            buildJsonObject {
                put("id", it.id); put("name", it.name); put("url", it.url); put("member", it.member); put("token", it.sealed); put("unpaired", it.unpaired)
            }
        })
        prefs.edit().putString("servers", arr.toString()).apply()
    }

    @Synchronized
    fun list(): List<Pairing> = read().map { it.second }

    @Synchronized
    private fun write(all: List<Pairing>) {
        save(all)
        listeners.toList().forEach { it() }
    }

    /**
     * Pair a server under `name`, replacing what has that name now. The same server and member keeps its pairing ID
     * (pairing again after a sign-out: its queued replies still go); anything else is a new pairing. Returns the ID
     * of the pairing it replaced, whose walk state must go (WalkApp.sweep), or null.
     */
    @Synchronized
    fun add(name: String, url: String, member: String, token: String): String? {
        val old = list().firstOrNull { it.name == name }
        val id = pairingIdFor(old?.let { it.id to it.identity }, Identity(url, member), ::newId)
        old?.let { sessions.drop(it.id) }
        write(list().filter { it.name != name } + Pairing(id, name, url, member, Vault.seal(token), false))
        return old?.id?.takeIf { it != id }
    }

    /**
     * The server answered 401 to `server`'s session: its pairing is signed out, unless it was paired again since (it
     * holds a new session then, which that 401 says nothing about). Whether it was marked.
     */
    @Synchronized
    fun markUnpaired(server: Server): Boolean {
        if (!sessions.holds(server)) return false
        sessions.drop(server.id)
        write(list().map { if (it.id == server.id) it.copy(unpaired = true) else it })
        return true
    }

    @Synchronized
    fun remove(id: String) {
        sessions.drop(id)
        write(list().filter { it.id != id })
    }

    /** The servers to talk to now: paired, and with a session the Vault can open. */
    @Synchronized
    fun servers(): List<Server> = list().filter { !it.unpaired }.mapNotNull { p ->
        sessions.get(p.id) { Vault.open(p.sealed)?.let { Server(p.id, p.name, Mue(p.url, it)) } }
    }

    companion object {
        val NAME = Regex("^[a-z0-9][a-z0-9-]{0,30}$")

        private fun newId() = "pa_" + UUID.randomUUID()

        /** A short name to say aloud, from the URL: `mue.example.com` → `example`. */
        fun defaultName(url: String): String {
            val host = runCatching { URI(url.trim()).host }.getOrNull() ?: return ""
            val labels = host.lowercase().split('.').filter { it.isNotEmpty() }
            val useful = labels.dropLast(if (labels.size > 1) 1 else 0).filter { it !in setOf("mue", "www", "app") }
            return (useful.lastOrNull() ?: labels.firstOrNull() ?: "").replace(Regex("[^a-z0-9-]"), "-").take(31)
        }
    }
}
