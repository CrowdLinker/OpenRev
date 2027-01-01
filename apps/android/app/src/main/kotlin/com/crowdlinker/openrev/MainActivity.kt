package com.crowdlinker.openrev

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.Menu
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.lifecycleScope
import com.crowdlinker.openrev.kit.PairingLink
import com.crowdlinker.openrev.model.AppModel
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.FIND_VISITOR
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.WindowModel
import com.crowdlinker.openrev.model.usual
import com.crowdlinker.openrev.screens.RootView
import com.crowdlinker.openrev.views.OpenRevTheme
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val app: AppModel get() = (application as OpenRevApplication).model
    private val window: WindowModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (window.siteId == null) window.open(app.store.usual(app.sites))
        // Turning the device must not open a link again.
        if (savedInstanceState == null) follow(intent)
        setContent { OpenRevTheme { RootView(app, window) } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        follow(intent)
    }

    /** Where the dashboard's code, a widget or a shortcut leads. */
    private fun follow(intent: Intent) {
        // Android brings the app back from the list of recent ones with the link that opened it once.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val link = intent.data ?: return
        val pairing = PairingLink.of(link.toString())
        if (pairing != null) {
            window.sheet = Sheet.Pair(pairing)
        } else if (link.toString() == FIND_VISITOR) {
            window.sheet = null
            findVisitor()
        } else if (link.scheme == PairingLink.SCHEME && link.host == "site") {
            val site = app.site(link.path?.removePrefix("/")) ?: return
            window.sheet = null
            window.open(site)
        }
    }

    private fun findVisitor() {
        while (window.stack(AppSection.VISITORS).size > 1) window.stack(AppSection.VISITORS).run { removeAt(lastIndex) }
        window.section = AppSection.VISITORS
        window.isSearching = true
    }

    override fun onStart() {
        super.onStart()
        lifecycleScope.launch { app.becameActive() }
    }

    override fun onStop() {
        super.onStop()
        app.leave()
    }

    // The keyboard, on a tablet or a desktop.

    override fun onKeyShortcut(keyCode: Int, event: KeyEvent): Boolean {
        if (!event.isCtrlPressed || app.sites.isEmpty() || window.sheet != null) return super.onKeyShortcut(keyCode, event)
        when (keyCode) {
            KeyEvent.KEYCODE_1 -> window.section = AppSection.TODAY
            KeyEvent.KEYCODE_2 -> window.section = AppSection.REPORTS
            KeyEvent.KEYCODE_3 -> window.section = AppSection.REVENUE
            KeyEvent.KEYCODE_4 -> window.section = AppSection.VISITORS
            KeyEvent.KEYCODE_R -> window.refresh()
            KeyEvent.KEYCODE_K -> window.sheet = Sheet.Websites
            KeyEvent.KEYCODE_F -> findVisitor()
            KeyEvent.KEYCODE_COMMA -> window.sheet = Sheet.Settings
            else -> return super.onKeyShortcut(keyCode, event)
        }
        return true
    }

    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        fun key(title: String, code: Int) = KeyboardShortcutInfo(title, code, KeyEvent.META_CTRL_ON)
        val sections = AppSection.entries.mapIndexed { index, section -> key(section.title, KeyEvent.KEYCODE_1 + index) }
        val others = listOf(
            key("Refresh", KeyEvent.KEYCODE_R), key("Websites", KeyEvent.KEYCODE_K), key("Find a visitor", KeyEvent.KEYCODE_F), key("Settings", KeyEvent.KEYCODE_COMMA),
        )
        data.add(KeyboardShortcutGroup("OpenRev", sections + others))
    }
}
