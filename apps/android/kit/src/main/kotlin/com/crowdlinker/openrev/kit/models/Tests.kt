package com.crowdlinker.openrev.kit

import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// A/B tests and feature flags.

data class WebsiteTest(
    val id: String,
    val key: String,
    val kind: Kind,
    val name: String,
    val about: String?,
    /** Null for one this app doesn't know. */
    val status: Status?,
    /** Empty is every page. */
    val pages: List<String>,
    val notPages: List<String>,
    /** Null when purchases decide. */
    val goal: String?,
    val weeks: Long?,
    val versions: List<Version>,
    val startedAt: Instant?,
    val endsAt: Instant?,
    val endedAt: Instant?,
    /** How it ended, in the server's words. Null while it isn't over, and for people who can't see revenue when purchases decide. */
    val outcome: String?,
    val outcomeCode: Outcome?,
    val updatedAt: Instant?,
    /** Purchases decide, and the person can't see revenue. */
    val isHidden: Boolean,
) {
    enum class Kind(val code: String) { TEST("test"), FLAG("flag") }

    enum class Status(val code: String) {
        DRAFT("draft"), LIVE("live"), ENDED("ended"),

        /** Over, and everyone gets the new version until it's built in. */
        KEPT("kept")
    }

    enum class Outcome(val code: String) {
        NEW("new"), ORIGINAL("original"), NONE("none"), TOO_FEW("too_few"), UNTRUSTED("untrusted"), WAITING("waiting"), STOPPED("stopped"), HARM("harm"), PAGE_GONE("page_gone");

        /** Somebody can go on from here: the test said something. */
        val isDecided: Boolean get() = this != WAITING && this != STOPPED && this != PAGE_GONE
    }

    data class Version(val name: String, val sharePercent: Double)

    val isFlag: Boolean get() = kind == Kind.FLAG

    /** How many of a flag's visitors get what it turns on. */
    val onPercent: Double? get() = if (isFlag) versions.firstOrNull { it.name == "on" }?.sharePercent else null

    /** A test that was decided lately, which somebody may not have seen yet. */
    fun isNews(now: Instant = Instant.now()): Boolean =
        !isFlag && status == Status.ENDED && outcomeCode?.isDecided == true && endedAt != null && Duration.between(endedAt, now) < Duration.ofDays(7)

    companion object {
        fun read(c: JsonObject) = WebsiteTest(
            id = c.required("id"), key = c.required("key"), kind = Kind.entries.firstOrNull { it.code == c.text("kind") } ?: throw UnreadableAnswer("A kind this app doesn't know"),
            name = c.text("name") ?: c.required("key"), about = c.text("about"), status = Status.entries.firstOrNull { it.code == c.text("status") }, pages = c.texts("pages"),
            notPages = c.texts("not"), goal = c.text("goal"), weeks = c.count("weeks"), versions = c.list("versions") { Version(it.required("name"), it.number("share_percent") ?: 0.0) },
            startedAt = c.time("started_at"), endsAt = c.time("ends_at"), endedAt = c.time("ended_at"), outcome = c.text("outcome"),
            outcomeCode = Outcome.entries.firstOrNull { it.code == c.text("outcome_code") }, updatedAt = c.time("updated_at"), isHidden = c.flag("hidden"),
        )
    }
}

data class WebsiteTests(
    val items: List<WebsiteTest>,
    /** Whether this key may stop tests and turn flags on and off here. */
    val canChange: Boolean,
) {
    val tests: List<WebsiteTest> get() = items.filter { !it.isFlag }
    val flags: List<WebsiteTest> get() = items.filter { it.isFlag }

    companion object {
        /** Reads the whole answer. */
        fun read(json: JsonElement): WebsiteTests {
            val all = json.asObject()
            return WebsiteTests(all.list("data", WebsiteTest::read), all.flag("can_change"))
        }
    }
}

/** All that the app can change. */
enum class TestAction(val code: String) { STOP("stop"), ON("on"), OFF("off") }

data class TestDetail(
    val test: WebsiteTest,
    val report: TestReport?,
    /** What this key may do with it now, and what to ask before. */
    val questions: Map<TestAction, Question>,
) {
    /** In the server's words, the same as in the dashboard. */
    data class Question(val title: String, val text: String, val button: String)

    companion object {
        /** Reads the whole answer. */
        fun read(json: JsonElement): TestDetail {
            val all = json.asObject()
            val data = all.child("data") ?: throw UnreadableAnswer("No data")
            val ask = data.child("ask")?.takeIf { all.flag("can_change") }
            val questions = TestAction.entries.mapNotNull { action ->
                ask?.child(action.code)?.let { attempt { action to Question(it.required("title"), it.text("text") ?: "", it.required("button")) } }
            }
            return TestDetail(WebsiteTest.read(data.child("test") ?: throw UnreadableAnswer("No test")), data.child("report")?.let(TestReport::read), questions.toMap())
        }
    }
}

data class TestReport(
    val state: State?,
    /** Who won, once it's decided: `new` or `original`, or why nobody did. */
    val verdict: String?,
    /** What came out and what to do, in the server's words. */
    val answer: String?,
    val advice: String?,
    /** Refunds can still change it, until `finalAt`. */
    val isEarly: Boolean,
    val decidesAt: Instant?,
    val finalAt: Instant?,
    /** Visits on a website without cookies, visitors elsewhere. */
    val countsVisits: Boolean,
    /** Of both versions together, while it runs. Who's ahead isn't told: an early lead is mostly chance. */
    val conversions: Long?,
    val versions: List<Version>,
    val difference: Difference?,
    val moneyDifference: Difference?,
    val currency: String?,
    /** What to know about these numbers, in the server's words. */
    val warnings: List<String>,
    /** Something is wrong with how the versions are shown or counted. */
    val hasProblem: Boolean,
    /** Amounts aren't there yet: older payments are still being converted to another currency. */
    val isConverting: Boolean,
    /** A page that OpenRev can't look at itself. */
    val unwatched: String?,
    /** Purchases decide, and the person can't see revenue. */
    val isHidden: Boolean,
) {
    enum class State(val code: String) { RUNNING("running"), WAITING("waiting"), DECIDED("decided"), STOPPED("stopped"), HARM("harm"), GONE("gone") }

    val isOver: Boolean get() = state != State.RUNNING && state != State.WAITING

    data class Version(val name: String, val visitors: Long, val conversions: Long?, val rate: Double?, val money: Double?, val moneyPerVisitor: Double?)

    /** It's likely between `low` and `high`. In `difference` 0.67 is 67% more, in `moneyDifference` it's an amount per visitor. */
    data class Difference(val change: Double?, val low: Double?, val high: Double?) {
        companion object {
            fun read(c: JsonObject) = Difference(c.number("change"), c.number("low"), c.number("high"))
        }
    }

    companion object {
        fun read(c: JsonObject): TestReport {
            val state = State.entries.firstOrNull { it.code == c.text("state") }
            val isOpen = state == State.RUNNING || state == State.WAITING
            return TestReport(
                state = state, verdict = c.text("verdict"), answer = c.text("answer"), advice = c.text("advice"), isEarly = c.flag("early"), decidesAt = c.time("decides_at"), finalAt = c.time("final_at"),
                countsVisits = c.text("counts") == "visits", conversions = c.count("conversions"),
                // Whatever a server sends: a running test shows no winner.
                versions = c.list("versions") { v ->
                    Version(
                        v.required("name"), v.count("visitors") ?: 0, if (isOpen) null else v.count("conversions"), if (isOpen) null else v.number("rate"),
                        if (isOpen) null else v.number("money"), if (isOpen) null else v.number("money_per_visitor"),
                    )
                },
                difference = if (isOpen) null else c.child("difference")?.let(Difference::read), moneyDifference = if (isOpen) null else c.child("money_difference")?.let(Difference::read),
                currency = c.text("currency"), warnings = c.texts("warnings"),
                hasProblem = c.text("problem") != null, isConverting = c.flag("converting"), unwatched = c.text("unwatched"), isHidden = c.flag("hidden"),
            )
        }
    }
}
