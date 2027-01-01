package com.crowdlinker.openrev.model

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Loads the pictures, styles and fonts of recorded pages in the web view's place. The web view would keep them in files, and some
 * versions tell every website the app's name. This asks for each like a browser without a history: no cookies, no referrer, and
 * nothing is saved.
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

    /** Null for what isn't on a network. The web view calls this on a thread of its own. */
    fun load(request: WebResourceRequest): WebResourceResponse? {
        when (request.url.scheme?.lowercase()) {
            "https" -> {}
            "http", "ws", "wss", "ftp" -> return nothing()
            else -> return null
        }
        if (request.method != "GET") return nothing()
        var connection: HttpURLConnection? = null
        return try {
            connection = URL(request.url.toString()).openConnection() as HttpURLConnection
            connection.connectTimeout = 8_000
            connection.readTimeout = 15_000
            connection.useCaches = false
            for ((name, value) in asked(request.requestHeaders)) connection.setRequestProperty(name, value)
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
