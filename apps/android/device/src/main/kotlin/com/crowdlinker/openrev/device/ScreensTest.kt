package com.crowdlinker.openrev.device

import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import java.io.File
import java.util.regex.Pattern
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Every screen, with the answers of a real OpenRev. */
@RunWith(AndroidJUnit4::class)
class ScreensTest : DeviceTest() {
    private val isWide get() = !has(tag("websites"))

    private fun back() {
        device.pressBack()
        device.waitForIdle(2_000)
        Thread.sleep(500)
    }

    /** Opens what leads on from a report, takes its picture and comes back. */
    private fun visit(link: String, screen: String, name: String = screen) {
        scrollTo(tag(link)).click()
        wait(screen)
        settle()
        shot(name)
        back()
    }

    @Test fun today() {
        start()
        shot("today")
        scrollTo(tag("all-payments")).click()
        wait("payments")
        settle()
        shot("payments")
        // Not every sale has a source, and sometimes none of Today's has one.
        scrollTo(By.textContains("· from ")).click()
        wait("visitor")
        settle()
        shot("visitor")
        back()
        wait("payments")
        back()
        wait("today")
        back()
        assertFalse("From Today, back leaves the app", has(By.pkg(APP).depth(0)))
    }

    @Test fun reports() {
        start()
        go("reports")
        shot("reports")
        tap("period")
        waitForText("Last 90 days")
        shot("period")
        wait(By.text("Last 90 days")).click()
        settle()
        shot("reports-90-days")
        for (page in 2..5) {
            swipeUp()
            settle()
            shot("reports-$page")
        }
    }

    @Test fun lists() {
        start()
        go("reports")
        visit("all-channel", "breakdown", "channels")
        visit("all-country", "breakdown", "countries")
    }

    @Test fun places() {
        start()
        if (!isTablet) {
            tap("section-more")
            wait("more")
            settle()
            shot("more")
        }
        goTo("funnels")
        visit("funnel-link", "funnel")
        for ((place, screen) in listOf("searches" to "keywords", "social" to "social", "crawlers" to "crawlers")) {
            goTo(place, screen)
            shot(screen)
        }
    }

    /** A website that has something in every report. */
    @Test fun everyReport() {
        start(website = "test-works", name = "Every Report")
        shot("attention")
        tap("attention")
        wait("health")
        settle()
        shot("health")
        goTo("speed")
        shot("speed")
        goTo("forms")
        visit("form-link", "form")
        go("revenue")
        visit("all-profit", "profit")
        visit("all-traced", "traced")
        visit("all-failed-payments", "failed-payments")
    }

    /** The demo's recording in the real web view: with two fingers, on its side, and after a while in the background. */
    @Test fun watchesARecording() {
        open()
        tap("demo")
        wait("headline")
        goTo("recordings")
        wait("recording")
        shot("recordings")
        tap("recording")
        wait("player")
        if (Build.VERSION.SDK_INT < 30) {
            // That emulator's web view is from 2017, and can't be updated.
            waitForText("needs an update")
            shot("player-too-old")
            return
        }
        waitForText("What happened")
        Thread.sleep(6_000)
        showsAPage("watch")
        val player = wait("player")
        player.pinchOpen(0.6f)
        Thread.sleep(1_500)
        showsAPage("watch-zoomed")
        device.pressHome()
        Thread.sleep(4_000)
        open()
        waitForText("What happened")
        showsAPage("watch-back")
        device.setOrientationLeft()
        Thread.sleep(3_000)
        waitForText("What happened")
        showsAPage("watch-sideways")
        fits("What happened")
        wait(By.textContains("What happened")).click()
        Thread.sleep(1_000)
        shot("watch-sideways-list")
        fits("What happened")
        device.unfreezeRotation()
        device.setOrientationNatural()
        device.pressBack()
        // Left while it still loads: it waits for whoever comes back.
        tap("recording")
        device.pressHome()
        Thread.sleep(4_000)
        open()
        waitForText("What happened")
        // Web views differ in where they put a button's label.
        assertNotNull("It started by itself", until(20) { device.findObject(By.desc("Play")) ?: device.findObject(By.text("Play")) })
        showsAPage("watch-waiting")
        device.pressBack()
        wait("recordings")
        goTo("heatmaps")
        waitInHeatmap("page views. Tap a spot") { isAgain ->
            if (isAgain) back()
            wait("heatmap-link").click()
        }
        Thread.sleep(3_000)
        showsAPage("heatmap")
        // A computer's page is much wider than a phone: there's room above and below it, and its end can be reached.
        waitInHeatmap("2,310 page views. Tap a spot") { isAgain ->
            if (isAgain) wait(By.textStartsWith("Phones ")).click()
            wait(By.textStartsWith("Computers ")).click()
        }
        Thread.sleep(3_000)
        showsAPage("heatmap-computer")
        isNotBlank("2,310 page views")
        val stage = wait("player").visibleBounds
        repeat(8) { device.swipe(stage.centerX(), stage.top + stage.height() / 2, stage.centerX(), stage.top + stage.height() / 8, 20) }
        Thread.sleep(1_500)
        showsAPage("heatmap-computer-end")
        isNotBlank("2,310 page views")
        waitInHeatmap("1,240 page views. Tap a spot") { isAgain ->
            if (isAgain) wait(By.textStartsWith("Computers ")).click()
            wait(By.textStartsWith("Phones ")).click()
        }
        Thread.sleep(3_000)
        wait("player").pinchOpen(0.5f)
        Thread.sleep(1_500)
        showsAPage("heatmap-zoomed")
        device.setOrientationLeft()
        Thread.sleep(3_000)
        waitForText("page views. Tap a spot")
        showsAPage("heatmap-sideways")
        fits("Most clicks")
        wait(By.textContains("Most clicks")).click()
        Thread.sleep(1_000)
        shot("heatmap-sideways-list")
    }

    /**
     * One heatmap after another. Each is a new web view, and the text of each should be there for TalkBack. Some web views show the page
     * and say that it's empty, which the app can't help so far (PlayStore/release.md). This fails when it gets worse than it was on
     * January 1, 2027: 10 of 265 with version 124, 4 of 450 with 133, none of 200 with 149.
     */
    @Test fun readsEveryHeatmap() {
        if (Build.VERSION.SDK_INT < 30) return
        val version = checkNotNull(WebView.getCurrentWebViewPackage()?.versionName).substringBefore('.').toInt()
        val openings = 200
        // Of 100.
        val limit = if (version >= 149) 0 else if (version >= 133) 2 else 5
        val allowed = limit * openings / 100
        open()
        tap("demo")
        wait("headline")
        goTo("heatmaps")
        wait("heatmap-link").click()
        wait("player")
        val silent = (1..openings).filter { round ->
            val (name, views) = if (round % 2 == 1) "Computers " to "2,310" else "Phones " to "1,240"
            wait(By.textStartsWith(name)).click()
            until(15) { device.wait(Until.findObject(By.textContains("$views page views. Tap a spot")), 2_000) } == null
        }
        val result = "Web view $version: ${silent.size} of $openings heatmaps had no text, $allowed may. Which: $silent"
        // In the job's log, also when it's fine.
        InstrumentationRegistry.getInstrumentation().sendStatus(0, Bundle().apply { putString("stream", "\n$result\n") })
        assertTrue(result, silent.size <= allowed)
    }

    /** The same for recordings, which the same player shows. */
    @Test fun readsEveryRecording() {
        if (Build.VERSION.SDK_INT < 30) return
        open()
        tap("demo")
        wait("headline")
        goTo("recordings")
        var silent = 0
        var opened = 0
        while (opened < 50 && silent < 4) {
            opened++
            tap("recording")
            wait("player")
            if (until(15) { device.wait(Until.findObject(By.textContains("What happened")), 2_000) } == null) {
                silent++
                shot("recording-silent-$opened")
            }
            back()
            wait("recordings")
        }
        assertEquals("Recordings without text, of $opened", 0, silent)
    }

    /** Google Play's picture of a recording (scripts/store-pictures.mjs): the real thing, on a screen as high as the other pictures. */
    @Test fun recordingForTheStore() {
        if (Build.VERSION.SDK_INT < 36 || isTablet) return
        try {
            shell("wm size 1080x2139")
            open()
            tap("demo")
            wait("headline")
            goTo("recordings")
            // The visitor who got stuck.
            wait("recording")
            device.findObjects(tag("recording")).last().click()
            waitForText("What happened")
            wait(By.text(Pattern.compile("0:(2[4-9]|3\\d) / .*")))
            showsAPage("store-phone-4-recording")
            val (back, player) = wait(By.desc("Back")).visibleBounds to wait("player").visibleBounds
            File(folder, "store-phone-4-recording.json").writeText("[0, ${back.top - 16}, ${device.displayWidth}, ${player.bottom - back.top + 16}]")
        } finally {
            shell("wm size reset")
        }
    }

    /** From a real server, with the token of a phone that may watch: its files, and a picture. */
    @Test fun watchesARealRecording() {
        start(given("watchingToken"), "test-works", "Every Report")
        goTo("recordings")
        wait("recording")
        shot("real-recordings")
        if (Build.VERSION.SDK_INT < 30) return
        tap("recording")
        waitForText("What happened")
        Thread.sleep(5_000)
        showsAPage("real-watch")
        device.pressBack()
        wait("recordings")
        goTo("heatmaps")
        waitInHeatmap("page views. Tap a spot") { isAgain ->
            if (isAgain) back()
            wait("heatmap-link").click()
        }
        Thread.sleep(3_000)
        showsAPage("real-heatmap")
    }

    /** With the token of a phone that may, on a real server. */
    @Test fun stopsARealTest() {
        start(given("phoneToken"), "test-works", "Every Report")
        goTo("tests")
        scrollTo(tag("test-new-footer")).click()
        wait("test")
        settle()
        scrollTo(tag("change-test")).click()
        wait("confirm")
        shot("real-question")
        tap("confirm")
        settle()
        shot("real-stopped")
        assertNotNull("Nothing is left to stop", until(20) { device.wait(Until.gone(tag("change-test")), 3_000).takeIf { it } })
        back()
        wait(By.text("Feature flags")).click()
        scrollTo(tag("test-beta-search")).click()
        wait("test")
        settle()
        scrollTo(tag("change-test")).click()
        tap("confirm")
        settle()
        shot("real-flag-off")
        scrollTo(tag("change-test")).click()
        // Off now, so this would turn it on.
        waitForText("on")
        shot("real-flag-question")
    }

    @Test fun turnsAFlagOff() {
        open()
        tap("demo")
        wait("headline")
        goTo("tests")
        wait(By.text("Feature flags")).click()
        wait("test-new-editor").click()
        scrollTo(tag("change-test")).click()
        wait("confirm")
        shot("flag-question")
        tap("confirm")
        waitForText("The flag is off")
        settle()
        shot("flag-off")
    }

    @Test fun filters() {
        start()
        go("reports")
        tap("filter")
        waitForText("Show only")
        shot("filters")
        scrollTo(tag("filter-country")).click()
        wait("value").click()
        shot("filter-values")
        tap("use")
        settle()
        wait(By.desc("Filters: 1"))
        shot("filtered")
    }

    @Test fun revenueAndVisitors() {
        start()
        go("revenue")
        shot("revenue")
        for (page in 2..3) {
            swipeUp()
            settle()
            shot("revenue-$page")
        }
        go("visitors")
        shot("visitors")
        scrollTo(tag("search")).text = "a"
        settle()
        shot("search")
        scrollTo(tag("visitor-row")).click()
        wait("visitor")
        settle()
    }

    @Test fun otherLooks() {
        start()
        if (Build.VERSION.SDK_INT >= 29) {
            look(isDark = true)
            Thread.sleep(2_000)
            wait("headline")
            settle()
            shot("dark-today")
            go("reports")
            shot("dark-reports")
            go("visitors")
            shot("dark-visitors")
            go("today")
            look(isDark = false)
        }
        shell("settings put system font_scale 1.3")
        Thread.sleep(2_000)
        wait("headline")
        settle()
        shot("text-today")
        shell("settings put system font_scale 1.0")
        Thread.sleep(2_000)
        device.setOrientationLeft()
        Thread.sleep(2_000)
        wait("headline")
        settle()
        shot("turned-today")
        go("reports")
        device.setOrientationNatural()
        Thread.sleep(2_000)
        wait("reports")
    }

    @Test fun websitesAndSettings() {
        start()
        if (isWide) {
            shot("sidebar")
            scrollTo(tag("website-test-empty"), within = "sidebar").click()
        } else {
            tap("websites")
            wait("website-list")
            settle()
            shot("websites")
            tap("website-test-empty")
        }
        waitForText("No sales")
        settle()
        shot("empty-today")
        go("reports")
        shot("empty-reports")
        if (isWide) {
            scrollTo(tag("website-test-huge"), within = "sidebar").click()
        } else {
            tap("websites")
            tap("website-test-huge")
        }
        settle()
        shot("huge-reports")
        go("today")
        shot("huge-today")
        if (isWide) {
            tap("more")
            wait(By.text("Settings")).click()
        } else {
            tap("websites")
            wait(By.desc("Settings")).click()
        }
        wait("disconnect")
        shot("settings")
        tap("disconnect")
        wait("leave")
        shot("disconnect")
        tap("leave")
        wait("connect")
    }

    @Test fun viewerSeesNoRevenue() {
        start(given("viewerToken"))
        waitForText("Visitors today")
        go("reports")
        assertFalse(has(tag("metric-revenue")))
        assertFalse(has(tag("section-revenue")))
        assertEquals(0, device.findObjects(By.textContains("$")).size)
        shot("viewer")
    }

    @Test fun savedFiguresWithoutANetwork() {
        Relay(server).use {
            server = it.address
            start()
        }
        connect(false)
        shell("am force-stop $APP")
        open()
        wait("status")
        waitForText("$")
        shot("offline")
    }

    @Test fun demoWithoutANetwork() {
        connect(false)
        open()
        shot("welcome")
        tap("demo")
        wait("headline")
        waitForText("$")
        settle()
        shot("demo")
        // Android 8 has ideas of its own about decimals.
        assertFalse(has(By.text(Pattern.compile("\\$[\\d,]{4,}\\.\\d\\d"))))
        // It's still there the next time.
        shell("am force-stop $APP")
        open()
        wait("headline")
        assertTrue(has(tag("section-revenue")))
    }
}
