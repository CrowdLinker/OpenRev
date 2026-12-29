package com.crowdlinker.openrev.kit

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The app and an OpenRev are updated by different people at different times. */
class OtherVersionTests {
    private val origin = """"source":"Google","referrer_domain":"google.com","channel":"Search","country":"DE","city":"Berlin","device":"mobile","browser":"Safari","os":"iOS""""
    private val payment = """{"id":"p","ts":2000,"type":"renewal","revenue":4900,"revenue_currency":"USD","amount":4500,"currency":"EUR",
        "provider":"stripe","visitor_id":"v",$origin}"""
    private val event = """{"id":"e","session_id":"s","visitor_id":"v","ts":1000,"type":"goal","name":"signup","path":"/","props":{"plan":"pro","seats":3},$origin}"""
    private val visitor = """{"id":"v","name":"Ada","email":"ada@example.com","first_seen":1,"last_seen":2,
        "sessions":2,"revenue":4900,"payments":1,"entry_page":"/","props":{"a":1},$origin}"""
    private val step = """{"type":"goal","value":"signup","label":"Sign up"}"""
    private val movements = """"new":5,"expansion":4,"reactivation":3,"contraction":-2,"churn":-1"""
    private val post = """{"platform":"x","id":"9","url":"https://x.com/a/status/9","author":"a","text":"Hi","created_at":5,"likes":1,"links":["/"],
        "sessions":2,"revenue":3}"""

    /** An answer to every report, with something in each field that the app reads. */
    private val answers = mapOf(
        "websites" to """[{"id":"a","domain":"a.example","name":"A","timezone":"Asia/Tokyo","currency":"JPY","created_at":5}]""",
        "analytics/overview" to """{"visitors":12,"new_visitors":3,"sessions":15,"pageviews":40,"bounce_rate":0.5,"avg_session_duration":60,"revenue":4900,"refunds":100,"payments":2,
            "customers":1,"conversion_rate":0.1,"revenue_per_visitor":400,"currency":"USD","kpi":{"goal":"signup","conversions":3,"conversion_rate":0.25}}""",
        "analytics/timeseries" to """[{"date":"2026-12-22","start":1000,"visitors":5,"sessions":6,"pageviews":7,"revenue":100,"payments":1}]""",
        "analytics/breakdowns/source" to """[{"value":"Google","meta":"google.com","visitors":5,"sessions":6,"revenue":100,"conversion_rate":0.2,"completions":2}]""",
        "analytics/mrr" to """{"summary":{"mrr":100,"arr":1200,"subscribers":4,"arpu":25,"mrr_start":90,"churn_rate":0.1,$movements},
            "timeseries":[{"date":"2026-12-22","start":1000,"mrr":100,"subscribers":4,$movements}]}""",
        "analytics/mrr/breakdown" to """[{"value":"Google","meta":"google.com","mrr":100,"subscribers":4,"new_mrr":5,"churned_mrr":-1}]""",
        "ltv" to """[{"value":"Google","meta":"google.com","customers":4,"revenue":100,"avg_ltv":25,"repeat_rate":0.5}]""",
        "funnels" to """[{"id":"f","name":"Paid","steps":[$step]}]""",
        "funnels/f" to """[{"step":$step,"visitors":5,"revenue":100,"conversion_rate":0.5,"step_conversion_rate":0.6,"dropoff":4}]""",
        "visitors" to "[$visitor]",
        "visitors/v" to """{"visitor":$visitor,"sessions":[{"id":"s","started_at":1000,"duration":5000,"pageviews":3,$origin}],"events":[$event],"payments":[$payment],
            "revenue":4900,"limitedFrom":"2026-10-01"}""",
        "payments" to "[$payment]",
        "analytics/realtime" to """{"visitors":1,"sessions":[{"id":"s","visitor_id":"v","page":"/","started_at":1,"last_seen_at":2,"is_new":1,"latitude":52.5,"longitude":13.4,
            "buyer_score":0.7,$origin}],"recent_events":[$event],"recent_payments":[$payment]}""",
        "notes" to """[{"id":"n","ts":1000,"text":"Launch","url":"https://example.com/post"}]""",
        "goals/signup/properties" to """[{"key":"plan","values":[{"value":"pro","completions":3,"visitors":2}]}]""",
        "analytics/search-keywords" to """[{"query":"revenue","clicks":3,"impressions":30,"ctr":0.1,"position":2.5,"revenue":100,"page":"/"}]""",
        "analytics/crawlers" to """{"summary":{"hits":3,"ai_training":1,"ai_search":2,"ai_visitors":4,"ai_sessions":5,"ai_revenue":6},
            "timeseries":[{"date":"2026-12-22","start":1,"ai_training":1}],
            "crawlers":[{"name":"GPTBot","operator":"OpenAI","category":"ai_training","hits":1,"pages":1,"last_seen":5}],
            "pages":[{"path":"/","hits":3,"crawlers":["GPTBot"]}]}""",
        "analytics/social" to """{"summary":{"mentions":1,"x":{"mentions":1,"visits":2,"credited_visits":1,"revenue":3,"credited_revenue":2}},"posts":[$post],"profiles":[$post]}""",
    )

    private fun answer(request: Request): String {
        val path = request.path.substringAfter("/api/v1/")
        val data = answers[path] ?: answers["analytics/breakdowns/source"].takeIf { path.startsWith("analytics/breakdowns/") } ?: throw IllegalArgumentException(path)
        return """{"status":"success","data":$data,"currency":"USD","range":{"period":"30d","from":1,"to":2,"fromDate":"2026-11-23","toDate":"2026-12-22","interval":"day",
            "timezone":"Asia/Tokyo"},"previous":{"visitors":9,"revenue":80},"previous_range":{"from":0,"to":1}}"""
    }

    /** An OpenRev from the future: the same answers, with fields this app has never heard of in every object. */
    private fun extended(value: JsonElement, isProperties: Boolean = false): JsonElement = when (value) {
        is JsonArray -> JsonArray(value.map { extended(it) })
        // What someone sent along is read whole, whatever is in it.
        is JsonObject -> if (isProperties) value else JsonObject(
            mapOf("match_method" to item("""{"set_by":"hand"}""")) + value.mapValues { extended(it.value, it.key == "props") } +
                mapOf("zz_list" to json("""[{"a":1},{"b":null}]"""), "zz_object" to item("""{"rate":0.5}""")),
        )
        else -> value
    }

    private suspend fun <T> same(endpoint: Endpoint<T>) {
        suspend fun load(transport: Transport) = Client(ServerAddress("https://example.com"), "x", transport = transport).load(endpoint).report
        val known = load { ok(answer(it)) }
        val newer = load { ok(extended(json(answer(it))).toString()) }
        val data: Any? = known.data
        assertEquals(endpoint.path, data, newer.data)
        assertEquals(endpoint.path, listOf(known.currency, known.range, known.previous, known.previousRange),
            listOf(newer.currency, newer.range, newer.previous, newer.previousRange))
        if (data is Rows<*>) assertTrue("${endpoint.path} has nothing to compare", data.isComplete && data.items.isNotEmpty())
        assertTrue(known.range != null && known.previous != null && known.previousRange != null)
    }

    @Test fun readsANewerServer() = test {
        val scope = Scope("a", Period.Last30Days)
        same(Endpoints.websites())
        same(Endpoints.overview(scope))
        same(Endpoints.timeseries(scope))
        for (dimension in ReportDimension.entries) same(Endpoints.breakdown(dimension, scope))
        same(Endpoints.mrr(scope))
        same(Endpoints.mrrBreakdown(scope, AcquisitionGroup.SOURCE))
        same(Endpoints.lifetimeValue(scope, AcquisitionGroup.SOURCE))
        same(Endpoints.funnels("a"))
        same(Endpoints.funnel("f", scope))
        same(Endpoints.visitors(scope))
        same(Endpoints.visitor("v", "a"))
        same(Endpoints.payments(scope))
        same(Endpoints.realtime("a"))
        same(Endpoints.notes(scope))
        same(Endpoints.goalProperties("signup", scope))
        same(Endpoints.searchKeywords(scope))
        same(Endpoints.crawlers(scope))
        same(Endpoints.social(scope))
    }

    /** OpenRev 0.3.0 says what a report covers when it no longer has every visit. */
    @Test fun readsWhatAReportCovers() {
        fun range(more: String) = RangeInfo.read(item("""{"period":"90d","from":1,"to":2,"interval":"day","timezone":"UTC"$more}"""))
        assertNull(range("").limitedFrom)
        assertFalse(range("").isEstimated)
        assertTrue(range(""","estimated":true""").isEstimated)
        assertEquals("2026-10-01", range(""","limitedFrom":"2026-10-01"""").limitedFrom)
    }

    /** Kinds of events and payments that don't exist yet. */
    @Test fun newKinds() {
        assertEquals(VisitorEvent.Kind.OTHER, VisitorEvent.read(item("""{"id":"e","ts":1,"type":"web_vital","path":"/"}""")).kind)
        val dispute = Payment.read(item("""{"id":"d","ts":1,"type":"dispute","revenue":-4900,"match_method":"set_by_hand"}"""))
        assertEquals(Payment.Kind.REFUND, dispute.kind)
        assertEquals(4900.0, dispute.amount, 0.0)
        assertEquals(Payment.Kind.NEW, Payment.read(item("""{"id":"t","ts":1,"type":"top_up","revenue":4900}""")).kind)
    }

    /** OpenRev 0.2.3 answers like this to what it doesn't know: the reports are left out, and the key stays good. */
    @Test fun missingReports() = test {
        val client = Client(ServerAddress("https://example.com"), "x", transport = { request ->
            if (request.path.endsWith("/notes") || request.path.endsWith("/properties")) Response(404, "404 Not Found".encodeToByteArray()) else ok(answer(request))
        })
        val scope = Scope("a", Period.Last30Days)
        expect(LoadProblem.Unreachable) { client.load(Endpoints.notes(scope)) }
        expect(LoadProblem.Unreachable) { client.load(Endpoints.goalProperties("signup", scope)) }
        assertTrue(client.load(Endpoints.overview(scope)).value.visitors > 0)
    }
}
