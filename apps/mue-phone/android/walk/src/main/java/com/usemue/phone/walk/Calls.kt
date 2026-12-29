package com.usemue.phone.walk

import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.widget.TextView
import com.usemue.phone.walk.core.MueError
import com.usemue.phone.walk.core.MueUnreachable
import com.usemue.phone.walk.core.Server
import com.usemue.phone.walk.core.Servers
import kotlinx.coroutines.runBlocking
import kotlin.concurrent.thread

private val main by lazy { Handler(Looper.getMainLooper()) }

/**
 * Run `fn` on `pairing`'s server off the main thread (a 401 signs that pairing out, as everywhere), then `done` with
 * its result on the main thread.
 */
fun <T> WalkApp.call(pairing: String, fn: (Server) -> T, done: (Result<T>) -> Unit) {
    thread {
        val servers = Servers({ pairings.servers() }, store) { pairings.markUnpaired(it) }
        val r = runCatching {
            val s = servers.byId(pairing) ?: throw IllegalStateException("That server is no longer paired on this phone.")
            runBlocking { servers.on(s, fn) }
        }
        main.post { done(r) }
    }
}

/** Why a server call failed, as a sentence (a refusal also lists what the server found missing or invalid). */
fun why(e: Throwable): String = when (e) {
    is MueUnreachable -> "Couldn't reach the server."
    is MueError -> when {
        e.status == 401 -> "The server signed this phone out: pair it again."
        e.status == 404 -> "Not found: it may be hidden from you, or gone."
        else -> (listOf(e.message ?: "The server refused it.") + e.missing.map { "Missing: $it" } + e.invalid.map { "${it.first}: ${it.second}" }).joinToString("\n")
    }
    is IllegalStateException -> e.message ?: "Couldn't read it."
    else -> "Something went wrong (${e.javaClass.simpleName})."
}

/** One line, cut with "…" when it is too long. */
fun TextView.single() {
    maxLines = 1
    ellipsize = TextUtils.TruncateAt.END
}
