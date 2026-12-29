package com.crowdlinker.openrev

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.model.AppSection
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

private const val PHONE = "w405dp-h720dp-xxhdpi"
private const val TABLET = "w1280dp-h720dp-xhdpi"

/**
 * Google Play's pictures, from the demo: nobody's figures. Their shapes, 9:16 and 16:9, are those Google asks for.
 * With DEMO_GOOD_DAY=1 the demo has a day that looks good on them, which is what PlayStore/screenshots were made with.
 */
@RunWith(AndroidJUnit4::class)
class StoreTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun take(look: String) = Harness(rule).run {
        window.open(app.sites.first())
        show().shot("store-$look-1-today")
        rule.onAllNodes(hasTestTag("payment") and hasText("from", substring = true)).onFirst().performClick()
        settle()
        shot("store-$look-2-journey")
        for ((number, section) in listOf(3 to AppSection.REPORTS, 4 to AppSection.REVENUE, 5 to AppSection.VISITORS)) {
            window.section = section
            settle()
            shot("store-$look-$number-${section.name.lowercase()}")
        }
    }

    private fun takeDark(look: String) = Harness(rule).run {
        window.open(app.sites.first())
        show(isDark = true).shot("store-$look-6-dark")
    }

    @Test @Config(qualifiers = PHONE) fun phone() = take("phone")
    @Test @Config(qualifiers = PHONE) fun phoneDark() = takeDark("phone")
    @Test @Config(qualifiers = TABLET) fun tablet() = take("tablet")
    @Test @Config(qualifiers = TABLET) fun tabletDark() = takeDark("tablet")
}
