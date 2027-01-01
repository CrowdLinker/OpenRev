package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Request
import com.crowdlinker.openrev.kit.Response
import com.crowdlinker.openrev.kit.ServerAddress
import com.crowdlinker.openrev.kit.ServerVersion
import com.crowdlinker.openrev.kit.Transport
import com.crowdlinker.openrev.kit.Website
import com.crowdlinker.openrev.kit.unescaped
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * An OpenRev that lives in the app: for people who want to look around before they have a server, and for app review. It answers
 * the same requests as a real one, from made-up visits, without any network.
 *
 * @param clock what time it is in the demo.
 * @param writtenAt the day the visits lead up to, when it isn't the current one.
 */
class DemoTransport(private val clock: () -> Instant = Instant::now, private val writtenAt: Instant? = null) : Transport {
    private class Answer(val status: Int, val body: Json)

    private val worlds = HashMap<String, DemoWorld>()
    private val lock = Mutex()

    /** Making a world takes a moment, so requests that come at the same time wait for the same one. */
    private suspend fun world(catalog: DemoCatalog, now: Instant): DemoWorld = lock.withLock {
        worlds[catalog.id]?.takeIf { writtenAt != null || it.horizon > now.toEpochMilli() } ?: DemoWorld(catalog, writtenAt ?: now).also { worlds[catalog.id] = it }
    }

    override suspend fun send(request: Request): Response = withContext(Dispatchers.Default) {
        val query = HashMap<String, String>()
        for (item in request.url.substringAfter('?', "").split('&')) {
            if ('=' in item) query.putIfAbsent(unescaped(item.substringBefore('=')), unescaped(item.substringAfter('=')))
        }
        val path = request.url.substringBefore('?').substringAfter("://").split('/').drop(1).filter { it.isNotEmpty() }
        val answer = answer(path, query)
        ensureActive()
        Response(answer.status, StringBuilder().json(answer.body).toString().encodeToByteArray(), mapOf("Content-Type" to "application/json"))
    }

    private suspend fun answer(address: List<String>, query: Map<String, String>): Answer {
        if (address == listOf("api", "health")) return Answer(200, mapOf("ok" to true, "version" to "${ServerVersion.oldestSupported}", "platform" to "demo"))
        if (address.take(2) != listOf("api", "v1")) return Answer(404, mapOf("error" to "Not found"))
        fun problem(message: String) = Answer(404, mapOf("status" to "error", "error" to mapOf("code" to 404, "message" to message)))
        val path = address.drop(2)

        if (path == listOf("websites")) return Answer(200, mapOf("status" to "success", "data" to websites.map { it.toJson() }))
        val catalog = DemoCatalog.all.firstOrNull { it.id == query["websiteId"] } ?: return problem("Website not found")
        val date = clock()
        val now = date.toEpochMilli()
        val reports = DemoReports(world(catalog, date), now, query)
        val range = reports.range
        fun ok(data: Any, extra: Json = emptyMap()) = Answer(
            200,
            mapOf(
                "status" to "success", "data" to data, "currency" to catalog.currency,
                "range" to mapOf(
                    "period" to range.period, "from" to range.from, "to" to range.to, "fromDate" to "${range.day(range.from)}", "toDate" to "${range.day(range.to - 1)}",
                    "interval" to range.interval.code, "timezone" to catalog.timeZone.id,
                ),
            ) + extra,
        )
        val limit = (query["limit"]?.toIntOrNull() ?: 50).coerceIn(1, 1000)
        val offset = maxOf(0, query["offset"]?.toIntOrNull() ?: 0)
        val group = ReportDimension.of(query["group"]) ?: ReportDimension.CHANNEL
        val sort = query["sort"]

        // The last part of a path that names one thing.
        val name = path.getOrNull(1).orEmpty()
        return when (path.size) {
            1 -> when (path[0]) {
                "notes" -> ok(reports.notes())
                "ltv" -> ok(reports.lifetimeValue(group))
                "payments" -> ok(reports.payments(minOf(limit, 200), offset))
                "visitors" -> ok(reports.visitors(query["search"].orEmpty(), query["customers"] == "1", query["goal"], minOf(limit, 200), offset))
                "funnels" -> ok(catalog.funnels.map { mapOf("id" to it.id, "name" to it.name, "steps" to it.steps.map(DemoReports::json)) })
                else -> problem("Not found")
            }
            2 -> when (path[0]) {
                "analytics" -> when (name) {
                    "overview" -> {
                        val before = range.from - range.length
                        val to = if (query["compare"] == "elapsed") before + minOf(range.to, maxOf(now, range.from)) - range.from else range.from
                        val compared = if (query["compare"] == "elapsed") mapOf("previous_range" to mapOf("from" to before, "to" to to)) else emptyMap()
                        ok(reports.overview(range.from, range.to), mapOf("previous" to reports.overview(before, to)) + compared)
                    }
                    "timeseries" -> ok(reports.timeseries())
                    "realtime" -> ok(reports.realtime())
                    "mrr" -> ok(reports.mrr())
                    "search-keywords" -> ok(reports.searchKeywords(sort ?: "clicks", limit))
                    "crawlers" -> ok(reports.crawlers(query["category"], query["page_sort"], minOf(limit, 500)))
                    "social" -> ok(reports.social(query["platform"], if (query["limit"] == null) 100 else minOf(500, limit)))
                    else -> problem("Not found")
                }
                "visitors" -> reports.profile(name)?.let { ok(it) } ?: problem("Visitor not found")
                "funnels" -> catalog.funnels.firstOrNull { it.id == name }?.let { ok(reports.funnel(it)) } ?: problem("Funnel not found")
                else -> problem("Not found")
            }
            3 -> when {
                path[0] == "analytics" && name == "mrr" -> ok(reports.mrrBreakdown(group))
                path[0] == "analytics" && name == "breakdowns" ->
                    ReportDimension.of(path[2])?.let { ok(reports.breakdown(it, sort ?: "visitors", limit)) } ?: problem("Unknown breakdown")
                path[0] == "goals" && path[2] == "properties" -> ok(reports.goalProperties(unescaped(name)))
                else -> problem("Not found")
            }
            else -> problem("Not found")
        }
    }

    companion object {
        val shared = DemoTransport()
        val address = ServerAddress("https://demo.example")
        val TOKEN = "ort_" + "0".repeat(48)
        val websites: List<Website> by lazy { DemoCatalog.all.map { Website(it.id, it.domain, it.name, it.timeZone, it.currency) } }
    }
}
