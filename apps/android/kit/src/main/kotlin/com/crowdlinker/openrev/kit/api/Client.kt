package com.crowdlinker.openrev.kit

import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** An answer, and when the server gave it. */
class Loaded<out T>(val report: Report<T>, val date: Instant) {
    val value: T get() = report.data
}

internal fun parse(data: ByteArray): JsonElement? = try {
    Json.parseToJsonElement(data.decodeToString())
} catch (_: SerializationException) {
    null
}

/** OpenRev's own words about what went wrong. */
internal fun errorMessage(data: ByteArray): String? = ((parse(data) as? JsonObject)?.child("error"))?.text("message")

/** What an OpenRev says about an address it doesn't have: a word, where its other answers have a message. */
private fun isMissing(data: ByteArray): Boolean = ((parse(data) as? JsonObject)?.get("error") as? JsonPrimitive)?.takeIf { it.isString }?.content == "Not found"

/**
 * Reads one OpenRev with one key. Answers are saved, so they show at once next time, and offline. Private ones aren't.
 *
 * @param cacheId which saved answers are this client's: a key's, or `key/website`.
 */
class Client(
    val address: ServerAddress,
    private val token: String,
    val cacheId: String = "",
    private val transport: Transport = NetworkTransport(),
    private val cache: ResponseCache? = null,
    private val turns: Turns? = null,
    private val retryDelay: suspend (Double) -> Unit = { delay((it * 1000).toLong()) },
) {
    /** The last answer to this read, however old. */
    suspend fun <T> saved(endpoint: Endpoint<T>): Loaded<T>? = withContext(Dispatchers.Default) {
        if (endpoint.isPrivate) return@withContext null
        val entry = cache?.read(key(endpoint)) ?: return@withContext null
        val report = report(endpoint, entry.data) ?: return@withContext null
        Loaded(report, entry.date)
    }

    @Throws(LoadProblem::class)
    suspend fun <T> load(endpoint: Endpoint<T>): Loaded<T> = withContext(Dispatchers.Default) {
        // What this answer says can't be newer than the question: that decides which day it belongs to, and whether it was
        // asked before something was forgotten.
        val asked = Instant.now()
        val data = try {
            send("GET", "api/v1/" + endpoint.path, endpoint.query)
        } catch (problem: LoadProblem) {
            // What someone may no longer see must not come back from the cache, now or offline.
            when (problem) {
                // The key is dead for every website it opened.
                LoadProblem.SignedOut -> cache?.removeAll(cacheId.substringBefore('/'))
                is LoadProblem.NotAllowed, is LoadProblem.NotFound -> cache?.remove(key(endpoint))
                else -> {}
            }
            throw problem
        }
        val report = report(endpoint, data) ?: throw LoadProblem.Unreadable
        if (!endpoint.isPrivate) cache?.write(data, key(endpoint), asked)
        Loaded(report, asked)
    }

    /** A file as it came. Nothing of it is saved. */
    @Throws(LoadProblem::class)
    suspend fun file(file: RemoteFile): ByteArray = withContext(Dispatchers.Default) { send("GET", "api/v1/" + file.path, file.query) }

    /** Changes something on the server, and answers what it is now. What was saved of it is forgotten. */
    @Throws(LoadProblem::class)
    suspend fun <T> change(change: Change<T>): T = withContext(Dispatchers.Default) {
        val data = send(change.method, "api/v1/" + change.path, change.query, change.body?.toString()?.encodeToByteArray())
        // It's done by now, also when the answer can't be read.
        cache?.remove(key(Endpoints.tests(change.query.firstOrNull { it.first == "websiteId" }?.second)))
        parse(data)?.let { json -> attempt { Report.read(json, data = change.read).data } } ?: throw LoadProblem.Unreadable
    }

    /** Deletes this client's token on the server. Only for tokens the app got by pairing, which nothing else uses. */
    suspend fun signOut() {
        send("DELETE", "api/v1/pair")
    }

    private fun <T> report(endpoint: Endpoint<T>, data: ByteArray): Report<T>? = parse(data)?.let { json -> attempt { Report.read(json, endpoint.isWhole, endpoint.read) } }

    private fun key(endpoint: Endpoint<*>) = ResponseCache.Key(cacheId, endpoint.toString())

    private suspend fun send(method: String, path: String, query: List<Pair<String, String>> = emptyList(), body: ByteArray? = null): ByteArray {
        val headers = mapOf("Authorization" to "Bearer $token", "Accept" to "application/json") + if (body == null) emptyMap() else mapOf("Content-Type" to "application/json")
        val request = Request(address.appending(path, query), method, headers, body)
        var attempt = 0
        while (true) {
            val response = try {
                // Reports wait for their turn. The wait after a 503 isn't part of it, so others go on meanwhile.
                if (turns != null && method == "GET") turns.take(address) { transport.send(request) } else transport.send(request)
            } catch (error: NoAnswer) {
                throw problem(error)
            }
            val status = response.status
            if (status in 200..299) return response.body
            val message = errorMessage(response.body)
            when (status) {
                // Without OpenRev's own words, something in front of it answered: a proxy, a firewall, a container that restarts.
                // That says nothing about the key or what it may see.
                401, 403, 404 -> throw when {
                    status == 404 && isMissing(response.body) -> LoadProblem.Missing
                    message == null -> LoadProblem.Unreachable
                    status == 401 -> LoadProblem.SignedOut
                    status == 403 -> LoadProblem.NotAllowed(message)
                    else -> LoadProblem.NotFound(message)
                }
                429, 503 -> {
                    // The server says when to come back. It's usually seconds: a busy database, not an outage.
                    val wait = response.header("Retry-After")?.toDoubleOrNull() ?: 2.0
                    if (attempt >= 2 || !(wait <= 10)) throw LoadProblem.Busy
                    attempt += 1
                    retryDelay(maxOf(0.5, wait))
                }
                502, 504, in 520..530 -> throw LoadProblem.Unreachable
                else -> throw LoadProblem.Server(message ?: "HTTP $status")
            }
        }
    }

    companion object {
        internal fun problem(error: NoAnswer): LoadProblem = when (error.reason) {
            NoAnswer.Reason.OFFLINE -> LoadProblem.Offline
            NoAnswer.Reason.TIMED_OUT -> LoadProblem.TimedOut
            NoAnswer.Reason.BAD_CERTIFICATE, NoAnswer.Reason.UNREACHABLE -> LoadProblem.Unreachable
        }
    }
}
