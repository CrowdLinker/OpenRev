package com.crowdlinker.openrev.kit.server

import com.crowdlinker.openrev.kit.Changes
import com.crowdlinker.openrev.kit.Client
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.DeviceKind
import com.crowdlinker.openrev.kit.Endpoint
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.FormResults
import com.crowdlinker.openrev.kit.FormSummary
import com.crowdlinker.openrev.kit.HealthLevel
import com.crowdlinker.openrev.kit.HealthReport
import com.crowdlinker.openrev.kit.HeatmapPages
import com.crowdlinker.openrev.kit.InstallGroup
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.NoteEffect
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.ProfitRow
import com.crowdlinker.openrev.kit.Recording
import com.crowdlinker.openrev.kit.RecordingState
import com.crowdlinker.openrev.kit.RemoteFile
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.SpeedMetric
import com.crowdlinker.openrev.kit.SpeedRating
import com.crowdlinker.openrev.kit.TestAction
import com.crowdlinker.openrev.kit.TracedReport
import com.crowdlinker.openrev.kit.Uptime
import com.crowdlinker.openrev.kit.WebsiteTest
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The reports about a website's health, money, moments and forms, as a real OpenRev answers them (scripts/test-server.mjs, `fillWorks`). */
class NewReportsTests {
    private val server = TestServer.read()
    private val owner = server.client()
    private val viewer = server.client(server.viewerToken)
    private val site = "test-works"
    private val scope = Scope(site, Period.Last90Days)

    private suspend fun <T> Client.get(endpoint: Endpoint<T>): T = load(endpoint).value

    private suspend fun refused(endpoint: Endpoint<*>) {
        try {
            viewer.load(endpoint)
        } catch (problem: LoadProblem) {
            assertTrue("$endpoint: $problem", problem is LoadProblem.NotAllowed)
            return
        }
        fail("A viewer without revenue got $endpoint")
    }

    @Test
    fun health() = runBlocking {
        val report = owner.get(Endpoints.health(site))
        assertEquals(listOf("not_found", "slow_page", "payments_untraced", "script_error").sorted(), report.problems.map { it.kind }.sorted())
        val worst = report.problems.first()
        assertEquals(HealthLevel.HIGH, worst.level)
        assertEquals(48_000.0, worst.revenue!!, 0.0)
        assertTrue(worst.text.isNotEmpty() && worst.fix.isNotEmpty() && worst.endedAt == null)
        assertEquals(listOf("page_quiet"), report.ignored.map { it.kind })
        assertNotNull(report.ended.single().endedAt)
        assertEquals(HealthReport.SiteCheck.Outcome.OK, report.siteCheck?.outcome)
        assertTrue(report.pageErrors!!.isOn && report.hasEnoughVisits)

        val uptime = report.uptime!!
        assertEquals(Uptime.State.UP, uptime.state)
        assertEquals(listOf(7L, 30L, 90L), uptime.periods.map { it.days })
        assertEquals(1.0, uptime.periods[0].up!!, 0.0)
        assertTrue(uptime.periods[1].up!! < 1)
        assertEquals(listOf(502, null), uptime.outages.map { it.status })
        assertEquals(listOf(true, false), uptime.outages.map { it.isSure })

        // Neither what it costs nor problems about payments.
        val seen = viewer.get(Endpoints.health(site))
        assertTrue(seen.problems.all { it.revenue == null })
        assertFalse(seen.problems.any { it.kind == "payments_untraced" })
        assertFalse(owner.get(Endpoints.health("test-empty")).uptime!!.isOn)
    }

    @Test
    fun speed() = runBlocking {
        val report = owner.get(Endpoints.speed(scope))
        assertTrue(report.isOn && !report.isEmpty)
        assertEquals(SpeedMetric.entries.toSet(), report.summary.keys)
        assertTrue(report.summary.getValue(SpeedMetric.CLS).p75 < 1)
        assertEquals(listOf("/pricing" to SpeedRating.POOR), report.fixFirst.map { it.page to it.rating })
        assertEquals(setOf("/", "/pricing"), report.pages.map { it.page }.toSet())
        assertEquals(listOf(2, 2, 2), listOf(report.devices, report.countries, report.browsers).map { it.size })
        assertEquals(90, report.timeseries.size)
        val mobile = owner.get(Endpoints.speed(scope, DeviceKind.MOBILE))
        assertTrue(mobile.summary.getValue(SpeedMetric.LCP).p75 > report.summary.getValue(SpeedMetric.LCP).p75)
        assertTrue(viewer.get(Endpoints.speed(scope)).fixFirst.all { it.revenue == null })
        assertTrue(owner.get(Endpoints.speed(Scope("test-empty", Period.Last30Days))).isEmpty)
    }

    @Test
    fun money() = runBlocking {
        for (group in CostGroup.entries) {
            val report = owner.get(Endpoints.profit(scope, group))
            assertEquals(135_000.0, report.totals.cost, 0.0)
            assertEquals(report.totals.revenue - report.totals.cost, report.totals.profit, 0.0)
            assertEquals("Each row has an id of its own", report.rows.size, report.rows.map { it.id }.toSet().size)
        }
        val profit = owner.get(Endpoints.profit(scope, CostGroup.SOURCE))
        assertNotNull(profit.rows.first { it.value == "Google" && it.channel == "Paid Search" }.numbers.returnOnSpend)
        assertTrue(profit.rows.any { it.isUnattributed } && profit.rows.any { it.note == ProfitRow.Note.REVENUE_WITHOUT_COSTS })
        assertEquals(1, owner.get(Endpoints.profit(scope, limit = 1)).rows.size)

        for (group in CostGroup.ofVisits) {
            val failed = owner.get(Endpoints.failedPayments(scope, group))
            assertEquals(listOf(6L, 3L, 3L, 3L), listOf(failed.total.billPeople, failed.total.billPaidLater, failed.total.openPeople, failed.total.firstPeople))
            assertEquals(14_700.0, failed.total.openAmount, 0.0)
            assertEquals(6L, failed.reasons.sumOf { it.billPeople })
            assertTrue(failed.rows.any { it.billReason != null })

            val stay = owner.get(Endpoints.retention(Scope("demo-lumen", Period.AllTime), group))
            assertEquals(stay.months, stay.total.months.map { it.month })
            assertTrue(stay.total.months[0].share!! in 0.5..1.0 && stay.total.subscribers > 2000 && stay.rows.size > 3)
        }

        val traced = owner.get(Endpoints.traced(scope))
        assertTrue(traced.total.rate!! in 0.5..0.99)
        assertEquals(listOf("no_visitor_id" to "stripe"), traced.reasons.map { it.reason to it.provider })
        assertEquals(listOf(TracedReport.LeftOut.Kind.OUTSIDE_WEBSITE), traced.leftOut.map { it.kind })

        for (endpoint in listOf(Endpoints.profit(scope), Endpoints.failedPayments(scope), Endpoints.retention(scope), Endpoints.traced(scope))) refused(endpoint)
    }

    @Test
    fun moments() = runBlocking {
        val scope = Scope("demo-lumen", Period.Last90Days)
        val report = owner.get(Endpoints.timing(scope))
        assertTrue(report.newVisitors!!.visitors > report.returning!!.visitors)
        assertTrue(report.visits!!.isEnough && report.purchases!!.revenue != null)
        assertEquals(report.visits!!.total.toDouble(), report.visits!!.amounts.days.flatten().sum(), 0.0)
        assertTrue(report.visits!!.amounts.days.all { it.size == 24 })
        val seen = viewer.get(Endpoints.timing(scope))
        assertNull(seen.purchases)
        assertNull(seen.newVisitors!!.buyers)
        assertNull(seen.refunds)

        assertEquals(NoteEffect.State.TOO_EARLY, owner.get(Endpoints.noteEffect("works-fresh", site)).state)
        assertEquals(NoteEffect.State.NO_BEFORE, owner.get(Endpoints.noteEffect("works-note", site)).state)
        val effects = owner.get(Endpoints.notes(Scope("demo-lumen", Period.AllTime))).items.map { owner.get(Endpoints.noteEffect(it.id, "demo-lumen")) }
        val ready = effects.filter { it.state == NoteEffect.State.READY }
        assertTrue(ready.isNotEmpty())
        assertTrue(ready.all { it.visitors is NoteEffect.Result.Change && it.before != null && it.after != null && it.newSales != null && it.caveat.isNotEmpty() })
        val hidden = viewer.get(Endpoints.noteEffect(ready[0].note.id, "demo-lumen"))
        assertEquals(listOf(null, null, null), listOf(hidden.newSales, hidden.newRevenue, hidden.customers))
    }

    @Test
    fun installs() = runBlocking {
        for (group in InstallGroup.entries) {
            val report = owner.get(Endpoints.installs(scope, group))
            assertEquals(listOf(8L, 3L, 1L), listOf(report.installs, report.unknown, report.reinstalls))
            assertEquals(8L, report.rows.sumOf { it.installs })
            assertEquals("Brand", report.rows.first { it.source == "Google" }.campaign)
            assertEquals("Meta Ads", report.appleTotals.single().network)
        }
        assertNull(viewer.get(Endpoints.installs(scope)).revenue)
        assertTrue(owner.get(Endpoints.installs(Scope("demo-lumen", Period.AllTime))).isEmpty)
    }

    @Test
    fun forms() = runBlocking {
        val form = owner.get(Endpoints.forms(site)).items.single()
        assertEquals(listOf(FormSummary.Status.LIVE, FormSummary.Trigger.SALE, 3L, 31L, 9L), listOf(form.status, form.opensOn, form.questions, form.shown, form.responses))
        val results = owner.get(Endpoints.formResults(form.id, scope))
        assertEquals(listOf(FormResults.Type.ONE, FormResults.Type.SCORE, FormResults.Type.LONG), results.questions.map { it.type })
        assertEquals(3, results.questions[0].rows.size)
        assertTrue(results.questions[0].tracked.isNotEmpty() && results.questions[0].rows.all { it.buyers != null })
        assertNotNull(results.questions[1].netPromoterScore)
        assertEquals(9L, results.totals!!.responses)

        val answers = owner.get(Endpoints.formAnswers(form.id, site))
        assertEquals(9, answers.items.size)
        assertTrue(answers.items.any { it.channel != null } && answers.items.any { response -> response.answers.any { it.text != null } })
        assertNull(answers.next)
        assertTrue(owner.get(Endpoints.formAnswers(form.id, site, writtenOnly = true)).items.size in 1..8)

        // It's about buyers: only percentages, and no single answers.
        assertNull(viewer.get(Endpoints.forms(site)).items.single().responses)
        val seen = viewer.get(Endpoints.formResults(form.id, scope))
        assertTrue(seen.isHidden && seen.totals == null && seen.questions[0].rows.all { it.people == null && it.buyers == null })
        refused(Endpoints.formAnswers(form.id, site))
    }

    @Test
    fun pagesThatAiReads() = runBlocking {
        val scope = Scope("demo-lumen", Period.Last90Days)
        val pages = owner.get(Endpoints.crawlers(scope)).aiPages!!
        assertEquals(pages.count, pages.items.size.toLong())
        assertTrue(pages.items[0].reads == pages.items.maxOf { it.reads } && pages.items.any { (it.revenue ?: 0.0) > 0 })
        assertTrue(viewer.get(Endpoints.crawlers(scope)).aiPages!!.items.all { it.revenue == null && it.customers == null })
    }

    /** Only a phone that was allowed to when it was connected. A token somebody made by hand can't. */
    @Test
    fun stopsATest() = runBlocking {
        val key = "short-form"
        for (token in listOf(server.lookingToken, server.ownerToken)) {
            val client = server.client(token)
            assertFalse(client.get(Endpoints.tests(site)).canChange)
            assertTrue(client.get(Endpoints.test(key, site)).questions.isEmpty())
            try {
                client.change(Changes.stop(key, site))
                fail("It was stopped")
            } catch (problem: LoadProblem) {
                assertTrue("$problem", problem is LoadProblem.NotAllowed)
            }
        }
        val phone = server.client(server.phoneToken)
        assertTrue(phone.get(Endpoints.tests(site)).canChange)
        val detail = phone.get(Endpoints.test(key, site))
        assertEquals(WebsiteTest.Status.LIVE, detail.test.status)
        assertNotNull(detail.questions[TestAction.STOP])
        assertEquals(WebsiteTest.Status.ENDED, phone.change(Changes.stop(key, site)).status)
        assertNull(phone.get(Endpoints.test(key, site)).questions[TestAction.STOP])
    }

    /** Only a phone that may watch, and the server says why to the others. */
    @Test
    fun recordingsAndHeatmaps() = runBlocking {
        for (token in listOf(server.ownerToken, server.phoneToken, server.lookingToken)) {
            val client = server.client(token)
            for (endpoint in listOf(Endpoints.recordings(scope), Endpoints.recordingState(site), Endpoints.recording("watched-1", site), Endpoints.heatmap(HeatmapPages.Address("/pricing"), scope))) {
                try {
                    client.load(endpoint)
                    fail("It was shown")
                } catch (problem: LoadProblem) {
                    assertTrue("$problem", problem is LoadProblem.NotAllowed && "May watch recordings" in problem.text)
                }
            }
        }
        // The list of pages is open to every key, so the app takes its word from the recordings.
        assertTrue(owner.get(Endpoints.heatmapPages(scope)).pages.isNotEmpty())
        val phone = server.client(server.watchingToken)
        assertEquals(RecordingState(isOn = true, hasAny = true), phone.get(Endpoints.recordingState(site)))
        assertEquals(listOf("watched-1", "watched-2", "watched-3"), phone.get(Endpoints.recordings(scope, device = DeviceKind.MOBILE)).items.map { it.id })
        assertEquals(listOf("watched-3"), phone.get(Endpoints.recordings(scope, Recording.Show.TROUBLE)).items.map { it.id })
        val detail = phone.get(Endpoints.recording("watched-1", site))
        assertEquals(4, detail.parts)
        assertEquals(141L, detail.recording.length.seconds)
        assertEquals(listOf("watched-1"), phone.get(Endpoints.recordingsOf(detail.recording.visitorId!!, site)).items.map { it.id })
        for (part in 1..detail.parts) assertEquals(0x1f, phone.file(RemoteFile.part("watched-1", part, site)).first().toInt())

        val page = phone.get(Endpoints.heatmapPages(scope)).pages.single().address
        assertEquals("/pricing", page.path)
        val map = phone.get(Endpoints.heatmap(page, scope))
        // The same visits, whether the server names the page by an id or by its address.
        val visits = phone.get(Endpoints.recordings(scope, page = HeatmapPages.Address("/pricing"))).items.map { it.id }
        assertTrue(visits.isNotEmpty())
        assertEquals(visits, phone.get(Endpoints.recordings(scope, page = page)).items.map { it.id })
        assertEquals(DeviceKind.MOBILE, map.device)
        assertEquals(200L, map.views)
        assertEquals(0L, map.devices[DeviceKind.TABLET])
        assertEquals("watched-picture", map.pictureId)
        assertTrue(phone.file(RemoteFile.picture(map.pictureId!!, site)).size > 1000)
    }

    /** What a newer app asks an older server: a server of today doesn't have this one either. */
    @Test
    fun missingReports() = runBlocking {
        try {
            owner.load(Endpoint("no-such-report") { it })
            fail("It's there")
        } catch (problem: LoadProblem) {
            assertEquals(LoadProblem.Missing, problem)
        }
    }
}
