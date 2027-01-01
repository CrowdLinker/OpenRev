package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/** The version somebody gets, and whether it counts when they see it. */
internal class Pick(val version: String, val counted: Boolean)

/** A running A/B test or flag, as OpenRev describes it. */
internal class LiveTest private constructor(
    val key: String,
    val isFlag: Boolean,
    /** A version's name, and its share of 10,000. */
    val versions: List<Pair<String, Int>>,
    /** What everyone gets when it isn't on, or when nobody can be told apart. */
    private val otherwise: String,
    /** Milliseconds since 1970. From then on it's over. */
    private val until: Long?,
    /** OpenRev changes a web page for it, or it needs something this version of the SDK doesn't know yet. */
    private val unknown: Boolean,
) {
    /** The version for [unit], the visitor's id. */
    fun pick(unit: String?, now: Long): Pick {
        val original = Pick(otherwise, false)
        if (unknown || (until != null && now >= until)) return original
        versions.find { it.second == WHOLE }?.let { return Pick(it.first, false) }
        if (unit == null) return original
        val place = place(key, unit)
        var sum = 0
        for ((name, share) in versions) {
            sum += share
            if (place < sum) return Pick(name, !isFlag)
        }
        return original
    }

    companion object {
        private const val WHOLE = 10_000

        /** Null for something else than a test. */
        fun of(json: JSONObject?): LiveTest? = try {
            val versions = json!!.getJSONArray("versions")
            LiveTest(
                key = json.getString("key"),
                isFlag = json.optString("kind") == "flag",
                versions = (0 until versions.length()).map { i -> versions.getJSONArray(i).let { it.getString(0) to it.getInt(1) } },
                otherwise = json.getString("otherwise"),
                until = if (json.isNull("until")) null else json.getLong("until"),
                unknown = !json.isNull("changes") || (json.optJSONArray("needs")?.length() ?: 0) > 0,
            )
        } catch (_: JSONException) {
            null
        } catch (_: NullPointerException) {
            null
        }

        /**
         * Where somebody stands in a test: 0 to 9,999. The server calculates the same (src/shared/tests.ts), and
         * packages/sdk-cases/tests.json checks that it stays so.
         */
        fun place(key: String, unit: String): Int = ((murmur3("$key:$unit") * WHOLE) shr 32).toInt()

        /** MurmurHash3 (x86, 32 bits, seed 0), as an unsigned number. */
        fun murmur3(text: String): Long {
            val bytes = text.toByteArray()
            var h = 0
            var k = 0
            for ((i, byte) in bytes.withIndex()) {
                k = k or ((byte.toInt() and 0xff) shl (8 * (i and 3)))
                if (i and 3 == 3) {
                    h = (h xor mix(k)).rotateLeft(13) * 5 + 0xe6546b64.toInt()
                    k = 0
                }
            }
            h = h xor mix(k) xor bytes.size
            h = (h xor (h ushr 16)) * 0x85ebca6b.toInt()
            h = (h xor (h ushr 13)) * 0xc2b2ae35.toInt()
            return (h xor (h ushr 16)).toLong() and 0xffffffffL
        }

        private fun mix(k: Int): Int = (k * 0xcc9e2d51.toInt()).rotateLeft(15) * 0x1b873593
    }
}

/** What the client does for [Tests], on its loop. */
internal interface TestsHost {
    /** The answer of /api/tests, or null. */
    fun ask(query: String, done: (String?) -> Unit)

    /** The visitor's id, or the visit's on a website without cookies. Null for somebody who opted out. */
    fun unit(visits: Boolean): String?

    /** Tells OpenRev that they saw it. */
    fun report(key: String, version: String, unit: String)
    fun save(answer: String)
    fun now(): Long
    fun after(ms: Long, block: () -> Unit)

    /** A flag or a test may have another answer now. */
    fun changed()
    fun log(message: String)
}

/**
 * Which version somebody gets, from what OpenRev last said. The Swift SDK's Tests.swift is the same, and both run
 * packages/sdk-cases/tests.json.
 *
 * Used on the client's loop only, except for [known], which has the answers that were given before.
 */
internal class Tests(private val host: TestsHost) {
    private class Shown(val version: String, val counted: Boolean, val unit: String?)
    private class Preview(val key: String, val version: String, var asked: Boolean, var draft: LiveTest? = null)
    private class Answer(val visits: Boolean, val tests: List<LiveTest>)

    private val answers = ConcurrentHashMap<String, String>()
    private var stored: String? = null
    private var list: Answer? = null

    /** The app uses tests: only then does it keep asking OpenRev. */
    private var used = false
    private var asking = false
    private var askedAt: Long? = null
    private var timer = 0
    private var awaySince: Long? = null

    /** What the app shows, also of a test it doesn't know. It doesn't change while somebody looks. */
    private val shown = mutableMapOf<String, Shown>()

    /** What was reported, by key and unit: once is enough. */
    private val told = mutableSetOf<String>()
    private var preview: Preview? = null
    private val waiting = mutableListOf<() -> Unit>()

    /** From any thread. */
    fun known(key: String): String? = answers[key]

    /** What the last launch kept. */
    fun restore(answer: String?) {
        // The app used tests the last time.
        if (answer != null && take(answer)) refresh()
    }

    fun version(key: String): String = pick(key).version.also { answers[key] = it }

    /** The answers that were given may not be right any more: another list, another visitor. */
    fun forget() = answers.clear()

    /** Calls back with the first answer, or after [wait] milliseconds. */
    fun ready(wait: Long, done: () -> Unit) {
        use()
        if (isReady) return done()
        waiting.add(done)
        host.after(wait.coerceIn(0, 10_000)) { if (waiting.remove(done)) done() }
    }

    /** They see it now. Somebody counts only for the version they'd get now: another id may have come with a link. */
    fun seen(key: String) {
        val shown = pick(key)
        val unit = shown.unit
        val test = find(key)
        if (!shown.counted || unit == null || test == null || host.unit(list!!.visits) != unit) return
        if (test.pick(unit, host.now()).counted && told.add("$key:$unit")) host.report(key, shown.version, unit)
    }

    /** `openrev_test` of a link: shows that version until the app is closed, without counting. */
    fun preview(text: String?) {
        val (key, version, secret) = PREVIEW.matchEntire(text.orEmpty())?.destructured ?: return
        val mine = Preview(key, version, asked = secret.isEmpty())
        preview = mine
        // A draft isn't in the public list.
        if (secret.isNotEmpty()) {
            host.ask("?preview=$secret") { answer ->
                mine.draft = answer?.let(::read)?.tests?.find { it.key == key }
                mine.asked = true
                news()
            }
        }
        news()
    }

    fun background() {
        if (awaySince == null) awaySince = host.now()
        timer += 1
    }

    fun foreground() {
        val newVisit = awaySince?.let { host.now() - it >= NEW_VISIT } == true
        awaySince = null
        if (newVisit) {
            shown.clear()
            news()
        }
        if (!used) return
        if (askedAt?.let { host.now() - it < FRESH } == true) schedule(ASK_EVERY) else refresh()
    }

    private val isReady get() = list != null && preview?.asked != false

    private fun find(key: String): LiveTest? = list?.tests?.find { it.key == key }

    private fun pick(key: String): Shown {
        use()
        val test = find(key)
        preview?.let { p ->
            if (p.key == key && (p.draft ?: test)?.versions?.any { it.first == p.version } == true) return Shown(p.version, false, null)
        }
        // A flag may change while the app is open.
        if (test?.isFlag == true) return Shown(test.pick(host.unit(list!!.visits), host.now()).version, false, null)
        shown[key]?.let { return it }
        if (list == null) host.log("\"$key\" was asked for before the first answer. Wait for testsReady() to show the right version from the start")
        val unit = host.unit(list?.visits == true)
        val picked = test?.pick(unit, host.now()) ?: Pick("original", false)
        return Shown(picked.version, picked.counted, unit).also { shown[key] = it }
    }

    private fun use() {
        if (used) return
        used = true
        refresh()
    }

    private fun refresh() {
        if (asking) return
        asking = true
        host.ask("") { answer ->
            asking = false
            val good = answer != null && read(answer) != null
            if (good) {
                askedAt = host.now()
                if (answer != stored && take(answer!!)) host.save(answer)
            }
            answerWaiting()
            schedule(if (good) ASK_EVERY else ASK_AGAIN)
        }
    }

    private fun schedule(delay: Long) {
        timer += 1
        if (!used || awaySince != null) return
        val id = timer
        host.after(delay) { if (timer == id) refresh() }
    }

    private fun take(answer: String): Boolean {
        list = read(answer) ?: return false
        stored = answer
        news()
        return true
    }

    private fun news() {
        forget()
        answerWaiting()
        host.changed()
    }

    private fun answerWaiting() {
        if (!isReady) return
        val blocks = waiting.toList()
        waiting.clear()
        for (block in blocks) block()
    }

    /** Null for anything that isn't OpenRev's answer, such as the sign-in page of a Wi-Fi. */
    private fun read(answer: String): Answer? = try {
        val json = JSONObject(answer)
        json.optJSONArray("tests")?.let { Answer(json.optBoolean("visits"), testsOf(it)) }
    } catch (_: JSONException) {
        null
    }

    private fun testsOf(list: JSONArray): List<LiveTest> = (0 until list.length()).mapNotNull { LiveTest.of(list.optJSONObject(it)) }

    private companion object {
        /** How often an open app asks again, and how soon when there was no answer. */
        const val ASK_EVERY = 120_000L
        const val ASK_AGAIN = 30_000L

        /** An answer this young is good enough for an app that comes back. */
        const val FRESH = 60_000L

        /** After this long in the background, a test may show another version: nobody remembers the last screen. */
        const val NEW_VISIT = 30 * 60_000L
        val PREVIEW = Regex("([a-z0-9-]{1,40}):([a-z]{1,20})(?::([A-Za-z0-9_-]{16,64}))?")
    }
}
