package com.crowdlinker.openrev

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.Density
import androidx.lifecycle.SavedStateHandle
import androidx.test.core.app.ApplicationProvider
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.kit.MemorySecrets
import com.crowdlinker.openrev.kit.NetworkTransport
import com.crowdlinker.openrev.kit.Transport
import com.crowdlinker.openrev.model.AppModel
import com.crowdlinker.openrev.model.WindowModel
import com.crowdlinker.openrev.screens.RootView
import com.crowdlinker.openrev.views.OpenRevTheme
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import java.nio.file.Files
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue

typealias Rule = AndroidComposeTestRule<*, ComponentActivity>

/** The app as someone sees it, with a store of its own. */
class Harness(private val rule: Rule, transport: Transport = NetworkTransport(), hasDemo: Boolean = true) {
    val context: Context = ApplicationProvider.getApplicationContext()
    private val folder = Files.createTempDirectory("openrev").toFile()
    val store = AccountStore(folder.resolve("accounts"), folder.resolve("cache"), MemorySecrets(), transport)
    val app = AppModel(store, context.getSharedPreferences(folder.name, Context.MODE_PRIVATE), MainScope())
    val window = WindowModel(SavedStateHandle())

    init {
        if (hasDemo) runBlocking(Dispatchers.Unconfined) { app.addDemo() }
    }

    fun show(isDark: Boolean = false, fontScale: Float = 1f): Harness {
        rule.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) { OpenRevTheme(isDark) { RootView(app, window) } }
        }
        settle()
        return this
    }

    /** Waits for the answers: nothing turns any more. */
    fun settle() {
        rule.waitForIdle()
        rule.waitUntil(20_000) { listOf("spinner", "loading").all { rule.onAllNodesWithTag(it, useUnmergedTree = true).fetchSemanticsNodes().none { node -> node.boundsInRoot.height > 1 } } }
        rule.mainClock.advanceTimeBy(800)
        rule.waitForIdle()
    }

    fun tap(tag: String) {
        rule.onNodeWithTag(tag).performClick()
        settle()
    }

    /** Scrolls the page itself, without a finger. */
    fun scrollBy(tag: String, points: Float) {
        val inPage = SemanticsMatcher("scrolls") { SemanticsActions.ScrollBy in it.config && SemanticsProperties.VerticalScrollAxisRange in it.config }
        rule.onNode(inPage and androidx.compose.ui.test.hasAnyAncestor(hasTestTag(tag))).performSemanticsAction(SemanticsActions.ScrollBy) { scroll -> assertTrue(scroll(0f, points * context.resources.displayMetrics.density)) }
        settle()
    }

    @OptIn(ExperimentalRoborazziApi::class)
    fun shot(name: String) {
        captureScreenRoboImage("../screenshots/jvm/$name.png")
    }
}
