package com.crowdlinker.openrev.kit.server

import com.crowdlinker.openrev.kit.AcquisitionGroup
import com.crowdlinker.openrev.kit.BreakdownSort
import com.crowdlinker.openrev.kit.Client
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.CrawlerCategory
import com.crowdlinker.openrev.kit.Endpoint
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.AiPage
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.KeywordSort
import com.crowdlinker.openrev.kit.LONG_AGO
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.SocialPost
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.kit.demo.DemoTransport
import java.lang.reflect.Modifier
import java.time.Instant
import java.time.ZoneId
import kotlin.math.abs
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.hamcrest.CoreMatchers.equalTo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ErrorCollector

/**
 * The demo inside the app must answer what a real OpenRev answers for the same visits: it's what app review and people without a
 * server see. These compare every field the app reads.
 */
class ParityTests {
    /** Goes on after a difference, to show all of them. */
    @get:Rule
    val differences = ErrorCollector()

    private val server = TestServer.read()

    /** The demo's visits lead up to today. So a test that runs past midnight must keep to the day the server got them. */
    private val demo = demo(server.written)
    private val today = server.written.day(ZoneId.of("America/New_York"))

    /** Periods that are over: what happens while the test runs can't change them. */
    private val periods = listOf(1L to 1L, 8L to 2L, 70L to 20L, 300L to 100L).map { (from, to) -> Period.Custom(today.minusDays(from), today.minusDays(to)) }
    private val filters = listOf(
        emptyList(),
        listOf(Filter(ReportDimension.COUNTRY, Filter.Match.IS, listOf("US", "DE"))),
        listOf(Filter(ReportDimension.SOURCE, Filter.Match.IS_NOT, listOf("Google")), Filter(ReportDimension.DEVICE, "mobile")),
        listOf(Filter(ReportDimension.PAGE, Filter.Match.CONTAINS, listOf("blog"))),
        listOf(Filter(ReportDimension.GOAL, "signup")),
        listOf(Filter(ReportDimension.ENTRY_PAGE, "/"), Filter(ReportDimension.CHANNEL, Filter.Match.DOES_NOT_CONTAIN, listOf("Search"))),
    )

    /** `sorted` is for lists whose equal rows come in any order. */
    private suspend fun <T> compare(endpoint: Endpoint<T>, sorted: Boolean = false) {
        // The server gets each sale and visit when its time comes, a moment after the demo counts it. Between the two they
        // differ, but not for long: a real difference is still there later.
        for (wait in listOf(3, 8)) {
            if (problems(endpoint, sorted).isEmpty()) return
            delay(wait.seconds)
        }
        differences.checkThat(problems(endpoint, sorted).joinToString("\n"), equalTo(""))
    }

    private suspend fun <T> problems(endpoint: Endpoint<T>, sorted: Boolean): List<String> = coroutineScope {
        val realAnswer = async { server.client().load(endpoint) }
        val demoAnswer = async { demo.load(endpoint) }
        val real = realAnswer.await()
        val demo = demoAnswer.await()
        val a = fields(real.value, sorted)
        val b = fields(demo.value, sorted)
        // The icon of a group that isn't a source is any of its sources': the app doesn't show it.
        val unusedIcon = endpoint.query.any { it.first == "group" && it.second != "source" }
        val here = stillHere(a, b)
        val problems = mutableListOf<String>()
        if (here.size > 12) problems.add("${here.size} people can't all be in the middle of a visit")
        val differences = a.zip(b)
            // Servers before 0.6 only have the code for a reason: the words are the demo's own.
            .filter { (one, other) -> !(one.path == other.path && one.value == "null" && WORDS.any { one.path.endsWith("].$it") }) }
            .filter { (one, other) -> here.none { one.path.startsWith(it) } && !same(one, other) && !(unusedIcon && one.path.endsWith(".meta") && other.path == one.path) }
            .map { (one, other) -> "${one.path}: ${one.value}, not ${if (other.path == one.path) "" else other.path + ": "}${other.value}" }.toMutableList()
        if (a.size != b.size) differences.add(0, "${a.size} fields, not ${b.size}")
        if (differences.isNotEmpty()) problems.add("$endpoint\n${differences.take(12).joinToString("\n")}\n(${differences.size} in all; server first)")
        val realBefore = fields(real.report.previous, false)
        val demoBefore = fields(demo.report.previous, false)
        val before = realBefore.zip(demoBefore).filter { (one, other) -> !same(one, other) }
        if (before.isNotEmpty() || realBefore.size != demoBefore.size) problems.add("The period before of $endpoint: $before")
        if (real.report.currency != null && real.report.currency != demo.report.currency) problems.add("${real.report.currency} isn't the currency of $endpoint")
        problems
    }

    private data class Field(val path: String, val value: String)

    private fun same(a: Field, b: Field): Boolean {
        if (a.path != b.path) return false
        if (a.value == b.value) return true
        val one = a.value.toDoubleOrNull() ?: return false
        val other = b.value.toDoubleOrNull() ?: return false
        return abs(one - other) <= maxOf(1e-6, abs(one) * 1e-9)
    }

    /**
     * The rows of people in the middle of a visit. The server got the whole visit in advance, with its end and what they'll do
     * until then, such as signing up; the demo only knows what happened so far.
     */
    private fun stillHere(a: List<Field>, b: List<Field>): List<String> = a.zip(b).mapNotNull { (real, demo) ->
        if (real.path != demo.path || !real.path.endsWith("].lastSeen")) return@mapNotNull null
        val ends = real.value.toDoubleOrNull() ?: return@mapNotNull null
        val seen = demo.value.toDoubleOrNull() ?: return@mapNotNull null
        if (minOf(ends, seen) > server.written.toEpochMilli() / 1000.0) real.path.removeSuffix("lastSeen") else null
    }

    /** Everything in a value, as text. */
    private fun fields(value: Any?, sorted: Boolean, path: String = ""): List<Field> = when {
        value is Instant -> listOf(Field(path, "${value.toEpochMilli() / 1000.0}"))
        value is Map<*, *> -> value.entries.sortedBy { "${it.key}" }.map { Field("$path.${it.key}", "${it.value}") }
        value is List<*> -> {
            val items = value.map { fields(it, sorted) }
            (if (sorted) items.sortedBy { it.firstOrNull()?.value.orEmpty() } else items)
                .flatMapIndexed { index, item -> item.map { Field("$path[$index]${it.path}", it.value) } }
        }
        value != null && value !is Enum<*> && value.javaClass.name.startsWith("com.crowdlinker.openrev.kit.") ->
            value.javaClass.declaredFields.filter { !Modifier.isStatic(it.modifiers) && !it.isSynthetic }.flatMap { field ->
                field.isAccessible = true
                fields(field.get(value), sorted, "$path.${field.name}")
            }
        else -> listOf(Field(path, "$value"))
    }

    private fun scope(period: Period, filters: List<Filter> = emptyList(), website: String = "demo-lumen") = Scope(website, period, filters)

    @Test
    fun totals() = runBlocking {
        for (period in periods) for (filters in filters) {
            compare(Endpoints.overview(scope(period, filters)))
            compare(Endpoints.timeseries(scope(period, filters)))
        }
    }

    /** Which days a period means today. The last 24 hours and all time begin at a moment, not at a day. */
    @Test
    fun days() = runBlocking {
        for (period in Period.presets - setOf(Period.Last24Hours, Period.AllTime)) {
            val endpoint = Endpoints.overview(scope(period))
            suspend fun ranges() = server.client().load(endpoint).report.range to demo.load(endpoint).report.range
            var (real, here) = ranges()
            // Once more, in case midnight fell between the two.
            if (real != here) ranges().let { (a, b) -> real = a; here = b }
            assertNotNull(real)
            differences.checkThat("${period.code} covers other days in the demo", here, equalTo(real))
        }
    }

    @Test
    fun breakdowns() = runBlocking {
        for (dimension in ReportDimension.entries) {
            for ((period, filters) in listOf(periods[1] to filters[0], periods[2] to filters[1], periods[2] to filters[3])) {
                compare(Endpoints.breakdown(dimension, scope(period, filters), limit = 1000), sorted = true)
            }
        }
    }

    @Test
    fun order() = runBlocking {
        for (sort in BreakdownSort.entries) compare(Endpoints.breakdown(ReportDimension.SOURCE, scope(periods[2]), sort, limit = 5))
    }

    @Test
    fun money() = runBlocking {
        for (period in periods) {
            compare(Endpoints.mrr(scope(period)))
            for (group in AcquisitionGroup.entries) {
                compare(Endpoints.mrrBreakdown(scope(period), group), sorted = true)
                compare(Endpoints.lifetimeValue(scope(period), group), sorted = true)
            }
            compare(Endpoints.payments(scope(period), limit = 100))
        }
    }

    @Test
    fun funnels() = runBlocking {
        for (period in periods) for (funnel in listOf("demo-funnel-paid", "demo-funnel-blog")) {
            compare(Endpoints.funnel(funnel, scope(period)))
            compare(Endpoints.funnel(funnel, scope(period, filters[1])))
        }
    }

    @Test
    fun people() = runBlocking {
        val period = periods[1]
        compare(Endpoints.funnels("demo-lumen"))
        compare(Endpoints.visitors(scope(period)))
        compare(Endpoints.visitors(scope(period), customersOnly = true, limit = 20, offset = 20))
        compare(Endpoints.visitors(scope(period), goal = "signup"))
        val customers = server.client().load(Endpoints.visitors(scope(period), customersOnly = true, limit = 20)).value.items
            .filter { (it.lastSeen ?: LONG_AGO) < server.written }.take(3)
        assertEquals(3, customers.size)
        for (customer in customers) compare(Endpoints.visitor(customer.id, "demo-lumen"))
    }

    @Test
    fun discovery() = runBlocking {
        for (period in periods) {
            val scope = scope(period)
            for (sort in KeywordSort.entries) compare(Endpoints.searchKeywords(scope, sort), sorted = true)
            compare(Endpoints.searchKeywords(scope, limit = 3))
            for (category in listOf(null) + CrawlerCategory.entries) compare(Endpoints.crawlers(scope, category), sorted = true)
            for (order in AiPage.Sort.entries) for (unvisited in listOf(false, true)) compare(Endpoints.aiPages(scope, order, unvisited), sorted = true)
            for (platform in listOf(null) + SocialPost.Platform.entries) compare(Endpoints.social(scope, platform))
            compare(Endpoints.notes(scope))
            for (filters in filters) compare(Endpoints.goalProperties("signup", scope(period, filters)), sorted = true)
            compare(Endpoints.goalProperties("no such: goal/1", scope))
        }
    }

    @Test
    fun profit() = runBlocking {
        val costFilters = listOf(
            emptyList(),
            listOf(Filter(ReportDimension.CHANNEL, Filter.Match.CONTAINS, listOf("Paid"))),
            listOf(Filter(ReportDimension.SOURCE, Filter.Match.IS_NOT, listOf("Google"))),
            listOf(Filter(ReportDimension.COUNTRY, "US")),
        )
        for (period in periods) for (group in CostGroup.ofVisits) {
            for (filters in costFilters) compare(Endpoints.profit(scope(period, filters), group, limit = 1000), sorted = true)
            compare(Endpoints.profit(scope(period, website = "demo-fable"), group), sorted = true)
        }
    }

    @Test
    fun retention() = runBlocking {
        for (group in CostGroup.ofVisits) {
            for (period in periods) compare(Endpoints.retention(scope(period), group), sorted = true)
            compare(Endpoints.retention(scope(Period.Custom(today.minusDays(450), today.minusDays(1))), group), sorted = true)
            compare(Endpoints.retention(scope(periods[2], filters[1]), group), sorted = true)
        }
    }

    @Test
    fun insights() = runBlocking {
        for (period in periods) {
            compare(Endpoints.traced(scope(period)), sorted = true)
            for (filters in filters.take(3)) compare(Endpoints.timing(scope(period, filters)))
            compare(Endpoints.timing(scope(period, website = "demo-fable")))
        }
    }

    @Test
    fun beforeAndAfterNotes() = runBlocking {
        for (website in listOf("demo-lumen", "demo-fable")) {
            val notes = server.client().load(Endpoints.notes(scope(Period.Custom(today.minusDays(300), today), website = website))).value.items
            assertNotNull(notes.firstOrNull())
            for (note in notes) compare(Endpoints.noteEffect(note.id, website))
        }
    }

    @Test
    fun shop() = runBlocking {
        for (period in periods.drop(1)) {
            val scope = scope(period, website = "demo-fable")
            compare(Endpoints.overview(scope))
            compare(Endpoints.timeseries(scope, Granularity.WEEK))
            compare(Endpoints.breakdown(ReportDimension.COUNTRY, scope), sorted = true)
            compare(Endpoints.searchKeywords(scope), sorted = true)
            compare(Endpoints.crawlers(scope), sorted = true)
            compare(Endpoints.social(scope))
            compare(Endpoints.notes(scope))
        }
    }

    companion object {
        private val WORDS = listOf("label", "why", "fix")

        private var shared: Pair<Instant, Client>? = null

        /** Each test has its own `ParityTests`, but the demo's visits are made only once. */
        @Synchronized
        private fun demo(written: Instant): Client = shared?.takeIf { it.first == written }?.second
            ?: Client(DemoTransport.address, DemoTransport.TOKEN, transport = DemoTransport(writtenAt = written)).also { shared = written to it }
    }
}
