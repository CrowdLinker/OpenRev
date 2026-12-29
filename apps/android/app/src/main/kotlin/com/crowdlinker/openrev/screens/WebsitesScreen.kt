package com.crowdlinker.openrev.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Point
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.AppSheet
import com.crowdlinker.openrev.views.BarButton
import com.crowdlinker.openrev.views.BarIcon
import com.crowdlinker.openrev.views.FirstThatFits
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.FormAction
import com.crowdlinker.openrev.views.FormRow
import com.crowdlinker.openrev.views.FormSection
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.Placeholder
import com.crowdlinker.openrev.views.SheetBar
import com.crowdlinker.openrev.views.SiteIcon
import com.crowdlinker.openrev.views.Sparkline
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import kotlinx.coroutines.launch

/** Every website on every server, with how today is going. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WebsitesSheet(onClose: () -> Unit) {
    val app = LocalApp.current
    val window = LocalWindow.current
    val scope = rememberCoroutineScope()
    var isPulled by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { app.refreshWebsites() }
    AppSheet(onClose) { close ->
        SheetBar("Websites", { BarIcon(R.drawable.ic_settings, "Settings", { window.sheet = Sheet.Settings }) }, { BarButton("Done", close, isMain = true) })
        PullToRefreshBox(
            isPulled,
            {
                scope.launch {
                    isPulled = true
                    window.refresh()
                    app.refreshWebsites()
                    isPulled = false
                }
            },
        ) {
            Form(Modifier.testTag("website-list")) {
                for (account in app.accounts) {
                    FormSection(account.title) {
                        app.sites.filter { it.account.id == account.id }.forEachIndexed { index, site ->
                            if (index > 0) Line(start = 64.dp)
                            val isChosen = window.siteId == site.id
                            FormRow(Modifier.testTag("website-${site.website.id}").semantics { selected = isChosen }, {
                                window.open(site)
                                close()
                            }) { CompositionLocalProvider(LocalSite provides site) { WebsiteRow(isChosen) } }
                        }
                    }
                }
                FormSection { FormAction("Connect another OpenRev", { window.sheet = Sheet.Connect }, icon = R.drawable.ic_plus) }
            }
        }
    }
}

/** A website with today's figures. */
@Composable
fun WebsiteRow(isChosen: Boolean, isCompact: Boolean = false) {
    val app = LocalApp.current
    val site = LocalSite.current
    val overview = remember(site.id) { Reading<Metrics>() }.read(Endpoints.overview(site.scope(Period.Today)))
    val week = remember(site.id) { Reading<Rows<Point>>() }.read(if (isCompact) null else Endpoints.timeseries(site.scope(Period.Last7Days), Granularity.DAY))
    val metrics = overview.value
    LaunchedEffect(metrics) { if (metrics != null) app.learned(metrics, site) }
    SplitRow(Modifier.semantics(mergeDescendants = true) {}, end = {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            val points = week.value?.items.orEmpty()
            if (!isCompact && points.size > 1) Sparkline(points.map { it.visitors.toDouble() }, Modifier.size(56.dp, 28.dp))
            if (!isCompact) TodayFigures(overview, isCompact = false)
            if (isChosen) Symbol(R.drawable.ic_check, tint = palette.brand)
        }
    }) {
        SiteIcon(site.website.domain, site.name, size = if (isCompact) 28.dp else 36.dp)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(site.name, color = palette.primary, style = if (isCompact) Type.subheadline.medium else Type.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (isCompact) {
                TodayFigures(overview, isCompact = true)
            } else {
                Text(site.website.domain, color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun TodayFigures(overview: Reading.State<Metrics>, isCompact: Boolean) {
    val formats = LocalFormats.current
    val site = LocalSite.current
    val now = overview.value
    val problem = overview.problem
    if (now != null) {
        val money = now.revenue?.let { formats.money(it, overview.currency ?: site.currency) }

        @Composable
        fun revenue() {
            if (money != null) Text(money, color = palette.money, style = (if (isCompact) Type.footnote.medium else Type.subheadline.semibold).digits, maxLines = 1)
        }

        @Composable
        fun visitors() = Text(Phrase.visitors(now.visitors, formats), color = palette.secondary, style = Type.footnote.digits, maxLines = 1)
        if (isCompact) {
            FirstThatFits(Modifier, { Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { revenue(); visitors() } }, { Column { revenue(); visitors() } })
        } else {
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) { revenue(); visitors() }
        }
    } else if (problem != null) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Symbol(problem.icon, size = 16.dp, tint = palette.secondary)
            Text(problem.title, color = palette.secondary, style = Type.footnote, maxLines = 1)
        }
    } else {
        Placeholder("0,000 visitors", Type.footnote)
    }
}
