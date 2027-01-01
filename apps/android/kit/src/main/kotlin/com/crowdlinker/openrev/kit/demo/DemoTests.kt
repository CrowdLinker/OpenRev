package com.crowdlinker.openrev.kit.demo

import java.util.Locale
import kotlin.math.exp
import kotlin.math.sqrt

// The demo's A/B tests and flags. They can be stopped and turned on and off: the transport remembers it until the app is closed.
// Sentences are the server's (test-result.ts, test-results.ts and the dashboard's questions).

/** @param verdict `new` or `none`, for one that's decided. */
internal class DemoTest(
    val key: String,
    val name: String,
    val isFlag: Boolean = false,
    val about: String? = null,
    val status: String = "draft",
    val pages: List<String> = emptyList(),
    val goal: String? = null,
    val weeks: Int? = null,
    val share: Int = 50,
    val startedDaysAgo: Double? = null,
    val endedDaysAgo: Double? = null,
    val verdict: String? = null,
    val original: Side = Side(0.0, 0.0),
    val new: Side = Side(0.0, 0.0),
) {
    /** @param money in minor units, and with `spread` how far single buyers are apart. */
    class Side(val visitors: Double, val conversions: Double, val money: Double = 0.0, val spread: Double = 0.0) {
        val rate: Double get() = if (visitors > 0) conversions / visitors else 0.0
    }

    companion object {
        fun of(catalog: DemoCatalog): List<DemoTest> = if (catalog.id == DemoCatalog.lumen.id) lumen else fable

        private val lumen = listOf(
            DemoTest(
                key = "shorter-signup", name = "Shorter sign-up form", about = "Only asks for an email. The name comes later.", status = "live", pages = listOf("/signup"),
                goal = "signup", weeks = 3, startedDaysAgo = 8.3, original = Side(486.0, 118.0), new = Side(471.0, 126.0),
            ),
            DemoTest(
                key = "yearly-first", name = "Yearly prices first", about = "The pricing page opens with the yearly plans.", status = "ended", pages = listOf("/pricing"), weeks = 4,
                startedDaysAgo = 30.4, endedDaysAgo = 2.4, verdict = "new", original = Side(2041.0, 41.0, 262_900.0, 92_000_000.0),
                new = Side(2018.0, 68.0, 571_200.0, 176_000_000.0),
            ),
            DemoTest(
                key = "green-button", name = "Green button on the homepage", status = "ended", pages = listOf("/"), goal = "signup", weeks = 2, startedDaysAgo = 75.0,
                endedDaysAgo = 61.0, verdict = "none", original = Side(2604.0, 131.0), new = Side(2588.0, 138.0),
            ),
            DemoTest(
                key = "new-editor", isFlag = true, name = "New report editor", about = "For a part of the visitors, before everyone gets it.", status = "live", share = 25,
                startedDaysAgo = 12.0,
            ),
            DemoTest(key = "winter-banner", isFlag = true, name = "Winter banner", share = 100),
        )

        private val fable = listOf(
            DemoTest(
                key = "free-shipping-line", name = "Free shipping line in the cart", status = "live", pages = listOf("/cart"), weeks = 4, startedDaysAgo = 11.6,
                original = Side(322.0, 29.0), new = Side(335.0, 33.0),
            ),
            DemoTest(key = "gift-wrap", isFlag = true, name = "Gift wrapping", about = "Shows the choice at checkout.", status = "live", share = 100, startedDaysAgo = 34.0),
        )
    }
}

/** What somebody changed in the demo. */
internal class DemoChanges {
    /** When each test was stopped. */
    val stopped = HashMap<String, Long>()
    val flags = HashMap<String, Boolean>()

    /** When a flag was changed last. */
    val changed = HashMap<String, Long>()
}

internal class DemoTests(private val catalog: DemoCatalog, private val now: Long, private val changes: DemoChanges) {
    private val tests = DemoTest.of(catalog)

    private fun ago(days: Double?): Long? = days?.let { now - (it * DemoWorld.DAY).toLong() }
    private fun id(test: DemoTest): String = DemoWorld.id("test", catalog.id, tests.indexOf(test))

    fun find(key: String): DemoTest? = tests.firstOrNull { it.key == key || id(it) == key }
    fun list(): List<Json> = tests.map(::json)

    fun status(test: DemoTest): String {
        changes.flags[test.key]?.let { return if (it) "live" else "draft" }
        return if (test.key in changes.stopped) "ended" else test.status
    }

    /** Makes up no moment that moves: a flag would seem changed each time it's read. */
    fun updated(test: DemoTest): Long = changes.changed[test.key] ?: changes.stopped[test.key] ?: 1_760_000_000_000

    fun json(test: DemoTest): Json {
        val started = ago(test.startedDaysAgo)
        val outcome = when {
            test.key in changes.stopped -> "stopped" to "Stopped before its end"
            test.verdict == "new" -> "new" to "The new version won"
            test.verdict == "none" -> "none" to "No winner"
            else -> null
        }
        return mapOf(
            "id" to id(test), "key" to test.key, "kind" to if (test.isFlag) "flag" else "test", "name" to test.name, "about" to test.about, "status" to status(test),
            "pages" to test.pages, "not" to emptyList<String>(), "goal" to test.goal, "weeks" to test.weeks,
            "versions" to listOf(
                mapOf("name" to if (test.isFlag) "off" else "original", "share_percent" to 100 - test.share), mapOf("name" to if (test.isFlag) "on" else "new", "share_percent" to test.share),
            ),
            "started_at" to started, "ends_at" to if (started != null && test.weeks != null) started + test.weeks * 7 * DemoWorld.DAY else null,
            "ended_at" to (changes.stopped[test.key] ?: ago(test.endedDaysAgo)), "kept_at" to null, "outcome" to outcome?.second, "outcome_code" to outcome?.first,
            "updated_at" to updated(test),
        )
    }

    fun detail(test: DemoTest): Json = mapOf("test" to json(test), "ask" to questions(test)) + if (test.isFlag) emptyMap() else mapOf("report" to report(test))

    private fun questions(test: DemoTest): Json {
        fun ask(title: String, text: String, button: String) = mapOf("title" to title, "text" to text, "button" to button)
        val isLive = status(test) == "live"
        return when {
            !test.isFlag && isLive -> mapOf(
                "stop" to ask(
                    "Stop the test",
                    "It ends without a result, and can't go on later. If the numbers just look good or bad so far, let it run: that often changes, and a test that does clear harm stops by itself.",
                    "Stop it",
                ),
            )
            !test.isFlag -> emptyMap()
            isLive ->
                mapOf("off" to ask("Turn the flag off", "Within about 90 seconds, nobody has it any more. A page that's open keeps it until it's loaded again.", "Turn off"))
            else -> mapOf("on" to ask("Turn the flag on", "${test.share}% of your visitors get it within about 90 seconds.", "Turn on"))
        }
    }

    private fun report(test: DemoTest): Json {
        val stopped = changes.stopped[test.key]
        val state = if (stopped != null) "stopped" else if (test.verdict != null) "decided" else "running"
        val end = (stopped ?: ago(test.endedDaysAgo))?.plus(30 * DemoWorld.DAY)
        val a = test.original
        val b = test.new
        val did = test.goal?.let { "reached “$it”" } ?: "bought"
        fun percent(value: Double) = String.format(Locale.ROOT, "%.2f%%", value * 100)
        val rates = "${percent(b.rate)} against ${percent(a.rate)}"
        val (answer, advice) = when {
            state == "running" ->
                "Still running" to "There's a result a day after its end. Looking every day and stopping at the first good one often picks a winner by chance."
            state == "stopped" ->
                "Stopped before its end" to
                    "So it has no result: with fewer visitors than planned, a difference is often chance. To find out, make a new test and let it run."
            test.verdict == "new" ->
                "The new version won" to "More visitors $did: $rates. Build the change into your website. Until then, you can show the new version to everyone from here."
            else ->
                "No winner" to "The difference can be chance: $rates $did. Most tests end like this. Keep the version you like better, or try a bigger change."
        }
        val decides = ago(test.startedDaysAgo)?.let { start -> test.weeks?.let { start + (it * 7 + 1) * DemoWorld.DAY } }
        val about = mapOf(
            "state" to state, "verdict" to test.verdict.takeIf { state == "decided" }, "answer" to answer, "advice" to advice, "goal" to test.goal, "early" to (end != null && now < end),
            "decides_at" to if (stopped == null) decides else null, "final_at" to end, "counts" to "visitors", "problem" to null, "late" to 0, "late_many" to false,
            "warnings" to emptyList<String>(),
        )
        val sides = listOf("original" to a, "new" to b)
        if (state == "running") {
            return about + mapOf("versions" to sides.map { (name, side) -> mapOf("name" to name, "visitors" to side.visitors) }, "conversions" to a.conversions + b.conversions)
        }
        val hasMoney = a.money > 0 && b.money > 0
        val versions = sides.map { (name, side) ->
            mapOf("name" to name, "visitors" to side.visitors, "conversions" to side.conversions, "rate" to side.rate) +
                if (hasMoney) mapOf("money" to side.money, "money_per_visitor" to side.money / side.visitors) else emptyMap()
        }
        if (state != "decided") return about + mapOf("versions" to versions)
        val ratio = b.rate / a.rate
        val error = 1.959964 * sqrt(1 / a.conversions - 1 / a.visitors + 1 / b.conversions - 1 / b.visitors)
        fun difference(change: Double, low: Double, high: Double) = mapOf("change" to change, "low" to low, "high" to high)
        val money = if (!hasMoney) emptyMap() else {
            val change = b.money / b.visitors - a.money / a.visitors
            val apart = 1.959964 * sqrt(a.spread / a.visitors * 0.02 + b.spread / b.visitors * 0.034)
            mapOf("money_difference" to difference(change, change - apart, change + apart), "currency" to catalog.currency)
        }
        return about + mapOf("versions" to versions, "difference" to difference(ratio - 1, ratio * exp(-error) - 1, ratio * exp(error) - 1)) + money
    }
}
