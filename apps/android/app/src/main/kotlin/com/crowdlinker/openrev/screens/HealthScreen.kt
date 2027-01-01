package com.crowdlinker.openrev.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.HealthLevel
import com.crowdlinker.openrev.kit.HealthProblem
import com.crowdlinker.openrev.kit.HealthReport
import com.crowdlinker.openrev.kit.Uptime
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.views.AdaptiveGrid
import com.crowdlinker.openrev.views.Badge
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.Lined
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWatched
import com.crowdlinker.openrev.views.MixedText
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.address
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.semibold
import java.time.Duration
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.time.Duration.Companion.seconds

/** What's wrong with the website, whether it's up, and what OpenRev looked at. */
@Composable
fun HealthScreen() {
    val state = LocalWatched.current.health
    val formats = LocalFormats.current
    ReportPage(state, "Health", "health", "What's wrong with your website, and what to do about it. The worst comes first.") {
        val report = state.value
        if (report == null) {
            Card { CardContent(state, 420.dp) {} }
            return@ReportPage
        }
        CompositionLocalProvider(LocalCurrency provides state.currency) {
            for (problem in report.problems) ProblemCard(problem)
            if (report.problems.isEmpty()) Card { NothingWrong(report) }
            report.checkedAt?.let { Footnote("Checked ${formats.ago(it, Formats.AgoStyle.WIDE)}, every 6 hours.") }
            report.uptime?.let { UptimeCard(it) }
            Looks(report)
            Problems("Ignored", report.ignored)
            Problems("No longer there", report.ended)
        }
    }
}

@Composable
private fun NothingWrong(report: HealthReport) {
    val formats = LocalFormats.current
    val last = report.lastPageview
    when {
        report.checkedAt == null ->
            EmptyReport("Not checked yet", "OpenRev checks your website from its own visits, a few hours after the first ones come in.", R.drawable.ic_clock)
        !report.hasEnoughVisits -> {
            val seen = when {
                report.pageviews == 1L -> "Your website had 1 page view in the last 7 days."
                report.pageviews > 0 -> "Your website had ${formats.count(report.pageviews)} page views in the last 7 days."
                last != null -> "The last page view came in on ${formats.shortDay(last, LocalSite.current.zone)}."
                else -> "No page views of your website came in yet."
            }
            EmptyReport("Too few visits to tell", "$seen OpenRev needs more to tell what's normal.", R.drawable.ic_visitors_on)
        }
        else -> EmptyReport(
            "No problems found",
            "OpenRev found nothing wrong in your visits." + (last?.let { " The last page view came in ${formats.ago(it, Formats.AgoStyle.WIDE)}." } ?: ""), R.drawable.ic_check_circle,
        )
    }
}

// Problems

private val HealthLevel?.title: String
    get() = when (this) {
        HealthLevel.HIGH -> "Fix now"
        HealthLevel.MEDIUM -> "Worth fixing"
        HealthLevel.LOW, null -> "Nice to have"
    }

@Composable
private fun ProblemCard(problem: HealthProblem) {
    val formats = LocalFormats.current
    val site = LocalSite.current
    val go = LocalGo.current
    val color = when (problem.level) {
        HealthLevel.HIGH -> palette.red
        HealthLevel.MEDIUM -> palette.orange
        HealthLevel.LOW, null -> palette.secondary
    }
    Card(Modifier.testTag("health-problem")) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Badge(problem.level.title, color)
            Text("since ${formats.shortDay(problem.startedAt, site.zone)}", color = palette.secondary, style = Type.footnote)
        }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(problem.title, Modifier.semantics { heading() }, palette.primary, style = Type.headline)
            Text(problem.text, color = palette.secondary, style = Type.subheadline)
        }
        if (problem.fix.isNotEmpty()) Titled("What to do", problem.fix)
        val revenue = problem.revenue
        if (revenue != null && revenue > 0) {
            val amount = formats.money(revenue, LocalCurrency.current ?: site.currency)
            MixedText(Type.footnote) {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(amount) }
                append(if (problem.isAboutSales) " without a source" else " from visitors who saw it, in 30 days")
            }
        }
        if (problem.origins.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Where they came from", color = palette.primary, style = Type.footnote.semibold)
                for (from in problem.origins) {
                    val name = when {
                        from.page != null -> "from ${from.page}, on your website"
                        from.address != null || from.source != null -> "from ${from.address ?: from.source}"
                        else -> "opened directly"
                    }
                    SplitRow(Modifier.semantics(mergeDescendants = true) {}, 8.dp, { Text(Phrase.visits(from.visits, formats), color = palette.secondary, style = Type.footnote.digits) }) {
                        Text(name, color = palette.secondary, style = Type.footnote, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
        if (problem.kind == "slow_page") TextAction("See its speed", { go(Route.At(Place.SPEED)) })
    }
}

/** A small heading and a few sentences. */
@Composable
fun Titled(title: String, text: String) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(title, color = palette.primary, style = Type.footnote.semibold)
        Text(text, color = palette.primary, style = Type.subheadline)
    }
}

/** Those that are ignored or over. */
@Composable
private fun Problems(title: String, problems: List<HealthProblem>) {
    if (problems.isEmpty()) return
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    Card(title) {
        Lined(problems) { problem ->
            val from = formats.shortDay(problem.startedAt, zone)
            Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
                Text(problem.title, color = palette.primary, style = Type.subheadline)
                Text(problem.endedAt?.let { "$from to ${formats.shortDay(it, zone)}" } ?: "since $from", color = palette.secondary, style = Type.footnote)
            }
        }
    }
}

// What OpenRev looks at

@Composable
private fun Looks(report: HealthReport) {
    val check = report.siteCheck
    val errors = report.pageErrors
    if (check == null && errors == null) return
    val formats = LocalFormats.current
    Card("What OpenRev looks at") {
        if (check != null) Look("Look at the website itself every day", check.isOn, sentence(check, formats))
        if (check != null && errors != null) Line()
        if (errors != null) {
            Look(
                "Find errors on your pages", errors.isOn,
                when {
                    errors.leftOut > 0 -> "OpenRev only takes so many errors a day, and left out ${formats.count(errors.leftOut)}. Problems can be missing here."
                    errors.areComing -> null
                    else -> "No errors came in within the last 7 days."
                },
            )
        }
        Hint("These are turned on and off in the dashboard.")
    }
}

@Composable
private fun Look(title: String, isOn: Boolean, text: String?) {
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(3.dp)) {
        SplitRow(spacing = 8.dp, end = { Badge(if (isOn) "On" else "Off", if (isOn) palette.money else palette.secondary) }) { Text(title, color = palette.primary, style = Type.subheadline) }
        if (isOn && text != null) Hint(text)
    }
}

private fun sentence(check: HealthReport.SiteCheck, formats: Formats): String {
    val at = check.checkedAt?.let { formats.ago(it, Formats.AgoStyle.WIDE) }.orEmpty()
    return when (check.outcome) {
        HealthReport.SiteCheck.Outcome.OK -> "Last looked $at, at ${if (check.pages == 1L) "1 page" else "${check.pages} pages"}."
        HealthReport.SiteCheck.Outcome.REFUSED ->
            "Your website turned OpenRev away ($at), so this can't tell much. If you use a firewall or bot protection, allow “OpenRevBot”."
        HealthReport.SiteCheck.Outcome.NOT_ALLOWED -> "Your robots.txt asks OpenRevBot to stay away ($at), so OpenRev doesn't look."
        HealthReport.SiteCheck.Outcome.NO_VISITS -> "OpenRev starts once visits to your website came in, so that it only opens websites with your tracking code."
        HealthReport.SiteCheck.Outcome.SLOW -> "OpenRev ran out of time $at: your website answers slowly, or this server's network has a problem. It tries again later."
        HealthReport.SiteCheck.Outcome.NO_ANSWER -> "Your website didn't answer $at. OpenRev tries again soon."
        null -> "The first look is usually within a day."
    }
}

// Uptime

@Composable
private fun UptimeCard(uptime: Uptime) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    Card("Uptime", Modifier.testTag("uptime")) {
        if (!uptime.isOn) {
            Hint("OpenRev can watch whether your website is up, and tell you when it isn't. It's turned on in the dashboard, under Site Health.")
            return@Card
        }
        Now(uptime)
        if (uptime.periods.any { it.up != null }) {
            AdaptiveGrid(92.dp * LocalDensity.current.fontScale, 12.dp, 12.dp, Modifier.fillMaxWidth()) {
                for (period in uptime.periods) {
                    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
                        Text(if (period.days == 1L) "Last day" else "Last ${period.days} days", color = palette.secondary, style = Type.footnote)
                        FitText(period.up?.let { share(it, 2, formats) } ?: "–", Type.title3.digits)
                        Text(
                            if (period.measured >= 0.99) "up" else if (period.measured < 0.01) "up, in the less than 1% measured" else "up, in the ${share(period.measured, 0, formats)} measured",
                            color = palette.secondary, style = Type.caption,
                        )
                    }
                }
            }
        }
        if (uptime.outages.isNotEmpty()) {
            Line()
            Text("Last outages", Modifier.semantics { heading() }, palette.primary, style = Type.subheadline.semibold)
            for (outage in uptime.outages) {
                SplitRow(
                    Modifier.semantics(mergeDescendants = true) {}, 8.dp,
                    { Text(lasted(outage), color = if (outage.endedAt == null) palette.red else palette.secondary, style = Type.footnote) },
                ) { Text("${formats.dateAndTime(outage.startedAt, zone)}: ${reason(outage)}", color = palette.primary, style = Type.footnote) }
            }
        }
        Hint(
            "OpenRev looks every ${uptime.everyMinutes} minutes at best, from one place. It can miss shorter outages, and those only some visitors have. Times are off by a few minutes. What it couldn't measure isn't counted.",
        )
    }
}

@Composable
private fun Now(uptime: Uptime) {
    val formats = LocalFormats.current
    val seen = uptime.checkedAt?.let { formats.ago(it, Formats.AgoStyle.WIDE) }
    when (uptime.state) {
        Uptime.State.UP, Uptime.State.DOWN -> {
            val isUp = uptime.state == Uptime.State.UP
            Row(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                Symbol(if (isUp) R.drawable.ic_check_circle else R.drawable.ic_bolt, tint = if (isUp) palette.money else palette.red)
                Text(if (isUp) "Up" else "Down", color = palette.primary, style = Type.headline)
                if (seen != null) Text("seen $seen", color = palette.secondary, style = Type.subheadline)
            }
        }
        Uptime.State.UNKNOWN -> Hint("Not measured right now. " + why(uptime.why, seen))
        Uptime.State.WAITING, null -> Hint("The first look is usually within 10 minutes.")
    }
}

private fun why(why: Uptime.Why?, seen: String?): String = when (why) {
    Uptime.Why.REFUSED -> "Your website turns OpenRev away, so there's no telling. If you use a firewall or bot protection, allow “OpenRevBot”."
    Uptime.Why.VISITORS -> "OpenRev gets no answer, but visitors can load your pages, so it may be kept out."
    Uptime.Why.NOT_ALLOWED -> "Your robots.txt asks OpenRevBot to stay away from this page, so OpenRev doesn't ask for it."
    Uptime.Why.NO_VISITS -> "OpenRev starts once visits to your website came in, so that it only opens websites with your tracking code."
    Uptime.Why.NEVER -> "OpenRev couldn't reach your website yet. It says “down” only for a website that answered before."
    Uptime.Why.LATE -> "The last look was ${seen ?: "a while ago"}. The scheduled jobs of this server don't run often enough."
    Uptime.Why.SERVER, null -> "The server OpenRev runs on has a problem with its own network, or ran out of time."
}

private fun reason(outage: Uptime.Outage): String = when (outage.reason) {
    "unreachable" -> "no answer"
    "certificate" -> "its certificate wasn't valid"
    "circles" -> "it redirected in circles"
    else -> if (outage.status == null) outage.reason else "error ${outage.reason}"
}

private fun lasted(outage: Uptime.Outage): String {
    val end = outage.endedAt ?: return "still down"
    return (if (outage.isSure) "about " else "at least ") + length(Duration.between(outage.startedAt, end))
}

/** `3 h 20 min`. */
internal fun length(time: Duration): String {
    val minutes = maxOf(1, (time.seconds / 60.0).roundToInt())
    val days = minutes / 1440
    val hours = minutes % 1440 / 60
    val rest = minutes % 60
    return (if (days > 0) listOfNotNull("$days d", "$hours h".takeIf { hours > 0 }) else listOfNotNull("$hours h".takeIf { hours > 0 }, "$rest min".takeIf { rest > 0 })).joinToString(" ")
}

/** Rounded down: 99.999% isn't 100%. */
private fun share(value: Double, decimals: Int, formats: Formats): String {
    val parts = if (decimals == 2) 10_000.0 else 100.0
    return formats.percent(floor(value * parts + 1e-6) / parts, decimals)
}
