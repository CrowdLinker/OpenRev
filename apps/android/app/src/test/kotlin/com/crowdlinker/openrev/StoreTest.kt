package com.crowdlinker.openrev

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.Route
import java.io.File
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

private const val PHONE = "w400dp-h720dp-xxhdpi"
private const val TABLET = "w1280dp-h720dp-xhdpi"

/**
 * The screens for Google Play's pictures, from the demo: nobody's figures. scripts/store-pictures.mjs makes the pictures of them.
 * With DEMO_GOOD_DAY=1 the demo has a day that looks good on them, which is what PlayStore/screenshots were made with.
 */
@RunWith(AndroidJUnit4::class)
class StoreTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun Harness.at(section: AppSection, vararg routes: Route) {
        window.section = section
        while (window.stack(section).size > 1) window.back()
        routes.forEach(window::go)
        settle()
    }

    private fun take(look: String) = Harness(rule).run {
        window.open(app.sites.first())
        show().shot("store-$look-1-today")
        // A first sale: its journey leads to it. The newest few can all be renewals, so it's looked for in the whole list.
        at(AppSection.REVENUE, Route.Payments(emptyList()))
        val sale = hasTestTag("payment") and hasAnyDescendant(hasText("from", substring = true) and !hasText("Renewal", substring = true))
        rule.onAllNodes(hasScrollToNodeAction()).onLast().performScrollToNode(sale)
        rule.onAllNodes(sale).onFirst().performSemanticsAction(SemanticsActions.OnClick)
        settle()
        shot("store-$look-2-journey")
        at(AppSection.MORE, Route.At(Place.TESTS), Route.Test("yearly-first", "Yearly prices first"))
        shot("store-$look-3-test")
        at(AppSection.MORE, Route.At(Place.RECORDINGS))
        // The visitor who got stuck: their clicks did nothing.
        rule.onAllNodesWithTag("recording").onLast().performClick()
        settle()
        // There's no web view here. The script draws the player into this frame.
        val frame = rule.onNodeWithTag("player").fetchSemanticsNode().boundsInRoot
        File("../screenshots/jvm/store-$look-4-recording.json").writeText("[${frame.left}, ${frame.top}, ${frame.width}, ${frame.height}]")
        shot("store-$look-4-recording")
        at(AppSection.REVENUE)
        shot("store-$look-5-revenue")
        at(AppSection.REVENUE, Route.Profit)
        shot("store-$look-6-profit")
        at(AppSection.VISITORS)
        shot("store-$look-7-visitors")
        at(AppSection.MORE, Route.At(Place.HEALTH))
        shot("store-$look-8-health")
    }

    @Test @Config(qualifiers = PHONE) fun phone() = take("phone")
    @Test @Config(qualifiers = TABLET) fun tablet() = take("tablet")
}
