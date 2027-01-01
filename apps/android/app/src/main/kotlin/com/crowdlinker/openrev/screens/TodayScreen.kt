package com.crowdlinker.openrev.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Point
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.Realtime
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.Trend
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.kit.demo.main
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.Metric
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.views.AdaptiveGrid
import com.crowdlinker.openrev.views.BreakdownRows
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.ChangeLabel
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.DayRaceChart
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.FirstThatFits
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.LiveDot
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalIsWide
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.PaymentLinks
import com.crowdlinker.openrev.views.Placeholder
import com.crowdlinker.openrev.views.ProblemView
import com.crowdlinker.openrev.views.SeeAll
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.title
import com.crowdlinker.openrev.views.touchable
import java.time.Instant
import kotlin.math.max
import kotlin.time.Duration.Companion.seconds

/** How today is going, next to yesterday at the same time, and what just happened. */
@Composable
fun TodayScreen() {
    val app = LocalApp.current
    val site = LocalSite.current
    val go = LocalGo.current
    val showsMoney = app.seesRevenue(site)
    val today = site.scope(Period.Today)

    val overview = keep("overview") { Reading<Metrics>() }.read(Endpoints.overview(today), 60.seconds)
    val points = keep("today") { Reading<Rows<Point>>() }.read(Endpoints.timeseries(today, Granularity.HOUR), 60.seconds)
    val before = keep("yesterday") { Reading<Rows<Point>>() }.read(Endpoints.timeseries(site.scope(Period.Yesterday), Granularity.HOUR), 600.seconds)
    val live = keep("live") { Reading<Realtime>() }.read(Endpoints.realtime(site.websiteId), 15.seconds)
    val sources = keep("sources") { Reading<Rows<BreakdownRow>>() }.read(Endpoints.breakdown(ReportDimension.SOURCE, today, limit = 6), 60.seconds)
    val pages = keep("pages") { Reading<Rows<BreakdownRow>>() }.read(Endpoints.breakdown(ReportDimension.PAGE, today, limit = 6), 60.seconds)
    val payments = keep("payments") { Reading<Rows<Payment>>() }.read(if (showsMoney) Endpoints.payments(site.scope(Period.Last7Days), limit = 6) else null, 60.seconds)

    val metrics = overview.value
    val currency = overview.currency ?: site.currency
    LaunchedEffect(metrics) {
        if (metrics == null) return@LaunchedEffect
        app.learned(metrics, site)
        if (currency != site.currency) app.refreshWebsites()
    }

    Page("Today", "today") {
        StatusBanner(overview)
        val problem = overview.problem
        if (problem != null && metrics == null) {
            ProblemView(problem, Modifier.height(height * 0.7f))
            return@Page
        }
        AttentionCard()
        Hero(overview, points, before, live, if (showsMoney) Metric.REVENUE else Metric.VISITORS, currency)
        Columns {
            if (showsMoney) {
                Card("Latest sales", accessory = { SeeAll({ go(Route.Payments(emptyList())) }, Modifier.testTag("all-payments")) }) {
                    CardContent(payments, 220.dp) { rows ->
                        val day = Instant.now().day(site.zone)
                        if (rows.items.isEmpty()) EmptyNote("No sales in the last 7 days.") else PaymentLinks(rows.items) { it.date.day(site.zone) != day }
                    }
                }
            }
            for ((dimension, state, title) in listOf(Triple(ReportDimension.SOURCE, sources, "Where people come from"), Triple(ReportDimension.PAGE, pages, "What they look at"))) {
                Card(title, accessory = { SeeAll({ go(Route.Breakdown(dimension, emptyList())) }) }) {
                    CardContent(state, 220.dp) { rows ->
                        if (rows.items.isEmpty()) EmptyNote("Nobody yet today.") else BreakdownRows(dimension, rows.items, emptyList(), showsMoney)
                    }
                }
            }
        }
    }
}

/** The first five seconds. */
@Composable
private fun Hero(
    overview: Reading.State<Metrics>, points: Reading.State<Rows<Point>>, before: Reading.State<Rows<Point>>, live: Reading.State<Realtime>, main: Metric, currency: String,
) {
    val isWide = LocalIsWide.current
    Card {
        // Next to another app's window, a wide layout can still be a narrow one.
        BoxWithConstraints {
            if (isWide && maxWidth >= 500.dp) {
                Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(32.dp)) {
                    Column(Modifier.weight(1f, fill = false).widthIn(max = 380.dp), Arrangement.spacedBy(20.dp)) {
                        Headline(overview, live, main, currency)
                        Figures(overview, main == Metric.REVENUE, currency)
                    }
                    Race(points, before, main, currency, Modifier.weight(1.2f).height(260.dp))
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Headline(overview, live, main, currency)
                    Race(points, before, main, currency, Modifier.fillMaxWidth().height(158.dp))
                    Figures(overview, main == Metric.REVENUE, currency)
                }
            }
        }
    }
}

@Composable
private fun Headline(overview: Reading.State<Metrics>, live: Reading.State<Realtime>, main: Metric, currency: String) {
    val formats = LocalFormats.current
    val window = LocalWindow.current
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            Text(if (main == Metric.REVENUE) "Revenue today" else "Visitors today", Modifier.weight(1f), palette.secondary, style = Type.subheadline.medium)
            // Who was online when the figures were saved says nothing.
            val online = live.value?.visitors?.takeIf { live.problem == null }
            val pill = if (online == null) Modifier.alpha(0f).semantics { } else Modifier.touchable(RoundedCornerShape(50)) { window.section = AppSection.VISITORS }
            Row(
                pill.background(palette.money.copy(alpha = 0.13f)).padding(horizontal = 12.dp, vertical = 7.dp).testTag("online"),
                Arrangement.spacedBy(7.dp), Alignment.CenterVertically,
            ) {
                if (online != null) LiveDot()
                Text(if (online == null) " " else "${formats.count(online)} online", color = palette.primary, style = Type.subheadline.medium.digits, maxLines = 1)
            }
        }
        if (overview.isFirstLoad) {
            Placeholder("$0,000", Type.headlineFigure)
        } else {
            FitText(main.text(overview.value?.let(main::value), currency, formats), Type.headlineFigure.digits, Modifier.testTag("headline"), smallest = 0.4f)
        }
        Comparison(overview, main, currency, Type.subheadline)
    }
}

private fun trend(state: Reading.State<Metrics>, metric: Metric) = Trend(state.value?.let(metric::value), state.loaded?.report?.comparable()?.let(metric::value))

@Composable
private fun Comparison(overview: Reading.State<Metrics>, metric: Metric, currency: String, style: TextStyle) {
    val formats = LocalFormats.current
    val report = overview.loaded?.report
    val before = report?.previous?.let(metric::value)
    // Servers before `compare=elapsed` compare with all of yesterday, and the words must say so.
    val text = before?.let { metric.text(it, currency, formats) + if (report.previousRange != null) " yesterday by now" else " yesterday" }

    @Composable
    fun change() = ChangeLabel(trend(overview, metric), style, isBetterWhenLower = metric.isBetterWhenLower)

    @Composable
    fun words() {
        if (text != null) Text(text, color = palette.secondary, style = style, maxLines = 1)
    }
    FirstThatFits(
        Modifier,
        { Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) { change(); words() } },
        { Column(verticalArrangement = Arrangement.spacedBy(2.dp)) { change(); words() } },
    )
}

@Composable
private fun Race(points: Reading.State<Rows<Point>>, before: Reading.State<Rows<Point>>, main: Metric, currency: String, modifier: Modifier) {
    val formats = LocalFormats.current
    val today = points.value?.items
    if (today == null) {
        Box(modifier)
        return
    }
    DayRaceChart(
        Glance.samples(today, Instant.now(), main::value), Glance.samples(before.value?.items.orEmpty(), Instant.MAX, main::value), palette.color(main),
        { main.text(it, currency, formats) }, modifier,
    )
}

/** Three fit on a small phone, and fewer as the text grows. */
@Composable
private fun Figures(overview: Reading.State<Metrics>, showsMoney: Boolean, currency: String) {
    val formats = LocalFormats.current
    // The goal its owner follows is worth more than what can be worked out from the other two.
    val hasGoal = overview.value?.kpi != null
    val metrics = if (showsMoney) {
        listOf(Metric.VISITORS, Metric.CONVERSION_RATE, if (hasGoal) Metric.GOAL else Metric.REVENUE_PER_VISITOR)
    } else {
        listOf(Metric.VISITS, Metric.PAGEVIEWS, if (hasGoal) Metric.GOAL else Metric.BOUNCE_RATE)
    }
    AdaptiveGrid(88.dp * LocalDensity.current.fontScale, 12.dp, 14.dp, Modifier.fillMaxWidth()) {
        for (metric in metrics) {
            Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
                FitText(if (metric == Metric.REVENUE_PER_VISITOR) "Per visitor" else metric.name(overview.value), Type.footnote, color = palette.secondary, smallest = 0.8f)
                if (overview.isFirstLoad) {
                    Placeholder("0,000", Type.title3)
                } else {
                    FitText(metric.text(overview.value?.let(metric::value), currency, formats), Type.title3.digits)
                }
                ChangeLabel(trend(overview, metric), Type.caption, isBetterWhenLower = metric.isBetterWhenLower)
            }
        }
    }
}
