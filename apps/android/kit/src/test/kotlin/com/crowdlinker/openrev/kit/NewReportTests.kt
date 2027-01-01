package com.crowdlinker.openrev.kit

import java.time.DayOfWeek
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the reports that came after the first version make of an answer. */
class NewReportTests {
    private val address = ServerAddress("https://example.com")
    private val test = """{"id":"t","key":"headline","kind":"test","status":"live","versions":[]}"""
    private val flag = """{"id":"f","key":"new-checkout","kind":"flag","name":"New checkout","about":"","status":"live","updated_at":7,
        "versions":[{"name":"off","share_percent":75},{"name":"on","share_percent":25}]}"""

    /** An early lead is mostly chance. So whatever a server sends, a running test shows no winner. */
    @Test fun aRunningTestHasNoWinner() {
        fun report(state: String) = TestReport.read(item("""{"state":"$state","conversions":9,"versions":[{"name":"new","visitors":30,"conversions":5,"rate":0.2,"money":9,"money_per_visitor":1}],
            "difference":{"change":0.5},"money_difference":{"change":0.5}}"""))
        for (state in listOf("running", "waiting")) {
            val report = report(state)
            assertEquals(listOf(TestReport.Version("new", 30, null, null, null, null)), report.versions)
            assertNull(report.difference)
            assertNull(report.moneyDifference)
            assertEquals(9L, report.conversions)
        }
        assertEquals(0.2, report("decided").versions[0].rate!!, 0.0)
        assertNotNull(report("decided").difference)
    }

    @Test fun testsAndFlags() {
        val all = WebsiteTests.read(json("""{"data":[$test,$flag,{"id":"x","key":"x","kind":"bandit"}],"can_change":true}"""))
        assertEquals(listOf("headline"), all.tests.map { it.key })
        assertEquals(listOf("new-checkout"), all.flags.map { it.key })
        assertEquals("A test without a name has its key", "headline", all.tests[0].name)
        assertEquals(25.0, all.flags[0].onPercent!!, 0.0)
        assertNull(all.tests[0].onPercent)
        assertTrue(all.canChange)
        assertFalse("A server that doesn't say so lets nobody change them", WebsiteTests.read(json("""{"data":[]}""")).canChange)
        assertNull(WebsiteTest.read(item("""{"id":"t","key":"k","kind":"test","outcome":"Hm","outcome_code":"brand_new"}""")).outcomeCode)
    }

    @Test fun changesTestsAndFlags() = test {
        inFolder { folder ->
            val answer = """{"status":"success","data":$flag}"""
            val script = Script(
                Script.Answer(200, """{"data":[$flag]}"""), Script.Answer(200, answer), Script.Answer(200, answer),
                Script.Answer(403, """{"error":{"code":403,"message":"This phone may not do that"}}"""), Script.Answer(409, """{"error":{"code":409,"message":"That's a flag"}}"""),
                Script.Answer(200, "{}"),
            )
            val client = Client(address, "secret", "one", script, ResponseCache(folder), retryDelay = {})
            client.load(Endpoints.tests("a"))
            assertNotNull(client.saved(Endpoints.tests("a")))
            assertEquals("new-checkout", client.change(Changes.turn(WebsiteTest.read(item(flag)), false, "a")).key)
            assertNull("What was saved isn't so any more", client.saved(Endpoints.tests("a")))
            val request = script.requests[1]
            assertEquals("PATCH https://example.com/api/v1/tests/new-checkout?websiteId=a", "${request.method} ${request.url}")
            assertEquals("""{"on":false,"updated_at":7}""", request.body?.decodeToString())
            assertEquals("application/json", request.headers["Content-Type"])

            client.change(Changes.stop("a/b", null))
            assertEquals("POST https://example.com/api/v1/tests/a%2Fb/stop", script.requests[2].let { "${it.method} ${it.url}" })
            assertNull(script.requests[2].body)
            expect(LoadProblem.NotAllowed("This phone may not do that")) { client.change(Changes.stop("t", "a")) }
            expect(LoadProblem.Server("That's a flag")) { client.change(Changes.stop("t", "a")) }
            expect(LoadProblem.Unreadable) { client.change(Changes.stop("t", "a")) }
        }
    }

    @Test fun asksInTheServersWords() {
        fun detail(more: String) = TestDetail.read(json("""{$more"data":{"test":$test,"report":null,"ask":{"stop":{"title":"Stop the test","text":"It ends","button":"Stop it"},"on":{"title":"No button"}}}}"""))
        assertEquals(mapOf(TestAction.STOP to TestDetail.Question("Stop the test", "It ends", "Stop it")), detail(""""can_change":true,""").questions)
        assertTrue(detail("").questions.isEmpty())
    }

    @Test fun hoursOfTheWeek() {
        val hours = """{"total":9,"enough":true,"times":{"monday":[2,0]},"visitors":{"monday":[5,3],"sunday":[1]}}"""
        val report = TimingReport.read(json("""{"new":{"visitors":5},"returning":null,"unknown":null,"hours":{"visitors":$hours,"payments":null}}"""))
        assertEquals(2.5, report.visits!!.average(DayOfWeek.MONDAY, 0), 0.0)
        assertEquals("An hour that wasn't there yet", 0.0, report.visits.average(DayOfWeek.MONDAY, 1), 0.0)
        assertEquals(1.0, report.visits.amounts[DayOfWeek.SUNDAY, 0], 0.0)
        assertEquals(0.0, report.visits.amounts[DayOfWeek.TUESDAY, 23], 0.0)
        assertNull(report.purchases)
        assertNull("Nothing about money for people who can't see it", report.newVisitors!!.buyers)
    }

    @Test fun whatIsWrong() {
        val problem = """{"kind":"asteroid","target":"","level":"cosmic","title":"An asteroid","started_at":1}"""
        val report = HealthReport.read(json("""{"problems":[$problem,{"kind":"no title","started_at":1}],"uptime":{"on":false,"outages":[{"started_at":1,"reason":502}]}}"""))
        assertEquals("The server's words are enough for a kind this app doesn't know", listOf("An asteroid"), report.problems.map { it.title })
        assertNull(report.problems[0].level)
        assertNull(report.problems[0].revenue)
        assertNull(report.pageErrors)
        assertNull(report.uptime!!.state)
        assertEquals(502, report.uptime.outages[0].status)
        assertNull(report.uptime.outages[0].endedAt)
    }

    @Test fun nothingLeftOut() {
        val report = TracedReport.read(json("""{"revenue":0,"payments":0,"rate":null,"left_out":{"not_checked":{"revenue":5,"payments":2},"set_by_hand":{"revenue":0,"payments":0}}}"""))
        assertNull(report.total.rate)
        assertEquals(listOf(TracedReport.LeftOut(TracedReport.LeftOut.Kind.NOT_CHECKED, Sales(5.0, 2))), report.leftOut)
    }

    @Test fun beforeAndAfter() {
        val report = NoteEffect.read(json("""{"note":{"id":"n","ts":1,"text":"Launch"},"state":"ready","visitors":{"before":0,"after":5,"change":null,"range":null,"usual":null,"verdict":"too_little"},
            "new_sales":{"first":"2026-12-01"},"caveat":"Not proof"}"""))
        assertEquals(NoteEffect.Result.Change(0.0, 5.0, null, null, null, null, NoteEffect.Verdict.TOO_LITTLE, false), report.visitors)
        assertEquals(NoteEffect.Result.Unknown("2026-12-01"), report.newSales)
        assertNull(report.newRevenue)
    }
}
