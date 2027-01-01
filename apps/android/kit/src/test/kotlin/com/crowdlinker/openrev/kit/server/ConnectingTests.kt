package com.crowdlinker.openrev.kit.server

import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.Client
import com.crowdlinker.openrev.kit.ConnectionProblem
import com.crowdlinker.openrev.kit.Connector
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.PairingLink
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.ResponseCache
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.ServerVersion
import com.crowdlinker.openrev.kit.required
import kotlin.time.Duration.Companion.seconds
import kotlin.time.measureTime
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ConnectingTests {
    @get:Rule
    val folder = TemporaryFolder()

    private val server = TestServer.read()
    private val connector = Connector()

    private suspend inline fun <reified T : Exception> fails(work: suspend () -> Unit): T? {
        try {
            work()
        } catch (problem: Exception) {
            if (problem is T) return problem
            throw problem
        }
        fail("Expected ${T::class.simpleName}")
        return null
    }

    @Test
    fun findsOpenRev() = runBlocking {
        for (path in listOf("", "/", "/demo-lumen/overview?period=7d", "/workspace", "/workspace/account")) {
            val info = connector.find(server.url + path)
            assertEquals(server.url + if (path.startsWith("/workspace")) "/workspace" else "", info.address.url)
            assertTrue(info.version >= ServerVersion.oldestSupported)
        }
    }

    @Test
    fun saysWhenNothingAnswers() = runBlocking {
        assertEquals(ConnectionProblem.Unreachable("localhost:1"), fails<ConnectionProblem> { connector.find("http://localhost:1") })
    }

    @Test
    fun listsWebsites() = runBlocking {
        val websites = connector.websites(server.address(), server.ownerToken)
        assertEquals(setOf("demo-lumen", "demo-fable", "test-empty", "test-huge", "test-works"), websites.map { it.id }.toSet())
        assertEquals("JPY", websites.first { it.id == "test-huge" }.currency)
        assertEquals(listOf("demo-lumen"), connector.websites(server.address(), server.websiteKey).map { it.id })
        assertEquals(ConnectionProblem.TokenRefused, fails<ConnectionProblem> { connector.websites(server.address(), "ort_" + "a".repeat(48)) })
    }

    @Test
    fun pairsOnceAndSignsOut() = runBlocking {
        val code = server.dashboard("POST", "/api/account/pairing").required("code")
        val address = server.address("/workspace")
        val token = connector.pair(address, code, "Test phone")
        val client = Client(address, token)
        assertEquals(5, client.load(Endpoints.websites()).value.items.size)
        fails<ConnectionProblem> { connector.pair(address, code, "Another phone") }
        client.signOut()
        assertEquals(LoadProblem.SignedOut, fails<LoadProblem> { client.load(Endpoints.websites()) })
    }

    /** An OpenRev under a path, whose people sign in through a proxy: they have no password there, and never see its login. */
    @Test
    fun worksBehindAProxysSignIn() = runBlocking {
        for (person in listOf("olive", "mia")) {
            val cookie = "team=$person"
            for (path in listOf("/team", "/team/", "/team/account")) assertEquals(server.url + "/team", connector.find(server.url + path).address.url)
            val code = server.dashboard("POST", "/team/api/account/pairing", cookie).required("code")
            val link = PairingLink.of("openrev://connect?url=${server.url}/team&code=$code")
            assertNotNull(link)
            val info = connector.find(link!!.address)
            val token = connector.pair(info.address, link.code, "Test phone")
            val website = connector.websites(info.address, token).first()
            assertEquals("team.example", website.domain)

            val client = Client(info.address, token)
            val metrics = client.load(Endpoints.overview(Scope(website.id, Period.Today))).value
            assertEquals("Members don't see revenue unless the proxy says so", person == "mia", metrics.revenue == null)
            assertTrue(client.load(Endpoints.visitors(Scope(website.id, Period.Last7Days))).value.items.isEmpty())
            suspend fun tokens(): Int = (server.dashboard("GET", "/team/api/account/tokens", cookie)["tokens"] as JsonArray).size
            assertEquals(1, tokens())
            client.signOut()
            assertEquals(0, tokens())
            assertEquals(LoadProblem.SignedOut, fails<LoadProblem> { client.load(Endpoints.websites()) })
        }
    }

    /** An OpenRev that was deleted: it isn't OpenRev that says no, so the key and saved answers stay for now. */
    @Test
    fun aDeletedServerIsNotARefusal() = runBlocking {
        val client = server.client(path = "/gone")
        assertEquals(LoadProblem.Unreachable, fails<LoadProblem> { client.load(Endpoints.websites()) })
        assertEquals(LoadProblem.Unreachable, fails<LoadProblem> { client.signOut() })
    }

    /** The server adds the currency to the figures here, and next to them elsewhere. */
    @Test
    fun everyAnswerSaysItsCurrency() = runBlocking {
        val client = server.client()
        val scope = Scope("test-huge", Period.Last7Days)
        assertEquals("JPY", client.load(Endpoints.overview(scope)).report.currency)
        assertEquals("JPY", client.load(Endpoints.timeseries(scope)).report.currency)
        assertEquals("JPY", client.load(Endpoints.payments(scope)).report.currency)
        assertEquals("JPY", client.load(Endpoints.breakdown(ReportDimension.SOURCE, scope)).report.currency)
    }

    /** What the app limits itself to is what the server takes. */
    @Test
    fun filterLimits() = runBlocking {
        val client = server.client()
        fun scope(filters: Int) = Scope("demo-lumen", Period.Last7Days, (0 until filters).map { Filter(ReportDimension.PAGE, Filter.Match.IS_NOT, listOf("/$it")) })
        client.load(Endpoints.overview(scope(Scope.MAXIMUM_FILTERS)))
        fails<LoadProblem> { client.load(Endpoints.overview(scope(Scope.MAXIMUM_FILTERS + 1))) }
        val pages = client.load(Endpoints.breakdown(ReportDimension.PAGE, Scope("demo-lumen", Period.Last90Days))).value.items.map(BreakdownRow::value)
        assertTrue(pages.size >= 2)
        suspend fun visitors(others: Int): Long {
            val filter = Filter(ReportDimension.PAGE, Filter.Match.IS, (0 until others).map { "/no-$it" } + pages[0])
            return client.load(Endpoints.overview(Scope("demo-lumen", Period.Last90Days, listOf(filter)))).value.visitors
        }
        assertTrue(visitors(Scope.MAXIMUM_VALUES - 1) > 0)
        assertEquals(0, visitors(Scope.MAXIMUM_VALUES))
    }

    /** Reports about how the website is found: people without "Can see revenue" get them without money. */
    @Test
    fun discoveryWithoutRevenue() = runBlocking {
        val scope = Scope("demo-lumen", Period.Last90Days, listOf(Filter(ReportDimension.COUNTRY, "DE")))
        val owner = server.client()
        val viewer = server.client(server.viewerToken)
        val keywords = owner.load(Endpoints.searchKeywords(scope)).value.items
        assertTrue(keywords.size > 5 && keywords.any { (it.revenue ?: 0.0) > 0 })
        val seen = viewer.load(Endpoints.searchKeywords(scope)).value.items
        assertEquals(keywords.sumOf { it.clicks }, seen.sumOf { it.clicks })
        assertTrue(seen.all { (it.revenue ?: 0.0) == 0.0 })
        val social = viewer.load(Endpoints.social(scope)).value
        assertTrue(social.posts.isNotEmpty() && social.posts.all { (it.revenue ?: 0.0) == 0.0 })
        val viewersTotals = listOfNotNull(social.summary.x, social.summary.hackerNews)
        assertTrue(viewersTotals.isNotEmpty() && viewersTotals.all { (it.creditedRevenue ?: 0.0) == 0.0 })
        val ownersTotals = owner.load(Endpoints.social(scope)).value.summary
        assertTrue(listOfNotNull(ownersTotals.x, ownersTotals.hackerNews).sumOf { it.creditedRevenue ?: 0.0 } > 0)
        val crawlers = viewer.load(Endpoints.crawlers(scope)).value
        assertTrue(crawlers.summary.hits > 0 && (crawlers.summary.revenueFromAI ?: 0.0) == 0.0)
        assertTrue(viewer.load(Endpoints.notes(scope)).value.items.size >= 3)
        assertEquals("placement", viewer.load(Endpoints.goalProperties("signup", scope)).value.items.first().key)
        // A website without any of it.
        val empty = Scope("test-empty", Period.Last90Days)
        assertTrue(owner.load(Endpoints.searchKeywords(empty)).value.items.isEmpty())
        assertTrue(owner.load(Endpoints.social(empty)).value.isEmpty)
        assertEquals(0, owner.load(Endpoints.crawlers(empty)).value.summary.hits)
        assertTrue(owner.load(Endpoints.notes(empty)).value.items.isEmpty())
    }

    @Test
    fun websiteKeyCannotSignOut() = runBlocking {
        val client = server.client(server.websiteKey)
        fails<LoadProblem> { client.signOut() }
        assertEquals(1, client.load(Endpoints.websites()).value.items.size)
    }

    @Test
    fun viewerSeesNoRevenue() = runBlocking {
        val client = server.client(server.viewerToken)
        val scope = Scope("demo-lumen", Period.Last30Days)
        val overview = client.load(Endpoints.overview(scope))
        assertTrue(overview.value.visitors > 1000)
        assertNull(overview.value.revenue)
        assertNull(overview.report.previous?.revenue)
        assertTrue(client.load(Endpoints.timeseries(scope)).value.items.all { it.revenue == null && it.visitors > 0 })
        assertTrue(client.load(Endpoints.breakdown(ReportDimension.SOURCE, scope)).value.items.all { it.revenue == null })
        assertNull(client.load(Endpoints.realtime("demo-lumen")).value.payments)
        val glance = Glance.load(client, "demo-lumen")
        assertTrue(glance.revenue == null && glance.revenueBefore == null && glance.revenueToday.isEmpty() && glance.revenueYesterday.isEmpty())
        assertTrue(glance.visitors > 0 && glance.visitorsToday.isNotEmpty() && glance.conversionRate == null && glance.revenuePerVisitor == null)
        fails<LoadProblem> { client.load(Endpoints.payments(scope)) }
        fails<LoadProblem> { client.load(Endpoints.mrr(scope)) }
        fails<LoadProblem> { client.load(Endpoints.overview(Scope("demo-fable", Period.Today))) }
        Unit
    }

    @Test
    fun slowServerAnswers() = runBlocking {
        val took = measureTime { assertEquals(5, server.client(path = "/slow").load(Endpoints.websites()).value.items.size) }
        assertTrue("$took", took > 3.5.seconds)
    }

    @Test
    fun emptyAndHugeWebsites() = runBlocking {
        val client = server.client()
        val empty = Scope("test-empty", Period.Last30Days)
        assertEquals(0, client.load(Endpoints.overview(empty)).value.visitors)
        assertEquals(30, client.load(Endpoints.timeseries(empty)).value.items.size)
        assertTrue(client.load(Endpoints.breakdown(ReportDimension.SOURCE, empty)).value.items.isEmpty())
        assertTrue(client.load(Endpoints.funnels("test-empty")).value.items.isEmpty())
        assertEquals(0.0, client.load(Endpoints.mrr(empty)).value.summary.mrr, 0.0)
        val huge = client.load(Endpoints.overview(Scope("test-huge", Period.Last30Days))).value
        assertTrue(huge.visitors > 1_000_000_000)
        assertTrue((huge.revenue ?: 0.0) > 1e13)
    }

    @Test
    fun keepsAnswers() = runBlocking {
        val client = server.client(cache = ResponseCache(folder.root))
        val endpoint = Endpoints.overview(Scope("demo-lumen", Period.Yesterday))
        assertNull(client.saved(endpoint))
        val loaded = client.load(endpoint)
        assertEquals(loaded.value, client.saved(endpoint)?.value)
    }
}
