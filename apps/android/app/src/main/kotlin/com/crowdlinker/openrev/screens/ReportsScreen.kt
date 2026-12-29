package com.crowdlinker.openrev.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.CrawlerCategory
import com.crowdlinker.openrev.kit.CrawlerReport
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Funnel
import com.crowdlinker.openrev.kit.Keyword
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.Note
import com.crowdlinker.openrev.kit.Point
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.SocialReport
import com.crowdlinker.openrev.kit.Trend
import com.crowdlinker.openrev.kit.indexOf
import com.crowdlinker.openrev.model.Metric
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.display
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.singular
import com.crowdlinker.openrev.model.summary
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.AdaptiveGrid
import com.crowdlinker.openrev.views.BreakdownRows
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.ChangeLabel
import com.crowdlinker.openrev.views.ChartValue
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.CountryMap
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.Fact
import com.crowdlinker.openrev.views.Facts
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalIsWide
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.Placeholder
import com.crowdlinker.openrev.views.ProblemView
import com.crowdlinker.openrev.views.SeeAll
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TimelineChart
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.chosen
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.isLargeText
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.onNear
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.reachingOut
import com.crowdlinker.openrev.views.semibold
import java.time.Instant

/**
 * All reports for a period, and with `filters` for one source, page, country…
 *
 * @param filters what led here, on top of the filters that apply everywhere.
 */
@Composable
fun ReportsScreen(filters: List<Filter> = emptyList()) {
    val app = LocalApp.current
    val site = LocalSite.current
    val formats = LocalFormats.current
    val settings = LocalSettings.current
    val showsMoney = app.seesRevenue(site)
    val scope = site.scope(settings.period, settings.filters(filters))

    var metric by keep("metric") { mutableStateOf(Metric.VISITORS) }
    // Few websites have the reports at the end, and few people scroll there: they're only asked for then.
    var isAtEnd by keep("end") { mutableStateOf(false) }
    val overview = keep("overview") { Reading<Metrics>() }.read(Endpoints.overview(scope))
    val metrics = overview.value

    LaunchedEffect(metrics) {
        if (metrics == null) return@LaunchedEffect
        app.learned(metrics, site)
        if (metrics.kpi == null && metric == Metric.GOAL) metric = Metric.VISITORS
    }
    LaunchedEffect(showsMoney) { if (!showsMoney && metric.isMoney) metric = Metric.VISITORS }

    // The goal these reports are about.
    val goal = scope.filters.filter { it.dimension == ReportDimension.GOAL }.singleOrNull()?.takeIf { it.match == Filter.Match.IS && it.values.size == 1 }
    val title = filters.lastOrNull()?.let { it.dimension.display(it.values.firstOrNull().orEmpty(), formats) } ?: "Reports"

    Page(title, "reports", Controls(hasChart = true, route = filters)) {
        if (filters.isNotEmpty()) FilterTitle(filters)
        StatusBanner(overview)
        val problem = overview.problem
        if (problem != null && metrics == null) {
            ProblemView(problem, Modifier.height(height * 0.6f))
            return@Page
        }
        Tiles(overview, Metric.entries.filter { (showsMoney || !it.isMoney) && (it != Metric.GOAL || metrics?.kpi != null) }, metric) { metric = it }
        ReportChart(scope, metric, metrics)
        if (goal != null) GoalCard(goal, scope)
        Columns {
            BreakdownCard("Sources", listOf(ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.CAMPAIGN), filters)
            BreakdownCard("Pages", listOf(ReportDimension.PAGE, ReportDimension.ENTRY_PAGE, ReportDimension.EXIT_PAGE), filters)
            BreakdownCard("Places", listOf(ReportDimension.COUNTRY, ReportDimension.REGION, ReportDimension.CITY), filters)
            BreakdownCard("Devices", listOf(ReportDimension.DEVICE, ReportDimension.BROWSER, ReportDimension.OS), filters)
            BreakdownCard("Goals", listOf(ReportDimension.GOAL), filters)
            FunnelsCard(filters) { isAtEnd = true }
            // Searches, posts and crawlers can't be filtered, so they aren't there with a filter on.
            if (scope.filters.isEmpty()) Discovery(scope, isAtEnd, showsMoney)
        }
    }
}

// Figures

@Composable
private fun Tiles(overview: Reading.State<Metrics>, metrics: List<Metric>, chosen: Metric, choose: (Metric) -> Unit) {
    AdaptiveGrid(if (isLargeText) 240.dp else if (LocalIsWide.current) 200.dp else 150.dp, 10.dp, 10.dp, Modifier.fillMaxWidth()) {
        for (metric in metrics) Tile(overview, metric, metric == chosen) { choose(metric) }
    }
}

@Composable
private fun Tile(overview: Reading.State<Metrics>, metric: Metric, isChosen: Boolean, choose: () -> Unit) {
    val formats = LocalFormats.current
    val shape = RoundedCornerShape(14.dp)
    Column(
        Modifier.fillMaxWidth().clip(shape).background(palette.card).chosen(isChosen, palette.color(metric), shape).selectable(isChosen, role = Role.RadioButton, onClick = choose)
            .testTag("metric-${metric.name.lowercase()}").padding(12.dp),
        Arrangement.spacedBy(4.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            if (metric == Metric.GOAL) Symbol(R.drawable.ic_star, Modifier.semantics { contentDescription = "Main goal" }, 14.dp, palette.orange)
            FitText(metric.name(overview.value), Type.footnote, color = palette.secondary, smallest = 0.8f)
        }
        Row(Modifier.fillMaxWidth().outdated(overview.isOutdated), Arrangement.spacedBy(6.dp), Alignment.Bottom) {
            Row(Modifier.weight(1f)) {
                if (overview.isFirstLoad) {
                    Placeholder("00,000", Type.title2)
                } else {
                    FitText(metric.text(overview.value?.let(metric::value), overview.currency ?: LocalSite.current.currency, formats), Type.title2.digits, smallest = 0.5f)
                }
            }
            ChangeLabel(
                Trend(overview.value?.let(metric::value), overview.loaded?.report?.comparable()?.let(metric::value)), Type.caption, Modifier.padding(bottom = 4.dp), metric.isBetterWhenLower,
            )
        }
    }
}

// Over time

@Composable
private fun ReportChart(scope: Scope, metric: Metric, metrics: Metrics?) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val settings = LocalSettings.current
    val series = keep("series") { Reading<Rows<Point>>() }.read(Endpoints.timeseries(scope, settings.granularity))
    val notes = keep("notes") { Reading<Rows<Note>>() }.read(Endpoints.notes(scope))
    var selection by keep("selection") { mutableStateOf<Int?>(null) }
    val range = series.loaded?.report?.range
    LaunchedEffect(series.value) { selection = null }
    LaunchedEffect(series.loaded) { settings.shown = range?.interval }
    // The answer's own comes first: the server chooses larger steps than asked for when a period is long.
    val granularity = range?.interval ?: settings.granularity ?: settings.period.granularities.first()
    val currency = series.currency ?: site.currency
    val color = palette.color(metric)

    Card {
        CardContent(series, 240.dp) { rows ->
            val points = rows.items
            val selected = selection?.let(points::getOrNull)
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                // While a finger is on the chart, its header tells that bucket's figures.
                SplitRow(end = { Text(selected?.let { metric.text(metric.value(it), currency, formats) } ?: " ", color = color, style = Type.headline.digits, maxLines = 1) }) {
                    FitText(selected?.let { formats.bucket(it.label, granularity, long = true) } ?: metric.name(metrics), Type.headline, smallest = 0.7f)
                }
                val now = Instant.now()
                TimelineChart(
                    points.map { ChartValue(it.label, metric.value(it) ?: 0.0) }, granularity, metric.isTotal, color, { metric.text(it, currency, formats) }, selection, metric.name(metrics),
                    Modifier.fillMaxWidth().height(if (LocalIsWide.current) 300.dp else 210.dp),
                    unfinished = if (range != null && range.to > now) points.indexOfLast { it.start <= now }.takeIf { it >= 0 } else null,
                    notes = notes.value?.items.orEmpty().mapNotNullTo(HashSet()) { points.indexOf(it.date, range?.to) },
                ) { selection = it }
                val written = notes.value?.items.orEmpty()
                if (written.isNotEmpty()) NotesList(written, Modifier.outdated(notes.isOutdated))
            }
        }
    }
}

// How it's found

/** The server also answers websites that have none of this, with nothing in it. They don't get to see empty cards. */
@Composable
private fun Discovery(scope: Scope, isAtEnd: Boolean, showsMoney: Boolean) {
    val go = LocalGo.current
    val formats = LocalFormats.current
    val keywords = keep("keywords") { Reading<Rows<Keyword>>() }.read(if (isAtEnd) Endpoints.searchKeywords(scope, limit = 5) else null)
    val social = keep("social") { Reading<SocialReport>() }.read(if (isAtEnd) Endpoints.social(scope) else null)
    val crawlers = keep("crawlers") { Reading<CrawlerReport>() }.read(if (isAtEnd) Endpoints.crawlers(scope) else null)

    val searches = keywords.value?.items.orEmpty()
    if (searches.isNotEmpty()) {
        Card("Google searches", accessory = { SeeAll({ go(Route.Keywords) }, Modifier.testTag("all-keywords")) }) {
            CompositionLocalProvider(LocalCurrency provides keywords.currency) {
                Column(Modifier.outdated(keywords.isOutdated), Arrangement.spacedBy(14.dp)) { for (keyword in searches.take(5)) KeywordRow(keyword, showsMoney) }
            }
        }
    }
    val report = social.value
    if (report != null && !report.isEmpty) {
        Card("Posts", accessory = { SeeAll({ go(Route.Social) }, Modifier.testTag("all-social")) }) {
            CompositionLocalProvider(LocalCurrency provides social.currency) {
                Column(Modifier.outdated(social.isOutdated), Arrangement.spacedBy(14.dp)) {
                    for (post in report.posts.ifEmpty { report.profiles }.take(2)) SocialPostRow(post, showsMoney, isProfile = report.posts.isEmpty())
                }
            }
        }
    }
    val requests = crawlers.value?.summary
    if (requests != null && requests.hits > 0) {
        Card("AI and crawlers", accessory = { SeeAll({ go(Route.Crawlers) }, Modifier.testTag("all-crawlers")) }) {
            Facts(
                CrawlerCategory.entries.map { Fact(it.title, formats.count(requests.byCategory[it])) } + Fact("Visitors from AI", formats.count(requests.visitorsFromAI)),
                Modifier.outdated(crawlers.isOutdated),
            )
        }
    }
}

/** What the reports below are about. */
@Composable
fun FilterTitle(filters: List<Filter>) {
    val formats = LocalFormats.current
    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp).semantics(mergeDescendants = true) {}.testTag("filters"), Arrangement.spacedBy(6.dp)) {
        for (filter in filters) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Symbol(filter.dimension.icon, size = 16.dp, tint = palette.secondary)
                Text(filter.dimension.singular, color = palette.secondary, style = Type.subheadline)
                Text(filter.summary(formats), Modifier.weight(1f, fill = false), palette.primary, style = Type.subheadline.semibold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

/** The top of one or a few related breakdowns. */
@Composable
private fun BreakdownCard(title: String, dimensions: List<ReportDimension>, filters: List<Filter>) {
    val site = LocalSite.current
    val settings = LocalSettings.current
    val go = LocalGo.current
    val key = dimensions[0].code
    var dimension by keep("$key-chosen") { mutableStateOf(dimensions[0]) }
    val isNear: MutableState<Boolean> = keep("$key-near") { mutableStateOf(false) }
    val scope = site.scope(settings.period, settings.filters(filters))
    val state = keep(key) { Reading<Rows<BreakdownRow>>() }
        .read(if (isNear.value) Endpoints.breakdown(dimension, scope, limit = if (dimension == ReportDimension.COUNTRY) 300 else 8) else null)

    Card(title, Modifier.onNear { isNear.value = true }, accessory = { SeeAll({ go(Route.Breakdown(dimension, filters)) }, Modifier.testTag("all-$key")) }) {
        if (dimensions.size > 1) Segments(dimensions, dimension, { it.title }) { dimension = it }
        CardContent(state, 260.dp) { rows ->
            if (rows.items.isEmpty()) {
                EmptyNote(if (dimension == ReportDimension.GOAL) "No goals in this period." else "Nothing in this period.")
            } else {
                if (dimension == ReportDimension.COUNTRY) CountryMap(rows.items)
                BreakdownRows(dimension, rows.items.take(7), filters, LocalApp.current.seesRevenue(site))
            }
        }
    }
}

@Composable
private fun FunnelsCard(filters: List<Filter>, isNear: () -> Unit) {
    val go = LocalGo.current
    val near = keep("funnels-near") { mutableStateOf(false) }
    val state = keep("funnels") { Reading<Rows<Funnel>>() }.read(if (near.value) Endpoints.funnels(LocalSite.current.websiteId) else null)
    val seen = Modifier.onNear {
        near.value = true
        isNear()
    }
    Card("Funnels", seen) {
        CardContent(state, 120.dp) { rows ->
            if (rows.items.isEmpty()) {
                EmptyNote("Funnels you make in the dashboard show up here.")
            } else {
                Column(Modifier.reachingOut()) {
                    for (funnel in rows.items) {
                        SplitRow(
                            Modifier.clip(RoundedCornerShape(10.dp)).clickable(role = Role.Button) { go(Route.FunnelSteps(funnel, filters)) }.testTag("funnel-link").padding(8.dp, 7.dp),
                            end = { Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary) },
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(funnel.name, color = palette.primary, style = Type.subheadline.medium)
                                Text("${funnel.steps.size} steps", color = palette.secondary, style = Type.footnote)
                            }
                        }
                    }
                }
            }
        }
    }
}
