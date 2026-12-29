package com.crowdlinker.openrev.kit

import java.io.IOException
import java.net.HttpURLConnection
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext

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
    override suspend fun send(request: Request): Response = coroutineScope {
        val connection = URL(request.url).openConnection() as HttpURLConnection
        val answer = async(Dispatchers.IO) { runCatching { exchange(connection, request) } }
        try {
            answer.await().getOrElse { error -> throw if (error is IOException) NoAnswer(reason(error), error) else error }
        } finally {
            // Also what ends a read that nobody waits for any more.
            withContext(NonCancellable + Dispatchers.IO) { connection.disconnect() }
        }
    }

    private fun exchange(connection: HttpURLConnection, request: Request): Response {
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
            connection.outputStream.use { it.write(body) }
        }
        val status = connection.responseCode
        val body = (if (status >= 400) connection.errorStream else connection.inputStream)?.use { it.readBytes() } ?: ByteArray(0)
        val headers = connection.headerFields.entries.mapNotNull { (name, values) -> name?.let { it to values.last() } }.toMap()
        return Response(status, body, headers)
    }

    private fun reason(error: IOException): NoAnswer.Reason = when (error) {
        is SocketTimeoutException -> if (isOnline()) NoAnswer.Reason.TIMED_OUT else NoAnswer.Reason.OFFLINE
        is SSLHandshakeException, is SSLPeerUnverifiedException -> NoAnswer.Reason.BAD_CERTIFICATE
        is UnknownHostException, is NoRouteToHostException -> if (isOnline()) NoAnswer.Reason.UNREACHABLE else NoAnswer.Reason.OFFLINE
        else -> if (isOnline()) NoAnswer.Reason.UNREACHABLE else NoAnswer.Reason.OFFLINE
    }

    companion object {
        /** The app sets this once: only Android knows. */
        @Volatile
        var online: () -> Boolean = { true }
    }
}
