package com.crowdlinker.openrev.model

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import com.crowdlinker.openrev.kit.ServerAddress
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URL

/**
 * Loads the pictures, styles and fonts of recorded pages in the web view's place. The web view would keep them in files, and some
 * versions tell every website the app's name. This asks for each like a browser without a history: no cookies, no referrer, and
 * nothing is saved. It shares nothing with the client that asks the OpenRev, so the key can't get here.
 */
object PageFiles {
    /** What a website may know: how to answer, and which browser asks. */
    private val told = setOf("accept", "accept-language", "origin", "user-agent", "range")

    /** What would be wrong for an answer that's unpacked already, or would leave something on the device. */
    private val dropped = setOf("content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie", "set-cookie2")

    fun asked(headers: Map<String, String>): Map<String, String> = headers.filterKeys { it.lowercase() in told }
    fun answered(headers: Map<String?, List<String>>): Map<String, String> =
        headers.entries.mapNotNull { (name, values) -> name?.takeIf { it.lowercase() !in dropped }?.let { it to values.joinToString(", ") } }.toMap()

    private fun nothing(status: Int = 403) = WebResourceResponse("text/plain", "utf-8", status, "Not loaded", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun lookedUp(host: String): List<InetAddress> = InetAddress.getAllByName(host).toList()

    /**
     * Whether a recorded page may have something from there: from the internet with https, and never from the person's own OpenRev or a
     * network they're on. Anyone can send a recording, and what's in it must not reach what only this device can.
     */
    fun isAllowed(url: URL, own: ServerAddress, addresses: (String) -> List<InetAddress> = ::lookedUp): Boolean {
        val home = URL(own.url)
        fun port(url: URL) = if (url.port == -1) url.defaultPort else url.port
        if (url.protocol != "https" || url.host.isEmpty() || (url.host.equals(home.host, ignoreCase = true) && port(url) == port(home))) return false
        if (ServerAddress.isLocal(url.host)) return false
        return addresses(url.host).let { all ->
            all.isNotEmpty() && all.none { it.isAnyLocalAddress || it.isLoopbackAddress || it.isLinkLocalAddress || it.isSiteLocalAddress || ServerAddress.isLocal(it.hostAddress.orEmpty().substringBefore('%')) }
        }
    }

    /** Follows a few redirects, and looks at each address before it's asked. */
    fun open(first: URL, prepare: (HttpURLConnection) -> Unit, own: ServerAddress, addresses: (String) -> List<InetAddress> = ::lookedUp, connect: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection }): HttpURLConnection? {
        var url = first
        repeat(6) {
            if (!isAllowed(url, own, addresses)) return null
            val connection = connect(url)
            connection.instanceFollowRedirects = false
            prepare(connection)
            val next = if (connection.responseCode in setOf(301, 302, 303, 307, 308)) connection.getHeaderField("Location") else return connection
            connection.disconnect()
            url = URL(url, next ?: return null)
        }
        return null
    }

    /**
     * Null for what isn't on a network. The web view calls this on a thread of its own.
     *
     * @param own the OpenRev the recording is from.
     */
    fun load(request: WebResourceRequest, own: ServerAddress): WebResourceResponse? {
        when (request.url.scheme?.lowercase()) {
            "https" -> {}
            "http", "ws", "wss", "ftp" -> return nothing()
            else -> return null
        }
        // Nothing from a network takes the player's own place.
        if (request.method != "GET" || request.isForMainFrame) return nothing()
        var connection: HttpURLConnection? = null
        return try {
            val headers = asked(request.requestHeaders)
            connection = open(URL(request.url.toString()), {
                it.connectTimeout = 8_000
                it.readTimeout = 15_000
                it.useCaches = false
                for ((name, value) in headers) it.setRequestProperty(name, value)
            }, own) ?: return nothing()
            val status = connection.responseCode
            if (status !in 200..299) {
                connection.disconnect()
                return nothing(if (status in 400..599) status else 502)
            }
            val type = connection.contentType.orEmpty()
            val charset = type.substringAfter("charset=", "").substringBefore(';').trim(' ', '"').ifEmpty { null }
            WebResourceResponse(type.substringBefore(';').trim().ifEmpty { null }, charset, status, "OK", answered(connection.headerFields), Closing(connection.inputStream, connection))
        } catch (_: IOException) {
            connection?.disconnect()
            nothing(502)
        } catch (_: RuntimeException) {
            // An address that isn't one.
            connection?.disconnect()
            nothing(502)
        }
    }

    private class Closing(private val stream: InputStream, private val connection: HttpURLConnection) : InputStream() {
        override fun read(): Int = stream.read()
        override fun read(target: ByteArray, offset: Int, length: Int): Int = stream.read(target, offset, length)
        override fun available(): Int = stream.available()
        override fun close() {
            stream.close()
            connection.disconnect()
        }
    }
}
