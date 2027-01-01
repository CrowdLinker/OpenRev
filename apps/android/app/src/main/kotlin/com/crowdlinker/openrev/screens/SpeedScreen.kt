package com.crowdlinker.openrev.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.kit.DeviceKind
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.FastSlow
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.SpeedMetric
import com.crowdlinker.openrev.kit.SpeedRating
import com.crowdlinker.openrev.kit.SpeedReport
import com.crowdlinker.openrev.kit.SpeedStats
import com.crowdlinker.openrev.model.DeviceName
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.summary
import com.crowdlinker.openrev.views.AdaptiveGrid
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.DotChart
import com.crowdlinker.openrev.views.DotValue
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Limit
import com.crowdlinker.openrev.views.Lined
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalIsWide
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.Meter
import com.crowdlinker.openrev.views.MixedText
import com.crowdlinker.openrev.views.Palette
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.address
import com.crowdlinker.openrev.views.chosen
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.isLargeText
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToInt

private enum class SpeedTable(val title: String) { PAGES("Pages"), DEVICES("Devices"), COUNTRIES("Countries"), BROWSERS("Browsers") }

/** How fast the pages are for visitors. */
@Composable
fun SpeedScreen() {
    val site = LocalSite.current
    var device by keep("device") { mutableStateOf<DeviceKind?>(null) }
    var metric by keep("metric") { mutableStateOf(SpeedMetric.LCP) }
    val state = keep("speed") { Reading<SpeedReport>() }.read(Endpoints.speed(site.scope(LocalSettings.current.period), device))
    ReportPage(
        state, "Speed", "speed", "Measured in your visitors' browsers. Three out of four page loads were this fast or faster.", Controls(hasFilters = false),
    ) {
        Segments(listOf(null) + DeviceKind.entries, device, { it?.let { kind -> DeviceName.of(kind.code) } ?: "All" }, Modifier.widthIn(max = 480.dp)) { device = it }
        val report = state.value
        if (report == null) {
            Card { CardContent(state, 480.dp) {} }
            return@ReportPage
        }
        CompositionLocalProvider(LocalCurrency provides state.currency) {
            Column(Modifier.outdated(state.isOutdated), Arrangement.spacedBy(16.dp)) { Figures(report, metric) { metric = it } }
        }
    }
}

@Composable
private fun Figures(report: SpeedReport, metric: SpeedMetric, choose: (SpeedMetric) -> Unit) {
    if (!report.isOn) {
        Card {
            EmptyReport(
                if (report.isEmpty) "See how fast your pages are for visitors" else "Page speed is off",
                if (report.isEmpty) "OpenRev measures it with a second small file that loads after the page is done. It's turned on in the dashboard, under Speed."
                else "New visits aren't measured. What was measured before is below.",
                Place.SPEED.icon,
            )
        }
    } else if (report.isEmpty) {
        Card {
            EmptyReport(
                "Nothing measured in this period", "Page speed is on. A visit is counted when the visitor leaves the page, so the first numbers come with your next visitors.",
                Place.SPEED.icon,
            )
        }
    }
    if (report.isEmpty) return
    val formats = LocalFormats.current
    Tiles(report, metric, choose)
    SpeedOverTime(report, metric)
    Columns(340.dp) {
        FixFirst(report)
        Comparison(report)
    }
    Table(report, metric)
    val few = "Gray numbers rest on fewer than 50 page loads. Not every browser measures everything, and visitors who leave before the page has loaded aren't measured."
    val busy = "This website is busy, so about ${formats.percent(report.sampleRate, if (report.sampleRate < 0.1) 1 else 0)} of visits are measured. "
    Footnote((if (report.isOn && report.sampleRate < 1) busy else "") + few)
}

private val SpeedMetric.title: String
    get() = when (this) {
        SpeedMetric.LCP -> "Main content"
        SpeedMetric.INP -> "Reacts to a click"
        SpeedMetric.CLS -> "Jumps around"
        SpeedMetric.FCP -> "First thing shown"
        SpeedMetric.TTFB -> "Server answers"
    }

private val SpeedMetric.explanation: String
    get() = when (this) {
        SpeedMetric.LCP -> "When the biggest text or image is on screen (LCP)"
        SpeedMetric.INP -> "How long the page takes to react to a click, tap or key (INP)"
        SpeedMetric.CLS -> "How much things move while the page loads and is used (CLS). 0 is best"
        SpeedMetric.FCP -> "When the first text or image is on screen (FCP)"
        SpeedMetric.TTFB -> "How long until your server's answer starts to arrive (TTFB)"
    }

private fun SpeedMetric.text(value: Double): String = when {
    this == SpeedMetric.CLS -> String.format(Locale.US, "%.2f", value)
    value < 1000 -> "${value.roundToInt()} ms"
    else -> String.format(Locale.US, if (value < 9950) "%.1f s" else "%.0f s", value / 1000)
}

private val SpeedRating.title: String
    get() = when (this) {
        SpeedRating.GOOD -> "Good"
        SpeedRating.NEEDS_WORK -> "Needs work"
        SpeedRating.POOR -> "Poor"
    }

private fun Palette.color(rating: SpeedRating): Color = when (rating) {
    SpeedRating.GOOD -> money
    SpeedRating.NEEDS_WORK -> orange
    SpeedRating.POOR -> red
}

/** Gray when it rests on few loads. */
private fun Palette.color(stats: SpeedStats?): Color = if (stats == null || stats.isFew) secondary else color(stats.rating)

private fun loads(count: Long, formats: Formats) = if (count == 1L) "1 page load" else "${formats.count(count)} page loads"

// Figures

@Composable
private fun Tiles(report: SpeedReport, chosen: SpeedMetric, choose: (SpeedMetric) -> Unit) {
    val formats = LocalFormats.current
    AdaptiveGrid(if (isLargeText) 240.dp else if (LocalIsWide.current) 180.dp else 150.dp, 10.dp, 10.dp, Modifier.fillMaxWidth()) {
        for (metric in SpeedMetric.entries) {
            val stats = report.summary[metric]
            val shape = RoundedCornerShape(14.dp)
            Column(
                Modifier.fillMaxWidth().clip(shape).background(palette.card).chosen(metric == chosen, palette.brand, shape).selectable(metric == chosen, role = Role.RadioButton) { choose(metric) }
                    .testTag("speed-${metric.code}").padding(12.dp),
                Arrangement.spacedBy(5.dp),
            ) {
                FitText(metric.title, Type.footnote, color = palette.secondary, smallest = 0.8f)
                Text(stats?.let { metric.text(it.p75) } ?: "–", color = palette.color(stats), style = Type.title2.digits, maxLines = 1)
                FitText(
                    if (stats == null) "Not measured yet" else if (stats.isFew) "Too few: ${loads(stats.samples, formats)}" else stats.rating.title, Type.footnote, color = palette.secondary,
                    smallest = 0.7f,
                )
                if (stats != null) RatingBar(stats)
            }
        }
    }
}

/** How many of the loads were good, so-so and poor. */
@Composable
private fun RatingBar(stats: SpeedStats) {
    Row(Modifier.fillMaxWidth().height(6.dp).clip(CircleShape), Arrangement.spacedBy(1.dp)) {
        for ((share, rating) in listOf(stats.good to SpeedRating.GOOD, stats.needsWork to SpeedRating.NEEDS_WORK, stats.poor to SpeedRating.POOR)) {
            if (share > 0) Box(Modifier.weight(share.toFloat()).fillMaxHeight().background(palette.color(rating)))
        }
    }
}

// Over time

@Composable
private fun SpeedOverTime(report: SpeedReport, metric: SpeedMetric) {
    val formats = LocalFormats.current
    val points = report.timeseries
    val interval = report.interval
    var selection by keep("selection") { mutableStateOf<Int?>(null) }
    LaunchedEffect(points) { selection = null }
    val selected = selection?.let(points::getOrNull)
    val stats = selected?.metrics?.get(metric)
    Card {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SplitRow(spacing = 8.dp, end = { Text(if (selected == null) " " else stats?.let { metric.text(it.p75) } ?: "–", color = palette.color(stats), style = Type.headline.digits) }) {
                FitText(selected?.let { formats.bucket(it.label, interval, long = true) } ?: metric.title, Type.headline, smallest = 0.7f)
            }
            Text(if (selected == null) metric.explanation else stats?.let { loads(it.samples, formats) } ?: "Nothing measured", color = palette.secondary, style = Type.footnote)
        }
        val colors = palette
        DotChart(
            points.map { point -> point.metrics[metric].let { DotValue(point.label, it?.p75, colors.color(it)) } }, interval,
            listOf(Limit(metric.good, "good below", colors.color(SpeedRating.GOOD)), Limit(metric.poor, "poor above", colors.color(SpeedRating.POOR))),
            { if (it == 0.0) "0" else metric.text(it) }, selection, metric.title, Modifier.fillMaxWidth().height(if (LocalIsWide.current) 260.dp else 200.dp), "speed-chart",
        ) { selection = it }
    }
}

// What to do

@Composable
private fun FixFirst(report: SpeedReport) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    Card("Fix these pages first") {
        if (report.fixFirst.isEmpty()) {
            val isMeasured = report.pages.any { page -> SpeedMetric.entries.any { it.isVital && page.metrics[it]?.isFew == false } }
            EmptyNote(if (isMeasured) "Nothing to fix: every page with enough measurements is good." else "No page has enough measurements yet (50 loads).")
            return@Card
        }
        Lined(report.fixFirst) { fix ->
            SplitRow(Modifier.semantics(mergeDescendants = true) {}, 10.dp, {
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    fix.revenue?.let { Text(formats.money(it, currency), color = palette.money, style = Type.subheadline.medium.digits, maxLines = 1) }
                    Text(Phrase.visitors(fix.visitors, formats), color = palette.secondary, style = Type.footnote.digits, maxLines = 1)
                }
            }) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(address(fix.page), color = palette.primary, style = Type.subheadline.medium, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    val color = palette.color(fix.rating)
                    MixedText(Type.footnote) {
                        append("${fix.metric.title}: ")
                        withStyle(SpanStyle(color = color)) { append(fix.metric.text(fix.p75)) }
                        append(", not good in ${formats.percent(fix.share, 0)} of loads")
                    }
                }
            }
        }
        Hint(
            if (report.fixFirst.any { it.revenue != null }) "Ordered by the revenue of visitors who saw the page, times the share of loads that aren't good."
            else "Ordered by visitors, times the share of loads that aren't good.",
        )
    }
}

@Composable
private fun Comparison(report: SpeedReport) {
    val formats = LocalFormats.current
    val visits = report.visits
    Card("Do slow pages cost you conversions?") {
        if (report.convertedBy == null) {
            Hint("There's no purchase or goal to compare yet.")
        } else if (visits == null || visits.verdict == FastSlow.Verdict.TOO_LITTLE) {
            fun count(pick: (FastSlow.Visits) -> Long, of: FastSlow.Visits?) = of?.let(pick) ?: 0
            val converted = count({ it.conversions }, visits?.fast) + count({ it.conversions }, visits?.slow)
            Hint(
                "Too early to tell. This needs at least 100 visits of each kind, and enough conversions to compare. So far: " +
                    "${formats.count(count({ it.visits }, visits?.fast))} fast, ${formats.count(count({ it.visits }, visits?.slow))} slow, ${formats.count(converted)} converted.",
            )
        } else {
            Text(
                when (visits.verdict) {
                    FastSlow.Verdict.FAST -> "Visits with fast pages converted more often."
                    FastSlow.Verdict.SLOW -> "Visits with slow pages converted more often."
                    else -> "No clear difference yet: this much can still be chance."
                },
                color = palette.primary, style = Type.subheadline,
            )
            val most = maxOf(visits.fast.conversionRate, visits.slow.conversionRate)
            Side("Fast visits", visits.fast, most, palette.money, report.goal)
            Side("Slow visits", visits.slow, most, palette.orange, report.goal)
            if (visits.verdict == FastSlow.Verdict.FAST) Hint("This is a link, not proof. People with a slow phone or connection may buy less for other reasons too.")
            if (visits.verdict == FastSlow.Verdict.SLOW) Hint("This is a link, not proof. The pages people see just before they buy may simply be slower ones.")
        }
        Hint("A visit is fast when its main content showed within 2.5 seconds, on average over its measured pages.")
    }
}

@Composable
private fun Side(title: String, visits: FastSlow.Visits, most: Double, color: Color, goal: String?) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        SplitRow(spacing = 8.dp, end = {
            MixedText(Type.footnote.digits) {
                withStyle(SpanStyle(color = Color.Unspecified, fontWeight = FontWeight.SemiBold)) { append(formats.percent(visits.conversionRate, 2)) }
                append(goal?.let { " completed “$it”" } ?: " bought")
            }
        }) { Text(title, color = palette.primary, style = Type.subheadline.medium) }
        Meter(if (most > 0) visits.conversionRate / most else 0.0, color = color)
        Text(
            listOfNotNull("${formats.count(visits.conversions)} of ${Phrase.visits(visits.visits, formats)}", visits.revenue?.let { formats.money(it, currency) }).joinToString(" · "),
            color = palette.secondary, style = Type.footnote.digits,
        )
    }
}

// Pages and others

private class SpeedRow(val value: String, val visitors: Long?, val revenue: Double?, val metrics: Map<SpeedMetric, SpeedStats>)

@Composable
private fun Table(report: SpeedReport, metric: SpeedMetric) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    var table by keep("table") { mutableStateOf(SpeedTable.PAGES) }
    fun plain(rows: List<SpeedReport.Row>) = rows.map { SpeedRow(it.value, null, null, it.metrics) }
    val rows = when (table) {
        SpeedTable.PAGES -> report.pages.map { SpeedRow(it.page, it.visitors, it.revenue, it.metrics) }
        SpeedTable.DEVICES -> plain(report.devices)
        SpeedTable.COUNTRIES -> plain(report.countries)
        SpeedTable.BROWSERS -> plain(report.browsers)
    }
    Card {
        Segments(SpeedTable.entries, table, { it.title }) { table = it }
        Text(metric.title, color = palette.secondary, style = Type.footnote)
        if (rows.isEmpty()) EmptyNote("Nothing measured in this period.")
        Lined(rows.take(50)) { row ->
            val stats = row.metrics[metric]
            val name = when {
                row.value.isEmpty() -> "Unknown"
                table == SpeedTable.COUNTRIES -> "${Formats.flag(row.value)} ${formats.country(row.value) ?: row.value}"
                table == SpeedTable.DEVICES -> DeviceName.of(row.value)
                else -> row.value
            }
            SplitRow(Modifier.semantics(mergeDescendants = true) {}, 10.dp, {
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(stats?.let { metric.text(it.p75) } ?: "–", color = palette.color(stats), style = Type.subheadline.semibold.digits, maxLines = 1)
                    if (stats != null) Text(if (stats.isFew) "Too few to rely on" else stats.rating.title, color = palette.color(stats), style = Type.footnote, maxLines = 1)
                }
            }) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(name, color = palette.primary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    Text(
                        listOfNotNull(
                            row.visitors?.let { Phrase.visitors(it, formats) } ?: loads(row.metrics.values.maxOfOrNull { it.samples } ?: 0, formats),
                            row.revenue?.takeIf { it > 0 }?.let { formats.money(it, currency) },
                        ).joinToString(" · "),
                        color = palette.secondary, style = Type.footnote.digits, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
