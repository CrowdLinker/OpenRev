package com.crowdlinker.openrev.screens

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.LiveSession
import com.crowdlinker.openrev.kit.Origin
import com.crowdlinker.openrev.kit.PagedList
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.Realtime
import com.crowdlinker.openrev.kit.Visitor
import com.crowdlinker.openrev.kit.VisitorEvent
import com.crowdlinker.openrev.kit.VisitorName
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.model.DIRECT
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.sourceName
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.Flag
import com.crowdlinker.openrev.views.GroupHeader
import com.crowdlinker.openrev.views.GroupRow
import com.crowdlinker.openrev.views.GroupTitle
import com.crowdlinker.openrev.views.ListPage
import com.crowdlinker.openrev.views.LiveDot
import com.crowdlinker.openrev.views.LiveMap
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.PersonRow
import com.crowdlinker.openrev.views.ProblemView
import com.crowdlinker.openrev.views.RangeNote
import com.crowdlinker.openrev.views.SearchField
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.address
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import java.time.Instant
import kotlin.math.max
import kotlin.time.Duration.Companion.seconds

/** Who's here now, and who was here in the period. */
@Composable
fun VisitorsScreen() {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val settings = LocalSettings.current
    val window = LocalWindow.current
    val go = LocalGo.current
    val showsMoney = LocalApp.current.seesRevenue(site)
    var search by keep("search") { mutableStateOf("") }
    var customersOnly by keep("customers") { mutableStateOf(false) }
    var showsEveryone by keep("everyone") { mutableStateOf(false) }
    var showsAllActivity by keep("activity") { mutableStateOf(false) }

    val live = keep("live") { Reading<Realtime>() }.read(Endpoints.realtime(site.websiteId), 10.seconds)
    val scope = site.scope(settings.period, settings.filters)
    val page = { offset: Int -> Endpoints.visitors(scope, search, customersOnly, limit = PagedList.PAGE_SIZE, offset = offset) }
    val list = keep("visitors") { PagedList<Visitor> { it.id } }
    val state = list.read(scope, search, customersOnly, typed = search.isNotEmpty(), page = page)

    val focus = remember { FocusRequester() }
    LaunchedEffect(window.isSearching) {
        if (window.isSearching) {
            window.isSearching = false
            focus.requestFocus()
        }
    }
    val now = live.value?.takeIf { search.isEmpty() }
    val happened = remember(now, formats) { now?.let { Activity.recent(it, Instant.now().minusSeconds(30 * 60), formats, live.currency ?: site.currency) }.orEmpty() }

    ListPage("Visitors", "visitors", Controls(), header = { SearchField(search, { search = it }, "Name, email or user id", Modifier.focusRequester(focus).testTag("search")) }) {
        if (now != null) online(now, showsEveryone, { showsEveryone = !showsEveryone }, go)
        if (happened.isNotEmpty()) activity(happened, showsAllActivity, { showsAllActivity = !showsAllActivity }, go)
        item("title") {
            GroupHeader {
                GroupTitle(settings.period.title(formats), Modifier.weight(1f))
                if (showsMoney) CustomersOnly(customersOnly) { customersOnly = it }
            }
        }
        state.range?.limitedFrom?.let { first -> item("range") { RangeNote(first, Modifier.padding(start = 16.dp, end = 16.dp, bottom = 10.dp)) } }
        itemsIndexed(state.items, { _, visitor -> "visitor ${visitor.id}" }) { index, visitor ->
            CompositionLocalProvider(LocalCurrency provides state.currency) {
                GroupRow(index == 0, index == state.items.lastIndex, Modifier.outdated(state.isOutdated).testTag("visitor-row"), { go(Route.Visitor(visitor.id, visitor.displayName)) }) {
                    VisitorRow(visitor)
                }
            }
        }
        if (state.items.isEmpty()) {
            item("empty") {
                GroupRow(isFirst = true, isLast = true) {
                    val problem = state.problem
                    when {
                        problem != null -> ProblemView(problem)
                        state.hasLoaded && !state.isLoading -> EmptyNote(if (search.isEmpty()) "Nobody in this period." else "Nobody matches. Search looks for names, emails and user ids.")
                        else -> Box(Modifier.fillMaxWidth().heightIn(min = 120.dp), Alignment.Center) { Spinner() }
                    }
                }
            }
        }
        item("end") { ListEnd(list, state, page) }
    }
}

@Composable
private fun CustomersOnly(isOn: Boolean, change: (Boolean) -> Unit) {
    Text(
        "Customers only",
        Modifier.clip(CircleShape).background(if (isOn) palette.brand.copy(alpha = 0.16f) else palette.fill).toggleable(isOn, role = Role.Switch, onValueChange = change).testTag("customers-only")
            .padding(horizontal = 12.dp, vertical = 7.dp),
        if (isOn) palette.brand else palette.primary, style = Type.footnote.medium,
    )
}

private fun LazyListScope.online(now: Realtime, showsAll: Boolean, toggle: () -> Unit, go: (Route) -> Unit) {
    item("now") {
        GroupHeader {
            LiveDot()
            GroupTitle("${LocalFormats.current.count(now.visitors)} online now")
        }
    }
    if (now.sessions.isEmpty()) {
        item("nobody") { GroupRow(isFirst = true, isLast = true) { EmptyNote("Nobody is here right now.") } }
        return
    }
    item("map") {
        GroupRow(isFirst = true, isLast = false, inset = 16.dp) { Box(Modifier.fillMaxWidth().padding(vertical = 5.dp), Alignment.Center) { LiveMap(now.sessions, Modifier.heightIn(max = 340.dp)) } }
    }
    val shown = now.sessions.take(if (showsAll) 200 else 4)
    val hasMore = now.sessions.size > 4
    itemsIndexed(shown, { _, session -> "session ${session.id}" }) { index, session ->
        GroupRow(false, !hasMore && index == shown.lastIndex, Modifier.testTag("live"), { go(Route.Visitor(session.visitorId, session.displayName)) }) { LiveRow(session) }
    }
    if (hasMore) item("more now") { MoreRow(if (showsAll) "Show fewer" else "Show all ${now.sessions.size}", toggle) }
}

private fun LazyListScope.activity(all: List<Activity>, showsAll: Boolean, toggle: () -> Unit, go: (Route) -> Unit) {
    item("activity") { GroupHeader { GroupTitle("Last 30 minutes") } }
    val shown = all.take(if (showsAll) 80 else 4)
    itemsIndexed(shown, { _, item -> "activity ${item.id}" }) { index, item ->
        GroupRow(index == 0, all.size <= 4 && index == shown.lastIndex, Modifier.testTag("activity"), item.visitorId?.let { id -> { go(Route.Visitor(id, item.who)) } }) { ActivityRow(item) }
    }
    if (all.size > 4) item("more activity") { MoreRow(if (showsAll) "Show fewer" else "Show all", toggle, Modifier.testTag("all-activity")) }
}

@Composable
private fun MoreRow(text: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    // Without the arrow of rows that lead somewhere.
    GroupRow(isFirst = false, isLast = true, modifier.then(Modifier.rowAction(onClick))) { Text(text, color = palette.brand, style = Type.body) }
}

private fun Modifier.rowAction(onClick: () -> Unit) = toggleable(false, role = Role.Button) { onClick() }

private enum class Tone { QUIET, BRAND, MONEY, RED }

/** Something that just happened: a page, a goal, a link out, or a payment. */
private class Activity(val id: String, val date: Instant, val visitorId: String?, val who: String, @param:DrawableRes val icon: Int, val tone: Tone, val what: String, val origin: Origin) {
    companion object {
        /** The newest first. Events only know who did them by number: names are those of the people who are online. */
        fun recent(now: Realtime, since: Instant, formats: Formats, currency: String): List<Activity> {
            val names = now.sessions.associate { it.visitorId to it.displayName }
            val events = now.events.mapNotNull { event ->
                val (icon, tone, what) = when (event.kind) {
                    VisitorEvent.Kind.GOAL -> Triple(R.drawable.ic_flag, Tone.BRAND, "Completed ${event.name ?: "a goal"}")
                    VisitorEvent.Kind.OUTBOUND -> Triple(R.drawable.ic_up_right, Tone.QUIET, "Left for ${event.name ?: "another site"}")
                    VisitorEvent.Kind.PAGEVIEW -> Triple(R.drawable.ic_page, Tone.QUIET, "Viewed ${event.path ?: "/"}")
                    VisitorEvent.Kind.OTHER -> return@mapNotNull null
                }
                val id = event.visitorId ?: event.id
                Activity(event.id, event.date, event.visitorId, names[id] ?: VisitorName.of(id, null, null), icon, tone, what, event.origin)
            }
            val payments = now.payments.orEmpty().map { payment ->
                val isRefund = payment.kind == Payment.Kind.REFUND
                Activity(
                    payment.id, payment.date, payment.visitorId, payment.customer ?: "Someone", if (isRefund) R.drawable.ic_undo else R.drawable.ic_money_on, if (isRefund) Tone.RED else Tone.MONEY,
                    payment.title(formats, currency), payment.origin,
                )
            }
            return (events + payments).filter { it.date > since }.sortedByDescending { it.date }.distinctBy { it.id }
        }
    }
}

@Composable
private fun ActivityRow(activity: Activity) {
    val color = when (activity.tone) {
        Tone.QUIET -> palette.secondary
        Tone.BRAND -> palette.brand
        Tone.MONEY -> palette.money
        Tone.RED -> palette.red
    }
    val isQuiet = activity.tone == Tone.QUIET
    SplitRow(Modifier.semantics(mergeDescendants = true) {}, end = {
        Text(LocalFormats.current.ago(activity.date, Formats.AgoStyle.NARROW), color = palette.secondary, style = Type.footnote.digits, maxLines = 1)
    }) {
        Box(Modifier.width(36.dp), Alignment.Center) { Symbol(activity.icon, tint = color) }
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                activity.what, color = if (isQuiet) palette.primary else color, style = if (isQuiet) Type.subheadline else Type.subheadline.semibold, maxLines = 1,
                overflow = TextOverflow.MiddleEllipsis,
            )
            Text(listOfNotNull(activity.who, activity.origin.sourceName).joinToString(" · "), color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun LiveRow(session: LiveSession) {
    val formats = LocalFormats.current
    // The same mark as in the dashboard, for people who behave like past buyers.
    val share = if (session.buyerScore >= 0.15) formats.percent(session.buyerScore, 0) else null
    val badge: @Composable () -> Unit = {
        Row(Modifier.clearAndSetSemantics { contentDescription = "Likely to buy: $share" }, Arrangement.spacedBy(2.dp), Alignment.CenterVertically) {
            Symbol(R.drawable.ic_fire, size = 14.dp, tint = palette.orange)
            Text(share.orEmpty(), color = palette.orange, style = Type.caption.medium.digits)
        }
    }
    PersonRow(session.displayName, listOfNotNull(session.page?.let { address(it) }, session.origin.sourceName).joinToString(" · "), badge = badge.takeIf { share != null }) {
        Flag(session.origin.country, spoken = formats.country(session.origin.country).orEmpty())
    }
}

@Composable
private fun VisitorRow(visitor: Visitor) {
    val formats = LocalFormats.current
    val site = LocalSite.current
    PersonRow(visitor.displayName, listOfNotNull(visitor.origin.sourceName ?: DIRECT, formats.place(visitor.origin.city, visitor.origin.country)).joinToString(" · ")) {
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(1.dp)) {
            val revenue = visitor.revenue
            if (revenue != null && revenue != 0.0) {
                Text(formats.money(revenue, LocalCurrency.current ?: site.currency), color = palette.money, style = Type.subheadline.semibold.digits, maxLines = 1)
            }
            visitor.lastSeen?.let { Text(formats.ago(it, Formats.AgoStyle.SHORT), color = palette.secondary, style = Type.footnote, maxLines = 1) }
        }
    }
}
