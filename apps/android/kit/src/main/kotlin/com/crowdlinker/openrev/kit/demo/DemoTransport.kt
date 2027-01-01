package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.InstallGroup
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Request
import com.crowdlinker.openrev.kit.Response
import com.crowdlinker.openrev.kit.ServerAddress
import com.crowdlinker.openrev.kit.ServerVersion
import com.crowdlinker.openrev.kit.Transport
import com.crowdlinker.openrev.kit.Website
import com.crowdlinker.openrev.kit.flag
import com.crowdlinker.openrev.kit.parse
import com.crowdlinker.openrev.kit.text
import com.crowdlinker.openrev.kit.unescaped
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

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

    /** Tests that were stopped and flags that were turned on or off, by website. Until the app is closed. */
    private val changes = ConcurrentHashMap<String, DemoChanges>()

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
        if (path.take(2) == listOf("api", "v1") && path.getOrNull(2) in setOf("recordings", "heatmaps") && request.method == "GET") {
            val catalog = DemoCatalog.all.firstOrNull { it.id == query["websiteId"] }
            if (catalog != null) {
                val date = clock()
                val world = world(catalog, date)
                return@withContext DemoRecordings(catalog.id, date.toEpochMilli()) { world.visitorLike(it, date.toEpochMilli()) }.answer(path.drop(2), query)
            }
        }
        val answer = answer(path, query, request)
        ensureActive()
        Response(answer.status, StringBuilder().json(answer.body).toString().encodeToByteArray(), mapOf("Content-Type" to "application/json"))
    }

    private suspend fun answer(address: List<String>, query: Map<String, String>, request: Request): Answer {
        if (address == listOf("api", "health")) return Answer(200, mapOf("ok" to true, "version" to "${ServerVersion.oldestSupported}", "platform" to "demo"))
        if (address.take(2) != listOf("api", "v1")) return Answer(404, mapOf("error" to "Not found"))
        fun problem(message: String, status: Int = 404) = Answer(status, mapOf("status" to "error", "error" to mapOf("code" to status, "message" to message)))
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

        /** For reports whose totals are next to the rows. */
        fun whole(report: Json) = ok(report["data"] ?: emptyList<Json>(), report)
        val costs = CostGroup.entries.firstOrNull { it.code == query["group"] } ?: CostGroup.CHANNEL

        // The last part of a path that names one thing.
        val name = path.getOrNull(1).orEmpty()
        if (path.firstOrNull() == "tests") {
            val changes = changes.getOrPut(catalog.id) { DemoChanges() }
            return synchronized(changes) { tests(DemoTests(catalog, now, changes), changes, now, path.drop(1), request, ::problem) { ok(it, mapOf("can_change" to true)) } }
        }
        // Everything else can only be read.
        if (request.method != "GET") return problem("Not found")
        return when (path.size) {
            1 -> when (path[0]) {
                "notes" -> ok(reports.notes())
                "ltv" -> ok(reports.lifetimeValue(group))
                "payments" -> ok(reports.payments(minOf(limit, 200), offset))
                "visitors" -> ok(reports.visitors(query["search"].orEmpty(), query["customers"] == "1", query["goal"], minOf(limit, 200), offset))
                "forms" -> ok(reports.formList())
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
                    "crawlers" -> ok(reports.crawlers(query["category"], query["page_sort"], query["unvisited"] == "1", minOf(limit, 500)))
                    "health" -> ok(reports.health())
                    "speed" -> ok(reports.speed(query["device"]))
                    "timing" -> ok(reports.timing())
                    "profit" -> whole(reports.profit(costs, limit))
                    "retention" -> whole(reports.retention(costs, limit))
                    "traced" -> ok(reports.traced())
                    "failed-payments" -> whole(reports.failedPayments(costs, limit))
                    "installs" -> ok(reports.installs(InstallGroup.entries.firstOrNull { it.code == query["group"] } ?: InstallGroup.CAMPAIGN))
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
                path[0] == "notes" && path[2] == "effect" -> reports.noteEffect(name)?.let { ok(it) } ?: problem("Note not found")
                path[0] == "forms" && path[2] == "results" -> reports.formResults(name, listOf("period", "from", "to").none { it in query })?.let { ok(it) } ?: problem("Form not found")
                path[0] == "forms" && path[2] == "answers" ->
                    reports.formAnswers(name, query["written"] == "1", query["before"], minOf(limit, 50))?.let { (rows, next) -> ok(rows, mapOf("next" to next)) } ?: problem("Form not found")
                path[0] == "goals" && path[2] == "properties" -> ok(reports.goalProperties(unescaped(name)))
                else -> problem("Not found")
            }
            else -> problem("Not found")
        }
    }

    private fun tests(tests: DemoTests, changes: DemoChanges, now: Long, path: List<String>, request: Request, problem: (String, Int) -> Answer, ok: (Any) -> Answer): Answer {
        val key = path.firstOrNull() ?: return ok(tests.list())
        val test = tests.find(unescaped(key)) ?: return problem("Test not found", 404)
        if (path.size == 1 && request.method == "GET") return ok(tests.detail(test))
        if (path.drop(1) == listOf("stop") && request.method == "POST") {
            if (test.isFlag || test.status == "draft") return problem("Only a test that runs can be stopped", 409)
            if (tests.status(test) == "live") changes.stopped[test.key] = now
        } else if (path.size == 1 && request.method == "PATCH") {
            if (!test.isFlag) return problem("Only a flag can be turned on and off", 409)
            val wanted = (request.body?.let(::parse) as? JsonObject)?.get("on")?.toString()?.toBooleanStrictOrNull() ?: return problem("Nothing to change", 400)
            changes.flags[test.key] = wanted
            changes.changed[test.key] = now
        } else {
            return problem("Not found", 404)
        }
        return ok(tests.json(test))
    }

    companion object {
        val shared = DemoTransport()
        val address = ServerAddress("https://demo.example")
        val TOKEN = "ort_" + "0".repeat(48)
        val websites: List<Website> by lazy { DemoCatalog.all.map { Website(it.id, it.domain, it.name, it.timeZone, it.currency) } }
    }
}

/** Somebody in this demo who could have been recorded: the last one with such a visit, and with such a sale. The same one for an hour. */
private fun DemoWorld.visitorLike(recording: JsonObject, now: Long): String? {
    val until = now - now % 3_600_000 - 3 * 3_600_000
    val isPaid = recording.flag("paid")
    val sold = if (isPaid) sales.filter { it.time < until && it.kind == DemoWorld.Sale.Kind.NEW && it.amount == 4900.0 }.mapNotNull { it.visitor }.toSet() else emptySet()
    val buyers = sales.mapNotNull { it.visitor }.toSet()
    fun last(isLike: (DemoWorld.Visit) -> Boolean): Int? = visits.lastOrNull { it.start < until && it.start > until - 30 * DemoWorld.DAY && (if (isPaid) it.visitor in sold else it.visitor !in buyers) && isLike(it) }?.visitor
    fun isSource(visit: DemoWorld.Visit) = catalog.sources[visit.source].run { name == recording.text("source") && channel == recording.text("channel") }
    fun isDevice(visit: DemoWorld.Visit) = catalog.machines[visit.machine].run { device == recording.text("device") && os == recording.text("os") }
    fun isPlace(visit: DemoWorld.Visit) = catalog.places[visit.place].city == recording.text("city")
    val visitor = last { isSource(it) && isDevice(it) && isPlace(it) } ?: last { isSource(it) && isDevice(it) } ?: last(::isSource) ?: return null
    return DemoWorld.id("visitor", catalog.id, visitor)
}
