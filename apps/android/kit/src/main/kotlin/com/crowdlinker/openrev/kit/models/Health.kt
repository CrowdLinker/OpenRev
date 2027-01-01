package com.crowdlinker.openrev.kit

import java.time.Instant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Whether the website works: what's wrong with it, whether it's up, and how fast its pages are.

enum class HealthLevel(val code: String) { HIGH("high"), MEDIUM("medium"), LOW("low") }

/** Something that's wrong with the website. The server writes its words, so the app also shows kinds it doesn't know. */
data class HealthProblem(
    val kind: String,
    /** A page, an error or nothing: with the kind and the start, it says which problem this is. */
    val target: String,
    /** Null for a level this app doesn't know. */
    val level: HealthLevel?,
    val title: String,
    val text: String,
    /** What to do about it. */
    val fix: String,
    val startedAt: Instant,
    val endedAt: Instant?,
    val visits: Long,
    /** What's at stake. Null for people who can't see revenue, 0 when it isn't known. */
    val revenue: Double?,
    /** Where people came from who ended up on a broken page. */
    val origins: List<From> = emptyList(),
) {
    /** A page of the website itself, or another address, or only a source's name. None of them: opened directly. */
    data class From(val page: String?, val address: String?, val source: String?, val visits: Long)

    /** The website doesn't answer. */
    val isOutage: Boolean get() = kind == OFFLINE || kind == SITE_DOWN

    /** Revenue is about sales without a source, and not about a page's visitors. */
    val isAboutSales: Boolean get() = kind == "payments_untraced"
    val id: String get() = "$kind $target ${startedAt.toEpochMilli()}"

    companion object {
        /** The website is down, from the look every few minutes. */
        const val OFFLINE = "offline"

        /** The same from the daily look. */
        const val SITE_DOWN = "site_down"

        fun read(c: JsonObject) = HealthProblem(
            kind = c.required("kind"), target = c.text("target") ?: "", level = HealthLevel.entries.firstOrNull { it.code == c.text("level") },
            title = c.required("title"), text = c.text("text") ?: "", fix = c.text("fix") ?: "", startedAt = c.requiredTime("started_at"), endedAt = c.time("ended_at"),
            visits = c.count("visits") ?: 0, revenue = c.number("revenue"),
            origins = c.child("detail")?.list("from") { From(it.text("page"), it.text("address"), it.text("source"), it.count("visits") ?: 0) }.orEmpty(),
        )
    }
}

data class HealthReport(
    /** When the checks last finished. Null before the first time. */
    val checkedAt: Instant?,
    val lastPageview: Instant?,
    /** In the last 7 days. */
    val pageviews: Long,
    /** With fewer visits, there's no telling what's normal. */
    val hasEnoughVisits: Boolean,
    val siteCheck: SiteCheck?,
    val uptime: Uptime?,
    /** Null where the server doesn't tell of errors on the pages. */
    val pageErrors: PageErrors?,
    /** Worst first. */
    val problems: List<HealthProblem>,
    /** Somebody said these don't matter. */
    val ignored: List<HealthProblem>,
    /** In the last 30 days. */
    val ended: List<HealthProblem>,
) {
    /** What needs somebody now: the website is down first. */
    val urgent: List<HealthProblem> get() = problems.filter { it.isOutage || it.level == HealthLevel.HIGH }.sortedBy { !it.isOutage }

    /** The daily look at the website itself. */
    data class SiteCheck(val isOn: Boolean, val checkedAt: Instant?, val outcome: Outcome?, val pages: Long) {
        enum class Outcome(val code: String) {
            OK("ok"), NO_VISITS("no_visits"), SLOW("slow"), NOT_ALLOWED("not_allowed"), REFUSED("refused"), NO_ANSWER("no_answer")
        }
    }

    data class PageErrors(
        val isOn: Boolean,
        /** Whether any came in in the last 7 days. */
        val areComing: Boolean,
        /** Errors over the day's limit, in the last 7 days. */
        val leftOut: Long,
    )

    companion object {
        fun read(json: JsonElement): HealthReport {
            val c = json.asObject()
            if (c["problems"] !is JsonArray) throw UnreadableAnswer("No problems")
            return HealthReport(
                checkedAt = c.time("checked_at"), lastPageview = c.time("last_pageview"), pageviews = c.count("pageviews") ?: 0, hasEnoughVisits = c.flag("enough"),
                siteCheck = c.child("site_check")?.let { s ->
                    SiteCheck(s.flag("on"), s.time("checked_at"), SiteCheck.Outcome.entries.firstOrNull { it.code == s.text("outcome") }, s.count("pages") ?: 0)
                },
                uptime = c.child("uptime")?.let(Uptime::read),
                pageErrors = c.child("page_errors")?.let { e -> PageErrors(e.flag("on"), e.flag("collected"), e.list("left_out") { it.count("errors") ?: 0 }.sum()) },
                problems = c.list("problems", HealthProblem::read), ignored = c.list("ignored", HealthProblem::read), ended = c.list("ended", HealthProblem::read),
            )
        }
    }
}

/** Whether the website is up, from a look every few minutes. Only what was seen counts. */
data class Uptime(
    val isOn: Boolean,
    /** The page it opens. */
    val path: String?,
    /** Null when it's off. */
    val state: State?,
    val why: Why?,
    val checkedAt: Instant?,
    val everyMinutes: Long,
    /** This server only looks when somebody uses it, or once a day. */
    val isRarelyMeasured: Boolean,
    val periods: List<Measured>,
    /** Newest first. */
    val outages: List<Outage>,
) {
    enum class State(val code: String) { WAITING("waiting"), UNKNOWN("unknown"), DOWN("down"), UP("up") }

    /** Why it can't tell. */
    enum class Why(val code: String) {
        REFUSED("refused"), VISITORS("visitors"), NOT_ALLOWED("not_allowed"), NO_VISITS("no_visits"), NEVER("never"), SERVER("server"), LATE("late")
    }

    data class Measured(
        val days: Long,
        /** 1 only when no outage was seen. Null when nothing was measured. */
        val up: Double?,
        /** How much of the period was measured. */
        val measured: Double,
    )

    data class Outage(
        val startedAt: Instant,
        /** Null while it lasts. */
        val endedAt: Instant?,
        /** `unreachable`, `certificate`, `circles`, or the status the website answered with. */
        val reason: String,
        /** False when nobody saw it end, so it may have been longer. */
        val isSure: Boolean,
    ) {
        /** The status of an error the website answered with. */
        val status: Int? get() = reason.toIntOrNull()
    }

    companion object {
        fun read(c: JsonObject) = Uptime(
            isOn = c.flag("on"), path = c.text("path"), state = State.entries.firstOrNull { it.code == c.text("state") }, why = Why.entries.firstOrNull { it.code == c.text("why") },
            checkedAt = c.time("checked_at"), everyMinutes = c.count("every_minutes") ?: 10, isRarelyMeasured = c.flag("jobs_wait"),
            periods = c.list("periods") { Measured(it.count("days") ?: throw UnreadableAnswer("No days"), it.number("up"), it.number("measured") ?: 0.0) },
            outages = c.list("outages") { Outage(it.requiredTime("started_at"), it.time("ended_at"), it.text("reason") ?: "", it.flag("sure")) },
        )
    }
}

// Speed

/**
 * @param good Google's limits: good up to this one,
 * @param poor and poor above this one.
 */
enum class SpeedMetric(val code: String, val good: Double, val poor: Double) {
    /** When the largest thing on the page is there. */
    LCP("lcp", 2500.0, 4000.0),

    /** How soon the page answers a tap. */
    INP("inp", 200.0, 500.0),

    /** How much the page moves while it loads: a plain number. The others are in milliseconds. */
    CLS("cls", 0.1, 0.25),
    FCP("fcp", 1800.0, 3000.0), TTFB("ttfb", 800.0, 1800.0);

    /** The three that Google judges a page by. */
    val isVital: Boolean get() = this == LCP || this == INP || this == CLS
}

enum class SpeedRating(val code: String) {
    GOOD("good"), NEEDS_WORK("needs_work"), POOR("poor");

    companion object {
        fun of(code: String?): SpeedRating? = entries.firstOrNull { it.code == code }
    }
}

enum class DeviceKind(val code: String) { DESKTOP("desktop"), MOBILE("mobile"), TABLET("tablet") }

data class SpeedStats(
    /** Three out of four loads were this fast or faster. */
    val p75: Double,
    val rating: SpeedRating,
    /** Measured loads. */
    val samples: Long,
    /** Too few to rely on. */
    val isFew: Boolean,
    /** Shares of the loads. */
    val good: Double,
    val needsWork: Double,
    val poor: Double,
) {
    companion object {
        fun read(c: JsonObject) = SpeedStats(
            c.number("p75") ?: throw UnreadableAnswer("No p75"), SpeedRating.of(c.text("rating")) ?: throw UnreadableAnswer("No rating"), c.count("samples") ?: 0, c.flag("few"),
            c.number("good") ?: 0.0, c.number("needs_work") ?: 0.0, c.number("poor") ?: 0.0,
        )

        /** What was measured of each metric. */
        fun all(c: JsonObject): Map<SpeedMetric, SpeedStats> =
            SpeedMetric.entries.mapNotNull { metric -> c.child(metric.code)?.let { attempt { metric to read(it) } } }.toMap()
    }
}

/** Whether fast visits buy more often than slow ones. */
data class FastSlow(val fast: Visits, val slow: Visits, val verdict: Verdict) {
    enum class Verdict(val code: String) { FAST("fast"), SLOW("slow"), NONE("none"), TOO_LITTLE("too_little") }

    data class Visits(val visits: Long, val conversions: Long, val conversionRate: Double, val revenue: Double?) {
        companion object {
            fun read(c: JsonObject) = Visits(c.count("visits") ?: 0, c.count("conversions") ?: 0, c.number("conversion_rate") ?: 0.0, c.number("revenue"))
        }
    }

    companion object {
        fun read(c: JsonObject): FastSlow = FastSlow(
            Visits.read(c.child("fast") ?: throw UnreadableAnswer("No fast visits")), Visits.read(c.child("slow") ?: throw UnreadableAnswer("No slow visits")),
            Verdict.entries.firstOrNull { it.code == c.text("verdict") } ?: Verdict.TOO_LITTLE,
        )
    }
}

data class SpeedReport(
    /** Whether the website measures speed now. */
    val isOn: Boolean,
    /** The share of visits it measures. */
    val sampleRate: Double,
    /** The steps of `timeseries`. */
    val interval: Granularity,
    val summary: Map<SpeedMetric, SpeedStats>,
    val timeseries: List<Point>,
    /** The pages where a fix helps most. */
    val fixFirst: List<Fix>,
    val convertedBy: ConvertedBy?,
    val goal: String?,
    val visits: FastSlow?,
    /** The day from which visits count, when only daily totals are left of those before. */
    val visitsFrom: String?,
    val pages: List<Page>,
    val devices: List<Row>,
    val countries: List<Row>,
    val browsers: List<Row>,
) {
    enum class ConvertedBy(val code: String) { PURCHASE("purchase"), GOAL("goal") }

    data class Point(val label: String, val start: Instant, val metrics: Map<SpeedMetric, SpeedStats>)

    data class Fix(val page: String, val metric: SpeedMetric, val p75: Double, val rating: SpeedRating, val share: Double, val visitors: Long, val revenue: Double?)

    data class Page(val page: String, val visitors: Long, val revenue: Double?, val visits: FastSlow?, val metrics: Map<SpeedMetric, SpeedStats>)

    data class Row(val value: String, val metrics: Map<SpeedMetric, SpeedStats>)

    val isEmpty: Boolean get() = summary.isEmpty()

    companion object {
        private fun row(c: JsonObject) = Row(c.text("value") ?: "", SpeedStats.all(c))

        fun read(json: JsonElement): SpeedReport {
            val c = json.asObject()
            return SpeedReport(
                isOn = c.flag("enabled"), sampleRate = c.number("sample_rate") ?: 1.0, interval = Granularity.entries.firstOrNull { it.code == c.text("interval") } ?: Granularity.DAY,
                summary = SpeedStats.all(c.child("summary") ?: throw UnreadableAnswer("No summary")),
                timeseries = c.list("timeseries") { Point(it.text("date") ?: "", it.requiredTime("start"), SpeedStats.all(it)) },
                fixFirst = c.list("fix_first") { f ->
                    Fix(
                        f.required("page"), SpeedMetric.entries.firstOrNull { it.code == f.text("metric") } ?: throw UnreadableAnswer("No metric"), f.number("p75") ?: 0.0,
                        SpeedRating.of(f.text("rating")) ?: throw UnreadableAnswer("No rating"), f.number("share") ?: 0.0, f.count("visitors") ?: 0, f.number("revenue"),
                    )
                },
                convertedBy = ConvertedBy.entries.firstOrNull { it.code == c.text("converted_by") }, goal = c.text("goal"),
                visits = c.child("visits")?.let { attempt { FastSlow.read(it) } }, visitsFrom = c.text("visits_from"),
                pages = c.list("pages") { p ->
                    Page(p.text("page") ?: "", p.count("visitors") ?: 0, p.number("revenue"), p.child("visits")?.let { attempt { FastSlow.read(it) } }, SpeedStats.all(p))
                },
                devices = c.list("devices", ::row), countries = c.list("countries", ::row), browsers = c.list("browsers", ::row),
            )
        }
    }
}

/** A list of numbers. What isn't one counts as 0, so the others keep their places. */
internal fun JsonObject.numbers(key: String): List<Double> =
    (this[key] as? JsonArray).orEmpty().map { (it as? JsonPrimitive)?.content?.toDoubleOrNull()?.takeIf { number -> number.isFinite() } ?: 0.0 }
