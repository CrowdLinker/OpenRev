package io.github.crowdlinker.openrev

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

internal class ClientTest {
    private val app = FakeApp()

    @After
    fun close() = app.close()

    /** Google Play, answering when the test says so. */
    private class FakePlay : ReferrerSource {
        var asked = 0
        private lateinit var done: (Referrer?, Boolean) -> Unit

        fun answer(text: String?, askAgain: Boolean, clickedAt: Long? = null) = done(text?.let { Referrer(it, clickedAt) }, askAgain)

        override fun read(done: (referrer: Referrer?, askAgain: Boolean) -> Unit) {
            asked++
            this.done = done
        }
    }

    private fun JSONObject.visitor() = getString("visitorId")

    @Test
    fun aNewInstallsFirstScreenWaitsForTheReferrer() {
        val play = FakePlay()
        val client = app.launch(referrer = play)
        client.identify("usr_1", null, null, null, null)
        client.screen("Home")
        var id: String? = null
        client.visitorId { id = it }
        app.loop.advance(1000)
        assertEquals("events wait for the referrer", 0, app.server.requests)
        assertNull(id)
        play.answer("utm_source=google-play&_or_vid=visitor-web-0001", false)
        assertEquals("visitor-web-0001", id)
        assertEquals(listOf("visitor-web-0001", "visitor-web-0001"), app.server.events.map { it.visitor() })
        assertEquals(
            listOf("app://com.example.app/?utm_source=google-play", "app://com.example.app/Home"),
            app.server.events.map { it.getString("href") },
        )
        assertEquals(1, app.server.events.map { it.getString("sessionId") }.distinct().size)
        app.kill()
        app.launch(referrer = play)
        assertEquals("asked once per install", 1, play.asked)
    }

    @Test
    fun aLinkWithoutACampaignLeavesTheOneAHeldEventCarries() {
        val play = FakePlay()
        val client = app.launch(referrer = play)
        client.handleUrl("https://example.com/open?utm_source=email")
        client.screen("Home")
        client.handleUrl("https://example.com/open?_or_vid=visitor-web-0001")
        play.answer(null, false)
        assertEquals(listOf("app://com.example.app/Home?utm_source=email"), app.server.events.map { it.getString("href") })
        assertEquals(listOf("visitor-web-0001"), app.server.events.map { it.visitor() })
    }

    @Test
    fun optingOutWhileTheStorageCantBeReadIsRemembered() {
        app.launch().screen("Home")
        app.kill()
        val state = File(app.folder, "state.json")
        val saved = state.readText()
        state.delete()
        state.mkdir() // exists, but can't be read
        val client = app.launch()
        client.setOptOut(true)
        state.delete()
        state.writeText(saved)
        client.screen("Secret")
        app.kill()
        app.launch().screen("Secret")
        assertEquals(listOf("app://com.example.app/Home"), app.server.names)
    }

    @Test
    fun aNameAmongThePropertiesIsKept() {
        app.launch().identify("usr_1", null, null, null, JSONObject().put("name", "Ada"))
        assertEquals("Ada", app.server.events.single().getJSONObject("props").getString("name"))
    }

    @Test
    fun aSlowGooglePlayDoesntHoldEventsBackForLong() {
        val play = FakePlay()
        app.launch(referrer = play).screen("Home")
        app.loop.advance(4999)
        assertEquals(0, app.server.requests)
        app.loop.advance(1)
        assertEquals(1, app.server.events.size)
        // Late, but still the same person from here on.
        play.answer("_or_vid=visitor-web-0002", false)
        app.client!!.screen("Next")
        assertEquals("visitor-web-0002", app.server.events.last().visitor())
    }

    @Test
    fun asksAgainOnlyWhenGooglePlayWasBusy() {
        val play = FakePlay()
        app.launch(referrer = play)
        play.answer(null, true)
        app.kill()
        app.launch(referrer = play)
        play.answer(null, false)
        app.kill()
        app.launch(referrer = play)
        assertEquals(2, play.asked)
    }

    @Test
    fun eventsMadeWhileWaitingForTheReferrerSurviveAKill() {
        app.launch(referrer = FakePlay()).screen("Home")
        app.kill()
        app.launch()
        assertEquals(listOf("app://com.example.app/Home"), app.server.names)
    }

    private val installs get() = app.server.events.filter { it.getString("type") == "install" }

    private fun times() = InstallTimes(app.loop.time - 60_000, app.loop.time - 60_000)

    @Test
    fun reportsAnInstallOnceWithWhatGooglePlaySays() {
        val play = FakePlay()
        app.launch(referrer = play, times = times()).screen("Home")
        play.answer("utm_source=newsletter&utm_campaign=june", false, 1_749_999_000_000)
        assertEquals(listOf("pageview", "install"), app.server.events.map { it.getString("type") })
        val install = installs.single().getJSONObject("install")
        assertTrue(Client.isId(install.getString("id")))
        assertEquals("utm_source=newsletter&utm_campaign=june", install.getString("referrer"))
        assertEquals(1_749_999_000_000, install.getLong("clickedAt"))
        assertEquals(1_750_000_000_000 - 60_000, install.getLong("installedAt"))
        assertEquals(1_750_000_000_000 - 60_000, install.getLong("updatedAt"))
        app.kill()
        app.launch(referrer = play, times = times()).screen("Home")
        assertEquals("once", 1, installs.size)
    }

    @Test
    fun theInstallWaitsForASlowGooglePlay() {
        val play = FakePlay()
        app.launch(referrer = play, times = times()).screen("Home")
        app.loop.advance(60_000)
        assertEquals(listOf("pageview"), app.server.events.map { it.getString("type") })
        app.kill()
        app.launch(referrer = play, times = times())
        play.answer("utm_source=newsletter", false)
        assertEquals("utm_source=newsletter", installs.single().getJSONObject("install").getString("referrer"))
    }

    @Test
    fun whenGooglePlayWasBusyTheReferrerFollowsForTheSameInstall() {
        val play = FakePlay()
        app.launch(referrer = play, times = times())
        play.answer(null, true)
        app.kill()
        app.launch(referrer = play, times = times())
        play.answer("utm_source=newsletter", false)
        val sent = installs.map { it.getJSONObject("install") }
        assertEquals(listOf("", "utm_source=newsletter"), sent.map { it.optString("referrer") })
        assertEquals(1, sent.map { it.getString("id") }.distinct().size)
    }

    private val state get() = File(app.folder, "state.json")
    private fun savedInstall() = JSONObject(state.readText()).getJSONObject("install")
    private val clickIdKept get() = app.folder.walk().any { it.isFile && "click-id-1" in it.readText() }

    private fun installFrom(referrer: String) = FakePlay().also {
        app.launch(referrer = it, times = times())
        it.answer(referrer, false, 1_749_999_000_000)
    }

    @Test
    fun theReferrerIsNotKeptOnceOpenRevHasIt() {
        installFrom("gclid=click-id-1")
        app.client!!.screen("Home")
        assertEquals("gclid=click-id-1", installs.single().getJSONObject("install").getString("referrer"))
        assertFalse(clickIdKept)
        assertFalse(savedInstall().getJSONObject("facts").has("clickedAt"))
        // The rest is still there for a link that names the visitor.
        app.client!!.handleUrl("https://example.com/open?_or_vid=visitor-web-0001")
        val again = installs.last().getJSONObject("install")
        assertEquals(2, installs.size)
        assertEquals(installs.first().getJSONObject("install").getString("id"), again.getString("id"))
        assertEquals(setOf("id", "installedAt", "updatedAt"), again.keys().asSequence().toSet())
    }

    @Test
    fun theReferrerStaysUntilTheReportIsAccepted() {
        // Without a network, busy, a sign-in page, refused.
        for (mode in listOf("offline", "503", "html", "202", "403")) {
            FakeApp().use { phone ->
                phone.server.mode = mode
                val play = FakePlay()
                val times = InstallTimes(phone.loop.time - 60_000, phone.loop.time - 60_000)
                phone.launch(referrer = play, times = times)
                play.answer("gclid=click-id-1", false)
                repeat(2) {
                    val saved = JSONObject(File(phone.folder, "state.json").readText()).getJSONObject("install")
                    assertEquals(mode, "gclid=click-id-1", saved.getJSONObject("facts").optString("referrer"))
                    phone.kill()
                    phone.launch(referrer = play, times = times)
                }
            }
        }
    }

    @Test
    fun aReferrerThatAnOlderVersionLeftGoesAtTheNextLaunch() {
        installFrom("gclid=click-id-1").also { app.client!!.screen("Home") }
        app.kill()
        val old = JSONObject(state.readText())
        old.getJSONObject("install").apply {
            remove("unanswered")
            getJSONObject("facts").put("referrer", "gclid=click-id-1")
        }
        state.writeText(old.toString())
        // Still to be sent when the app was updated.
        val waiting = JSONObject(installs.single().toString())
        val event = File(app.folder, "events/${Store.key(99, waiting.getString("id"))}.json").apply { writeText(waiting.toString()) }
        app.server.mode = "offline"
        app.launch(times = times())
        assertTrue(savedInstall().getJSONObject("facts").has("referrer"))
        app.kill()
        event.delete()
        app.launch(times = times())
        assertFalse(clickIdKept)
    }

    @Test
    fun aReportFromBeforeTheReferrerWasKnownDoesNotDropIt() {
        val play = FakePlay()
        app.launch(referrer = play, times = times())
        app.server.mode = "offline"
        play.answer(null, true)
        app.client!!.setInstallReferrer("gclid=click-id-1")
        app.server.mode = "ok"
        app.server.poison = ""
        app.loop.advance(120_000)
        assertEquals(listOf("", "gclid=click-id-1"), installs.map { it.getJSONObject("install").optString("referrer") })
        assertFalse(savedInstall().getJSONObject("facts").has("referrer"))
    }

    @Test
    fun aLinkThatNamesTheVisitorReportsTheInstallAgain() {
        val client = app.launch(times = times())
        client.handleUrl("https://example.com/open?_or_vid=visitor-web-0001")
        client.handleUrl("https://example.com/open?_or_vid=visitor-web-0001")
        assertEquals(2, installs.size)
        assertEquals("visitor-web-0001", installs.last().visitor())
        assertEquals(1, installs.map { it.getJSONObject("install").getString("id") }.distinct().size)
        assertEquals("another event, or the server would take it for a repeat", 2, installs.map { it.getString("id") }.distinct().size)
    }

    @Test
    fun theInstallLeavesTheCampaignToTheNextEvent() {
        val client = app.launch(times = times())
        client.handleUrl("https://example.com/open?_or_vid=visitor-web-0001&utm_source=email")
        client.screen("Home")
        client.screen("Next")
        assertEquals(
            listOf("", "/?utm_source=email", "/Home?utm_source=email", "/Next").map { "app://com.example.app" + it.ifEmpty { "/" } },
            app.server.events.map { it.getString("href") },
        )
        assertEquals("the same visit", 1, app.server.events.drop(1).map { it.getString("sessionId") }.distinct().size)
    }

    @Test
    fun anAppThatHadTheSdkBeforeReportsNoInstall() {
        app.launch().screen("Home")
        app.kill()
        app.launch(times = times()).screen("Home")
        assertEquals(0, installs.size)
    }

    @Test
    fun anInstallCountsWhenTheyOptIn() {
        app.server.mode = "offline"
        val client = app.launch(times = times())
        client.setOptOut(true)
        app.server.mode = "ok"
        app.kill()
        app.launch(times = times()).screen("Home")
        assertEquals(0, app.server.events.size)
        app.client!!.setOptOut(false)
        assertEquals(1, installs.size)
        app.client!!.setOptOut(false)
        assertEquals(1, installs.size)
    }

    @Test
    fun anInstallSurvivesAnOptOutWhileTheStorageCantBeRead() {
        app.server.mode = "offline"
        app.launch(times = times())
        app.kill()
        app.server.mode = "ok"
        val state = File(app.folder, "state.json")
        val saved = state.readText()
        state.delete()
        state.mkdir() // exists, but can't be read
        val client = app.launch(times = times())
        client.setOptOut(true)
        state.delete()
        state.writeText(saved)
        client.screen("Secret")
        assertEquals(0, app.server.events.size)
        client.setOptOut(false)
        assertEquals(1, installs.size)
    }

    @Test
    fun whatWasLeftForAnotherWebsiteIsDropped() {
        app.server.mode = "offline"
        app.launch().track("old", null)
        app.kill()
        app.server.mode = "ok"
        app.launch(info = FakeApp.infoFor("site5678")).track("new", null)
        assertEquals(listOf("new"), app.server.names)
        assertEquals(emptyList<String>(), File(app.folder, "events").list()!!.toList())
    }

    @Test
    fun respectsRetryAfter() {
        val client = app.launch()
        app.server.mode = "503"
        app.server.retryAfter = 120.0
        client.track("a", null)
        app.server.mode = "ok"
        client.track("b", null)
        app.loop.advance(119_000)
        assertEquals(1, app.server.requests)
        app.loop.advance(2_000)
        assertEquals(listOf("a", "b"), app.server.names)
    }

    @Test
    fun aMovedClockCannotStopSending() {
        val client = app.launch()
        app.server.mode = "503"
        app.server.retryAfter = 120.0
        client.track("a", null)
        app.server.mode = "ok"
        app.loop.time -= 365 * 86_400_000L
        client.track("b", null)
        assertEquals(listOf("a", "b"), app.server.names)
    }

    @Test
    fun dropsAnEventTheServerKeepsFailingOn() {
        val client = app.launch()
        app.server.poison = "bad"
        for (name in listOf("bad", "a", "b", "c")) client.track(name, null)
        val before = app.server.requests
        client.track("d", null)
        assertEquals("the bad event is gone", before + 1, app.server.requests)
        assertEquals(listOf("a", "b", "c", "d"), app.server.names)
    }

    @Test
    fun anOutageLosesNothing() {
        val client = app.launch()
        app.server.mode = "500"
        repeat(10) { client.track("e$it", null) }
        app.loop.advance(3_600_000)
        app.server.mode = "ok"
        app.loop.advance(300_000)
        assertEquals((0 until 10).map { "e$it" }, app.server.names)
    }

    @Test
    fun callsFromManyThreadsAreAllCountedOnce() {
        val loop = ThreadLoop { throw it }
        val client = Client(FakeApp.INFO, Store { app.folder }, app.server, loop)
        client.start()
        (0 until 10).map { t -> thread { repeat(30) { client.track("e$t-$it", null) } } }.forEach { it.join() }
        val done = CountDownLatch(1)
        // Every event needs two turns of the loop at most once all calls are in.
        fun settle(turns: Int) {
            loop.post { if (turns == 0) done.countDown() else settle(turns - 1) }
        }
        settle(1000)
        assertTrue(done.await(20, TimeUnit.SECONDS))
        assertEquals(300, app.server.names.distinct().size)
        assertEquals(300, app.server.events.size)
        assertEquals(1, app.server.events.map { it.getString("sessionId") }.distinct().size)
    }

    @Test
    fun damagedFilesDontStopTracking() {
        val events = File(app.folder, "events")
        app.launch()
        app.server.mode = "offline"
        app.client!!.track("kept", null)
        app.kill()
        File(events, "000000000000-broken.json").writeText("{")
        File(events, "000000000009-half.json.tmp").writeText("{}")
        app.server.mode = "ok"
        app.launch()
        assertEquals(listOf("kept"), app.server.names)
        assertEquals(emptyList<String>(), events.list()!!.toList())
        app.kill()
        File(app.folder, "state.json").writeText("not json")
        app.launch().track("again", null)
        assertEquals(listOf("kept", "again"), app.server.names)
    }

    @Test
    fun aFolderThatCannotBeWrittenDoesntStopTracking() {
        val file = File(app.folder, "a-file").apply { writeText("") }
        val client = Client(FakeApp.INFO, Store { File(file, "openrev") }, app.server, FakeLoop())
        client.start()
        client.track("a", null)
        assertEquals(listOf("a"), app.server.names)
    }

    @Test
    fun propertyValues() {
        assertEquals("a", propertyValue("a"))
        assertEquals(true, propertyValue(true))
        assertEquals(3, propertyValue(3))
        assertEquals(9.5, propertyValue(9.5))
        assertEquals(0.1, propertyValue(0.1f))
        assertEquals("NaN", propertyValue(Double.NaN))
        assertEquals("9007199254740993", propertyValue(9_007_199_254_740_993))
        assertEquals("MINUTES", propertyValue(TimeUnit.MINUTES))
        assertEquals(JSONObject.NULL, propertyValue(null))
        assertEquals(1000, (propertyValue("x".repeat(5000)) as String).length)
        assertNull(properties(emptyMap()))
    }

    @Test
    fun addresses() {
        assertEquals("https://analytics.example.com/api/events", endpointOf("https://analytics.example.com//").toString())
        assertEquals("http://localhost:3000/stats/api/events", endpointOf(" http://localhost:3000/stats ").toString())
        for (bad in listOf("", "analytics.example.com", "ftp://example.com", "https://")) assertNull(bad, endpointOf(bad))
    }

    @Test
    fun namesScreensAfterRoutes() {
        assertEquals("home", screenNameOfRoute("home"))
        assertEquals("book", screenNameOfRoute("book/{id}?tab={tab}"))
        assertEquals("settings/billing", screenNameOfRoute("settings/billing"))
        assertEquals("Book", screenNameOfRoute("com.example.app.Book/{id}"))
        assertEquals("/", screenNameOfRoute("{id}"))
    }

    @Test
    fun aRecreatedActivityDoesntRecordItsScreenAgain() {
        var now = 0L
        val screens = ScreenGuard { now }
        assertTrue(screens.isNew("Home"))
        assertTrue("opening it again counts", screens.isNew("Home"))
        screens.recreating()
        now += 500
        assertEquals(false, screens.isNew("Home"))
        assertTrue(screens.isNew("Settings"))
        assertTrue(screens.isNew("Home"))
        screens.recreating()
        now += 3000
        assertTrue(screens.isNew("Home"))
    }
}
