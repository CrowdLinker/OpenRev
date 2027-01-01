package com.crowdlinker.openrev.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.AttributionModel
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.FailedReport
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Note
import com.crowdlinker.openrev.kit.Payback
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.ProfitNumbers
import com.crowdlinker.openrev.kit.ProfitReport
import com.crowdlinker.openrev.kit.ProfitRow
import com.crowdlinker.openrev.kit.ProviderName
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.RetentionNumbers
import com.crowdlinker.openrev.kit.RetentionReport
import com.crowdlinker.openrev.kit.Sales
import com.crowdlinker.openrev.kit.TracedReport
import com.crowdlinker.openrev.kit.TracedShare
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.views.AdaptiveGrid
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.Fact
import com.crowdlinker.openrev.views.Facts
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.GroupName
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Lined
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.Meter
import com.crowdlinker.openrev.views.OwnPeriod
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.SeeAll
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.ValueLine
import com.crowdlinker.openrev.views.channel
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import com.crowdlinker.openrev.views.title
import java.time.Instant
import java.util.Locale
import kotlin.math.abs

// What belongs to revenue but is more than a number: costs and profit, who stays, what failed, and what has no source.

@Composable
private fun currency(): String = LocalCurrency.current ?: LocalSite.current.currency

/** `4.56×`, with fewer decimals for larger ones. */
private fun times(value: Double?): String =
    if (value == null) "–" else String.format(Locale.US, if (abs(value) >= 100) "%,.0f×" else if (abs(value) >= 10) "%.1f×" else "%.2f×", value)

/** When the new customers had paid their costs back. */
private fun text(payback: Payback, customers: Long, formats: Formats): String {
    val days = payback.days
    return when {
        days != null -> if (days == 0L) "First day" else if (days == 1L) "1 day" else "${formats.count(days)} days"
        customers == 0L -> "No customers yet"
        else -> payback.share?.let { "Not yet, ${formats.percent(minOf(it, 0.999), 0)} back" } ?: "–"
    }
}

private fun subscribers(count: Long, formats: Formats) = if (count == 1L) "1 subscriber" else "${formats.count(count)} subscribers"

/** Below a list that the server cut off. */
@Composable
private fun More(shown: Int, count: Long) {
    if (count > shown) Hint("The first $shown of ${LocalFormats.current.count(count)}.")
}

// Profit

private fun facts(numbers: ProfitNumbers, formats: Formats, currency: String) = listOf(
    Fact("Costs", formats.money(numbers.cost, currency)), Fact("Return", times(numbers.returnOnSpend)),
    Fact("Cost per new customer", numbers.payback.costPerCustomer?.let { formats.money(it, currency) } ?: "–"), Fact("Paid back", text(numbers.payback, numbers.newCustomers, formats)),
)

/** Under the cards about revenue. */
@Composable
fun ProfitCard(state: Reading.State<ProfitReport>) {
    val formats = LocalFormats.current
    val go = LocalGo.current
    Card(
        "Profit", Modifier.testTag("profit-card"), accessory = { if (state.value?.hasCosts == true) SeeAll({ go(Route.Profit) }, Modifier.testTag("all-profit")) },
    ) {
        CardContent(state, 180.dp) { report ->
            when {
                !report.includesCosts -> FilterNote(report)
                !report.hasCosts ->
                    EmptyReport("No costs in this period", "With an ad account connected, or costs added in the dashboard, you see what each channel earns after its costs.")
                else -> {
                    ProfitHeadline(report.totals)
                    Facts(facts(report.totals, formats, currency()), width = 130.dp)
                }
            }
        }
    }
}

@Composable
private fun ProfitHeadline(numbers: ProfitNumbers) {
    val formats = LocalFormats.current
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
        FitText(formats.money(numbers.profit, currency()), Type.largeTitle.digits, color = if (numbers.profit < 0) palette.red else palette.primary, smallest = 0.5f)
        Text("Revenue of ${formats.money(numbers.revenue, currency())}, less costs", color = palette.secondary, style = Type.subheadline)
    }
}

@Composable
private fun FilterNote(report: ProfitReport) {
    val names = report.unmatchedFilters.map { it.replace('_', ' ') }
    val list = if (names.size < 3) names.joinToString(" or ") else names.dropLast(1).joinToString(", ") + ", or " + names.last()
    Hint("Costs aren't known by ${list.ifEmpty { "this filter" }}, so they're left out while that filter is on.")
}

@Composable
fun ProfitScreen() {
    val formats = LocalFormats.current
    val settings = LocalSettings.current
    var group by keep("group") { mutableStateOf(CostGroup.CHANNEL) }
    val state = keep("profit") { Reading<ProfitReport>() }.read(Endpoints.profit(LocalSite.current.scope(settings.period, settings.filters), group))
    val report = state.value
    ReportPage(state, "Profit", "profit", "Costs next to the revenue they brought in.", Controls()) {
        if (report != null) {
            CompositionLocalProvider(LocalCurrency provides state.currency) {
                Card(Modifier.outdated(state.isOutdated)) {
                    if (report.includesCosts) {
                        ProfitHeadline(report.totals)
                        Facts(
                            facts(report.totals, formats, currency()) +
                                listOf(Fact("Without renewals", times(report.totals.newReturnOnSpend)), Fact("New customers", formats.count(report.totals.newCustomers))),
                            width = 140.dp,
                        )
                        if (report.costsLeftOut > 0) Hint("${formats.money(report.costsLeftOut, currency())} in costs don't name what you filter by, so they're left out.")
                    } else {
                        FilterNote(report)
                    }
                }
            }
        }
        Card {
            // What it can be grouped by is known after the first answer.
            Segments(report?.groups ?: CostGroup.ofVisits, group, { it.title }) { group = it }
            CardContent(state, 420.dp) {
                if (it.rows.isEmpty()) EmptyNote("Nothing in this period.")
                Lined(it.rows) { row -> ProfitRowView(row, group) }
                More(it.rows.size, it.count)
            }
        }
        val how = when (report?.attribution) {
            AttributionModel.LAST_TOUCH -> "the customer's last visit before paying"
            AttributionModel.FIRST_TOUCH -> "the customer's first visit"
            AttributionModel.LAST_NON_DIRECT, null -> "the customer's last visit before paying that wasn't direct"
        }
        Footnote("Revenue is less refunds, and counts for $how. Costs per new customer count first payments only.")
    }
}

private val ProfitRow.Note.text: String
    get() = when (this) {
        ProfitRow.Note.COSTS_WITHOUT_VISITS -> "No visits like this. Check that the links are tagged like the cost."
        ProfitRow.Note.AD_GROUPS_NOT_TAGGED -> "The ads' links don't say which one it was. In the dashboard, Settings → Data has what to add."
        ProfitRow.Note.COSTS_WITHOUT_REVENUE -> "Visits, but no payments in this period"
        ProfitRow.Note.REVENUE_WITHOUT_COSTS -> "No costs with this name"
        ProfitRow.Note.NOT_COMPARABLE -> "These costs don't name one, so they can't be compared."
    }

@Composable
private fun ProfitRowView(row: ProfitRow, group: CostGroup) {
    val formats = LocalFormats.current
    val currency = currency()
    val numbers = row.numbers
    val isAdGroup = group == CostGroup.AD_GROUP || group == CostGroup.AD
    val name = if (!isAdGroup) row.value else listOfNotNull(row.campaign, row.adGroup.takeIf { group == CostGroup.AD }, row.value).filter { it.isNotEmpty() }.joinToString(" › ")
    val details = listOfNotNull(
        "${formats.money(numbers.revenue, currency)} revenue", if (numbers.cost > 0) "${formats.money(numbers.cost, currency)} costs" else null,
        numbers.payback.costPerCustomer?.let { "${formats.money(it, currency)} per new customer" },
        if (numbers.cost > 0 && numbers.newCustomers > 0) "paid back: ${text(numbers.payback, numbers.newCustomers, formats)}" else null,
    )
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        SplitRow(spacing = 10.dp, end = {
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(formats.money(numbers.profit, currency), color = if (numbers.profit < 0) palette.red else palette.money, style = Type.subheadline.semibold.digits, maxLines = 1)
                numbers.returnOnSpend?.let { Text(times(it), color = palette.secondary, style = Type.footnote.digits, maxLines = 1) }
            }
        }) { GroupName(group, name, channel = row.channel, meta = row.meta) }
        Text(details.joinToString(" · "), color = palette.secondary, style = Type.footnote.digits)
        row.installs?.let { Text(text(it, formats, currency), color = palette.secondary, style = Type.footnote.digits) }
        row.note?.let { Text(it.text, color = palette.orange, style = Type.footnote) }
    }
}

private fun text(installs: ProfitRow.Installs, formats: Formats, currency: String): String {
    val count = installs.installs ?: return "App installs aren't known by ad here"
    return listOfNotNull(
        if (count == 1L) "1 app install" else "${formats.count(count)} app installs", installs.costPerInstall?.let { "${formats.money(it, currency)} each" },
        if (installs.revenue > 0) "${formats.money(installs.revenue, currency)} paid since" else null,
    ).joinToString(" · ")
}

// Do customers stay?

/** A share per month since the first payment, fading as people leave. */
@Composable
private fun MonthsGrid(months: List<RetentionNumbers.Month>) {
    val formats = LocalFormats.current
    AdaptiveGrid(70.dp * LocalDensity.current.fontScale, 6.dp, 6.dp, Modifier.fillMaxWidth()) {
        for (month in months) {
            val details = when {
                month.asked > 0 -> "${formats.count(month.stillPaying)} of ${formats.count(month.asked)}"
                month.notAskedYet > 0 -> "Not asked yet"
                else -> "Too early"
            }
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(palette.money.copy(alpha = month.share?.let { 0.06f + 0.3f * it.toFloat() } ?: 0.04f)).padding(4.dp, 8.dp)
                    .semantics(mergeDescendants = true) {},
                Arrangement.spacedBy(2.dp), Alignment.CenterHorizontally,
            ) {
                FitText("Month ${month.month}", Type.caption2, color = palette.secondary)
                FitText(month.share?.let { formats.percent(it, 0) } ?: "–", Type.subheadline.semibold.digits)
                FitText(details, Type.caption2, color = palette.secondary)
            }
        }
    }
}

private const val STAYING = "The share of subscribers still paying, by months since their first payment"

@Composable
fun RetentionCard(state: Reading.State<RetentionReport>) {
    val formats = LocalFormats.current
    val go = LocalGo.current
    val hasAny = (state.value?.total?.subscribers ?: 0) > 0
    Card("Do customers stay?", Modifier.testTag("retention-card"), accessory = { if (hasAny) SeeAll({ go(Route.Retention) }, Modifier.testTag("all-retention")) }) {
        CardContent(state, 180.dp) { report ->
            if (report.total.subscribers == 0L) {
                EmptyReport("No subscribers yet", "This starts with the first subscriber who comes from a visit.")
            } else {
                Text(STAYING, color = palette.secondary, style = Type.subheadline)
                MonthsGrid(report.total.months.take(4))
                Hint(subscribers(report.total.subscribers, formats))
            }
        }
    }
}

@Composable
fun RetentionScreen() {
    val settings = LocalSettings.current
    var group by keep("group") { mutableStateOf(CostGroup.CHANNEL) }
    var period by keep("period") { mutableStateOf<Period>(Period.AllTime) }
    val state = keep("retention") { Reading<RetentionReport>() }.read(Endpoints.retention(LocalSite.current.scope(period, settings.filters), group))
    val report = state.value
    ReportPage(state, "Do customers stay?", "retention", STAYING) {
        OwnPeriod(listOf(Period.AllTime, Period.Last12Months, Period.Last90Days), period) { period = it }
        if (report != null && report.total.customers > 0) {
            CompositionLocalProvider(LocalCurrency provides state.currency) {
                Card("All customers", Modifier.outdated(state.isOutdated)) {
                    Hint(people(report.total))
                    if (report.total.subscribers > 0) MonthsGrid(report.total.months) else EmptyNote("No subscribers")
                }
            }
        }
        Card {
            Segments(CostGroup.ofVisits, group, { it.title }) { group = it }
            CardContent(state, 420.dp) {
                if (it.total.customers == 0L) {
                    EmptyNote(if (settings.filters.isEmpty()) "No new customers in this period" else "No new customers with these filters")
                } else if (!it.hasAnswers) {
                    EmptyReport("Too early to compare", early(it.firstAnswerAt), R.drawable.ic_hourglass)
                } else {
                    Lined(it.rows) { row ->
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            GroupName(group, row.value, channel = row.channel, meta = row.meta)
                            Hint(people(row.numbers))
                            if (row.numbers.subscribers > 0) MonthsGrid(row.numbers.months)
                        }
                    }
                    More(it.rows.size, it.count)
                }
            }
        }
        Footnote(
            "Still paying: each month is checked a week later, as a renewal can be late. Someone who pays again within 30 days after their period ended counts as still paying. Payments refunded in full don't count.",
        )
        Footnote(
            "Not asked yet: their first payment still covers that month, such as a yearly plan after 3 months. They haven't stayed or left, so the share is only about those who were asked. " +
                "With fewer than ${report?.fewestAsked?.takeIf { it > 0 } ?: 10} people there is no share, only the count.",
        )
    }
}

@Composable
private fun people(numbers: RetentionNumbers): String {
    val formats = LocalFormats.current
    return listOfNotNull(
        Phrase.customers(numbers.customers, formats), subscribers(numbers.subscribers, formats), numbers.payback.costPerCustomer?.let { "${formats.money(it, currency())} per new customer" },
        if ((numbers.cost ?: 0.0) > 0) "paid back: ${text(numbers.payback, numbers.customers, formats)}" else null,
    ).joinToString(" · ")
}

@Composable
private fun early(first: Instant?): String = when {
    first == null ->
        "This starts with the first subscriber who comes from a visit. The first answer comes about five weeks after their first payment, or after a year for a yearly plan."
    first > Instant.now() -> {
        val day = LocalFormats.current.shortDay(first, LocalSite.current.zone)
        "You have your first subscriber with a known source. Whether they stay shows on $day, a week after their first renewal is due."
    }
    else -> "The first renewal of a subscriber with a known source is late. Whether they stay shows in a few days."
}

// Failed payments

private const val NO_FAILURES = "No failed payments or refunds in this period"
private const val FROM_WEBHOOKS = "Failed payments come from Stripe and Paddle so far, once the webhook sends them."

@Composable
fun FailedPaymentsCard(state: Reading.State<FailedReport>) {
    val go = LocalGo.current
    Card(
        "Failed payments and refunds", Modifier.testTag("failed-payments-card"),
        accessory = { if (state.value?.isEmpty == false) SeeAll({ go(Route.FailedPayments) }, Modifier.testTag("all-failed-payments")) },
    ) { CardContent(state, 160.dp) { if (it.isEmpty) EmptyReport(NO_FAILURES, FROM_WEBHOOKS) else FailedSummary(it) } }
}

@Composable
private fun FailedSummary(report: FailedReport) {
    val formats = LocalFormats.current
    val total = report.total
    val sentences = buildList {
        if (total.billPeople > 0) {
            val later = if (total.billPaidLater == 0L) "Nobody has paid later yet." else "${formats.count(total.billPaidLater)} paid later."
            add("A bill failed for ${Phrase.people(total.billPeople, formats)}. $later")
        }
        if (total.openPeople > 0) {
            add("${Phrase.people(total.openPeople, formats)} still ${if (total.openPeople == 1L) "owes" else "owe"} ${formats.money(total.openAmount, currency())}.")
        }
        if (total.firstPeople > 0) {
            val later = if (total.firstPaidLater == 0L) "Nobody has bought later yet." else "${formats.count(total.firstPaidLater)} bought later."
            add("A first purchase failed for ${Phrase.people(total.firstPeople, formats)}. $later")
        }
        if (total.refunds > 0) add("Refunded: ${formats.money(total.refunds, currency())}" + (total.refundedShare?.let { " (${formats.percent(it)})" } ?: ""))
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (sentence in sentences) Text(sentence, color = palette.primary, style = Type.subheadline)
        Hint("Failed payments are never part of your revenue.")
    }
    if (report.aboveLimit > 0) {
        Hint(
            "${formats.count(report.aboveLimit)} more failed first purchases aren't in these numbers: OpenRev keeps up to 200 a day. So many at once usually means that someone is trying out stolen cards.",
        )
    }
}

@Composable
fun FailedPaymentsScreen() {
    val settings = LocalSettings.current
    var group by keep("group") { mutableStateOf(CostGroup.CHANNEL) }
    val state = keep("failed") { Reading<FailedReport>() }.read(Endpoints.failedPayments(LocalSite.current.scope(settings.period, settings.filters), group))
    val report = state.value
    ReportPage(state, "Failed payments and refunds", "failed-payments", controls = Controls()) {
        if (report != null && !report.isEmpty) {
            CompositionLocalProvider(LocalCurrency provides state.currency) {
                Card(Modifier.outdated(state.isOutdated)) { FailedSummary(report) }
                if (report.reasons.isNotEmpty()) Reasons(report.reasons, Modifier.outdated(state.isOutdated))
            }
        }
        Card {
            Segments(CostGroup.ofVisits, group, { it.title }) { group = it }
            CardContent(state, 420.dp) {
                if (it.rows.isEmpty()) EmptyReport(NO_FAILURES, FROM_WEBHOOKS, R.drawable.ic_check_circle)
                Lined(it.rows) { row -> FailedRow(row, group) }
                More(it.rows.size, it.count)
            }
        }
        Footnote("These are numbers of people. A payment that went through within an hour isn't counted as failed. Someone who gave up at their first purchase owes nothing.")
    }
}

@Composable
private fun Reasons(reasons: List<FailedReport.Reason>, modifier: Modifier) {
    val formats = LocalFormats.current
    val most = maxOf(1, reasons.maxOf { it.billPeople + it.firstPeople })
    Card("Why payments failed", modifier) {
        for (reason in reasons) {
            val details = listOfNotNull(
                if (reason.billPeople == 0L) null else if (reason.billPeople == 1L) "1 bill" else "${formats.count(reason.billPeople)} bills",
                if (reason.firstPeople == 0L) null else if (reason.firstPeople == 1L) "1 first purchase" else "${formats.count(reason.firstPeople)} first purchases",
            )
            Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
                Text(reason.text, color = palette.primary, style = Type.subheadline)
                Meter((reason.billPeople + reason.firstPeople).toDouble() / most, color = palette.orange)
                Text(details.joinToString(" · "), color = palette.secondary, style = Type.footnote)
            }
        }
    }
}

@Composable
private fun FailedRow(row: FailedReport.Row, group: CostGroup) {
    val formats = LocalFormats.current
    val currency = currency()
    val numbers = row.numbers
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        GroupName(group, row.value, meta = row.meta)
        Facts(
            buildList {
                if (numbers.billPeople > 0) addAll(listOf(Fact("Bill failed", formats.count(numbers.billPeople)), Fact("Paid later", formats.count(numbers.billPaidLater))))
                if (numbers.openPeople > 0) add(Fact("Still open", formats.money(numbers.openAmount, currency)))
                if (numbers.firstPeople > 0) addAll(listOf(Fact("First purchase", formats.count(numbers.firstPeople)), Fact("Bought later", formats.count(numbers.firstPaidLater))))
                if (numbers.refunds > 0) add(Fact("Refunded", formats.money(numbers.refunds, currency)))
            },
            width = 96.dp,
        )
        val why = listOfNotNull(row.billReason?.let { "Bills: mostly $it" }, row.firstReason?.let { "First purchases: mostly $it" })
        if (why.isNotEmpty()) Hint(why.joinToString(". "))
    }
}

// Revenue traced

private const val TRACED = "How much of your revenue OpenRev credits to a visit by itself. Filters don't change it."

@Composable
private fun TracedRate(title: String, share: TracedShare) {
    val formats = LocalFormats.current
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        SplitRow(spacing = 8.dp, end = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(share.shown?.let { formats.percent(it) } ?: "–", color = palette.primary, style = Type.subheadline.semibold.digits)
                Text("of ${formats.money(share.sales.revenue, currency())}", color = palette.secondary, style = Type.footnote.digits)
            }
        }) { Text(title, color = palette.primary, style = Type.subheadline) }
        Meter(share.rate ?: 0.0, color = palette.money)
    }
}

@Composable
fun TracedCard(state: Reading.State<TracedReport>) {
    val go = LocalGo.current
    val hasMore = state.value?.let { it.reasons.isNotEmpty() || it.leftOut.isNotEmpty() } == true
    Card("Revenue traced", Modifier.testTag("traced-card"), accessory = { if (hasMore) SeeAll({ go(Route.Traced) }, Modifier.testTag("all-traced"), "Why not all") }) {
        CardContent(state, 160.dp) { report ->
            if (report.total.sales.revenue <= 0 && report.reasons.isEmpty()) {
                EmptyNote("No payments in this period.")
            } else {
                TracedRate("All of it", report.total)
                report.firstPayments?.let { TracedRate("First payments", it) }
                report.renewals?.let { TracedRate("Renewals", it) }
                Hint(TRACED)
            }
        }
    }
}

@Composable
private fun text(sales: Sales): String {
    val formats = LocalFormats.current
    return "${formats.money(sales.revenue, currency())} · ${if (sales.payments == 1L) "1 sale" else "${formats.count(sales.payments)} sales"}"
}

@Composable
fun TracedScreen() {
    val links = LocalUriHandler.current
    val state = keep("traced") { Reading<TracedReport>() }.read(Endpoints.traced(LocalSite.current.scope(LocalSettings.current.period)))
    ReportPage(state, "Why the rest has no source", "traced", TRACED, Controls(hasFilters = false)) {
        val report = state.value
        if (report == null) {
            Card { CardContent(state, 420.dp) {} }
            return@ReportPage
        }
        CompositionLocalProvider(LocalCurrency provides state.currency) {
            Column(Modifier.outdated(state.isOutdated), Arrangement.spacedBy(16.dp)) {
                Card { TracedRate("Revenue traced", report.total) }
                if (report.reasons.isEmpty()) Card { EmptyReport("Nothing is missing", "Every sale that could be traced has a source.", R.drawable.ic_check_circle) }
                for (reason in report.reasons) {
                    val words = TracedWords.of(reason)
                    Card {
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(words.label, Modifier.semantics { heading() }, palette.primary, style = Type.headline)
                            Text("${text(reason.sales)} · ${ProviderName.of(reason.provider)}", color = palette.secondary, style = Type.footnote.digits)
                        }
                        Titled("What happened", words.why)
                        Titled("What to do", words.fix)
                        reason.guide?.let { guide -> TextAction("Show how", { links.openUri(guide) }, Modifier.testTag("guide")) }
                    }
                }
                if (report.leftOut.isNotEmpty()) {
                    Card("Left out") {
                        Hint("These don't say how well your set-up works, so the share doesn't count them.")
                        for (left in report.leftOut) ValueLine(left.kind.title, text(left.sales))
                    }
                }
            }
        }
    }
}

private val TracedReport.LeftOut.Kind.title: String
    get() = when (this) {
        TracedReport.LeftOut.Kind.BEFORE_OPENREV -> "From before OpenRev"
        TracedReport.LeftOut.Kind.OUTSIDE_WEBSITE -> "Not sold on your website"
        TracedReport.LeftOut.Kind.SET_BY_HAND -> "Source set by hand"
        TracedReport.LeftOut.Kind.NOT_CHECKED -> "Not checked yet"
    }

/** What a reason means. A newer server says it itself. */
private class TracedWords(val label: String, val why: String, val fix: String) {
    companion object {
        fun of(reason: TracedReport.Reason): TracedWords {
            val own = known(reason.reason, ProviderName.of(reason.provider))
            return TracedWords(reason.label ?: own.label, reason.why ?: own.why, reason.fix ?: own.fix)
        }

        private fun known(code: String?, provider: String): TracedWords = when (code) {
            "erased" -> TracedWords("Erased person", "You erased this customer. The amount still counts, without their name or visits.", "Nothing to fix.")
            "before_script" -> TracedWords(
                "Before OpenRev", "OpenRev hadn't seen any visit to your website yet when this customer first bought.",
                "Nothing to fix for older sales. If the sale is new, check that the script is on your website.",
            )
            "no_visitor_id" -> TracedWords(
                "Checkout didn't say who bought", "$provider sent the sale without a visitor id, so OpenRev can't tell which visit led to it.",
                "Pass the visitor's id when you create the checkout.",
            )
            "script_blocked" -> TracedWords(
                "Script probably blocked", "Most of your other recent sales carry a visitor id, so your checkout works. This buyer's browser probably blocked the script.",
                "Serve the script from your own domain: ad blockers then leave it alone.",
            )
            "unknown_visitor_id" -> TracedWords(
                "Checkout sent another id", "The checkout sent an id that isn't a visitor of this website. Often it's your app's own user id.",
                "Send the value of the openrev_visitor_id cookie. You can keep your own id beside it.",
            )
            "no_visit" -> TracedWords(
                "No visit before the sale", "OpenRev knows this customer, but saw no visit before they paid.", "Check that the script is on every page people see before they pay.",
            )
            "visit_deleted" -> TracedWords("Visit deleted", "OpenRev had the visit, and deleted it since because it was old.", "Keep visits for longer with RETENTION_DAYS.")
            "shared_email" -> TracedWords(
                "Several visitors share the email", "More than one visitor has this buyer's email, and OpenRev doesn't guess which one paid.",
                "Pass the visitor's id when you create the checkout.",
            )
            "outside_website" -> TracedWords(
                "Not sold on your website", "$provider says this was an invoice, a point-of-sale order or an order made by hand.", "Nothing to fix: no visit led to it.",
            )
            "no_checkout" -> TracedWords(
                "Subscription made without a checkout", "Your code created this subscription itself, without Stripe Checkout, and it carries no visitor id.",
                "Add the id to the metadata of the subscription you create.",
            )
            "earlier_sale_untraced" -> TracedWords(
                "First sale has no source", "This renewal or refund belongs to a sale that has no source itself.", "Look at that customer's first sale: what fixes it fixes the next ones.",
            )
            "earlier_sale_missing" -> TracedWords(
                "First sale unknown", "OpenRev doesn't have the sale this belongs to. It's from before you connected the provider, or the customer started with a free trial.",
                "For new ones, pass the visitor's id when you create the checkout.",
            )
            "cookieless" -> TracedWords(
                "Cookieless mode", "Without cookies there's no visitor id to pass at checkout, and nothing else told who paid.",
                "Send buyers back to a success page that runs the script, or tell OpenRev their email.",
            )
            else -> TracedWords(
                "Reason unknown", "What OpenRev has stored about this sale doesn't say why.", "New sales tell more. Passing the visitor's id at checkout prevents most cases.",
            )
        }
    }
}
