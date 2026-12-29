package com.crowdlinker.openrev.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.state.getAppWidgetState
import androidx.glance.appwidget.state.updateAppWidgetState
import androidx.lifecycle.lifecycleScope
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.model.Site
import com.crowdlinker.openrev.model.accountStore
import com.crowdlinker.openrev.model.sites
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.BarButton
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.FormRow
import com.crowdlinker.openrev.views.FormSection
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.OpenRevTheme
import com.crowdlinker.openrev.views.SheetBar
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.palette
import kotlinx.coroutines.launch

/** Which website a widget shows, and its main figure. */
class WidgetSettingsActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val number = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        if (number == AppWidgetManager.INVALID_APPWIDGET_ID) return finish()
        val answer = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, number)
        // Going back doesn't add the widget.
        setResult(Activity.RESULT_CANCELED, answer)
        lifecycleScope.launch {
            val id = GlanceAppWidgetManager(this@WidgetSettingsActivity).getGlanceIdBy(number)
            val first = WidgetSettings.of(TodayWidget().getAppWidgetState(this@WidgetSettingsActivity, id))
            val sites = accountStore().sites()
            setContent {
                OpenRevTheme {
                    WidgetSettingsScreen(sites, first, ::finish) { chosen ->
                        lifecycleScope.launch {
                            updateAppWidgetState(this@WidgetSettingsActivity, id) {
                                if (chosen.site == null) it.remove(WidgetSettings.SITE) else it[WidgetSettings.SITE] = chosen.site
                                it[WidgetSettings.FIGURE] = chosen.figure.name
                            }
                            TodayWidget().update(this@WidgetSettingsActivity, id)
                            Widgets.start(this@WidgetSettingsActivity)
                            Widgets.loadNow(this@WidgetSettingsActivity)
                            setResult(Activity.RESULT_OK, answer)
                            finish()
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun WidgetSettingsScreen(sites: List<Site>, first: WidgetSettings, cancel: () -> Unit, done: (WidgetSettings) -> Unit) {
    var settings by remember { mutableStateOf(first) }
    Column(Modifier.fillMaxSize().background(palette.page).statusBarsPadding()) {
        SheetBar("Choose a website", { BarButton("Cancel", cancel) }, { BarButton("Done", { done(settings) }, isMain = true) })
        Form {
            FormSection("Website", if (sites.isEmpty()) "Open OpenRev to connect a website." else null) {
                Choice("The one I looked at last", null, settings.site == null) { settings = settings.copy(site = null) }
                for (site in sites) {
                    Line(start = 16.dp)
                    Choice(site.name, site.account.title, settings.site == site.id) { settings = settings.copy(site = site.id) }
                }
                if (settings.site != null && sites.none { it.id == settings.site }) {
                    Line(start = 16.dp)
                    Choice("No longer connected", null, true) {}
                }
            }
            FormSection("Main figure") {
                GlanceFigure.entries.forEachIndexed { index, figure ->
                    if (index > 0) Line(start = 16.dp)
                    Choice(figure.title, null, settings.figure == figure) { settings = settings.copy(figure = figure) }
                }
            }
        }
    }
}

@Composable
private fun Choice(title: String, detail: String?, isChosen: Boolean, choose: () -> Unit) {
    FormRow(Modifier.semantics { selected = isChosen }, choose) {
        SplitRow(end = { if (isChosen) Symbol(R.drawable.ic_check, tint = palette.brand) }) {
            Column {
                Text(title, color = palette.primary, style = Type.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (detail != null) Text(detail, color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
