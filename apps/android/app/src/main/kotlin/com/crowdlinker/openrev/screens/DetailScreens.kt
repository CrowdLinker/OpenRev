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
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.BreakdownSort
import com.crowdlinker.openrev.kit.Endpoint
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Funnel
import com.crowdlinker.openrev.kit.FunnelResult
import com.crowdlinker.openrev.kit.FunnelStep
import com.crowdlinker.openrev.kit.PagedList
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.display
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.BarIcon
import com.crowdlinker.openrev.views.BreakdownRows
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.ChoiceItem
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.CountryMap
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.GroupHeader
import com.crowdlinker.openrev.views.GroupRow
import com.crowdlinker.openrev.views.GroupTitle
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.ListPage
import com.crowdlinker.openrev.views.ListProblem
import com.crowdlinker.openrev.views.ListState
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.PaymentRow
import com.crowdlinker.openrev.views.SearchField
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.bold
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.gradient
import com.crowdlinker.openrev.views.matches
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The reports that belong together. */
private val groups = listOf(
    listOf(
        ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.REFERRER, ReportDimension.CAMPAIGN, ReportDimension.UTM_SOURCE, ReportDimension.UTM_MEDIUM,
        ReportDimension.UTM_TERM, ReportDimension.UTM_CONTENT, ReportDimension.REF,
    ),
    listOf(ReportDimension.PAGE, ReportDimension.ENTRY_PAGE, ReportDimension.EXIT_PAGE, ReportDimension.OUTBOUND, ReportDimension.HOSTNAME),
    listOf(ReportDimension.COUNTRY, ReportDimension.REGION, ReportDimension.CITY), listOf(ReportDimension.DEVICE, ReportDimension.BROWSER, ReportDimension.OS), listOf(ReportDimension.GOAL),
)

/** All rows of a breakdown, with search and other orders. */
@Composable
fun BreakdownScreen(first: ReportDimension, filters: List<Filter>) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val settings = LocalSettings.current
    val showsMoney = LocalApp.current.seesRevenue(site)
    var dimension by keep("dimension") { mutableStateOf(first) }
    var sort by keep("sort") { mutableStateOf(BreakdownSort.VISITORS) }
    var search by keep("search") { mutableStateOf("") }
    val related = groups.firstOrNull { first in it } ?: listOf(first)
    val state = keep("rows") { Reading<Rows<BreakdownRow>>() }.read(Endpoints.breakdown(dimension, site.scope(settings.period, settings.filters(filters)), sort, 500))

    val orders = buildList {
        add(BreakdownSort.VISITORS to "Most visitors")
        add(BreakdownSort.REVENUE to "Most revenue")
        add(BreakdownSort.CONVERSION_RATE to "Best conversion")
    }.takeIf { showsMoney }.orEmpty()

    Page(
        dimension.title, "breakdown", Controls(route = filters),
        actions = {
            if (related.size > 1 || orders.isNotEmpty()) {
                OrderMenu("Show and order") { close ->
                    if (related.size > 1) for (item in related) ChoiceItem(item.title, item == dimension, item.icon) { dimension = item; close() }
                    if (related.size > 1 && orders.isNotEmpty()) Line(Modifier.padding(vertical = 4.dp))
                    for ((order, name) in orders) ChoiceItem(name, order == sort) { sort = order; close() }
                }
            }
        },
        header = { SearchField(search, { search = it }, "Find in this list") },
    ) {
        if (filters.isNotEmpty()) FilterTitle(filters)
        StatusBanner(state)
        val rows = state.value?.items.orEmpty()
        if (dimension == ReportDimension.COUNTRY && search.isEmpty() && rows.isNotEmpty()) Card { CountryMap(rows, Modifier.outdated(state.isOutdated)) }
        Card {
            CardContent(state, 480.dp) { all ->
                val shown = all.items.filter { matches(dimension.display(it.value, formats), search) }
                if (shown.isEmpty()) {
                    EmptyNote(if (search.isEmpty()) "Nothing in this period." else "Nothing matches.")
                } else {
                    BreakdownRows(dimension, shown, filters, showsMoney, sort, showsDetails = true)
                }
            }
        }
    }
}

/** A button in the bar that opens a menu of choices. */
@Composable
fun OrderMenu(label: String, content: @Composable (close: () -> Unit) -> Unit) {
    var isOpen by remember { mutableStateOf(false) }
    Box {
        BarIcon(R.drawable.ic_sort, label, { isOpen = true }, Modifier.testTag("order"), palette.primary)
        DropdownMenu(isOpen, { isOpen = false }) { content { isOpen = false } }
    }
}

@Composable
fun FunnelScreen(funnel: Funnel, filters: List<Filter>) {
    val site = LocalSite.current
    val settings = LocalSettings.current
    val formats = LocalFormats.current
    val state = keep("steps") { Reading<Rows<FunnelResult>>() }.read(Endpoints.funnel(funnel.id, site.scope(settings.period, settings.filters(filters))))
    Page(funnel.name, "funnel", Controls(route = filters), maxWidth = 752.dp) {
        if (filters.isNotEmpty()) FilterTitle(filters)
        StatusBanner(state)
        Card {
            CardContent(state, 420.dp) { rows ->
                rows.items.lastOrNull()?.let { last ->
                    Column(Modifier.padding(bottom = 12.dp).semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
                        Text(formats.percent(last.conversionRate), color = palette.primary, style = Type.largeTitle.digits)
                        Text("get from the first step to the last", color = palette.secondary, style = Type.subheadline)
                    }
                }
                Column {
                    rows.items.forEachIndexed { index, item ->
                        if (index > 0) {
                            Row(Modifier.padding(start = 2.dp, top = 12.dp, bottom = 12.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                                Symbol(R.drawable.ic_arrow_down, size = 14.dp, tint = palette.secondary)
                                Text("${formats.percent(item.stepConversionRate)} go on, ${formats.count(item.dropoff)} leave", color = palette.secondary, style = Type.footnote)
                            }
                        }
                        Step(index, item)
                    }
                }
            }
        }
    }
}

@Composable
private fun Step(index: Int, item: FunnelResult) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val isPayment = item.step.kind == FunnelStep.Kind.PAYMENT
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(8.dp)) {
        SplitRow(spacing = 8.dp, end = {
            Column(horizontalAlignment = Alignment.End) {
                Text(formats.count(item.visitors), color = palette.primary, style = Type.headline.digits, maxLines = 1)
                val revenue = item.revenue
                if (LocalApp.current.seesRevenue(site) && revenue != null && revenue != 0.0) {
                    Text(formats.money(revenue, LocalCurrency.current ?: site.currency), color = palette.money, style = Type.footnote.medium.digits, maxLines = 1)
                }
            }
        }) {
            Text(formats.count(index + 1), color = palette.secondary, style = Type.footnote.bold)
            Text(
                item.step.label ?: item.step.value ?: if (isPayment) "Payment" else "Any page", color = palette.primary, style = Type.subheadline.medium, maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        val shape = RoundedCornerShape(6.dp)
        Box(Modifier.fillMaxWidth().height(28.dp).clip(shape).background(palette.brand.copy(alpha = 0.12f))) {
            if (item.visitors > 0) {
                Box(
                    Modifier.fillMaxHeight().fillMaxWidth(item.conversionRate.coerceIn(0.0, 1.0).toFloat()).widthIn(min = 6.dp).clip(shape)
                        .background((if (isPayment) palette.money else palette.brand).gradient()),
                )
            }
        }
    }
}

/** Starts a long list when its questions change, and gives what it has. */
@Composable
fun <T : Any> PagedList<T>.read(vararg keys: Any?, typed: Boolean = false, page: (Int) -> Endpoint<Rows<T>>): PagedList.State<T> {
    val site = LocalSite.current
    val refreshes = LocalWindow.current.refreshes
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(site.client.cacheId, refreshes, *keys) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            // Wait for a pause in typing.
            if (typed) delay(350)
            start(site.client, site.zone, refreshes, page)
        }
    }
    return state.collectAsState().value
}

/** The end of a long list: reads more when it comes into view, or says why it can't. */
@Composable
fun <T : Any> ListEnd(list: PagedList<T>, state: PagedList.State<T>, page: (Int) -> Endpoint<Rows<T>>) {
    val site = LocalSite.current
    val window = LocalWindow.current
    val scope = rememberCoroutineScope()
    val problem = state.problem
    if (state.items.isEmpty()) return
    if (problem != null) {
        ListProblem(problem) { if (state.hasMore) scope.launch { list.more(site.client, page) } else window.refresh() }
    } else if (state.hasMore) {
        LaunchedEffect(state.items.size) { list.more(site.client, page) }
        Box(Modifier.fillMaxWidth().padding(16.dp), Alignment.Center) { Spinner() }
    }
}

/**
 * Payments by day.
 *
 * @param isFromToday opened from Today, which has no period or filters to choose. A day has few sales on most websites, and people who
 *   tap "See all" there want to see some: it lists the last 30 days.
 */
@Composable
fun PaymentsScreen(filters: List<Filter>, isFromToday: Boolean) {
    val site = LocalSite.current
    val settings = LocalSettings.current
    val formats = LocalFormats.current
    val go = LocalGo.current
    val period = if (isFromToday) Period.Last30Days else settings.period
    val scope = site.scope(period, if (isFromToday) filters else settings.filters(filters))
    val page = { offset: Int -> Endpoints.payments(scope, PagedList.PAGE_SIZE, offset) }
    val list = keep("payments") { PagedList<Payment> { it.id } }
    val state = list.read(scope, page = page)
    val days = remember(state.items, site.zone) { state.items.groupBy { it.date.day(site.zone) }.toList() }

    ListPage(
        "Payments", "payments", if (isFromToday) null else Controls(route = filters),
        overlay = { ListState(state, if (isFromToday) "No payments in the last 30 days." else "No payments in this period.", R.drawable.ic_money) },
    ) {
        if (days.isNotEmpty()) {
            item("period") {
                Text(period.title(formats), Modifier.padding(start = 16.dp, top = 8.dp).semantics { heading() }.testTag("payments-period"), palette.primary, style = Type.headline)
            }
        }
        for ((day, payments) in days) {
            item("day $day") { GroupHeader { GroupTitle(formats.day(payments[0].date, site.zone)) } }
            itemsIndexed(payments, { _, payment -> payment.id }) { index, payment ->
                CompositionLocalProvider(LocalCurrency provides state.currency) {
                    GroupRow(
                        index == 0, index == payments.lastIndex, Modifier.outdated(state.isOutdated).testTag("payment"),
                        payment.visitorId?.let { id -> { go(Route.Visitor(id, payment.customer.orEmpty())) } },
                    ) { PaymentRow(payment) }
                }
            }
        }
        item("end") { ListEnd(list, state, page) }
    }
}
