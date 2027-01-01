package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.util.UUID

/** An app with the SDK, on a device whose clock, network and server the test controls. Everything runs in the test's thread. */
internal class FakeApp : AutoCloseable {
    val folder: File = Files.createTempDirectory("openrev-tests").toFile()
    val server = FakeServer()
    var loop = FakeLoop()
    var client: Client? = null

    fun launch(url: String? = null, referrer: ReferrerSource? = null, times: InstallTimes? = null, info: AppInfo = INFO): Client {
        loop = FakeLoop(loop.time)
        val started = Client(info, Store { folder }, server, loop)
        client = started
        if (url != null) started.handleUrl(url)
        started.start(referrer, times)
        started.foreground()
        return started
    }

    fun kill() {
        loop.dead = true
        client = null
    }

    override fun close() {
        folder.deleteRecursively()
    }

    companion object {
        val INFO = infoFor("site1234")

        fun infoFor(websiteId: String) = AppInfo(websiteId, "com.example.app", "2.3.1", "ios", "17.4", "phone", "en-CA")
    }
}

/** Runs blocks at once, in order, and timers when the test moves the clock. */
internal class FakeLoop(var time: Long = 1_750_000_000_000) : Loop {
    var dead = false
    private val blocks = ArrayDeque<() -> Unit>()
    private var running = false
    private val timers = mutableListOf<Pair<Long, () -> Unit>>()

    override fun now(): Long = time

    override fun post(block: () -> Unit) {
        if (dead) return
        blocks.add(block)
        if (running) return
        running = true
        try {
            while (blocks.isNotEmpty()) blocks.removeFirst()()
        } finally {
            running = false
        }
    }

    override fun postDelayed(ms: Long, block: () -> Unit) {
        timers.add(time + ms to block)
    }

    override fun <T> ask(otherwise: T, block: () -> T): T {
        var answer = otherwise
        post { answer = block() }
        return answer
    }

    fun advance(ms: Long) {
        val end = time + ms
        while (true) {
            val next = timers.filter { it.first <= end }.minByOrNull { it.first } ?: break
            timers.remove(next)
            time = maxOf(time, next.first)
            post(next.second)
        }
        time = end
    }
}

/** See packages/sdk-cases/README.md for the modes. */
internal class FakeServer : Transport {
    var mode = "ok"
    var poison = ""
    var poisonStatus = 500
    var retryAfter: Double? = null
    var requests = 0

    /** The events it counted, in order. */
    val events = mutableListOf<JSONObject>()
    val names get() = events.map { it.optString("name").ifEmpty { it.getString("href") } }
    private val ids = mutableSetOf<String>()

    @Synchronized
    override fun send(body: String, done: (Answer) -> Unit) = done(answer(JSONObject(body)))

    /** What /api/tests says, the drafts by their secret, and how often it was asked. */
    var tests = JSONArray()
    var visits = false
    val drafts = mutableMapOf<String, JSONObject>()
    var asked = 0

    override fun tests(query: String, done: (String?) -> Unit) {
        asked++
        val draft = drafts[query.removePrefix("?preview=")]
        val all = JSONArray(tests.toString()).apply { if (draft != null) put(draft) }
        done(
            when (mode) {
                "offline" -> null
                "html" -> "<html>Sign in</html>"
                else -> JSONObject().put("v", 1).put("domain", "example.com").put("visits", visits).put("tests", all).toString()
            },
        )
    }

    override fun sendForm(body: String, done: (Answer) -> Unit) {
        check(JSONObject(body).getString("type") in listOf("shown", "answer"))
        send(body, done)
    }

    /** What /api/forms says. */
    var forms = JSONArray()

    override fun forms(done: (String?) -> Unit) {
        asked++
        done(
            when (mode) {
                "offline" -> null
                "html" -> "<html>Sign in</html>"
                else -> JSONObject().put("forms", forms).toString()
            },
        )
    }

    private fun answer(event: JSONObject): Answer {
        requests++
        if (mode == "offline") return Answer.Offline
        if (mode == "html") return Answer.Response(200, "<html>Sign in</html>")
        if (poison.isNotEmpty() && event.optString("name").ifEmpty { event.getString("type") } == poison) return Answer.Response(poisonStatus, "<html>Error</html>")
        mode.toIntOrNull()?.let { return Answer.Response(it, """{"ok":false}""", retryAfter) }
        // OpenRev doesn't know a "shown" again.
        if (event.getString("type") == "shown" || ids.add(event.getString("id"))) events.add(event)
        return if (mode == "lost") Answer.Lost else Answer.Response(202, """{"ok":true}""")
    }
}

internal fun isUuid(text: String): Boolean = try {
    UUID.fromString(text).let { it.toString() == text && it.version() == 4 }
} catch (_: IllegalArgumentException) {
    false
}
