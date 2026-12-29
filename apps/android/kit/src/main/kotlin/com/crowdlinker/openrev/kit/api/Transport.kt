package com.crowdlinker.openrev.kit

import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.security.GeneralSecurityException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLPeerUnverifiedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

class Request(val url: String, val method: String = "GET", val headers: Map<String, String> = emptyMap(), val body: ByteArray? = null)

class Response(val status: Int, val body: ByteArray, private val headers: Map<String, String> = emptyMap()) {
    fun header(name: String): String? = headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
}

/** Why a request got no answer. */
class NoAnswer(val reason: Reason, cause: Throwable? = null) : IOException(reason.name, cause) {
    enum class Reason { OFFLINE, TIMED_OUT, BAD_CERTIFICATE, UNREACHABLE }
}

/** Sends requests: over the network, or to the demo. */
fun interface Transport {
    @Throws(NoAnswer::class)
    suspend fun send(request: Request): Response
}

/**
 * OpenRev lets one database query run for 30 seconds, and a report can need a few: giving up earlier would throw away answers
 * that are about to come.
 *
 * @param isOnline whether the device has any connection. Without one, "offline" says more than "unreachable".
 */
class NetworkTransport(private val timeoutSeconds: Int = 60, private val isOnline: () -> Boolean = { online() }) : Transport {
    override suspend fun send(request: Request): Response {
        // Android allows plain http to any host or to named ones, not to "the local network". So the app itself makes sure.
        val url = runCatching { URL(request.url) }.getOrNull()
        if (url == null || (url.protocol != "https" && !ServerAddress.isLocal(url.host))) throw NoAnswer(NoAnswer.Reason.UNREACHABLE)
        val exchange = Exchange(request)
        // Not a child of the caller's: a thread that waits for a connection can't be stopped, and nobody should wait for it.
        val answer = background.async { runCatching { exchange.run() } }
        try {
            // Each wait has a limit of its own. This one is for a server that sends its answer drop by drop.
            val result = withContext(Dispatchers.Default) { withTimeoutOrNull(timeoutSeconds * 2000L) { answer.await() } } ?: throw NoAnswer(NoAnswer.Reason.TIMED_OUT)
            return result.getOrElse { error -> throw if (error is Exception) NoAnswer(reason(error), error) else error }
        } finally {
            if (!answer.isCompleted) background.launch { exchange.cancel() }
        }
    }

    private inner class Exchange(private val request: Request) {
        @Volatile
        private var isCancelled = false

        @Volatile
        private var connection: HttpURLConnection? = null

        /** Ends a read that nobody waits for any more. */
        fun cancel() {
            isCancelled = true
            connection?.disconnect()
        }

        fun run(): Response {
            val connection = URL(request.url).openConnection() as HttpURLConnection
            this.connection = connection
            connection.requestMethod = request.method
            connection.connectTimeout = minOf(timeoutSeconds, 20) * 1000
            connection.readTimeout = timeoutSeconds * 1000
            // Redirects come back as answers. Following one could hand the key to another server.
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            for ((name, value) in request.headers) connection.setRequestProperty(name, value)
            request.body?.let { body ->
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
            }
            try {
                connection.connect()
                if (isCancelled) throw IOException("Cancelled")
                request.body?.let { body -> connection.outputStream.use { it.write(body) } }
                val status = connection.responseCode
                if (status < 0) throw IOException("Not HTTP")
                // Reading to the end leaves the connection open for the next request.
                val body = (if (status >= 400) connection.errorStream else connection.inputStream)?.use { it.readBytes() } ?: ByteArray(0)
                val headers = connection.headerFields.entries.mapNotNull { (name, values) -> name?.let { it to values.joinToString(", ") } }.toMap()
                return Response(status, body, headers)
            } catch (error: Exception) {
                connection.disconnect()
                throw error
            }
        }
    }

    private fun reason(error: Exception): NoAnswer.Reason = when {
        error.isAboutCertificate() -> NoAnswer.Reason.BAD_CERTIFICATE
        !isOnline() -> NoAnswer.Reason.OFFLINE
        error is SocketTimeoutException -> NoAnswer.Reason.TIMED_OUT
        else -> NoAnswer.Reason.UNREACHABLE
    }

    /** Encryption can fail for other reasons, too: something that doesn't speak it, or a connection that breaks. */
    private fun Exception.isAboutCertificate(): Boolean =
        this is SSLPeerUnverifiedException || (this is SSLException && generateSequence<Throwable>(this) { it.cause }.take(10).any { it is GeneralSecurityException })

    companion object {
        private val background = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        /** The app sets this once: only Android knows. */
        @Volatile
        var online: () -> Boolean = { true }
    }
}
