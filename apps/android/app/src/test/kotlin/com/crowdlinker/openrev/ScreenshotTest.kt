package com.crowdlinker.openrev

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.Place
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
        for (page in 2..8) {
            scrollBy("reports", 640f)
            shot("reports-$page")
        }
    }
    @Test fun reportsDark() { draw("reports-dark", isDark = true) { at(AppSection.REPORTS) } }
    @Test fun reportsLargeText() { draw("reports-large", fontScale = 2f) { at(AppSection.REPORTS) } }
    @Test @Config(qualifiers = TABLET) fun reportsTablet() { draw("tablet-reports", isDark = true) { at(AppSection.REPORTS) } }

    @Test fun revenue() = draw("revenue") { at(AppSection.REVENUE) }.run {
        for (page in 2..8) {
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

    // Behind "More"

    private fun place(name: String, place: Place, tag: String = name, pages: Int = 1, isDark: Boolean = false): Harness = draw(name, isDark) { at(AppSection.MORE, Route.At(place)) }.also {
        for (page in 2..pages) {
            it.scrollBy(tag, 640f)
            it.shot("$name-$page")
        }
    }

    /** Opens the first row with this tag, and draws that too. */
    private fun Harness.open(tag: String, name: String, pages: Int = 1) {
        rule.onAllNodesWithTag(tag).onFirst().performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        settle()
        shot(name)
        for (page in 2..pages) {
            scrollBy(name, 640f)
            shot("$name-$page")
        }
    }

    @Test fun more() { draw("more") { at(AppSection.MORE) } }
    @Test fun moreDark() { draw("more-dark", isDark = true) { at(AppSection.MORE) } }
    @Test fun moreLargeText() { draw("more-large", fontScale = 2f) { at(AppSection.MORE) } }
    @Test fun attention() { draw("attention") { at(AppSection.TODAY, Route.NeedsAttention) } }
    @Test fun health() { place("health", Place.HEALTH, pages = 3) }
    @Test @Config(qualifiers = TABLET) fun healthTablet() { place("tablet-health", Place.HEALTH, isDark = true) }
    @Test fun speed() { place("speed", Place.SPEED, pages = 3) }
    @Test @Config(qualifiers = TABLET) fun speedTablet() { place("tablet-speed", Place.SPEED) }
    @Test fun tests() = place("tests", Place.TESTS).open("test-shorter-signup", "test")
    @Test fun decidedTest() { draw("test-decided") { at(AppSection.MORE, Route.At(Place.TESTS), Route.Test("yearly-first", "Yearly prices first")) }.run { scrollBy("test", 640f); shot("test-decided-2") } }
    @Test fun flags() = place("tests-plain", Place.TESTS).run {
        rule.onNodeWithText("Feature flags").performClick()
        settle()
        shot("flags")
        tap("test-new-editor")
        shot("flag")
        tap("change-test")
        shot("flag-question")
    }
    @Test fun funnels() = place("funnels", Place.FUNNELS).open("funnel-link", "funnel")
    @Test fun forms() = place("forms", Place.FORMS).run {
        open("form-link", "form", pages = 3)
        scrollBy("form", -4000f)
        rule.onNodeWithText("Single answers").performClick()
        settle()
        shot("form-answers")
    }
    @Test fun recordings() = place("recordings", Place.RECORDINGS).open("recording", "watch")
    @Test @Config(qualifiers = TABLET) fun recordingsTablet() { place("tablet-recordings", Place.RECORDINGS, isDark = true) }
    @Test fun heatmaps() = place("heatmaps", Place.HEATMAPS).open("heatmap-link", "heatmap")
    @Test fun visitorWithRecording() {
        draw("visitor-recorded") { at(AppSection.MORE, Route.At(Place.RECORDINGS)) }.run {
            rule.onAllNodesWithTag("recording").onFirst().performSemanticsAction(SemanticsActions.OnClick)
            settle()
            rule.onNodeWithTag("watched-visitor").performSemanticsAction(SemanticsActions.OnClick)
            settle()
            rule.waitUntil(20_000) { rule.onAllNodesWithTag("visitor-recording").fetchSemanticsNodes().isNotEmpty() }
            rule.onAllNodesWithTag("visitor-recording").onFirst().performScrollTo().assertIsDisplayed()
            shot("visitor-recorded")
        }
    }
    @Test fun keywords() { place("keywords", Place.SEARCHES) }
    @Test fun social() { place("social", Place.SOCIAL) }
    @Test fun crawlers() { place("crawlers", Place.CRAWLERS, pages = 2) }
    @Test fun aiPages() { draw("ai-pages") { at(AppSection.MORE, Route.At(Place.CRAWLERS), Route.AiPages) } }
    @Test fun noteEffect() = draw("reports-plain") { at(AppSection.REPORTS) }.open("note", "note-effect")

    // Behind Revenue

    @Test fun profit() { draw("profit") { at(AppSection.REVENUE, Route.Profit) } }
    @Test fun retention() { draw("retention") { at(AppSection.REVENUE, Route.Retention) } }
    @Test fun failedPayments() { draw("failed-payments") { at(AppSection.REVENUE, Route.FailedPayments) } }
    @Test fun traced() { draw("traced") { at(AppSection.REVENUE, Route.Traced) } }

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
