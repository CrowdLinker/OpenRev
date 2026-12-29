package com.crowdlinker.openrev.kit

import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class Interval(val start: Instant, val end: Instant)

/** What every report endpoint answers: `data`, and what describes it. */
class Report<out T>(
    val data: T,
    val currency: String?,
    val range: RangeInfo?,
    /** The overview's metrics for the period before. */
    val previous: Metrics?,
    /** What `previous` covers, on servers that can compare a period that isn't over with the same part of the last one. */
    val previousRange: Interval?,
) {
    /**
     * The period before, when a change from it means something. Servers without `compare=elapsed` put a morning next to all
     * of yesterday, which looks like a collapse on every normal day.
     */
    fun comparable(now: Instant = Instant.now()): Metrics? {
        val range = range
        if (previousRange != null || range == null || range.to <= now || range.to <= range.from) return previous
        val length = Duration.between(range.from, range.to).toMillis().toDouble()
        val left = Duration.between(now, range.to).toMillis()
        return if (length < 26 * 3_600_000.0 || left / length > 0.15) null else previous
    }

    companion object {
        fun <T> read(json: JsonElement, data: (JsonElement) -> T): Report<T> {
            val all = json.asObject()
            val body = all["data"] ?: throw UnreadableAnswer("No data")
            val bounds = all.child("previous_range")
            val from = bounds?.time("from")
            val to = bounds?.time("to")
            return Report(
                data = data(body),
                // The overview has it among its figures, the other reports next to them.
                currency = all.text("currency") ?: (body as? JsonObject)?.text("currency"),
                range = all.child("range")?.let { attempt { RangeInfo.read(it) } },
                previous = all.child("previous")?.let { attempt { Metrics.read(it) } },
                previousRange = if (from != null && to != null && to >= from) Interval(from, to) else null,
            )
        }
    }
}

/** A list whose unreadable items are skipped. */
data class Rows<T : Any>(
    val items: List<T>,
    /** Nothing was skipped: what isn't in the list isn't on the server. */
    val isComplete: Boolean,
) {
    companion object {
        fun <T : Any> read(json: JsonElement, item: (JsonObject) -> T): Rows<T> {
            val all = json as? JsonArray ?: throw UnreadableAnswer("Not a list")
            val items = all.mapNotNull { element -> (element as? JsonObject)?.let { attempt { item(it) } } }
            return Rows(items, items.size == all.size)
        }
    }
}

enum class Granularity(val code: String) {
    HOUR("hour"), DAY("day"), WEEK("week"), MONTH("month");

    companion object {
        fun of(code: String?): Granularity? = entries.firstOrNull { it.code == code }
    }
}

data class RangeInfo(
    val period: String,
    val from: Instant,
    /** Exclusive. */
    val to: Instant,
    val fromDate: String,
    val toDate: String,
    val interval: Granularity,
    val timeZone: ZoneId,
    /** Visitors are counted from daily totals, so they're about right. Other numbers are exact. */
    val isEstimated: Boolean,
    /** The report only covers visits from this day on ("2026-10-01"), because the server keeps only daily totals of the days before. */
    val limitedFrom: String?,
) {
    companion object {
        fun read(c: JsonObject) = RangeInfo(
            period = c.text("period") ?: "",
            from = c.time("from") ?: LONG_AGO,
            to = c.time("to") ?: Instant.MAX,
            fromDate = c.text("fromDate") ?: "",
            toDate = c.text("toDate") ?: "",
            interval = Granularity.of(c.text("interval")) ?: Granularity.DAY,
            timeZone = zone(c.text("timezone")) ?: UTC,
            isEstimated = c.flag("estimated"),
            limitedFrom = c.text("limitedFrom"),
        )
    }
}

data class Website(
    val id: String,
    val domain: String,
    val name: String,
    val timeZone: ZoneId,
    val currency: String,
    val createdAt: Instant? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("id", id)
        put("domain", domain)
        put("name", name)
        put("timezone", timeZone.id)
        put("currency", currency)
        createdAt?.let { put("created_at", it.toEpochMilli()) }
    }

    companion object {
        fun read(c: JsonObject): Website {
            val domain = c.text("domain") ?: ""
            return Website(
                id = c.required("id"), domain = domain, name = c.text("name") ?: domain, timeZone = zone(c.text("timezone")) ?: UTC,
                currency = c.text("currency") ?: "USD", createdAt = c.time("created_at"),
            )
        }
    }
}

/**
 * The totals of a period. Amounts are in the currency's minor unit (cents), like everywhere in the API.
 *
 * Everything about money is optional: a server leaves it out for people who can't see revenue, and the app shows no trace of
 * it then, instead of zeros.
 */
data class Metrics(
    val visitors: Long,
    val newVisitors: Long = 0,
    val sessions: Long = 0,
    val pageviews: Long = 0,
    val bounceRate: Double = 0.0,
    /** Seconds. */
    val sessionDuration: Double = 0.0,
    val revenue: Double? = null,
    val refunds: Double? = null,
    val newRevenue: Double? = null,
    val renewalRevenue: Double? = null,
    val payments: Long? = null,
    val customers: Long? = null,
    val conversionRate: Double? = null,
    val revenuePerVisitor: Double? = null,
    val kpi: Kpi? = null,
) {
    /** The website's "#1 KPI" goal. */
    data class Kpi(
        val goal: String,
        val conversions: Long,
        /** The share of visitors who did it. */
        val conversionRate: Double,
    )

    /** Revenue without refunds: the average order is what customers paid, not what was left of it. */
    val averageOrder: Double?
        get() = if (revenue == null || refunds == null || payments == null || payments <= 0) null else (revenue + refunds) / payments

    companion object {
        fun read(json: JsonElement): Metrics {
            val c = json.asObject()
            return Metrics(
                visitors = c.count("visitors") ?: throw UnreadableAnswer("No visitors"),
                newVisitors = c.count("new_visitors") ?: 0,
                sessions = c.count("sessions") ?: 0,
                pageviews = c.count("pageviews") ?: 0,
                bounceRate = c.number("bounce_rate") ?: 0.0,
                sessionDuration = c.number("avg_session_duration") ?: 0.0,
                revenue = c.number("revenue"),
                refunds = c.number("refunds"),
                newRevenue = c.number("new_revenue"),
                renewalRevenue = c.number("renewal_revenue"),
                payments = c.count("payments"),
                customers = c.count("customers"),
                conversionRate = c.number("conversion_rate"),
                revenuePerVisitor = c.number("revenue_per_visitor"),
                kpi = c.child("kpi")?.let { kpi ->
                    attempt { Kpi(kpi.required("goal"), kpi.count("conversions") ?: 0, kpi.number("conversion_rate") ?: 0.0) }
                },
            )
        }
    }
}

/** One point of the chart. */
data class Point(
    /** The bucket's label on the website's calendar: `2026-12-22`, or `2026-12-22T15:00`. */
    val label: String,
    val start: Instant,
    val visitors: Long = 0,
    val sessions: Long = 0,
    val pageviews: Long = 0,
    val bounceRate: Double = 0.0,
    val sessionDuration: Double = 0.0,
    val revenue: Double? = null,
    val payments: Long? = null,
    val customers: Long? = null,
    val conversions: Long? = null,
) {
    companion object {
        fun read(c: JsonObject) = Point(
            label = c.text("date") ?: "", start = c.requiredTime("start"), visitors = c.count("visitors") ?: 0, sessions = c.count("sessions") ?: 0,
            pageviews = c.count("pageviews") ?: 0, bounceRate = c.number("bounce_rate") ?: 0.0, sessionDuration = c.number("avg_session_duration") ?: 0.0,
            revenue = c.number("revenue"), payments = c.count("payments"), customers = c.count("customers"), conversions = c.count("conversions"),
        )
    }
}

/** The chart's bucket that a moment is in. */
fun List<Point>.indexOf(date: Instant, until: Instant?): Int? {
    val index = indexOfLast { it.start <= date }
    return index.takeIf { it >= 0 && (until == null || date < until) }
}

/** A row of a breakdown: a channel, a page, a country, a goal… */
data class BreakdownRow(
    val value: String,
    /** The favicon domain of a source, the country of a region or city. */
    val meta: String? = null,
    val visitors: Long = 0,
    val sessions: Long? = null,
    val pageviews: Long? = null,
    val bounceRate: Double? = null,
    val sessionDuration: Double? = null,
    val completions: Long? = null,
    val revenue: Double? = null,
    val payments: Long? = null,
    val customers: Long? = null,
    val conversionRate: Double? = null,
    val revenuePerVisitor: Double? = null,
) {
    val id: String get() = "${meta ?: ""}\u0000$value"
    val isUnattributed: Boolean get() = value == UNATTRIBUTED

    companion object {
        /** Revenue that couldn't be linked to a visit. */
        const val UNATTRIBUTED = "__unattributed__"

        fun read(c: JsonObject) = BreakdownRow(
            value = c.text("value") ?: "", meta = c.text("meta"), visitors = c.count("visitors") ?: 0, sessions = c.count("sessions"),
            pageviews = c.count("pageviews"), bounceRate = c.number("bounce_rate"), sessionDuration = c.number("avg_session_duration"),
            completions = c.count("completions"), revenue = c.number("revenue"), payments = c.count("payments"), customers = c.count("customers"),
            conversionRate = c.number("conversion_rate"), revenuePerVisitor = c.number("revenue_per_visitor"),
        )
    }
}

// Funnels

data class FunnelStep(val kind: Kind, val value: String?, val label: String?) {
    enum class Kind(val code: String) { PAGE("page"), GOAL("goal"), PAYMENT("payment") }

    companion object {
        fun read(c: JsonObject) =
            FunnelStep(Kind.entries.firstOrNull { it.code == c.text("type") } ?: Kind.PAGE, c.text("value"), c.text("label"))
    }
}

data class Funnel(val id: String, val name: String, val steps: List<FunnelStep>) {
    companion object {
        fun read(c: JsonObject) = Funnel(c.required("id"), c.text("name") ?: "", c.list("steps", FunnelStep::read))
    }
}

data class FunnelResult(
    val step: FunnelStep,
    val visitors: Long,
    val revenue: Double?,
    /** From the first step. */
    val conversionRate: Double,
    /** From the step before. */
    val stepConversionRate: Double,
    val dropoff: Long,
) {
    companion object {
        fun read(c: JsonObject) = FunnelResult(
            step = FunnelStep.read(c.child("step") ?: throw UnreadableAnswer("No step")), visitors = c.count("visitors") ?: 0, revenue = c.number("revenue"),
            conversionRate = c.number("conversion_rate") ?: 0.0, stepConversionRate = c.number("step_conversion_rate") ?: 0.0, dropoff = c.count("dropoff") ?: 0,
        )
    }
}

// Recurring revenue

data class MrrReport(val summary: Summary, val timeseries: List<MrrPoint>) {
    data class Summary(
        val mrr: Double,
        val arr: Double,
        val subscribers: Long,
        val revenuePerSubscriber: Double,
        val mrrStart: Double,
        val subscribersStart: Long,
        val netChange: Double,
        /** Null when nobody was subscribed at the start. */
        val churnRate: Double?,
        val revenueChurnRate: Double?,
        val netRevenueRetention: Double?,
        val newSubscribers: Long,
        val churnedSubscribers: Long,
        val assumedInterval: Long,
        val movements: Movements,
    )

    companion object {
        fun read(json: JsonElement): MrrReport {
            val all = json.asObject()
            val c = all.child("summary") ?: throw UnreadableAnswer("No summary")
            return MrrReport(
                Summary(
                    mrr = c.number("mrr") ?: 0.0, arr = c.number("arr") ?: 0.0, subscribers = c.count("subscribers") ?: 0, revenuePerSubscriber = c.number("arpu") ?: 0.0,
                    mrrStart = c.number("mrr_start") ?: 0.0, subscribersStart = c.count("subscribers_start") ?: 0, netChange = c.number("net_change") ?: 0.0,
                    churnRate = c.number("churn_rate"), revenueChurnRate = c.number("revenue_churn_rate"), netRevenueRetention = c.number("net_revenue_retention"),
                    newSubscribers = c.count("new_subscribers") ?: 0, churnedSubscribers = c.count("churned_subscribers") ?: 0,
                    assumedInterval = c.count("assumed_interval") ?: 0, movements = Movements.read(c),
                ),
                all.list("timeseries", MrrPoint::read),
            )
        }
    }
}

/** What changed MRR. Contraction and churn are negative. */
data class Movements(val new: Double, val expansion: Double, val reactivation: Double, val contraction: Double, val churn: Double) {
    companion object {
        fun read(c: JsonObject) = Movements(
            c.number("new") ?: 0.0, c.number("expansion") ?: 0.0, c.number("reactivation") ?: 0.0, c.number("contraction") ?: 0.0, c.number("churn") ?: 0.0,
        )
    }
}

data class MrrPoint(val label: String, val start: Instant, val mrr: Double, val subscribers: Long, val movements: Movements) {
    companion object {
        fun read(c: JsonObject) =
            MrrPoint(c.text("date") ?: "", c.requiredTime("start"), c.number("mrr") ?: 0.0, c.count("subscribers") ?: 0, Movements.read(c))
    }
}

/** MRR by what brought the subscribers in. */
data class MrrGroupRow(val value: String, val meta: String?, val mrr: Double, val subscribers: Long, val newMrr: Double, val churnedMrr: Double) {
    companion object {
        fun read(c: JsonObject) = MrrGroupRow(
            c.text("value") ?: "", c.text("meta"), c.number("mrr") ?: 0.0, c.count("subscribers") ?: 0, c.number("new_mrr") ?: 0.0, c.number("churned_mrr") ?: 0.0,
        )
    }
}

/** Lifetime value of the customers won in a period, by what first brought them. */
data class LifetimeValueRow(val value: String, val meta: String?, val customers: Long, val revenue: Double, val averageValue: Double, val repeatRate: Double) {
    companion object {
        fun read(c: JsonObject) = LifetimeValueRow(
            c.text("value") ?: "", c.text("meta"), c.count("customers") ?: 0, c.number("revenue") ?: 0.0, c.number("avg_ltv") ?: 0.0, c.number("repeat_rate") ?: 0.0,
        )
    }
}

// Notes and goals

/** A note that someone wrote on the chart in the dashboard. */
data class Note(val id: String, val date: Instant, val text: String, val url: String?) {
    companion object {
        fun read(c: JsonObject) = Note(c.required("id"), c.requiredTime("ts"), c.text("text") ?: "", c.link("url"))
    }
}

/** Something sent along with a goal, such as a plan's name, and how often each value was. */
data class GoalProperty(val key: String, val values: List<Entry>) {
    data class Entry(val value: String, val completions: Long, val visitors: Long)

    companion object {
        fun read(c: JsonObject) =
            GoalProperty(c.required("key"), c.list("values") { Entry(it.text("value") ?: "", it.count("completions") ?: 0, it.count("visitors") ?: 0) })
    }
}
