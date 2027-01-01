package com.crowdlinker.openrev.screens

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Origin
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.ProviderName
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.VisitorEvent
import com.crowdlinker.openrev.kit.VisitorProfile
import com.crowdlinker.openrev.model.DIRECT
import com.crowdlinker.openrev.model.DeviceName
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.sourceName
import com.crowdlinker.openrev.model.summary
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.Avatar
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.Fact
import com.crowdlinker.openrev.views.Facts
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalIsWide
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.ProblemView
import com.crowdlinker.openrev.views.RangeNote
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.address
import com.crowdlinker.openrev.views.channel
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import java.time.Duration
import java.time.Instant
import kotlin.math.max

/** One person's journey: every visit, what they did in it, and when they paid. */
@Composable
fun VisitorScreen(id: String, name: String) {
    val site = LocalSite.current
    val state = keep("profile") { Reading<VisitorProfile>() }.read(Endpoints.visitor(id, site.websiteId))
    val profile = state.value
    val currency = state.currency ?: site.currency
    Page(profile?.visitor?.displayName ?: name, "visitor") {
        StatusBanner(state)
        val problem = state.problem
        if (profile != null) {
            RangeNote(profile.limitedFrom)
            if (LocalIsWide.current) {
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Column(Modifier.width(330.dp), Arrangement.spacedBy(16.dp)) {
                        Header(profile, currency)
                        VisitorRecordings(id)
                        About(profile)
                    }
                    JourneyCard(profile, currency, Modifier.weight(1f))
                }
            } else {
                Header(profile, currency)
                VisitorRecordings(id)
                JourneyCard(profile, currency)
                About(profile)
            }
        } else if (problem != null) {
            ProblemView(problem, Modifier.height(height * 0.7f))
        } else {
            Box(Modifier.fillMaxWidth().heightIn(min = 300.dp), Alignment.Center) { Spinner() }
        }
    }
}

@Composable
private fun Header(profile: VisitorProfile, currency: String) {
    val formats = LocalFormats.current
    val visitor = profile.visitor
    val last = profile.sessions.firstOrNull()?.origin
    Card {
        Row(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
            Avatar(visitor.displayName, 54.dp)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(visitor.displayName, color = palette.primary, style = Type.title3, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (visitor.email != null && visitor.email != visitor.displayName) {
                    SelectionContainer { Text(visitor.email.orEmpty(), color = palette.secondary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                }
                formats.place(last?.city, last?.country)?.let {
                    Text("${Formats.flag(last?.country)} $it", color = palette.secondary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        Facts(
            buildList {
                profile.revenue?.let { add(Fact("Paid", formats.money(it, currency, Formats.MoneyStyle.REGULAR))) }
                profile.daysToPay?.let { days -> add(Fact("Paid after", if (days == 0L) "Same day" else if (days == 1L) "1 day" else "${formats.count(days)} days")) }
                add(Fact("Visits", formats.count(profile.sessions.size)))
                add(Fact("Pages", formats.count(profile.sessions.sumOf { it.pageviews })))
            },
        )
    }
}

@Composable
private fun About(profile: VisitorProfile) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    val visitor = profile.visitor
    // The oldest visit that's left may not be their first.
    val first = if (profile.limitedFrom == null) profile.sessions.lastOrNull()?.origin else null
    val last = profile.sessions.firstOrNull()?.origin
    // What happened is never still to come: a server's clock can be ahead of this device's.
    val seen = visitor.lastSeen?.let { minOf(it, Instant.now()) }
    val rows = listOf(
        "First came from" to first?.let { it.sourceName ?: it.channel ?: DIRECT }, "Campaign" to first?.campaign, "First visit" to visitor.firstSeen?.let { formats.dateAndTime(it, zone) },
        "Last seen" to seen?.let { formats.dateAndTime(it, zone) }, "Device" to last?.let { listOfNotNull(it.device?.let(DeviceName::of), it.os, it.browser).joinToString(", ") },
        "User id" to visitor.userId,
    ) + visitor.properties.toSortedMap().toList()
    Card("About") {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            for ((title, value) in rows) {
                if (value.isNullOrEmpty()) continue
                Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, Arrangement.spacedBy(16.dp)) {
                    Text(title, Modifier.widthIn(max = 180.dp), palette.secondary, style = Type.subheadline)
                    SelectionContainer(Modifier.weight(1f)) { Text(value, Modifier.fillMaxWidth(), palette.primary, style = Type.subheadline, textAlign = TextAlign.End) }
                }
            }
        }
    }
}

// The journey

internal enum class MomentKind { PAGE, LINK, GOAL, PAYMENT, REFUND }

internal class Moment(val id: String, val date: Instant, val kind: MomentKind, val title: String, val detail: String? = null)

internal class Visit(val id: String, val date: Instant, val origin: Origin?, val duration: Duration, val moments: List<Moment>)

internal object Journey {
    /** The newest visits, up to a number of lines. */
    fun newest(visits: List<Visit>, lines: Int): List<Visit> {
        var left = lines
        return buildList {
            for (visit in visits) {
                if (left <= 0) break
                val moments = visit.moments.take(left)
                left -= maxOf(1, moments.size)
                add(Visit(visit.id, visit.date, visit.origin, visit.duration, moments))
            }
        }
    }

    fun visits(profile: VisitorProfile, formats: Formats, currency: String): List<Visit> {
        val left = profile.payments.toMutableList()
        val events = profile.events.groupBy { it.sessionId }
        val visits = profile.sessions.map { session ->
            val end = session.startedAt + session.duration + Duration.ofMinutes(30)
            val paid = left.filter { it.kind == Payment.Kind.NEW && it.date >= session.startedAt && it.date <= end }
            left.removeAll(paid)
            val moments = events[session.id].orEmpty().mapNotNull(::moment) + paid.map { moment(it, formats, currency) }
            Visit(session.id, session.startedAt, session.origin, session.duration, moments.sortedBy { it.date })
        }
        // Renewals and refunds happen without a visit.
        return (visits + left.map { Visit(it.id, it.date, null, Duration.ZERO, listOf(moment(it, formats, currency))) }).sortedByDescending { it.date }
    }

    private fun moment(event: VisitorEvent): Moment? = when (event.kind) {
        VisitorEvent.Kind.GOAL ->
            Moment(event.id, event.date, MomentKind.GOAL, event.name ?: "Goal", if (event.properties.isEmpty()) event.path else event.properties.toSortedMap().entries.joinToString(", ") { "${it.key}: ${it.value}" })
        VisitorEvent.Kind.OUTBOUND -> Moment(event.id, event.date, MomentKind.LINK, event.name.orEmpty(), "Left through this link")
        VisitorEvent.Kind.PAGEVIEW -> Moment(event.id, event.date, MomentKind.PAGE, event.path ?: "/")
        // From a newer server: better left out than shown as something else.
        VisitorEvent.Kind.OTHER -> null
    }

    private fun moment(payment: Payment, formats: Formats, currency: String) = Moment(
        payment.id, payment.date, if (payment.kind == Payment.Kind.REFUND) MomentKind.REFUND else MomentKind.PAYMENT, payment.title(formats, currency),
        listOfNotNull(payment.summary, payment.provider?.let(ProviderName::of)).joinToString(" · "),
    )
}

@Composable
private fun JourneyCard(profile: VisitorProfile, currency: String, modifier: Modifier = Modifier) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    var length by keep("length") { mutableIntStateOf(80) }
    val visits = remember(profile, formats, currency) { Journey.visits(profile, formats, currency) }
    Card("Journey", modifier.testTag("journey"), 18.dp) {
        Column(verticalArrangement = Arrangement.spacedBy(22.dp)) {
            for (visit in Journey.newest(visits, length)) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Column(Modifier.semantics(mergeDescendants = true) { heading() }) {
                        Text(formats.dateAndTime(visit.date, zone), color = palette.primary, style = Type.subheadline.semibold)
                        visit.origin?.let { origin ->
                            val facts = listOfNotNull(
                                "from ${origin.sourceName ?: origin.channel ?: DIRECT}", origin.device?.let(DeviceName::of), if (visit.duration > Duration.ZERO) formats.duration(visit.duration) else null,
                            )
                            Text(facts.joinToString(" · "), color = palette.secondary, style = Type.footnote)
                        }
                    }
                    for (moment in visit.moments) MomentRow(moment)
                }
            }
            if (visits.isEmpty()) EmptyNote("Nothing recorded.")
            if (visits.sumOf { maxOf(1, it.moments.size) } > length) TextAction("Show more", { length += 80 })
        }
    }
}

@DrawableRes
private fun MomentKind.icon(): Int = when (this) {
    MomentKind.PAGE -> R.drawable.ic_page
    MomentKind.LINK -> R.drawable.ic_up_right
    MomentKind.GOAL -> R.drawable.ic_flag
    MomentKind.PAYMENT -> R.drawable.ic_money_on
    MomentKind.REFUND -> R.drawable.ic_undo
}

@Composable
private fun MomentRow(moment: Moment) {
    val color = when (moment.kind) {
        MomentKind.PAGE, MomentKind.LINK -> null
        MomentKind.GOAL -> palette.brand
        MomentKind.PAYMENT -> palette.money
        MomentKind.REFUND -> palette.red
    }
    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, Arrangement.spacedBy(12.dp)) {
        Box(Modifier.width(20.dp).padding(top = 1.dp), Alignment.TopCenter) { Symbol(moment.kind.icon(), size = 17.dp, tint = color ?: palette.secondary) }
        Column(Modifier.weight(1f)) {
            Text(if (moment.kind == MomentKind.PAGE) address(moment.title) else moment.title, color = color ?: palette.primary, style = if (color == null) Type.subheadline else Type.subheadline.semibold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (!moment.detail.isNullOrEmpty()) Text(moment.detail, color = palette.secondary, style = Type.footnote, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Text(LocalFormats.current.time(moment.date, LocalSite.current.zone), color = palette.secondary, style = Type.footnote.digits, maxLines = 1)
    }
}
