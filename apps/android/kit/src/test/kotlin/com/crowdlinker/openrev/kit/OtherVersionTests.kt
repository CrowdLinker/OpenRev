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

    private val problem = """{"kind":"not_found","target":"/old","level":"high","visits":212,"revenue":4800,"title":"/old doesn't exist","text":"Visits ended there","fix":"Put it back",
        "started_at":1,"ended_at":2,"ignored":false}"""
    private val speed = """{"p75":1734,"rating":"good","samples":1120,"few":true,"good":0.7,"needs_work":0.2,"poor":0.1}"""
    private val visits = """{"visits":9,"conversions":2,"conversion_rate":0.2,"revenue":100}"""
    private val fastSlow = """{"fast":$visits,"slow":$visits,"verdict":"fast"}"""
    private val share = """"revenue":100,"payments":5,"traced_revenue":90,"rate":0.9"""
    private val group = """{"visitors":9,"revenue":100,"payments":2,"customers":2,"conversion_rate":0.2,"revenue_per_visitor":11}"""
    private val week = """{"monday":[1,2.5,3],"sunday":[4]}"""
    private val change = """{"before":10,"after":12,"change":0.2,"range":[0.1,0.3],"usual":0.05,"verdict":"more","already":true}"""
    private val buyers = """"people":9,"customers":7,"revenue":100,"bought_after":1"""
    private val test = """{"id":"t","key":"headline","kind":"test","name":"Headline","about":"Says more","status":"ended","pages":["/"],"not":["/x"],"goal":"signup","weeks":2,
        "versions":[{"name":"original","share_percent":50}],"started_at":1,"ends_at":2,"ended_at":3,"kept_at":null,"outcome":"The new version won","outcome_code":"new","updated_at":4}"""
    private val payback = """"cost_per_customer":25,"paid_back":1.5,"payback_days":12"""
    private val profit = """"revenue":100,"new_revenue":60,"renewal_revenue":50,"refunds":10,"cost":40,"profit":60,"roas":2.5,"new_roas":1.5,"new_customers":3,"new_customers_revenue":90,$payback"""
    private val retention = """"customers":9,"subscribers":8,"months":[{"month":1,"asked":7,"still_paying":6,"share":0.85,"not_asked_yet":1,"canceled":1,"too_early":2}],"cost":40,$payback"""
    private val failed = """"bill_people":6,"bill_paid_later":3,"open_people":3,"open_amount":14700,"first_people":2,"first_paid_later":1,"sales":100,"refunds":10,"refunded_share":0.1"""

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
            "pages":[{"path":"/","hits":3,"crawlers":["GPTBot"]}],
            "ai_pages":{"rows":[{"path":"/","reads":9,"ai_training":4,"ai_search":3,"ai_user":2,"visitors":5,"sessions":6,"customers":1,"revenue":100}],"total":7,"from":"2026-12-01"}}""",
        "analytics/social" to """{"summary":{"mentions":1,"x":{"mentions":1,"visits":2,"credited_visits":1,"revenue":3,"credited_revenue":2}},"posts":[$post],"profiles":[$post]}""",
        "analytics/health" to """{"checked_at":5,"last_pageview":4,"pageviews":9000,"enough":true,"site_check":{"on":true,"checked_at":3,"outcome":"ok","pages":2},
            "uptime":{"on":true,"path":"/","state":"down","why":"late","checked_at":5,"every_minutes":10,"jobs_wait":true,"periods":[{"days":7,"up":0.99,"measured":0.9}],
            "outages":[{"started_at":1,"ended_at":2,"reason":502,"sure":true},{"started_at":3,"ended_at":null,"reason":"certificate","sure":false}]},
            "page_errors":{"on":true,"collected":true,"left_out":[{"day":"2026-12-22","errors":3},{"day":"2026-12-21","errors":4}]},"problems":[$problem],"ignored":[$problem],"ended":[$problem]}""",
        "analytics/speed" to """{"enabled":true,"sample_rate":0.5,"summary":{"lcp":$speed,"inp":null,"cls":$speed},"timeseries":[{"date":"2026-12-22","start":1,"lcp":$speed}],
            "fix_first":[{"page":"/","metric":"lcp","p75":5000,"rating":"poor","share":0.4,"visitors":9,"revenue":100}],"converted_by":"purchase","goal":null,"visits":$fastSlow,"visits_from":"2026-12-01",
            "pages":[{"page":"/","visitors":9,"revenue":100,"visits":$fastSlow,"lcp":$speed}],"devices":[{"value":"mobile","lcp":$speed}],"countries":[{"value":"DE","lcp":$speed}],"browsers":[{"value":"Safari","lcp":$speed}]}""",
        "analytics/traced" to """{$share,"first_payments":{$share},"renewals":{$share},"reasons":[{"reason":"no_visitor_id","provider":"stripe","revenue":100,"payments":2,"label":"L","why":"W","fix":"F"}],
            "left_out":{"before_openrev":{"revenue":5,"payments":1},"outside_website":{"revenue":0,"payments":0}}}""",
        "analytics/timing" to """{"new":$group,"returning":$group,"unknown":{"revenue":5,"payments":1,"customers":1},"renewal_revenue":7,"refunds":3,
            "hours":{"visitors":{"from_date":"2026-12-01","enough":true,"missing":null,"total":9,"times":$week,"visitors":$week},
            "payments":{"from_date":"2026-12-01","enough":false,"missing":"amount","total":2,"times":$week,"payments":$week,"revenue":$week}}}""",
        "analytics/installs" to """{"installs":8,"unknown":3,"reinstalls":1,"revenue":100,"customers":2,"rows":[{"basis":"referrer","source":"Google","ad_platform":"google","campaign_id":"7","campaign":"Brand",
            "installs":5,"clicks":3,"views":2,"reinstalls":1,"revenue":50,"customers":1}],"apple_totals":[{"network":"Meta Ads","source_identifier":"5","installs":1,"views":2,"redownloads":3,"reengagements":4}]}""",
        "notes/n/effect" to """{"note":{"id":"n","ts":1000,"text":"Launch","date":"2026-12-02"},"state":"ready","weeks":3,"weeks_max":4,"before":{"from":"2026-11-10","to":"2026-11-30"},
            "after":{"from":"2026-12-03","to":"2026-12-23"},"visitors":$change,"estimated":true,"goal":{"name":"signup","people_before":5,"people_after":6,${change.drop(1)},"new_sales":{"first":"2026-11-20"},
            "customers":$change,"new_revenue":{"before":100,"after":200},"refunds":{"before":1,"after":2},"other_notes":[{"id":"o","ts":5,"text":"Other","date":"2026-12-03"}],"other_notes_left_out":2,"caveat":"Not proof"}""",
        "forms" to """[{"id":"f","name":"After","status":"live","version":1,"created_at":1,"updated_at":2,"questions":3,"on":"sale","shown":31,"responses":9}]""",
        "forms/f/results" to """{"form":{"id":"f","name":"After","on":"sale"},"period":"all","totals":{"shown":31,"responses":9,"completed":6,$buyers},"early":true,"hidden":false,
            "questions":[{"id":"q","type":"one","title":"How?","gone":false,"people":9,"written":3,"average":4.5,"nps":20,"rows":[{"id":"a","label":"Google","share":0.3,"gone":true,"people":3,$buyers}],
            "tracked":[{"id":"a","state":"traced","source":"Google","customers":2,"revenue":50}]}]}""",
        "tests/headline" to """{"test":$test,"report":{"state":"decided","verdict":"new","answer":"The new version won","advice":"Build it","early":true,"decides_at":5,"final_at":6,"counts":"visits",
            "versions":[{"name":"original","visitors":30,"conversions":3,"rate":0.1,"money":300,"money_per_visitor":10}],"difference":{"change":0.67,"low":0.2,"high":1.2},"currency":"USD","warnings":["Hm"]},"ask":{"stop":{"title":"Stop?","text":"It ends","button":"Stop"}}}""",
        "forms/f/answers" to """[{"id":"r","ts":5,"completed":true,"path":"/","source":"Google","channel":"Paid Search","visitor_id":"v","answers":[{"question":"How?","picked":["Google"],"score":9,"text":"Hi"}]}]""",
        "tests" to "[$test]",
        "analytics/profit" to """[{"value":"Google","channel":"Paid Search","meta":"google.com","ad_platform":"google","campaign_id":"7","campaign":"Brand","ad_group_id":"8","ad_group":"Words","clicks":5,
            "impressions":50,"visitors":9,"note":"not_comparable","app_installs":{"installs":4,"cost_per_install":25,"revenue":9,"customers":1,"complete":true},$profit}]""",
        "analytics/retention" to """[{"value":"Google","channel":"Paid Search","meta":"google.com",$retention}]""",
        "analytics/failed-payments" to """[{"value":"Google","meta":"google.com","bill_reason":"expired","bill_reason_text":"The card has expired","first_reason_text":"Not known",$failed}]""",
    )

    /** What's next to the data of some reports. */
    private val besides = mapOf(
        "analytics/profit" to """"attribution":"last_non_direct","costs_included":true,"ad_platforms":["google"],"costs_left_out":5,"deleted_visits_revenue":6,"totals":{$profit},"count":3,""",
        "analytics/retention" to """"months":[1,3],"min_asked":10,"costs_included":true,"first_answer_at":5,"total":{$retention},"count":3,""",
        "analytics/failed-payments" to """"total":{$failed},"count":3,"above_limit":2,"reasons":[{"reason":"expired","text":"The card has expired","bill_people":2,"first_people":1}],""",
        "forms/f/answers" to """"form":{"id":"f","name":"After"},"next":"5.r",""",
        "tests" to """"can_change":true,""",
        "tests/headline" to """"can_change":true,""",
    )

    private fun answer(request: Request): String {
        val path = request.path.substringAfter("/api/v1/")
        val data = answers[path] ?: answers["analytics/breakdowns/source"].takeIf { path.startsWith("analytics/breakdowns/") } ?: throw IllegalArgumentException(path)
        return """{"status":"success","data":$data,${besides[path].orEmpty()}"currency":"USD","range":{"period":"30d","from":1,"to":2,"fromDate":"2026-11-23","toDate":"2026-12-22","interval":"day",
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
        same(Endpoints.health("a"))
        same(Endpoints.speed(scope, DeviceKind.MOBILE))
        same(Endpoints.profit(scope, CostGroup.AD))
        same(Endpoints.retention(scope))
        same(Endpoints.failedPayments(scope))
        same(Endpoints.traced(scope))
        same(Endpoints.timing(scope))
        same(Endpoints.installs(scope))
        same(Endpoints.noteEffect("n", "a"))
        same(Endpoints.forms("a"))
        same(Endpoints.formResults("f", scope))
        same(Endpoints.formAnswers("f", "a"))
        same(Endpoints.tests("a"))
        same(Endpoints.test("headline", "a"))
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
