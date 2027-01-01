package com.crowdlinker.openrev.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.kit.AcquisitionGroup
import com.crowdlinker.openrev.kit.BreakdownSort
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.FailedReport
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.LifetimeValueRow
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.Movements
import com.crowdlinker.openrev.kit.MrrGroupRow
import com.crowdlinker.openrev.kit.MrrReport
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Point
import com.crowdlinker.openrev.kit.ProfitReport
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.RetentionReport
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.TracedReport
import com.crowdlinker.openrev.kit.Trend
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.display
import com.crowdlinker.openrev.model.isUnknown
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.ChangeLabel
import com.crowdlinker.openrev.views.ChartValue
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.Controls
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
import com.crowdlinker.openrev.views.PaymentLinks
import com.crowdlinker.openrev.views.ProblemView
import com.crowdlinker.openrev.views.SeeAll
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.TimelineChart
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.onNear
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import kotlin.math.abs

/** What came in, what comes in every month, and what customers are worth. */
@Composable
fun RevenueScreen() {
    val app = LocalApp.current
    val site = LocalSite.current
    val settings = LocalSettings.current
    val go = LocalGo.current
    val scope = site.scope(settings.period, settings.filters)
    val overview = keep("overview") { Reading<Metrics>() }.read(Endpoints.overview(scope))
    val mrr = keep("mrr") { Reading<MrrReport>() }.read(Endpoints.mrr(scope))
    val payments = keep("payments") { Reading<Rows<Payment>>() }.read(Endpoints.payments(scope, limit = 6))
    val metrics = overview.value
    val hasSubscriptions = mrr.value?.summary?.let { it.mrr > 0 || it.mrrStart > 0 } == true
    val profit = keep("profit") { Reading<ProfitReport>() }.read(Endpoints.profit(scope, CostGroup.CHANNEL, limit = 1))
    val retention = keep("retention") { Reading<RetentionReport>() }.read(if (hasSubscriptions) Endpoints.retention(site.scope(Period.AllTime, settings.filters)) else null)
    // The reports at the end are only asked for when someone scrolls there.
    var isAtEnd by keep("end") { mutableStateOf(false) }
    val traced = keep("traced") { Reading<TracedReport>() }.read(if (isAtEnd) Endpoints.traced(site.scope(settings.period)) else null)
    val failed = keep("failed") { Reading<FailedReport>() }.read(if (isAtEnd) Endpoints.failedPayments(scope) else null)
    LaunchedEffect(metrics) { if (metrics != null) app.learned(metrics, site) }

    Page("Revenue", "revenue", Controls(hasChart = true)) {
        StatusBanner(overview, saysEstimated = false)
        val problem = overview.problem
        if (problem != null && metrics == null) {
            ProblemView(problem, Modifier.height(height * 0.6f))
            return@Page
        }
        Columns(if (LocalIsWide.current) 440.dp else 280.dp) {
            Revenue(overview, scope)
            if (!profit.isUnknown) ProfitCard(profit)
            Recurring(mrr)
            if (hasSubscriptions) {
                RecurringSources(scope)
                if (!retention.isUnknown) RetentionCard(retention)
            }
            BreakdownCard(
                "Revenue by source", listOf(ReportDimension.SOURCE, ReportDimension.CHANNEL, ReportDimension.CAMPAIGN), emptyList(), Modifier.onNear { isAtEnd = true }, BreakdownSort.REVENUE,
            )
            // The server doesn't filter this one, and it would look as if it did.
            if (settings.filters.isEmpty()) CustomerValue(scope)
            if (!traced.isUnknown) TracedCard(traced)
            if (!failed.isUnknown) FailedPaymentsCard(failed)
            Card("Payments", accessory = { SeeAll({ go(Route.Payments(emptyList())) }, Modifier.testTag("all-payments")) }) {
                CardContent(payments, 260.dp) { rows -> if (rows.items.isEmpty()) EmptyNote("No payments in this period.") else PaymentLinks(rows.items) { true } }
            }
        }
    }
}

@Composable
private fun money(): (Double?, Formats.MoneyStyle) -> String {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    return { value, style -> value?.let { formats.money(it, currency, style) } ?: "–" }
}

@Composable
private fun Headline(title: String, value: String, trend: Trend) {
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Text(title, color = palette.secondary, style = Type.subheadline)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            FitText(value, Type.largeTitle.digits, Modifier.weight(1f, fill = false), smallest = 0.5f)
            ChangeLabel(trend, Type.subheadline)
        }
    }
}

private fun trend(now: Long?, before: Long?) = Trend(now?.toDouble(), before?.toDouble())

@Composable
private fun Revenue(overview: Reading.State<Metrics>, scope: Scope) {
    val formats = LocalFormats.current
    val settings = LocalSettings.current
    val series = keep("series") { Reading<Rows<Point>>() }.read(Endpoints.timeseries(scope, settings.granularity))
    var selection by keep("selection") { mutableStateOf<Int?>(null) }
    LaunchedEffect(series.value) { selection = null }
    LaunchedEffect(series.loaded) { settings.shown = series.loaded?.report?.range?.interval }
    val short = Formats.MoneyStyle.SHORT
    Card {
        CardContent(overview, 330.dp) { now ->
            val money = money()
            val points = series.value?.items.orEmpty()
            val selected = selection?.let(points::getOrNull)
            val interval = series.loaded?.report?.range?.interval ?: settings.granularity ?: Granularity.DAY
            val before = overview.loaded?.report?.comparable()
            Headline(
                selected?.let { formats.bucket(it.label, interval, long = true) } ?: "Revenue", money(selected?.revenue ?: now.revenue, short),
                if (selected == null) Trend(now.revenue, before?.revenue) else Trend.none,
            )
            TimelineChart(
                points.map { ChartValue(it.label, it.revenue ?: 0.0) }, interval, true, palette.money, { money(it, short) }, selection, "Revenue over time",
                Modifier.fillMaxWidth().height(190.dp).outdated(series.isOutdated),
            ) { selection = it }
            Facts(
                listOf(
                    Fact("New sales", money(now.newRevenue, short), Trend(now.newRevenue, before?.newRevenue)),
                    Fact("Renewals", money(now.renewalRevenue, short), Trend(now.renewalRevenue, before?.renewalRevenue)),
                    Fact("Refunds", money(now.refunds, short), Trend(now.refunds, before?.refunds), isBetterWhenLower = true),
                    Fact("Payments", formats.count(now.payments ?: 0), trend(now.payments, before?.payments)),
                    Fact("Average payment", money(now.averageOrder, Formats.MoneyStyle.REGULAR), Trend(now.averageOrder, before?.averageOrder)),
                    Fact("Customers", formats.count(now.customers ?: 0), trend(now.customers, before?.customers)),
                    Fact("Conversion", now.conversionRate?.let { formats.percent(it) } ?: "–", Trend(now.conversionRate, before?.conversionRate)),
                ),
            )
        }
    }
}

@Composable
private fun Recurring(mrr: Reading.State<MrrReport>) {
    val formats = LocalFormats.current
    var selection by keep("mrr-selection") { mutableStateOf<Int?>(null) }
    LaunchedEffect(mrr.value) { selection = null }
    val short = Formats.MoneyStyle.SHORT
    Card {
        CardContent(mrr, 330.dp) { report ->
            val money = money()
            val summary = report.summary
            if (summary.mrr == 0.0 && summary.mrrStart == 0.0 && summary.newSubscribers == 0L) {
                Text("Monthly recurring revenue", Modifier.semantics { heading() }, palette.primary, style = Type.headline)
                EmptyNote("Subscriptions show up here with their first payment.")
                return@CardContent
            }
            val points = report.timeseries
            val selected = selection?.let(points::getOrNull)
            val interval = mrr.loaded?.report?.range?.interval ?: Granularity.DAY
            fun percent(value: Double?) = value?.let { formats.percent(it) } ?: "–"
            Headline(
                selected?.let { formats.bucket(it.label, interval, long = true) } ?: "Monthly recurring revenue", money(selected?.mrr ?: summary.mrr, short),
                if (selected == null) Trend(summary.mrr, summary.mrrStart) else Trend.none,
            )
            TimelineChart(
                points.map { ChartValue(it.label, it.mrr) }, interval, false, palette.money, { money(it, short) }, selection, "Monthly recurring revenue over time",
                Modifier.fillMaxWidth().height(190.dp), tag = "mrr-chart",
            ) { selection = it }
            MovementsView(summary.movements)
            Facts(
                listOf(
                    Fact("Subscribers", formats.count(summary.subscribers), trend(summary.subscribers, summary.subscribersStart)), Fact("New", formats.count(summary.newSubscribers)),
                    Fact("Lost", formats.count(summary.churnedSubscribers)), Fact("Per subscriber", money(summary.revenuePerSubscriber, Formats.MoneyStyle.REGULAR)),
                    Fact("Yearly", money(summary.arr, short)), Fact("Churn", percent(summary.churnRate)), Fact("Revenue churn", percent(summary.revenueChurnRate)),
                    Fact("Retention", percent(summary.netRevenueRetention)),
                ),
            )
        }
    }
}

/** What made MRR grow and shrink. */
@Composable
private fun MovementsView(movements: Movements) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    val rows = listOf(
        "New" to movements.new, "Upgrades" to movements.expansion, "Came back" to movements.reactivation, "Downgrades" to movements.contraction, "Cancelled" to movements.churn,
    ).filter { it.second != 0.0 }
    val largest = rows.maxOfOrNull { abs(it.second) } ?: 1.0
    val scale = LocalDensity.current.fontScale.coerceAtMost(1.6f)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((title, amount) in rows) {
            Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                FitText(title, Type.footnote, Modifier.width(80.dp * scale), smallest = 0.7f)
                Box(Modifier.weight(1f)) {
                    Box(
                        Modifier.fillMaxWidth((abs(amount) / largest).toFloat()).widthIn(min = 4.dp).height(8.dp)
                            .background((if (amount > 0) palette.money else palette.red).copy(alpha = 0.75f), CircleShape),
                    )
                }
                Text(
                    (if (amount > 0) "+" else "") + formats.money(amount, currency), Modifier.widthIn(min = 64.dp), palette.secondary, style = Type.footnote.digits, maxLines = 1,
                    textAlign = TextAlign.End,
                )
            }
        }
    }
}

/** A group's name, what's known about it, and its amount. */
@Composable
private fun AmountRow(title: String, detail: String, amount: String) {
    SplitRow(Modifier.semantics(mergeDescendants = true) {}, 8.dp, { Text(amount, color = palette.money, style = Type.subheadline.semibold.digits, maxLines = 1) }) {
        Column {
            Text(title, color = palette.primary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(detail, color = palette.secondary, style = Type.footnote, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Where the subscribers came from. */
@Composable
private fun RecurringSources(scope: Scope) {
    val formats = LocalFormats.current
    var group by keep("recurring-group") { mutableStateOf(AcquisitionGroup.CHANNEL) }
    val state = keep("recurring-by") { Reading<Rows<MrrGroupRow>>() }.read(Endpoints.mrrBreakdown(scope, group))
    val short = Formats.MoneyStyle.SHORT
    Card("MRR by acquisition", Modifier.testTag("recurring-by")) {
        Segments(AcquisitionGroup.entries, group, { it.title }) { group = it }
        CardContent(state, 260.dp) { rows ->
            val money = money()
            if (rows.items.isEmpty()) EmptyNote("No subscribers in this period.")
            for (row in rows.items.take(8)) {
                // Never what's new without what's lost.
                val detail = listOfNotNull(
                    if (row.subscribers == 1L) "1 subscriber" else "${formats.count(row.subscribers)} subscribers",
                    if (row.newMrr != 0.0) "${money(abs(row.newMrr), short)} new" else null, if (row.churnedMrr != 0.0) "${money(abs(row.churnedMrr), short)} lost" else null,
                ).joinToString(" · ")
                AmountRow(group.dimension.display(row.value, formats), detail, money(row.mrr, short))
            }
        }
    }
}

@Composable
private fun CustomerValue(scope: Scope) {
    val formats = LocalFormats.current
    var group by keep("value-group") { mutableStateOf(AcquisitionGroup.CHANNEL) }
    val state = keep("value") { Reading<Rows<LifetimeValueRow>>() }.read(Endpoints.lifetimeValue(scope, group))
    Card("Customer lifetime value", Modifier.testTag("customer-value")) {
        Segments(AcquisitionGroup.entries, group, { it.title }) { group = it }
        CardContent(state, 260.dp) { rows ->
            val money = money()
            if (rows.items.isEmpty()) {
                EmptyNote("No new customers in this period.")
                return@CardContent
            }
            for (row in rows.items.take(8)) {
                AmountRow(
                    group.dimension.display(row.value, formats), "${formats.count(row.customers)} ${if (row.customers == 1L) "customer" else "customers"}, ${formats.percent(row.repeatRate, 0)} paid again",
                    money(row.averageValue, Formats.MoneyStyle.SHORT),
                )
            }
            Text("What customers won in this period have paid on average since their first visit.", color = palette.secondary, style = Type.footnote)
        }
    }
}
