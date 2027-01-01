package com.crowdlinker.openrev.screens

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Change
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.InstallGroup
import com.crowdlinker.openrev.kit.InstallReport
import com.crowdlinker.openrev.kit.Note
import com.crowdlinker.openrev.kit.NoteEffect
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.TimingReport
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.isUnknown
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.usual
import com.crowdlinker.openrev.views.Badge
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.FactsLine
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.Lined
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.Meter
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.ValueLine
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import java.time.DayOfWeek
import java.util.Locale
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.roundToLong

// How people behave over time: new and returning visitors, when they come and buy, app installs, and what changed after a note.

@Composable
private fun currency(): String = LocalCurrency.current ?: LocalSite.current.currency

@Composable
fun NewAndReturningCard(state: Reading.State<TimingReport>) {
    val showsMoney = LocalApp.current.seesRevenue(LocalSite.current)
    Card("New and returning visitors", Modifier.testTag("new-and-returning")) {
        CardContent(state, 200.dp) { report ->
            val new = report.newVisitors
            val returning = report.returning
            if (new == null || returning == null) {
                EmptyReport("Not known in cookieless mode", "Without cookies, everyone gets a new id each day. So OpenRev can't tell who had been here before.")
                return@CardContent
            }
            val total = new.visitors + returning.visitors
            if (total == 0L) {
                EmptyNote("No visitors in this period.")
                return@CardContent
            }
            GroupView("New", "Their first visit was in this period", new, total, palette.brand, showsMoney)
            GroupView("Returning", "They had been here before", returning, total, palette.money, showsMoney)
            if (showsMoney) LeftOut(report)
        }
    }
}

@Composable
private fun LeftOut(report: TimingReport) {
    val formats = LocalFormats.current
    fun amount(value: Double?) = value?.takeIf { it > 0 }
    val currency = currency()
    val parts = listOfNotNull(
        amount(report.renewalRevenue)?.let { "${formats.money(it, currency)} from renewals" },
        amount(report.unknown?.revenue)?.let { "${formats.money(it, currency)} from sales without a known visitor" },
    )
    val sentences = listOfNotNull(
        if (parts.isEmpty()) null else "Not in here: ${parts.joinToString(" and ")}.", amount(report.refunds)?.let { "Refunds of ${formats.money(it, currency)} aren't taken off." },
    )
    if (sentences.isNotEmpty()) Hint(sentences.joinToString(" "))
}

@Composable
private fun GroupView(title: String, explanation: String, group: TimingReport.Group, total: Long, color: Color, showsMoney: Boolean) {
    val formats = LocalFormats.current
    val share = group.visitors.toDouble() / total
    val money = if (!showsMoney) emptyList() else listOfNotNull(
        group.buyers?.let { formats.money(it.revenue, currency()) }, group.conversionRate?.let { "${formats.percent(it)} bought" },
        group.revenuePerVisitor?.let { "${formats.money(it, currency(), Formats.MoneyStyle.REGULAR)} per visitor" },
    )
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        SplitRow(spacing = 8.dp, end = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(Phrase.visitors(group.visitors, formats), color = palette.primary, style = Type.subheadline.digits)
                Text(formats.percent(share, 0), color = palette.primary, style = Type.subheadline.semibold.digits)
            }
        }) { Text(title, color = palette.primary, style = Type.subheadline.medium) }
        Meter(share, color = color)
        Text(explanation, color = palette.secondary, style = Type.footnote)
        if (money.isNotEmpty()) FactsLine(money, Type.footnote.digits)
    }
}

// When people come

private data class HourOfWeek(val day: DayOfWeek, val hour: Int)

/** Every hour of a week, as a picture. */
@Composable
fun HoursCard(state: Reading.State<TimingReport>) {
    val site = LocalSite.current
    val sells = LocalApp.current.seesRevenue(site) && (state.value?.purchases?.total ?: 0) > 0
    var wantsRevenue by keep("hours-revenue") { mutableStateOf(false) }
    var picked by keep("hours-picked") { mutableStateOf<HourOfWeek?>(null) }
    val isMoney = wantsRevenue && sells
    LaunchedEffect(isMoney, state.value) { picked = null }
    Card(if (sells) "When people come and buy" else "When people come", Modifier.testTag("hours")) {
        if (sells) Segments(listOf(false, true), wantsRevenue, { if (it) "Revenue" else "Visitors" }) { wantsRevenue = it }
        CardContent(state, 260.dp) { report ->
            val hours = if (isMoney) report.purchases else report.visits
            if (hours == null || hours.total == 0L) {
                EmptyNote(if (isMoney) "No sales in this period." else "No visitors in this period.")
                return@CardContent
            }
            val headline = headline(hours, isMoney)
            Text(headline, color = if (hours.isEnough) palette.primary else palette.secondary, style = Type.subheadline)
            WeekGrid(hours, if (isMoney) palette.money else palette.brand, picked, headline) { picked = if (it == picked) null else it }
            Hint(picked?.let { detail(hours, it, isMoney) } ?: "Tap an hour to read it.")
            Hint("Average per hour, in ${site.zone.id} time." + if (isMoney) " Without renewals, which are charged automatically." else "")
        }
    }
}

private fun hour(hour: Int, formats: Formats): String = formats.bucket("2026-01-01T${(hour % 24).toString().padStart(2, '0')}", Granularity.HOUR)
private fun DayOfWeek.text(formats: Formats, style: java.time.format.TextStyle = java.time.format.TextStyle.FULL_STANDALONE): String = getDisplayName(style, formats.locale)

@Composable
private fun headline(hours: TimingReport.Hours, isMoney: Boolean): String {
    val formats = LocalFormats.current
    val busiest = hours.busiest
    return when {
        hours.missing == TimingReport.Hours.Missing.DAYS -> "Too early to read a pattern: every weekday should be in here at least twice. Pick 2 weeks or more."
        hours.missing == TimingReport.Hours.Missing.AMOUNT || busiest == null ->
            "Too early to read a pattern: ${hours.total} ${if (isMoney) "sales" else "visitors"} so far. Wait for about ${if (isMoney) 100 else 500}, or pick a longer period."
        else -> {
            val (day, hour) = busiest
            "Most ${if (isMoney) "revenue comes" else "visitors come"} on a ${day.text(formats)}, and between ${hour(hour, formats)} and ${hour(hour + 1, formats)}."
        }
    }
}

@Composable
private fun detail(hours: TimingReport.Hours, cell: HourOfWeek, isMoney: Boolean): String {
    val formats = LocalFormats.current
    val at = "${cell.day.text(formats)}, ${hour(cell.hour, formats)} – ${hour(cell.hour + 1, formats)}"
    val times = hours.times[cell.day, cell.hour]
    if (times <= 0) return "$at: not in this period."
    val all = hours.shown[cell.day, cell.hour]
    val average = hours.average(cell.day, cell.hour)
    val often = if (times.roundToInt() == 1) "This hour was in here once." else "This hour was in here ${times.roundToInt()} times."
    if (isMoney) {
        val sales = hours.amounts[cell.day, cell.hour].roundToLong()
        return "$at: ${formats.money(average, currency())} on average, ${formats.money(all, currency())} in all from ${if (sales == 1L) "1 sale" else "${formats.count(sales)} sales"}. $often"
    }
    val mean = String.format(Locale.US, "%.1f", average).removeSuffix(".0")
    return "$at: $mean visitors on average, ${formats.count(all.roundToLong())} in all. $often"
}

/** A row for each day. It always goes from left to right, like a clock's day. */
@Composable
private fun WeekGrid(hours: TimingReport.Hours, color: Color, picked: HourOfWeek?, spoken: String, pick: (HourOfWeek) -> Unit) {
    val formats = LocalFormats.current
    val colors = palette
    val measurer = rememberTextMeasurer(40)
    val style = Type.caption2.copy(color = palette.secondary)
    val highest = maxOf(hours.highest, Double.MIN_VALUE)
    val onPick by rememberUpdatedState(pick)
    Canvas(
        Modifier.fillMaxWidth().height(188.dp).clearAndSetSemantics {
            contentDescription = "Each hour of the week"
            stateDescription = spoken
        }.pointerInput(Unit) {
            detectTapGestures { at ->
                val label = 20.dp.toPx()
                val hour = floor((at.x - label) / ((size.width - label) / 24)).toInt()
                val day = floor(at.y / 24.dp.toPx()).toInt()
                if (hour in 0..23 && day in 0..6) onPick(HourOfWeek(DayOfWeek.of(day + 1), hour))
            }
        },
    ) {
        val label = 20.dp.toPx()
        val gap = 2.dp.toPx()
        val step = (size.width - label) / 24
        val line = 24.dp.toPx()
        val cell = Size(maxOf(1f, step - gap), line - gap)
        val round = CornerRadius(3.dp.toPx())
        for (day in DayOfWeek.entries) {
            val top = (day.value - 1) * line
            val name = measurer.measure(day.text(formats, java.time.format.TextStyle.NARROW_STANDALONE), style)
            drawText(name, topLeft = Offset(0f, top + (cell.height - name.size.height) / 2))
            for (hour in 0..23) {
                val amount = hours.average(day, hour)
                val at = Offset(label + hour * step, top)
                drawRoundRect(if (amount > 0) color.copy(alpha = (0.15 + 0.85 * amount / highest).toFloat().coerceAtMost(1f)) else colors.gray.copy(alpha = 0.1f), at, cell, round)
                if (picked != null && picked.day == day && picked.hour == hour) drawRoundRect(colors.primary, at, cell, round, Stroke(2.dp.toPx()))
            }
        }
        for (hour in listOf(0, 6, 12, 18)) drawText(measurer.measure(hour(hour, formats), style), topLeft = Offset(label + hour * step, 7 * line + 2.dp.toPx()))
    }
}

// App installs

private val InstallGroup.title: String
    get() = when (this) {
        InstallGroup.CAMPAIGN -> "Campaigns"
        InstallGroup.AD_GROUP -> "Ad groups"
        InstallGroup.AD -> "Ads"
    }

/** Only for websites that have an app, which most don't. */
@Composable
fun InstallsCard(state: Reading.State<InstallReport>, group: InstallGroup, choose: (InstallGroup) -> Unit) {
    val formats = LocalFormats.current
    var showsAll by keep("all installs") { mutableStateOf(false) }
    Card("App installs", Modifier.testTag("installs")) {
        Segments(InstallGroup.entries, group, { it.title }, choose = choose)
        CardContent(state, 260.dp) { report ->
            Hint("${formats.count(report.installs)} installs, ${formats.count(report.unknown)} of them from an unknown source. Counted when the app is first opened. Filters don't change it.")
            Lined(report.rows.take(if (showsAll) 100 else 7)) { InstallRow(it, group) }
            if (report.rows.size > 7) TextAction(if (showsAll) "Show fewer" else "Show all ${report.rows.size}", { showsAll = !showsAll }, style = Type.footnote)
            if (report.appleTotals.isNotEmpty()) {
                Line()
                Text("Totals from Apple", Modifier.semantics { heading() }, palette.primary, style = Type.subheadline.semibold)
                for (total in report.appleTotals) {
                    ValueLine(listOfNotNull(total.network, total.sourceIdentifier?.let { "code $it" }).joinToString(" · "), formats.count(total.installs), style = Type.footnote)
                }
                Hint("iPhones report these days later and without saying who installed the app. Some of these installs are in the list above too, so don't add them up.")
            }
        }
    }
}

private val InstallReport.Row.from: String
    get() = when (basis) {
        "play" -> "From Google Play"
        "meta" -> "From Google Play, opened with Meta's key"
        "meta_sealed" -> "From Google Play. The ad's name needs Meta's key"
        "apple_ads" -> "From Apple"
        "website" -> "Came from your website"
        else -> "No store or ad network said where these came from"
    }

@Composable
private fun InstallRow(row: InstallReport.Row, group: InstallGroup) {
    val formats = LocalFormats.current
    val name = listOfNotNull(row.campaign, row.adGroup.takeIf { group != InstallGroup.CAMPAIGN }, row.ad.takeIf { group == InstallGroup.AD }).joinToString(" › ")
    val details = listOfNotNull(
        row.from, if (row.views > 0) "${formats.count(row.views)} after a view" else null,
        if (row.reinstalls == 0L) null else if (row.reinstalls == 1L) "1 reinstall" else "${formats.count(row.reinstalls)} reinstalls",
    )
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
        SplitRow(spacing = 8.dp, end = { Text(formats.count(row.installs), color = palette.primary, style = Type.subheadline.semibold.digits) }) {
            Text(row.source ?: "Unknown", color = palette.primary, style = Type.subheadline.medium)
        }
        if (name.isNotEmpty()) Text(name, color = palette.primary, style = Type.footnote)
        Text(details.joinToString(" · "), color = palette.secondary, style = Type.footnote)
        val revenue = row.revenue
        if (revenue != null && revenue != 0.0 && LocalApp.current.seesRevenue(LocalSite.current)) {
            val paid = row.customers?.let { " (${formats.count(it)} paid)" }.orEmpty()
            Text("${formats.money(revenue, currency())} since$paid", color = palette.money, style = Type.footnote.medium.digits)
        }
    }
}

// Before and after a note

@Composable
fun NoteEffectScreen(note: Note) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val links = LocalUriHandler.current
    val state = keep("effect") { Reading<NoteEffect>() }.read(Endpoints.noteEffect(note.id, site.websiteId))
    ReportPage(state, "Before and after", "note-effect") {
        Card {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(note.text, color = palette.primary, style = Type.headline)
                Text(formats.shortDay(note.date, site.zone), color = palette.secondary, style = Type.footnote)
            }
            note.url?.let { url -> TextAction("Open its link", { links.openUri(url) }, style = Type.footnote.medium) }
        }
        if (state.isUnknown) {
            Card { EmptyReport("Your OpenRev is too old for this", "After an update, this compares the weeks before the note with the weeks after it.") }
        } else {
            Card { CardContent(state, 320.dp) { Effect(it) } }
            state.value?.caveat?.takeIf { it.isNotEmpty() }?.let { Footnote(it) }
        }
    }
}

@Composable
private fun Effect(effect: NoteEffect) {
    val formats = LocalFormats.current
    val showsMoney = LocalApp.current.seesRevenue(LocalSite.current)
    fun day(label: String) = formats.bucket(label, Granularity.DAY)
    if (effect.state == NoteEffect.State.TOO_EARLY) {
        EmptyReport("It's too early", "There has to be a whole week after the note." + (effect.lookAgain?.let { " Look again on ${day(it)}." } ?: ""), R.drawable.ic_hourglass)
        return
    }
    if (effect.state == NoteEffect.State.NO_BEFORE) {
        EmptyReport("Nothing to compare with", "There's no whole week with visits before this note.", R.drawable.ic_calendar)
        return
    }
    val before = effect.before
    val after = effect.after
    if (before != null && after != null) {
        val weeks = if (effect.weeks == 1L) "1 week" else "${effect.weeks} weeks"
        Hint(
            "$weeks before (${day(before.from)} – ${day(before.to)}) → $weeks after (${day(after.from)} – ${day(after.to)})." +
                if (effect.weeks == 1L) " One week says little, so look again later." else "",
        )
    }
    effect.visitors?.let { ResultView(if (effect.isEstimated) "Visitors (estimated)" else "Visitors", it, "visits", isShare = false) }
    if (showsMoney) {
        effect.newSales?.let { ResultView("New sales", it, "sales", isShare = false) }
        (effect.customers as? NoteEffect.Result.Change)?.let { ResultView("Visitors who bought", it, "sales", isShare = true) }
    }
    effect.goalRate?.let { ResultView("Visitors who completed “${effect.goal.orEmpty()}”", it, "this goal", isShare = true) }
    if (showsMoney) {
        if (effect.isConverting) Plain("Revenue", null, "Older payments are still being converted to your website's new currency. Look again later.")
        effect.newRevenue?.let { Plain("Revenue from new sales", it, "No verdict: a few large orders decide it.") }
        effect.refunds?.takeIf { it.before > 0 || it.after > 0 }?.let { Plain("Refunds", it, null) }
    }
    if (effect.otherNotes.isNotEmpty()) {
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(palette.orange.copy(alpha = 0.12f)).padding(12.dp), Arrangement.spacedBy(4.dp)) {
            Text("Also in these weeks:", color = palette.primary, style = Type.footnote.medium)
            for (other in effect.otherNotes) Text("${formats.shortDay(other.date, LocalSite.current.zone)}: ${other.text}", color = palette.primary, style = Type.footnote)
            if (effect.otherNotesLeftOut > 0) Text("And ${effect.otherNotesLeftOut} more.", color = palette.primary, style = Type.footnote)
        }
    }
}

private val NoteEffect.Verdict.title: String
    get() = when (this) {
        NoteEffect.Verdict.MORE -> "more"
        NoteEffect.Verdict.LESS -> "less"
        NoteEffect.Verdict.NONE -> "could be chance"
        NoteEffect.Verdict.TOO_LITTLE -> "too few to tell"
    }

@Composable
private fun ResultView(title: String, result: NoteEffect.Result, what: String, isShare: Boolean) {
    val formats = LocalFormats.current
    fun text(value: Double) = if (isShare) formats.percent(value) else formats.count(value.roundToLong(), compact = false)
    val help = when (result) {
        is NoteEffect.Result.Unknown ->
            listOf("OpenRev only knows of $what from ${formats.bucket(result.first, Granularity.DAY)} on, so there's nothing before to compare with.")
        is NoteEffect.Result.Change -> listOfNotNull(
            result.change?.let { change -> result.low?.let { low -> result.high?.let { high -> "${signed(change, formats)}, likely between ${signed(low, formats)} and ${signed(high, formats)}." } } },
            result.usual?.takeIf { result.verdict != NoteEffect.Verdict.TOO_LITTLE }?.let { "From one week to the next, it changes by about ${formats.percent(abs(it), 0)} anyway." },
            "It was already going this way before the note.".takeIf { result.isOlder },
        )
    }
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        Line(Modifier.padding(bottom = 6.dp))
        SplitRow(spacing = 8.dp, end = {
            if (result is NoteEffect.Result.Change) {
                Badge(
                    result.verdict.title,
                    when (result.verdict) {
                        NoteEffect.Verdict.MORE -> palette.money
                        NoteEffect.Verdict.LESS -> palette.red
                        NoteEffect.Verdict.NONE, NoteEffect.Verdict.TOO_LITTLE -> palette.secondary
                    },
                )
            }
        }) { Text(title, color = palette.primary, style = Type.subheadline.medium) }
        if (result is NoteEffect.Result.Change) BeforeAfter(text(result.before), text(result.after))
        if (help.isNotEmpty()) Hint(help.joinToString(" "))
    }
}

@Composable
private fun Plain(title: String, amounts: NoteEffect.Amounts?, help: String?) {
    val formats = LocalFormats.current
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        Line(Modifier.padding(bottom = 6.dp))
        Text(title, color = palette.primary, style = Type.subheadline.medium)
        if (amounts != null) BeforeAfter(formats.money(amounts.before, currency()), formats.money(amounts.after, currency()))
        if (help != null) Hint(help)
    }
}

@Composable
private fun BeforeAfter(before: String, after: String) {
    Row(Modifier.clearAndSetSemantics { contentDescription = "$before, then $after" }, Arrangement.spacedBy(6.dp)) {
        Text(before, color = palette.secondary, style = Type.subheadline.digits)
        Text(if (LocalLayoutDirection.current == LayoutDirection.Rtl) "←" else "→", color = palette.secondary, style = Type.subheadline)
        Text(after, color = palette.primary, style = Type.subheadline.semibold.digits)
    }
}
