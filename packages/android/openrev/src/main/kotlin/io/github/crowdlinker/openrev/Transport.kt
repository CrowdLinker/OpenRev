package io.github.crowdlinker.openrev

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.MalformedURLException
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.Executors

/** What came back for an event. */
internal sealed class Answer {
    class Response(val status: Int, val body: String, val retryAfterSeconds: Double? = null) : Answer()

    /** The request never reached a server. */
    object Offline : Answer()

    /** The connection broke or timed out: the server may have the event. */
    object Lost : Answer()
}

internal fun interface Transport {
    /** Sends one event, and calls [done] once, on any thread. */
    fun send(body: String, done: (Answer) -> Unit)

    /** Asks for the running A/B tests and flags, and calls [done] once, on any thread. The request names nobody. */
    fun tests(query: String, done: (String?) -> Unit) = done(null)

    /** Sends one event about a form, like [send]. */
    fun sendForm(body: String, done: (Answer) -> Unit) = send(body, done)

    /** Asks for the forms for apps, like [tests]. */
    fun forms(done: (String?) -> Unit) = done(null)
}

/** Uses the HTTP client every Android device has, on threads of its own. */
internal class HttpTransport(
    private val endpoint: URL,
    private val websiteId: String,
    private val userAgent: String,
    private val onThread: () -> Unit = {},
) : Transport {
    private val thread = newThread()

    /** Another one, so an app that waits for its tests or a form doesn't wait for an event too. */
    private val testsThread by lazy(::newThread)

    private fun newThread() = Executors.newSingleThreadExecutor { task ->
        Thread({
            onThread()
            task.run()
        }, "OpenRev network").apply {
            isDaemon = true
            priority = 3
        }
    }

    override fun send(body: String, done: (Answer) -> Unit) {
        thread.execute { done(post(endpoint, body.toByteArray())) }
    }

    override fun sendForm(body: String, done: (Answer) -> Unit) {
        thread.execute { done(post(URL(endpoint, "forms"), body.toByteArray())) }
    }

    override fun tests(query: String, done: (String?) -> Unit) {
        testsThread.execute { done(get("tests/$websiteId$query", 10_000)) }
    }

    override fun forms(done: (String?) -> Unit) {
        // Somebody waits for it.
        testsThread.execute { done(get("forms?website=${URLEncoder.encode(websiteId, "UTF-8")}&app=1", 5_000)) }
    }

    private fun get(path: String, timeout: Int): String? {
        var connection: HttpURLConnection? = null
        return try {
            connection = URL(endpoint, path).openConnection() as HttpURLConnection
            connection.connectTimeout = timeout
            connection.readTimeout = timeout
            connection.useCaches = false
            connection.setRequestProperty("User-Agent", userAgent)
            if (connection.responseCode == 200) connection.inputStream.use { read(it, 1_000_000) } else null
        } catch (_: Exception) {
            null
        } finally {
            connection?.disconnect()
        }
    }

    private fun post(address: URL, body: ByteArray): Answer {
        var connected = false
        var connection: HttpURLConnection? = null
        return try {
            connection = address.openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            connection.connectTimeout = 15_000
            connection.readTimeout = 20_000
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.doOutput = true
            // Also keeps the HTTP client from sending the event a second time by itself.
            connection.setFixedLengthStreamingMode(body.size)
            connection.setRequestProperty("Content-Type", "text/plain")
            connection.setRequestProperty("User-Agent", userAgent)
            connection.connect()
            connected = true
            connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            Answer.Response(status, stream?.use(::read).orEmpty(), connection.getHeaderField("Retry-After")?.toDoubleOrNull())
        } catch (_: Exception) {
            connection?.disconnect()
            // Also without the INTERNET permission, or for an http:// address the app doesn't allow.
            if (connected) Answer.Lost else Answer.Offline
        }
    }

    /** OpenRev answers with a few bytes. Anything longer is another page, and isn't worth reading to the end. */
    private fun read(stream: InputStream, limit: Int = 16_384): String {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        while (out.size() < limit) {
            val n = stream.read(buffer)
            if (n < 0) break
            out.write(buffer, 0, n)
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }
}

/** Where events go, or null if [host] isn't a web address. */
internal fun endpointOf(host: String): URL? = try {
    URL(host.trim().trimEnd('/') + "/api/events").takeIf { it.host.isNotEmpty() && it.protocol in listOf("https", "http") }
} catch (_: MalformedURLException) {
    null
}
