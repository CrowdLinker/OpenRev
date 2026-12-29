package com.crowdlinker.openrev.kit

import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A website's day in a few figures: what widgets show and shortcuts say. */
data class Glance(
    val date: Instant,
    /** The amounts' currency. It can change on the server. */
    val currency: String? = null,
    val visitors: Long,
    val visitorsBefore: Long? = null,
    /** Null for people who can't see revenue, like everything about money. */
    val revenue: Double? = null,
    val revenueBefore: Double? = null,
    val conversionRate: Double? = null,
    val revenuePerVisitor: Double? = null,
    val online: Long? = null,
    val visitorsToday: List<Sample> = emptyList(),
    val visitorsYesterday: List<Sample> = emptyList(),
    val revenueToday: List<Sample> = emptyList(),
    val revenueYesterday: List<Sample> = emptyList(),
    val sources: List<Source> = emptyList(),
) {
    /** What a day had added up to by an hour. */
    data class Sample(val hour: Double, val value: Double)

    /** The name is empty for people who came directly. */
    data class Source(val name: String, val visitors: Long)

    /** Yesterday's figures must not be shown as today's. */
    fun isToday(now: Instant, zone: ZoneId): Boolean = date.day(zone) == now.day(zone)

    fun toJson(): JsonObject = buildJsonObject {
        fun samples(list: List<Sample>): JsonArray = buildJsonArray {
            for (sample in list) add(buildJsonObject {
                put("hour", sample.hour)
                put("value", sample.value)
            })
        }
        put("date", date.toEpochMilli())
        put("currency", currency)
        put("visitors", visitors)
        put("visitorsBefore", visitorsBefore)
        put("revenue", revenue)
        put("revenueBefore", revenueBefore)
        put("conversionRate", conversionRate)
        put("revenuePerVisitor", revenuePerVisitor)
        put("online", online)
        put("visitorsToday", samples(visitorsToday))
        put("visitorsYesterday", samples(visitorsYesterday))
        put("revenueToday", samples(revenueToday))
        put("revenueYesterday", samples(revenueYesterday))
        put("sources", buildJsonArray {
            for (source in sources) add(buildJsonObject {
                put("name", source.name)
                put("visitors", source.visitors)
            })
        })
    }

    /** The same reads as the app's first screen, so its answers can be used. */
    private class Reads(websiteId: String?) {
        private val scope = Scope(websiteId, Period.Today)
        val overview = Endpoints.overview(scope)
        val today = Endpoints.timeseries(scope, Granularity.HOUR)
        val yesterday = Endpoints.timeseries(Scope(websiteId, Period.Yesterday), Granularity.HOUR)
        val sources = Endpoints.breakdown(ReportDimension.SOURCE, scope, limit = 6)
    }

    companion object {
        fun read(c: JsonObject): Glance {
            fun samples(key: String) = c.list(key) { Sample(it.number("hour") ?: 0.0, it.number("value") ?: 0.0) }
            return Glance(
                c.requiredTime("date"), c.text("currency"), c.count("visitors") ?: throw UnreadableAnswer("No visitors"), c.count("visitorsBefore"), c.number("revenue"),
                c.number("revenueBefore"), c.number("conversionRate"), c.number("revenuePerVisitor"), c.count("online"), samples("visitorsToday"), samples("visitorsYesterday"),
                samples("revenueToday"), samples("revenueYesterday"), c.list("sources") { Source(it.text("name") ?: "", it.count("visitors") ?: 0) },
            )
        }

        /** How many hours a chart of these days needs: 25 when the clocks go back. */
        fun hours(vararg days: List<Sample>): Double = maxOf(24.0, days.asList().flatten().maxOfOrNull { it.hour } ?: 24.0)

        /** Adds up hourly points. The last one ends now, not at the full hour. */
        fun samples(points: List<Point>, until: Instant, value: (Point) -> Double?): List<Sample> {
            val start = points.firstOrNull()?.start ?: return emptyList()
            var sum = 0.0
            val samples = mutableListOf(Sample(0.0, 0.0))
            points.forEachIndexed { index, point ->
                if (point.start > until) return@forEachIndexed
                sum += value(point) ?: 0.0
                val end = if (index + 1 < points.size) points[index + 1].start else point.start.plusSeconds(3600)
                samples.add(Sample(Duration.between(start, minOf(end, until)).toMillis() / 3_600_000.0, sum))
            }
            return samples
        }

        /**
         * Reads today's figures. Only the totals must come: a widget without its chart still says how the day goes.
         *
         * The totals matter most. Everything else gets `patience` milliseconds, so that one slow report doesn't leave nothing to show.
         */
        suspend fun load(client: Client, websiteId: String?, now: Instant = Instant.now(), patience: Long = 8000): Glance = coroutineScope {
            val reads = Reads(websiteId)
            suspend fun <T> soon(endpoint: Endpoint<T>): Loaded<T>? = withTimeoutOrNull(patience) {
                try {
                    client.load(endpoint)
                } catch (_: LoadProblem) {
                    null
                }
            }
            val today = async { soon(reads.today) }
            val yesterday = async { soon(reads.yesterday) }
            val live = async { soon(Endpoints.realtime(websiteId)) }
            val sources = async { soon(reads.sources) }
            of(client.load(reads.overview), today.await(), yesterday.await(), sources.await(), live.await()?.value?.visitors, now)
        }

        /** What the app has shown already, without asking the server. */
        suspend fun saved(client: Client, websiteId: String?): Glance? {
            val reads = Reads(websiteId)
            val overview = client.saved(reads.overview) ?: return null
            return of(overview, client.saved(reads.today), client.saved(reads.yesterday), client.saved(reads.sources), null, overview.date)
        }

        private fun of(
            overview: Loaded<Metrics>, today: Loaded<Rows<Point>>?, yesterday: Loaded<Rows<Point>>?, sources: Loaded<Rows<BreakdownRow>>?, online: Long?, now: Instant,
        ): Glance {
            val totals = overview.value
            val seesRevenue = totals.revenue != null
            val before = overview.report.comparable(now)
            val points = today?.value?.items.orEmpty()
            val pointsBefore = yesterday?.value?.items.orEmpty()
            return Glance(
                date = now, currency = overview.report.currency, visitors = totals.visitors, visitorsBefore = before?.visitors, revenue = totals.revenue,
                revenueBefore = if (seesRevenue) before?.revenue else null, conversionRate = totals.conversionRate, revenuePerVisitor = totals.revenuePerVisitor, online = online,
                visitorsToday = samples(points, now) { it.visitors.toDouble() }, visitorsYesterday = samples(pointsBefore, Instant.MAX) { it.visitors.toDouble() },
                revenueToday = if (seesRevenue) samples(points, now) { it.revenue } else emptyList(),
                revenueYesterday = if (seesRevenue) samples(pointsBefore, Instant.MAX) { it.revenue } else emptyList(),
                sources = sources?.value?.items.orEmpty().filter { !it.isUnattributed }.take(3).map { Source(it.value, it.visitors) },
            )
        }
    }
}
