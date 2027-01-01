package com.crowdlinker.openrev

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.DeviceKind
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.HeatmapPages
import com.crowdlinker.openrev.kit.NoAnswer
import com.crowdlinker.openrev.kit.PairingLink
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Request
import com.crowdlinker.openrev.kit.Response
import com.crowdlinker.openrev.kit.Transport
import com.crowdlinker.openrev.kit.demo.DemoTransport
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.Sheet
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** What people do in the app, from signing in to leaving. */
@RunWith(AndroidJUnit4::class)
class FlowTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val server by lazy { LocalOpenRev() }

    @After fun stop() = server.close()

    private fun wait(tag: String) = rule.waitUntil(20_000) { rule.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    private fun waitForText(text: String) = rule.waitUntil(20_000) { count(text) > 0 }
    private fun count(text: String) = rule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().size
    private fun back() = rule.runOnUiThread { rule.activity.onBackPressedDispatcher.onBackPressed() }
    private fun demo(): Harness = Harness(rule).apply { window.open(app.sites.first()) }.show()

    private fun Harness.signIn(token: String = LocalOpenRev.TOKEN) {
        tap("connect")
        rule.onNodeWithTag("continue").assertIsNotEnabled()
        rule.onNodeWithTag("address").performTextInput(server.address)
        rule.onNodeWithTag("continue").performClick()
        wait("found")
        rule.onNodeWithTag("token").performTextInput(token)
        rule.onNodeWithTag("continue").performClick()
    }

    // Connecting

    @Test fun connectsByAddressAndToken() = Harness(rule, hasDemo = false).show().run {
        // What people paste has more around it.
        signIn("Bearer ${LocalOpenRev.TOKEN}\n")
        wait("headline")
        settle()
        assertNull(window.sheet)
        assertEquals(Account.Kind.PERSON, app.accounts.single().kind)
        assertEquals("http://${server.address}", app.accounts.single().address.url)
        assertEquals(DemoTransport.websites, app.accounts.single().websites)
        shot("connected")
    }

    /** On a small phone the keyboard leaves little room, and what's to be typed next must be in it. */
    @Test @Config(qualifiers = "w360dp-h330dp") fun showsTheTokenAboveTheKeyboard() = Harness(rule, hasDemo = false).show().run {
        tap("connect")
        rule.onNodeWithTag("address").performScrollTo().performTextInput(server.address)
        rule.onNodeWithTag("continue").performScrollTo().performClick()
        wait("token")
        settle()
        shot("connect-small")
        rule.onNodeWithTag("token").assertIsDisplayed().assertIsFocused()
        val field = rule.onNodeWithTag("token").fetchSemanticsNode()
        assertEquals("All of it", field.size.height.toFloat(), field.boundsInRoot.height, 1f)
        // What's wrong with it has to be seen too.
        rule.onNodeWithTag("token").performTextInput("not a token")
        rule.onNodeWithTag("token").performImeAction()
        wait("connection-problem")
        settle()
        shot("connect-small-problem")
        val problem = rule.onNodeWithTag("connection-problem").assertIsDisplayed().fetchSemanticsNode()
        assertEquals("All of it", problem.size.height.toFloat(), problem.boundsInRoot.height, 1f)
    }

    @Test fun refusesAWrongToken() = Harness(rule, hasDemo = false).show().run {
        signIn("ort_" + "c".repeat(48))
        wait("connection-problem")
        assertTrue(app.accounts.isEmpty())
        shot("wrong-token")
    }

    @Test fun explainsAWrongAddress() = Harness(rule, hasDemo = false).show().run {
        tap("connect")
        rule.onNodeWithTag("address").performTextInput("not an address")
        tap("continue")
        wait("connection-problem")
        shot("wrong-address")
    }

    @Test fun asksBeforePairing() = Harness(rule, hasDemo = false).show().run {
        val code = "ab".repeat(20)
        server.codes = setOf(code)
        window.sheet = Sheet.Pair(checkNotNull(PairingLink.of("openrev://connect?url=http%3A%2F%2F${server.address}&code=$code")))
        wait("pair")
        assertEquals("Nothing is sent before someone agrees", 0, server.requests.size)
        shot("pair")
        rule.onNodeWithTag("pair").performClick()
        wait("headline")
        assertTrue(app.accounts.single().isPaired)
        assertEquals(LocalOpenRev.PAIRED, store.token(app.accounts.single()))
    }

    @Test fun saysWhenACodeIsOld() = Harness(rule, hasDemo = false).show().run {
        window.sheet = Sheet.Pair(PairingLink("http://${server.address}", "cd".repeat(20)))
        wait("pair")
        rule.onNodeWithTag("pair").performClick()
        wait("connection-problem")
        assertTrue(count("expired") > 0)
        // It can't work a second time.
        assertEquals(0, rule.onAllNodesWithTag("pair").fetchSemanticsNodes().size)
        rule.onNodeWithTag("scan-again").assertIsDisplayed()
        assertTrue(app.accounts.isEmpty())
        shot("pair-expired")
    }

    @Test fun demoWorksWithoutAServer() = Harness(rule, hasDemo = false, transport = { throw NoAnswer(NoAnswer.Reason.OFFLINE) }).show().run {
        tap("demo")
        wait("headline")
        assertEquals(Account.Kind.DEMO, app.accounts.single().kind)
    }

    @Test fun signsOutOnTheServerToo() = Harness(rule, hasDemo = false).show().run {
        server.codes = setOf("ef".repeat(20))
        window.sheet = Sheet.Pair(PairingLink("http://${server.address}", "ef".repeat(20)))
        wait("pair")
        rule.onNodeWithTag("pair").performClick()
        wait("headline")
        window.sheet = Sheet.Settings
        wait("disconnect")
        rule.onNodeWithTag("disconnect").performClick()
        wait("leave")
        val account = app.accounts.single()
        rule.onNodeWithTag("leave").performClick()
        wait("welcome")
        rule.waitUntil(20_000) {
            rule.waitForIdle()
            "DELETE /api/v1/pair" in server.requests
        }
        assertNull(store.token(account))
    }

    // Looking around

    @Test fun drillsDownAndComesBack() = demo().run {
        rule.onNode(hasTestTag("row") and hasContentDescription("Google", substring = true)).performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        settle()
        val route = window.stack(AppSection.TODAY).last().route
        assertTrue("$route", route is Route.Segment && route.filters.single().dimension == ReportDimension.SOURCE)
        rule.onNodeWithTag("reports").assertIsDisplayed()
        back()
        settle()
        rule.onNodeWithTag("today").assertIsDisplayed()
        // From another tab, back leads to Today before it leaves the app.
        tap("section-visitors")
        back()
        settle()
        assertEquals(AppSection.TODAY, window.section)
        assertFalse(rule.activity.onBackPressedDispatcher.hasEnabledCallbacks())
    }

    @Test fun choosesAPeriod() = demo().run {
        tap("section-reports")
        tap("period")
        shot("period-menu")
        rule.onNodeWithText("Last 7 days").performClick()
        settle()
        assertEquals(Period.Last7Days, window.reports.period)
        tap("period")
        rule.onNodeWithText("Choose days…").performClick()
        rule.waitForIdle()
        shot("choose-days")
        rule.onNodeWithText("Show").performClick()
        settle()
        assertTrue(window.reports.period is Period.Custom)
        // The section next to it has the same period.
        tap("section-visitors")
        assertTrue(count("Last 7 days") == 0)
    }

    @Test fun filtersEverything() = demo().run {
        tap("section-reports")
        tap("filter")
        rule.onNodeWithTag("filter-country").performScrollTo().performClick()
        settle()
        rule.onNodeWithTag("use").assertIsNotEnabled()
        rule.onAllNodesWithTag("value").onFirst().performClick()
        rule.waitForIdle()
        rule.onAllNodesWithTag("value").onFirst().assertIsSelected()
        rule.onNodeWithTag("use").performClick()
        settle()
        assertEquals(listOf("US"), window.reports.filters.single().values)
        shot("filtered")
    }

    @Test fun switchesWebsites() = demo().run {
        val other = app.sites[1]
        tap("websites")
        tap("website-${other.website.id}")
        assertEquals(other.id, window.siteId)
        assertNull(window.sheet)
        waitForText("€")
    }

    @Test fun findsAVisitor() = demo().run {
        tap("section-visitors")
        rule.onNodeWithTag("search").performTextInput("zzzz")
        waitForText("Nobody matches")
        shot("nobody-matches")
    }

    /** What someone has looked at is forgotten with the OpenRev it's from, and only then. */
    @Test fun forgetsOpenedTests() = demo().run {
        val demo = app.accounts.single()
        val decided = runBlocking { app.sites.first().client.load(Endpoints.tests(app.sites.first().websiteId)).value.items.first { it.isNews() } }
        val other = demo.copy(id = "another")
        app.opened(decided, demo)
        app.opened(decided, other)
        MainScope().launch { app.remove(demo) }
        rule.waitUntil(20_000) { rule.waitForIdle(); app.accounts.isEmpty() }
        assertFalse(app.hasOpened(decided, demo))
        assertTrue(app.hasOpened(decided, other))
    }

    @Test fun leavesTheDemo() = demo().run {
        tap("websites")
        window.sheet = Sheet.Settings
        wait("disconnect")
        rule.onNodeWithTag("disconnect").performClick()
        wait("leave")
        shot("disconnect")
        rule.onNodeWithTag("leave").performClick()
        wait("welcome")
        assertTrue(app.accounts.isEmpty())
    }

    // When something is missing

    @Test fun hidesRevenueFromWhoMayNotSeeIt() = Harness(rule, hasDemo = false).show().run {
        server.hidesRevenue = true
        signIn()
        waitForText("Visitors today")
        settle()
        assertEquals(0, rule.onAllNodesWithTag("section-revenue").fetchSemanticsNodes().size)
        tap("section-reports")
        assertEquals(0, rule.onAllNodesWithTag("metric-revenue").fetchSemanticsNodes().size)
        assertEquals(0, count("$"))
        shot("viewer")
    }

    @Test fun saysWhenSignedOut() = Harness(rule, hasDemo = false).show().run {
        signIn()
        wait("headline")
        settle()
        server.isRefusing = true
        window.refresh()
        wait("problem")
        shot("signed-out")
    }

    @Test fun showsSavedFiguresWhenTheServerIsGone() = Harness(rule, hasDemo = false).show().run {
        signIn()
        wait("headline")
        settle()
        server.close()
        window.refresh()
        wait("status")
        assertTrue(count("$") > 0)
        shot("offline")
    }

    @Test fun explainsOneFailure() {
        val transport = Transport { request -> if ("/funnels" in request.url || "overview" in request.url) throw NoAnswer(NoAnswer.Reason.OFFLINE) else DemoTransport.shared.send(request) }
        Harness(rule, transport, hasDemo = false).run {
            kotlinx.coroutines.runBlocking { app.add(Account(address = DemoTransport.address, kind = Account.Kind.PERSON, websites = DemoTransport.websites), LocalOpenRev.TOKEN) }
            show()
            wait("problem")
            shot("offline-first")
        }
    }

    // Changes

    private fun changing(transport: Transport): Harness = Harness(rule, transport, hasDemo = false).apply {
        kotlinx.coroutines.runBlocking { app.add(Account(address = DemoTransport.address, kind = Account.Kind.PERSON, websites = DemoTransport.websites), LocalOpenRev.TOKEN) }
        window.open(app.sites.first())
        show()
    }

    @Test fun stopsATestOnlyAfterAQuestion() {
        val own = DemoTransport()
        val changes = mutableListOf<String>()
        val transport = Transport { request ->
            if (request.method != "GET") synchronized(changes) { changes += request.method + " " + request.url.substringAfter("/api/v1/").substringBefore('?') }
            own.send(request)
        }
        changing(transport).run {
            tap("section-more")
            tap("place-tests")
            tap("test-shorter-signup")
            rule.onNodeWithTag("change-test").performScrollTo().performClick()
            wait("confirm")
            assertTrue("Nothing happens before the answer", changes.isEmpty())
            shot("stop-question")
            rule.onNodeWithText("Cancel").performClick()
            rule.waitForIdle()
            assertTrue(changes.isEmpty())
            rule.onNodeWithTag("change-test").performScrollTo().performClick()
            wait("confirm")
            rule.onNodeWithTag("confirm").performClick()
            settle()
            rule.waitUntil(20_000) { rule.onAllNodesWithTag("change-test").fetchSemanticsNodes().isEmpty() }
            assertEquals(listOf("POST tests/shorter-signup/stop"), changes)
            shot("stopped")
        }
    }

    /** A server's own sections: a card on Today, a heading in More, and a page with a button that asks first. */
    @Test fun showsWhatTheServerBringsAlong() {
        val list = """[{"id":"a","title":"Example","to":"/example","icon":"bulb","badge":2,"today":{"type":"card","tone":"needs","title":"Something is waiting","text":"Have a look when you have a minute.","to":"/example"}}]"""
        val page = """{"title":"Example","blocks":[{"type":"card","tone":"needs","label":"Waiting","title":"Is this right?","text":"One sentence about it.","about":"lumen.example"},
            {"type":"actions","items":[{"to":"/example/yes","label":"Yes","style":"main","send":{"answer":"yes"}},
            {"to":"/example/no","label":"Not now","style":"danger","fields":[{"name":"why","type":"text","label":"Why?","max":200},{"name":"until","type":"date","label":"Until"},
            {"name":"how","type":"choice","label":"How","options":[{"value":"a","label":"Quietly","hint":"Nobody hears of it"},{"value":"b","label":"Loudly"}]},{"name":"again","type":"switch","label":"Ask again","value":"on"}],"ask":{"title":"Sure?","text":"It waits then.","yes":"Wait"}}]},
            {"type":"heading","text":"So far"},{"type":"numbers","items":[{"label":"First","value":"12"},{"label":"Second","value":"3 of 4"}]},{"type":"list","numbered":true,"items":["One thing","Another thing"]},
            {"type":"copy","label":"To copy","text":"Some words"},{"type":"rows","items":[{"title":"A row","text":"More about it","label":{"text":"Done","tone":"good"},"to":"/example/row"},{"title":"Another row"}]},
            {"type":"text","style":"quiet","text":"A last word."}]}"""
        val sent = mutableListOf<String>()
        fun answer(data: String) = Response(200, """{"status":"success","data":$data}""".encodeToByteArray())
        val transport = Transport { request ->
            val path = request.url.substringBefore('?')
            when {
                request.method == "POST" -> {
                    synchronized(sent) { sent += path.substringAfter("/sections") + " " + request.body?.decodeToString() }
                    if (path.endsWith("/yes")) answer("""{"message":"Noted. Thank you."}""") else Response(409, """{"status":"error","error":{"code":409,"message":"Someone else answered already."}}""".encodeToByteArray())
                }
                path.endsWith("/sections") -> answer(list)
                "/sections/" in path -> answer(page)
                else -> DemoTransport.shared.send(request)
            }
        }
        changing(transport).run {
            shot("server-today")
            tap("section-more")
            shot("server-more")
            tap("place-server-a")
            shot("server-section")
            rule.onAllNodesWithTag("section-action").onFirst().performScrollTo().performClick()
            rule.waitUntil(20_000) { rule.onAllNodesWithTag("section-said").fetchSemanticsNodes().isNotEmpty() }
            settle()
            assertEquals(listOf("""/example/yes {"answer":"yes"}"""), sent)
            rule.onNodeWithText("Noted. Thank you.").assertIsDisplayed()
            rule.onAllNodesWithTag("section-action")[1].performScrollTo().performClick()
            wait("section-go")
            shot("server-fields")
            rule.onNodeWithTag("section-go").performClick()
            wait("confirm")
            assertEquals("Nothing happens before the answer", 1, sent.size)
            rule.onNodeWithTag("confirm").performClick()
            rule.waitUntil(20_000) { sent.size == 2 }
            rule.waitUntil(20_000) { rule.onAllNodesWithText("Someone else answered already.").fetchSemanticsNodes().isNotEmpty() }
            for (part in listOf("/example/no {", """"why":""""", """"until":"20""", """"how":"a"""", """"again":"on"""")) assertTrue(sent[1], part in sent[1])
            shot("server-refused")
        }
    }

    /** The server says who may watch, and where to allow it. */
    @Test fun showsWhyItCantWatch() {
        val words = "Connect this phone again and tick the box."
        val transport = Transport { request ->
            // The list of pages with a heatmap is for every key.
            if (listOf("/recordings", "/heatmaps/page").any { it in request.url }) Response(403, """{"status":"error","error":{"code":403,"message":"$words"}}""".encodeToByteArray())
            else DemoTransport.shared.send(request)
        }
        changing(transport).run {
            tap("section-more")
            tap("place-recordings")
            rule.onNodeWithText(words).assertIsDisplayed()
            shot("recordings-refused")
            tap("section-more")
            tap("place-heatmaps")
            rule.onNodeWithText(words).assertIsDisplayed()
        }
    }

    /** Two pages can read the same: each opens its own heatmap. */
    @Test fun opensPagesWithAHiddenAddress() {
        val asked = mutableListOf<String>()
        val visits = mutableListOf<String>()
        val pages = listOf("first", "second").joinToString(",") { """{"id":"$it","path":"/bye/[email]","page_views":61,"few":false}""" }
        val transport = Transport { request ->
            when {
                "/heatmaps/page" in request.url -> {
                    asked += request.url
                    DemoTransport.shared.send(Request(request.url.replace(Regex("page=(first|second)"), "path=%2Fpricing"), request.method, request.headers, request.body))
                }
                "/recordings" in request.url && "page=" in request.url -> DemoTransport.shared.send(request).also { visits += request.url }
                "/heatmaps" in request.url -> Response(200, """{"status":"success","data":{"on":true,"pages":[$pages]}}""".encodeToByteArray())
                else -> DemoTransport.shared.send(request)
            }
        }
        changing(transport).run {
            tap("section-more")
            tap("place-heatmaps")
            rule.onAllNodesWithTag("heatmap-link")[1].performScrollTo().performClick()
            wait("device")
            assertTrue("$asked", asked.isNotEmpty() && asked.all { "page=second" in it && "path=" !in it })
            tap("watch-visits")
            rule.onNodeWithText("Visits that saw /bye/[email]").assertIsDisplayed()
            assertTrue("$visits", visits.isNotEmpty() && visits.all { "page=second" in it })
        }
    }

    /** Where phones weren't recorded, the other devices are one tap away. */
    @Test fun offersOtherDevices() {
        demo().run {
            window.section = AppSection.MORE
            window.go(Route.Visits(HeatmapPages.Address("/nowhere"), DeviceKind.DESKTOP))
            settle()
            rule.onNodeWithText("No recordings from computers").assertIsDisplayed()
            tap("all-devices")
            rule.onNodeWithText("No recordings").assertIsDisplayed()
        }
    }

    @Test fun olderServersShowWhatTheyHave() {
        val transport = Transport { request ->
            if (listOf("/health", "/tests", "/forms", "/speed", "/profit", "/timing", "/recordings", "/heatmaps").any { it in request.url }) Response(404, """{"error":"Not found"}""".encodeToByteArray())
            else DemoTransport.shared.send(request)
        }
        changing(transport).run {
            tap("section-more")
            for (place in listOf("health", "speed", "tests", "forms", "recordings", "heatmaps")) assertEquals(place, 0, rule.onAllNodesWithTag("place-$place").fetchSemanticsNodes().size)
            rule.onNodeWithTag("place-funnels").assertIsDisplayed()
            shot("more-older")
            tap("section-revenue")
            assertEquals(0, rule.onAllNodesWithTag("profit-card").fetchSemanticsNodes().size)
        }
    }

    // For everyone

    @Test fun chartsSpeakTheirFigures() = demo().run {
        tap("section-reports")
        val chart = rule.onNodeWithTag("chart").fetchSemanticsNode()
        assertNotNull(chart.config.getOrElseNullable(SemanticsProperties.ProgressBarRangeInfo) { null })
        rule.onNodeWithTag("chart").performSemanticsAction(SemanticsActions.SetProgress) { assertTrue(it(3f)) }
        rule.waitForIdle()
        val said = rule.onNodeWithTag("chart").fetchSemanticsNode().config[SemanticsProperties.StateDescription]
        assertTrue(said, said.any(Char::isDigit))
        shot("chart-selection")
    }

    /** Android asks for 48dp, and Compose adds room around smaller things. */
    @Test fun everythingIsLargeEnoughToTouch() = demo().run {
        for (section in AppSection.entries) {
            tap("section-${section.name.lowercase()}")
            val least = with(rule.density) { 47.dp.toPx() }
            val screen = rule.onNodeWithTag(section.name.lowercase()).fetchSemanticsNode().boundsInRoot
            for (node in rule.onAllNodes(hasClickAction() and SemanticsMatcher("has a role") { true }).fetchSemanticsNodes()) {
                val bounds = node.touchBoundsInRoot
                // Cut off at the edge.
                if (node.boundsInRoot.top <= screen.top || node.boundsInRoot.bottom >= screen.bottom || node.boundsInRoot.height < 1) continue
                assertTrue("${section.title}: ${node.config} is $bounds", bounds.height >= least || node.size.height >= least || bounds.width >= least * 4)
            }
        }
    }
}
