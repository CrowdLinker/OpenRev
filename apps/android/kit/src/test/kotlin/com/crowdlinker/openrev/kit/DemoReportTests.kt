package com.crowdlinker.openrev.kit

import com.crowdlinker.openrev.kit.demo.DemoTransport
import java.time.LocalDate
import java.time.ZoneId
import kotlin.math.abs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the demo says in the reports that came after the first version. Those with a definition of their own are compared with a server too. */
class DemoReportTests {
    private fun scope(period: Period = Period.Last30Days, website: String = LUMEN, vararg filters: Filter) = Scope(website, period, filters.toList())
    private suspend fun <T> load(endpoint: Endpoint<T>): T = client.load(endpoint).value

    @Test fun profitAddsUp() = test {
        for (group in CostGroup.ofVisits) {
            val report = load(Endpoints.profit(scope(), group, limit = 1000))
            assertEquals(report.totals.profit, report.rows.sumOf { it.numbers.profit }, 1.0)
            assertEquals(report.totals.newCustomers, report.rows.sumOf { it.numbers.newCustomers })
            assertTrue(report.totals.cost > 0 && report.includesCosts)
            assertTrue("Rows with costs come first", report.rows[0].numbers.cost > 0)
            assertEquals(report.rows.size, report.rows.map { it.id }.toSet().size)
        }
    }

    @Test fun costsHaveNoCountry() = test {
        val report = load(Endpoints.profit(scope(filters = arrayOf(Filter(ReportDimension.COUNTRY, "US")))))
        assertFalse(report.includesCosts)
        assertTrue(report.costsLeftOut > 0)
        assertEquals(0.0, report.totals.cost, 0.0)
        assertNull(report.totals.returnOnSpend)
    }

    @Test fun customersWhoStay() = test {
        val report = load(Endpoints.retention(scope(Period.AllTime)))
        assertEquals(listOf(1, 2, 3, 6, 12), report.total.months.map { it.month })
        for (month in report.total.months) assertTrue(month.stillPaying <= month.asked && month.asked + month.notAskedYet <= report.total.subscribers)
        assertEquals(report.total.subscribers, report.rows.sumOf { it.numbers.subscribers })
        for (row in report.rows) for (month in row.numbers.months) assertEquals(month.asked < report.fewestAsked, month.share == null)
    }

    @Test fun failedPayments() = test {
        val report = load(Endpoints.failedPayments(scope()))
        val total = report.total
        assertTrue(total.openAmount > 0 && total.firstPeople > 0)
        assertEquals(total.billPeople, total.billPaidLater + total.openPeople)
        assertEquals(total.billPeople, report.rows.sumOf { it.numbers.billPeople })
        assertEquals(total.billPeople, report.reasons.sumOf { it.billPeople })
        // Shopify doesn't say which ones failed, only what was given back.
        assertEquals(0L, load(Endpoints.failedPayments(scope(website = FABLE))).total.let { it.billPeople + it.firstPeople })
    }

    @Test fun revenueTraced() = test {
        val report = load(Endpoints.traced(scope()))
        assertTrue(report.reasons.isNotEmpty() && report.leftOut.isEmpty())
        assertEquals(report.total.sales.revenue - report.total.tracedRevenue, report.reasons.sumOf { it.sales.revenue }, 0.5)
        for (reason in report.reasons) assertTrue(!reason.label.isNullOrEmpty() && !reason.why.isNullOrEmpty() && !reason.fix.isNullOrEmpty())
    }

    @Test fun whenPeopleCome() = test {
        val long = load(Endpoints.timing(scope(Period.Last90Days)))
        assertTrue(long.visits!!.isEnough && long.purchases?.revenue != null)
        assertEquals(TimingReport.Hours.Missing.DAYS, load(Endpoints.timing(scope(Period.Last7Days))).visits?.missing)
    }

    @Test fun installs() = test {
        for (group in InstallGroup.entries) {
            val report = load(Endpoints.installs(scope(), group))
            assertEquals(report.installs, report.rows.sumOf { it.installs })
            assertTrue(report.unknown > 0)
            assertEquals(report.rows.size, report.rows.map { it.id }.toSet().size)
            assertTrue(load(Endpoints.installs(scope(website = FABLE), group)).isEmpty)
        }
    }

    @Test fun notes() = test {
        val effects = load(Endpoints.notes(scope(Period.AllTime))).items.map { load(Endpoints.noteEffect(it.id, LUMEN)) }
        assertEquals(List(3) { NoteEffect.State.READY } + NoteEffect.State.TOO_EARLY, effects.map { it.state })
        assertEquals("2026-12-26", effects.last().lookAgain)
        assertNull(effects.last().visitors)
        val launch = effects[2]
        assertEquals(2L, launch.weeks)
        assertEquals(NoteEffect.Verdict.MORE, (launch.visitors as NoteEffect.Result.Change).verdict)
        assertTrue(launch.caveat.isNotEmpty() && launch.customers != null)
        assertTrue(problem { load(Endpoints.noteEffect("no such", LUMEN)) } is LoadProblem.NotFound)
    }

    @Test fun health() = test {
        val calm = load(Endpoints.health(LUMEN))
        assertTrue(calm.problems.isNotEmpty() && calm.problems.none { it.level == HealthLevel.HIGH })
        assertEquals(Uptime.State.UP, calm.uptime?.state)
        assertEquals(1, calm.uptime?.outages?.size)
        assertEquals(HealthReport.SiteCheck.Outcome.OK, calm.siteCheck?.outcome)
        assertEquals(1, load(Endpoints.health(FABLE)).problems.count { it.level == HealthLevel.HIGH })
    }

    @Test fun speed() = test {
        val all = load(Endpoints.speed(scope()))
        val phones = load(Endpoints.speed(scope(), DeviceKind.MOBILE))
        assertTrue(all.isOn && all.fixFirst.isNotEmpty())
        assertEquals(30, all.timeseries.size)
        assertEquals(FastSlow.Verdict.FAST, all.visits?.verdict)
        val (one, other) = listOf(phones, all).map { it.summary.getValue(SpeedMetric.LCP) }
        assertTrue(one.samples < other.samples && one.p75 > other.p75)
        assertEquals(SpeedMetric.entries.toSet(), all.summary.keys)
        for (stats in all.summary.values) assertEquals(1.0, stats.good + stats.needsWork + stats.poor, 1e-9)
    }

    @Test fun forms() = test {
        for (website in listOf(LUMEN, FABLE)) for (form in load(Endpoints.forms(website)).items) {
            val results = load(Endpoints.formResults(form.id, scope(Period.AllTime, website)))
            assertEquals(form.responses, results.totals?.responses)
            assertEquals(form.questions, results.questions.size.toLong())
            assertFalse(results.isEarly)
            for (question in results.questions) {
                if (question.type == FormResults.Type.LONG) continue
                assertTrue(abs(question.rows.sumOf { it.share } - 1) < 1e-9)
                assertEquals(question.people, question.rows.sumOf { it.people ?: 0 })
            }
            // Read to the end, each answer comes once.
            val ids = mutableListOf<String>()
            var next: String? = null
            do {
                val page = load(Endpoints.formAnswers(form.id, website, writtenOnly = true, before = next))
                ids += page.items.map { it.id }
                next = page.next
            } while (next != null && ids.size < 400)
            assertEquals(ids.size, ids.toSet().size)
            assertTrue(ids.size >= 400 || ids.size.toLong() == results.questions.sumOf { it.written ?: 0 })
        }
    }

    @Test fun tests() = test {
        val running = load(Endpoints.test("shorter-signup", LUMEN)).report!!
        assertEquals(TestReport.State.RUNNING, running.state)
        assertNotNull(running.conversions)
        val decided = load(Endpoints.test("yearly-first", LUMEN)).report!!
        assertTrue(decided.isEarly && decided.versions.size == 2)
        assertNotNull(decided.moneyDifference)
    }

    @Test fun stopAndTurn() = test {
        // Its own demo: what is changed stays changed.
        val client = Client(DemoTransport.address, DemoTransport.TOKEN, transport = DemoTransport(clock = { now }))
        suspend fun all() = client.load(Endpoints.tests(LUMEN)).value.also { assertTrue(it.canChange) }.items.associateBy { it.key }
        val before = all()
        repeat(2) { assertEquals(WebsiteTest.Status.ENDED, client.change(Changes.stop("shorter-signup", LUMEN)).status) }
        assertEquals(WebsiteTest.Status.DRAFT, client.change(Changes.turn(before.getValue("new-editor"), false, LUMEN)).status)
        assertEquals(WebsiteTest.Status.LIVE, client.change(Changes.turn(before.getValue("winter-banner"), true, LUMEN)).status)
        val after = all()
        assertEquals(WebsiteTest.Outcome.STOPPED, after.getValue("shorter-signup").outcomeCode)
        assertEquals(listOf(WebsiteTest.Status.DRAFT, WebsiteTest.Status.LIVE), listOf("new-editor", "winter-banner").map { after.getValue(it).status })
        val detail = client.load(Endpoints.test("new-editor", LUMEN)).value
        assertEquals("The question fits what it can do now", setOf(TestAction.ON), detail.questions.keys)
        assertEquals(TestReport.State.STOPPED, client.load(Endpoints.test("shorter-signup", LUMEN)).value.report?.state)
        assertNotNull(problem { client.change(Changes.stop("new-editor", LUMEN)) })
    }

    private suspend fun problem(action: suspend () -> Unit): LoadProblem? = try {
        action()
        null
    } catch (problem: LoadProblem) {
        problem
    }

    private companion object {
        const val LUMEN = "demo-lumen"
        const val FABLE = "demo-fable"
        val now = LocalDate.of(2026, 12, 22).atTime(15, 0).atZone(ZoneId.of("America/New_York")).toInstant()!!

        /** One for all tests: making up 15 months of visits takes a while. */
        val client = Client(DemoTransport.address, DemoTransport.TOKEN, transport = DemoTransport(clock = { now }))
    }
}
