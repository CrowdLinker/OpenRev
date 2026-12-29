package com.crowdlinker.openrev

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.WindowModel
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

private const val TABLET = "w1194dp-h834dp-xhdpi"

/** Draws every main screen with the demo's figures, for looking at them. */
@RunWith(AndroidJUnit4::class)
class ScreenshotTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun draw(name: String, isDark: Boolean = false, fontScale: Float = 1f, prepare: WindowModel.() -> Unit = {}): Harness {
        val harness = Harness(rule)
        harness.window.open(harness.app.sites.first())
        harness.window.prepare()
        harness.show(isDark, fontScale).shot(name)
        return harness
    }

    private fun WindowModel.at(section: AppSection, vararg routes: Route) {
        this.section = section
        routes.forEach(::go)
    }

    @Test fun today() = draw("today").run {
        scrollBy("today", 600f)
        shot("today-2")
    }
    @Test fun todayDark() { draw("today-dark", isDark = true) }
    @Test fun todaySmallText() { draw("today-small", fontScale = 0.85f) }
    @Test fun todayLargeText() = draw("today-large", fontScale = 2f).run {
        scrollBy("today", 700f)
        shot("today-large-2")
    }
    @Test @Config(qualifiers = TABLET) fun todayTablet() { draw("tablet-today") }

    @Test fun reports() = draw("reports") { at(AppSection.REPORTS) }.run {
        for (page in 2..6) {
            scrollBy("reports", 640f)
            shot("reports-$page")
        }
    }
    @Test fun reportsDark() { draw("reports-dark", isDark = true) { at(AppSection.REPORTS) } }
    @Test fun reportsLargeText() { draw("reports-large", fontScale = 2f) { at(AppSection.REPORTS) } }
    @Test @Config(qualifiers = TABLET) fun reportsTablet() { draw("tablet-reports", isDark = true) { at(AppSection.REPORTS) } }

    @Test fun revenue() = draw("revenue") { at(AppSection.REVENUE) }.run {
        for (page in 2..4) {
            scrollBy("revenue", 640f)
            shot("revenue-$page")
        }
    }
    @Test fun revenueDark() { draw("revenue-dark", isDark = true) { at(AppSection.REVENUE) } }
    @Test @Config(qualifiers = TABLET) fun revenueTablet() { draw("tablet-revenue") { at(AppSection.REVENUE) } }

    @Test fun visitors() = draw("visitors") { at(AppSection.VISITORS) }.run {
        scrollBy("visitors", 640f)
        shot("visitors-2")
        rule.onAllNodesWithTag("visitor-row").onFirst().performClick()
        settle()
        shot("visitor")
    }
    @Test fun visitorsDark() { draw("visitors-dark", isDark = true) { at(AppSection.VISITORS) } }

    @Test fun segment() { draw("segment") { at(AppSection.REPORTS, Route.Segment(listOf(Filter(ReportDimension.SOURCE, Filter.Match.IS, listOf("Google"))))) } }
    @Test fun countries() { draw("countries") { at(AppSection.REPORTS, Route.Breakdown(ReportDimension.COUNTRY, emptyList())) } }
    @Test fun sources() { draw("sources", isDark = true) { at(AppSection.REPORTS, Route.Breakdown(ReportDimension.SOURCE, emptyList())) } }
    @Test fun payments() { draw("payments") { at(AppSection.TODAY, Route.Payments(emptyList())) } }
    @Test fun keywords() { draw("keywords") { at(AppSection.REPORTS, Route.Keywords) } }
    @Test fun social() { draw("social") { at(AppSection.REPORTS, Route.Social) } }
    @Test fun crawlers() { draw("crawlers") { at(AppSection.REPORTS, Route.Crawlers) } }

    @Test fun funnel() = draw("reports-plain") { at(AppSection.REPORTS) }.run {
        repeat(8) { if (rule.onAllNodesWithTag("funnel-link").fetchSemanticsNodes().isEmpty()) scrollBy("reports", 500f) }
        rule.onAllNodesWithTag("funnel-link").onFirst().performScrollTo().performClick()
        settle()
        shot("funnel")
    }

    // Languages that are written from right to left

    @Test @Config(qualifiers = "+ar-ldrtl") fun todayFromRightToLeft() { draw("rtl-today") }
    @Test @Config(qualifiers = "+ar-ldrtl") fun reportsFromRightToLeft() = draw("rtl-reports") { at(AppSection.REPORTS) }.run {
        scrollBy("reports", 640f)
        shot("rtl-reports-2")
    }
    @Test @Config(qualifiers = "+ar-ldrtl") fun visitorsFromRightToLeft() { draw("rtl-visitors") { at(AppSection.VISITORS) } }

    @Test fun websites() { draw("websites") { sheet = Sheet.Websites } }
    @Test fun settings() { draw("settings") { sheet = Sheet.Settings } }
    @Test fun connect() { draw("connect") { sheet = Sheet.Connect } }
    @Test fun welcome() { Harness(rule, hasDemo = false).show().shot("welcome") }
    @Test fun welcomeDarkLargeText() { Harness(rule, hasDemo = false).show(isDark = true, fontScale = 2f).shot("welcome-large") }

    @Test fun filters() = draw("reports-plain") { at(AppSection.REPORTS) }.run {
        tap("filter")
        shot("filters")
        tap("filter-country")
        shot("filter-values")
    }
}
