package com.usemue.phone.walk.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

// Every Mue server the phone paired with, and the lead projects on each. A 401 means that server signed this phone
// out (unpaired), unless the pairing was made again meanwhile.

/**
 * A paired server: `id` is the pairing's own ID (made when it was paired; what the remembered lead and queued replies
 * belong to), `name` its short name (the one spoken aloud, which Forget frees for another pairing), with its client.
 */
class Server(val id: String, val name: String, val mue: Mue) {
    @Volatile private var me: Me? = null
    fun me(): Me = me ?: mue.me().also { me = it }
}

/**
 * The live `Server` of each pairing (by its ID), made once per session and kept, so `me` is asked once. Pairing again
 * (even as the same member, which keeps the ID) or a sign-out drops it, so the next session is a new `Server`. A 401
 * signs a pairing out only when it came from the `Server` held now (`holds`): one from a session replaced since says
 * nothing about the new one.
 */
class Sessions {
    private val live = mutableMapOf<String, Server>()

    @Synchronized fun get(id: String, open: () -> Server?): Server? = live[id] ?: open()?.also { live[id] = it }
    @Synchronized fun drop(id: String) { live.remove(id) }
    @Synchronized fun holds(s: Server): Boolean = live[s.id] === s
}

/**
 * A 401 from a session its pairing no longer holds (the server was paired again while the request was out): it says
 * nothing about the new session, so the pairing is not signed out. Try again.
 */
class SessionReplaced(val server: String, cause: MueError) : Exception("$server was paired again", cause)

/** Who a pairing signed in as: the server's URL and the member `/v1/me` names. */
data class Identity(val url: String, val member: String)

/**
 * The ID for a pairing made under a name that `old` (its ID and identity, if known) holds now: the same ID only for the
 * same server and member (pairing again after a sign-out keeps its queued replies and remembered lead), a new one
 * otherwise, so nothing of the old pairing carries over to the new one.
 */
fun pairingIdFor(old: Pair<String, Identity?>?, new: Identity, fresh: () -> String): String =
    if (old != null && old.second == new) old.first else fresh()

/** What pairing a server under a short name does to the pairing that has that name now. */
sealed interface PairStep {
    /** The name is free: pair. */
    data object Add : PairStep
    /** It would replace a pairing: only once the member said yes to `question`, asked before the ticket is used. */
    data class Ask(val question: String) : PairStep
    data class Refuse(val why: String) : PairStep
}

/**
 * Pairing `url` under `name`, which `held` (that pairing's URL, or null) has now, with `queued` replies waiting. A
 * pairing link fills in the whole form, so one tap could hand the phone to whoever made the link: their ticket signs in
 * as them. Which account a ticket is for is known only once it is used, so the same account paired again is asked too.
 */
fun pairStep(name: String, url: String, held: String?, queued: Int): PairStep = when (held) {
    null -> PairStep.Add
    url -> PairStep.Ask(
        "$name ($url) is already paired. Replace that pairing? You will talk and answer as the account the new ticket is for. " +
            "Go on only if you made the ticket yourself." + when (queued) {
                0 -> ""
                1 -> " If it is another account, the reply still queued for $name is discarded."
                else -> " If it is another account, the $queued replies still queued for $name are discarded."
            },
    )
    else -> PairStep.Refuse("Another server is already called $name. Pick another short name.")
}

/**
 * The lead the walk talks to: a project with a lead thread, on one server. `pairing` is the ID of the pairing it was
 * found on: a reply to it goes there and nowhere else; `server` is that pairing's short name, to say aloud.
 */
data class ServerProject(val server: String, val project: Project, val pairing: String)

/** Projects whose lead the member can talk to: those with a lead thread, led by someone other than themselves. */
fun leadProjects(projects: List<Project>, me: Me) = projects.filter { it.leadThread != null && it.lead != me.handle }

class Servers(
    /** The paired servers right now (pairing or unpairing one changes it between two calls). */
    private val source: () -> List<Server>,
    val store: Store,
    /**
     * A server answered 401 to the session its pairing holds now: the app marks that pairing unpaired (unless it was
     * paired again since, see `Sessions`), and it leaves `source`.
     */
    private val onUnpaired: (Server) -> Unit = {},
) {
    val list: List<Server> get() = source()
    /** That very pairing, or null once it is gone (forgotten, replaced, or signed out). */
    fun byId(id: String): Server? = list.firstOrNull { it.id == id }

    /**
     * One server's call, off the main thread. A 401 signs the pairing out only if it holds that very session now: once
     * it was paired again (a new `Server` under the same ID), the old session's 401 goes up as `SessionReplaced` and
     * marks nothing.
     */
    suspend fun <T> on(s: Server, fn: (Server) -> T): T = withContext(Dispatchers.IO) {
        try {
            fn(s)
        } catch (e: MueError) {
            if (e.status == 401) {
                val now = byId(s.id)
                if (now != null && now !== s) throw SessionReplaced(s.name, e)
                onUnpaired(s)
            }
            throw e
        }
    }

    /** The leads the member can talk to on `s` (see `leadProjects`), in the server's order. */
    suspend fun leads(s: Server): List<Project> = on(s) { leadProjects(it.mue.projects(), it.me()) }
}
