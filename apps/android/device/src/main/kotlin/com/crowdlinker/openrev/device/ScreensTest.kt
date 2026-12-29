package com.crowdlinker.openrev.device

import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        signIn(given("ownerToken"))
        wait("headline")
        waitForText("$")
        settle()
        shot("today")
        scrollTo(By.textContains("· from ")).click()
        wait("visitor")
        settle()
        shot("visitor")
        back()
        wait("today")
        visit("all-payments", "payments")
        back()
        assertFalse("From Today, back leaves the app", has(By.pkg(APP).depth(0)))
    }

    @Test fun reports() {
        signIn(given("ownerToken"))
        wait("headline")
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
        visit("funnel-link", "funnel")
    }

    @Test fun lists() {
        signIn(given("ownerToken"))
        wait("headline")
        go("reports")
        visit("all-source", "breakdown", "sources")
        visit("all-country", "breakdown", "countries")
        visit("all-keywords", "keywords")
        visit("all-social", "social")
        visit("all-crawlers", "crawlers")
    }

    @Test fun filters() {
        signIn(given("ownerToken"))
        wait("headline")
        go("reports")
        tap("filter")
        wait("filter-country")
        shot("filters")
        tap("filter-country")
        wait("value").click()
        shot("filter-values")
        tap("use")
        settle()
        waitForText("United States")
        shot("filtered")
    }

    @Test fun revenueAndVisitors() {
        signIn(given("ownerToken"))
        wait("headline")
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
        signIn(given("ownerToken"))
        wait("headline")
        settle()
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
        signIn(given("ownerToken"))
        wait("headline")
        settle()
        if (isWide) {
            shot("sidebar")
            tap("website-test-empty")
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
            tap("website-test-huge")
        } else {
            tap("websites")
            tap("website-test-huge")
        }
        settle()
        shot("huge-reports")
        go("today")
        shot("huge-today")
        if (isWide) tap("more") else tap("websites")
        wait(By.text("Settings")).click()
        wait("disconnect")
        shot("settings")
        tap("disconnect")
        wait("leave")
        shot("disconnect")
        tap("leave")
        wait("connect")
    }

    @Test fun viewerSeesNoRevenue() {
        signIn(given("viewerToken"))
        waitForText("Visitors today")
        go("reports")
        assertFalse(has(tag("metric-revenue")))
        assertFalse(has(tag("section-revenue")))
        assertEquals(0, device.findObjects(By.textContains("$")).size)
        shot("viewer")
    }

    @Test fun savedFiguresWithoutANetwork() {
        signIn(given("ownerToken"))
        wait("headline")
        waitForText("$")
        settle()
        connect(false)
        Thread.sleep(3_000)
        shell("am force-stop $APP")
        open()
        wait("status")
        waitForText("$")
        shot("offline")
    }

    @Test fun demoWithoutANetwork() {
        connect(false)
        Thread.sleep(3_000)
        open()
        shot("welcome")
        tap("demo")
        wait("headline")
        waitForText("$")
        settle()
        shot("demo")
        // It's still there the next time.
        shell("am force-stop $APP")
        open()
        wait("headline")
        assertTrue(has(tag("section-revenue")))
    }
}
