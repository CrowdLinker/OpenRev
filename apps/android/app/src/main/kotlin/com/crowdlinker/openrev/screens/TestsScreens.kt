package com.crowdlinker.openrev.screens

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Changes
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.TestAction
import com.crowdlinker.openrev.kit.TestDetail
import com.crowdlinker.openrev.kit.TestReport
import com.crowdlinker.openrev.kit.WebsiteTest
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.advice
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.model.words
import com.crowdlinker.openrev.views.Badge
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.LinedLinks
import com.crowdlinker.openrev.views.LinkRow
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWatched
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.Meter
import com.crowdlinker.openrev.views.MixedText
import com.crowdlinker.openrev.views.Question
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.ValueLine
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import java.time.Duration
import java.time.Instant
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.launch

/** The website's A/B tests and feature flags. */
@Composable
fun TestsScreen() {
    val state = LocalWatched.current.tests
    var showsFlags by keep("flags") { mutableStateOf(false) }
    ReportPage(
        state, "Tests", "tests",
        if (showsFlags) "Turn something on for a share of your visitors, and for everyone when it works."
        else "Half of your visitors see a new version. After a few weeks, you know which one is better.",
    ) {
        Segments(listOf(false, true), showsFlags, { if (it) "Feature flags" else "A/B tests" }, Modifier.widthIn(max = 420.dp).testTag("tests-kind")) { showsFlags = it }
        Card {
            CardContent(state, 300.dp) { all ->
                val shown = if (showsFlags) all.flags else all.tests
                if (shown.isNotEmpty()) {
                    LinedLinks(shown) { test -> LinkRow(Route.Test(test.key, test.name), Modifier.testTag("test-${test.key}")) { TestRow(test) } }
                } else if (showsFlags) {
                    EmptyReport("No flags yet", "Flags are for developers: your code asks whether to show something. They're made in the dashboard.", R.drawable.ic_flag)
                } else {
                    EmptyReport("No tests yet", "Try another headline or picture. Tests are made in the dashboard, by pointing at it on your page.", Place.TESTS.icon)
                }
            }
        }
        val all = state.value
        if (all != null && !all.canChange && all.items.any { it.canBeChanged }) PairAgain()
    }
}

/** Where a change could be made, if this device were allowed to. */
@Composable
private fun PairAgain() = Footnote(
    "This device can only look. To stop tests and turn flags on or off from here, an owner or admin of the website can pair it again with “May stop tests and turn flags on or off” ticked.",
    Modifier.testTag("pair-again"),
)

/** A test can only be stopped, a flag turned on and off. */
private val WebsiteTest.canBeChanged: Boolean get() = isLive || (isFlag && status == WebsiteTest.Status.DRAFT)
private val WebsiteTest.isLive: Boolean get() = status == WebsiteTest.Status.LIVE
private val WebsiteTest.share: Double get() = (onPercent ?: 0.0) / 100

private val WebsiteTest.onPages: String
    get() = when (pages.size) {
        0 -> "Every page"
        1 -> pages[0]
        2 -> "${pages[0]} and ${pages[1]}"
        else -> "${pages[0]} and ${pages.size - 1} more"
    }

@Composable
private fun StatusBadge(test: WebsiteTest) = when (test.status) {
    WebsiteTest.Status.DRAFT -> Badge(if (test.isFlag) "Off" else "Draft", palette.secondary)
    WebsiteTest.Status.LIVE -> Badge(if (test.isFlag) "On" else "Running", palette.money)
    WebsiteTest.Status.ENDED -> Badge("Over", palette.secondary)
    WebsiteTest.Status.KEPT -> Badge("New version for everyone", palette.brand)
    null -> {}
}

@Composable
private fun TestRow(test: WebsiteTest) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    val ends = test.endsAt
    val ended = test.endedAt
    val details = if (test.isFlag) "${formats.percent(test.share)} of visitors" else "${test.onPages} · ${test.goal?.let { "Goal: $it" } ?: "Purchases"}"
    val time = when {
        test.isFlag -> null
        test.isLive && ends != null -> "Until ${formats.shortDay(ends, zone)}"
        ended != null -> listOfNotNull(test.outcome, "Ended ${formats.shortDay(ended, zone)}").joinToString(" · ")
        else -> test.weeks?.let { "$it weeks" }
    }
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        Text(test.name, color = palette.primary, style = Type.subheadline.medium)
        StatusBadge(test)
        Text(details, color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        if (time != null) Text(time, color = palette.secondary, style = Type.footnote, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

// One of them

@Composable
fun TestScreen(key: String, name: String) {
    val app = LocalApp.current
    val formats = LocalFormats.current
    val site = LocalSite.current
    val state = keep("test") { Reading<TestDetail>() }.read(Endpoints.test(key, site.websiteId))
    val detail = state.value
    LaunchedEffect(detail?.test) { detail?.test?.let { app.opened(it, site.account) } }
    ReportPage(state, detail?.test?.name ?: name, "test") {
        if (detail == null) {
            Card { CardContent(state, 420.dp) {} }
            return@ReportPage
        }
        val test = detail.test
        CompositionLocalProvider(LocalCurrency provides (detail.report?.currency ?: state.currency)) {
            if (test.status == WebsiteTest.Status.KEPT) {
                Footnote("Everyone gets the new version until you've built it into your website. Then show the original here again, in the dashboard.")
            }
            detail.report?.let { Result(test, it) }
            if (test.isFlag) FlagCard(test)
            Card("About") {
                test.about?.let { Text(it, color = palette.primary, style = Type.subheadline) }
                ValueLine("Key in your code", test.key)
                if (!test.isFlag) {
                    ValueLine("Pages", test.onPages)
                    ValueLine("What decides", test.goal?.let { "Goal: $it" } ?: "Purchases")
                    test.weeks?.let { ValueLine("Length", "$it weeks") }
                    test.startedAt?.let { ValueLine("Started", formats.shortDay(it, site.zone)) }
                    test.endedAt?.let { ValueLine("Ended", formats.shortDay(it, site.zone)) }
                }
            }
            val question = detail.questions.entries.firstOrNull()
            if (question != null) ChangeButton(test, question.key, question.value) else if (test.canBeChanged) PairAgain()
        }
    }
}

// The result

private fun TestReport.notes(): List<String> = warnings.ifEmpty {
    listOfNotNull(
        // Once it's decided, the answer says so.
        if (hasProblem && verdict == null) "Something is wrong with how the versions are shown or counted, so the result can't be trusted. The dashboard says what." else null,
        unwatched?.let {
            "OpenRev can't open $it itself, so it only notices that the page is gone when several visitors keep getting an error there. Look at it now and then while visitors are sent there."
        },
        if (isConverting) "Older payments are still being converted to your new currency, so there are no amounts yet." else null,
    )
}

@Composable
private fun Result(test: WebsiteTest, report: TestReport) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    fun day(date: Instant) = formats.shortDay(date, zone)
    for (note in report.notes()) {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(palette.orange.copy(alpha = 0.12f)).padding(12.dp), Arrangement.spacedBy(8.dp)) {
            Symbol(R.drawable.ic_info, size = 18.dp, tint = palette.orange)
            Text(note, color = palette.primary, style = Type.footnote)
        }
    }
    val started = test.startedAt
    val ends = test.endsAt
    val ended = test.endedAt
    val final = report.finalAt
    val hasMoney = report.versions.any { (it.money ?: 0.0) != 0.0 }
    Card {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(report.answer.orEmpty(), Modifier.semantics { heading() }.testTag("test-answer"), palette.primary, style = Type.title2)
            report.advice?.let { Text(it, color = palette.secondary, style = Type.subheadline) }
        }
        if ((report.state == TestReport.State.HARM || report.state == TestReport.State.GONE) && ended != null && ends != null) {
            Hint("It stopped on ${day(ended)}. The planned end was ${day(ends)}.")
        }
        if (report.state == TestReport.State.RUNNING && started != null && ends != null) Progress(started, ends)
        if (report.isEarly && report.state != TestReport.State.RUNNING && final != null && (test.goal == null || hasMoney)) {
            Hint(
                if (report.state == TestReport.State.DECIDED) "Early: refunds can still change this until ${day(final)}. They can take a winner away, but not make one."
                else "The numbers are early: refunds can still change this until ${day(final)}.",
            )
        }
    }
    if (report.isHidden || report.versions.isEmpty()) return
    Columns(260.dp) { for (version in report.versions) VersionCard(version, test, report, hasMoney) }
    report.conversions?.let { count ->
        val all = formats.count(count, compact = false)
        Footnote(
            (test.goal?.let { "$all of them reached “$it” so far" } ?: "$all of them bought so far") + ", in both versions together. How many in each version shows at the end.",
        )
    }
    if (report.isOver && report.verdict != null && report.verdict != "untrusted") Differences(test, report)
}

@Composable
private fun Progress(started: Instant, ends: Instant) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    val now = Instant.now()
    val left = maxOf(0, ceil(Duration.between(now, ends).seconds / 86_400.0).toInt())
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(6.dp)) {
        Meter((Duration.between(started, now).seconds.toDouble() / maxOf(1, Duration.between(started, ends).seconds)).coerceIn(0.02, 1.0))
        SplitRow(
            spacing = 8.dp, end = { Text("${if (left == 1) "1 day" else "$left days"} left, until ${formats.shortDay(ends, zone)}", color = palette.secondary, style = Type.footnote) },
        ) { Text("Since ${formats.shortDay(started, zone)}", color = palette.secondary, style = Type.footnote) }
    }
}

/** Side by side, with a bar each on the same scale. While the test runs there's no share: who's ahead by then is often chance. */
@Composable
private fun VersionCard(version: TestReport.Version, test: WebsiteTest, report: TestReport, hasMoney: Boolean) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    val isNew = version.name == "new"
    val won = report.verdict == version.name
    val color = if (won) palette.money else if (isNew) palette.brand else palette.secondary
    val highest = report.versions.maxOf { it.rate ?: 0.0 }
    Card(Modifier.testTag("version-${version.name}")) {
        SplitRow(spacing = 8.dp, end = { if (won) Badge("Winner", palette.money) }) { Text(if (isNew) "New version" else "Original", color = palette.primary, style = Type.headline) }
        version.rate?.let { rate ->
            FitText(formats.percent(rate, 2), Type.largeTitle.digits, color = if (won) palette.money else palette.primary)
            Meter(if (highest > 0) rate / highest else 0.0, color = color, height = 12.dp)
        }
        ValueLine(if (report.countsVisits) "Visits" else "Visitors", formats.count(version.visitors, compact = false))
        version.conversions?.let { ValueLine(test.goal?.let { goal -> "Reached “$goal”" } ?: "Bought", formats.count(it, compact = false)) }
        val money = version.money
        if (money != null && hasMoney) {
            ValueLine("Paid, less refunds", formats.money(money, currency, Formats.MoneyStyle.REGULAR))
            version.moneyPerVisitor?.let { ValueLine(if (report.countsVisits) "Per visit" else "Per visitor", formats.money(it, currency, Formats.MoneyStyle.EXACT)) }
        }
    }
}

@Composable
private fun Differences(test: WebsiteTest, report: TestReport) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    Card("New version against the original") {
        DifferenceView(if (test.goal == null) "Share who buy. This decides." else "Share who reach the goal. This decides.", report.difference) { signed(it, formats) }
        if (report.moneyDifference?.change != null) {
            Line()
            DifferenceView("Money per ${if (report.countsVisits) "visit" else "visitor"}. It can only take a winner away.", report.moneyDifference) {
                (if (it > 0) "+" else "") + formats.money(it, currency, Formats.MoneyStyle.EXACT)
            }
            Hint("A few large orders can turn the money around, so it doesn't decide. Renewals don't count.")
        }
    }
}

/** `+12%`. */
internal fun signed(change: Double, formats: Formats): String = (if (change > 0.005) "+" else "") + formats.percent((change * 100).roundToInt() / 100.0, 0)

@Composable
private fun DifferenceView(title: String, value: TestReport.Difference?, text: (Double) -> String) {
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(6.dp)) {
        Text(title, color = palette.secondary, style = Type.footnote)
        val change = value?.change
        val low = value?.low
        val high = value?.high
        if (change == null || low == null || high == null) {
            Text("Too few to tell", color = palette.primary, style = Type.subheadline)
        } else {
            MixedText(Type.subheadline, color = palette.primary) {
                withStyle(SpanStyle(fontSize = Type.title3.fontSize, fontWeight = FontWeight.SemiBold)) { append(text(change)) }
                append(" likely between ${text(low)} and ${text(high)}")
            }
            LikelyRange(low, change, high)
        }
    }
}

/** Where the true change likely is, and zero. It always goes from left to right. */
@Composable
private fun LikelyRange(low: Double, change: Double, high: Double) {
    val colors = palette
    val color = if (low > 0) colors.money else if (high < 0) colors.red else colors.gray
    Canvas(Modifier.fillMaxWidth().height(24.dp)) {
        val unit = 1.dp.toPx()
        val from = minOf(low, 0.0)
        val room = maxOf(maxOf(high, 0.0) - from, Double.MIN_VALUE)
        fun x(value: Double): Float = 6 * unit + (size.width - 12 * unit) * ((value - from) / room).toFloat()
        val round = CornerRadius(3 * unit)
        drawRoundRect(colors.gray.copy(alpha = 0.2f), Offset(0f, 9 * unit), Size(size.width, 6 * unit), round)
        drawRoundRect(color.copy(alpha = 0.4f), Offset(x(low), 9 * unit), Size(maxOf(6 * unit, x(high) - x(low)), 6 * unit), round)
        drawRect(colors.primary.copy(alpha = 0.6f), Offset(x(0.0) - 0.75f * unit, 0f), Size(1.5f * unit, size.height))
        drawCircle(color, 6 * unit, Offset(x(change), 12 * unit))
    }
}

// A flag

@Composable
private fun FlagCard(test: WebsiteTest) {
    val formats = LocalFormats.current
    val share = if (test.isLive) test.share else 0.0
    Card(Modifier.testTag("flag-state")) {
        SplitRow(Modifier.semantics(mergeDescendants = true) {}, 8.dp, { Text(formats.percent(share), color = palette.primary, style = Type.title2.digits) }) {
            Text("Visitors who have it", color = palette.primary, style = Type.subheadline)
        }
        Meter(share, height = 12.dp)
        Hint(if (test.isLive) "The flag is on." else "The flag is off, so nobody has it yet. When it's on, ${formats.percent(test.share)} of your visitors get it.")
    }
}

// Changes

@Composable
private fun ChangeButton(test: WebsiteTest, action: TestAction, question: TestDetail.Question) {
    val site = LocalSite.current
    val window = LocalWindow.current
    val scope = rememberCoroutineScope()
    var isAsking by remember { mutableStateOf(false) }
    var isBusy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<LoadProblem?>(null) }
    val color = if (action == TestAction.ON) palette.brand else palette.red

    fun make() {
        if (isBusy) return
        isBusy = true
        problem = null
        scope.launch {
            try {
                site.client.change(if (action == TestAction.STOP) Changes.stop(test.key, site.websiteId) else Changes.turn(test, action == TestAction.ON, site.websiteId))
            } catch (found: LoadProblem) {
                problem = found
            } finally {
                isBusy = false
                // Also after a problem: someone else may have changed it.
                window.refresh()
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(
            Modifier.fillMaxWidth().clip(CircleShape).background(color.copy(alpha = 0.12f)).clickable(!isBusy, role = Role.Button) { isAsking = true }.testTag("change-test")
                .heightIn(min = 50.dp).padding(horizontal = 20.dp),
            Alignment.Center,
        ) { if (isBusy) Spinner(size = 22.dp) else Text(question.title, color = color, style = Type.headline) }
        problem?.let { Footnote(it.words ?: "${it.title}. ${it.advice}", Modifier.testTag("change-problem")) }
    }
    if (isAsking) Question(question.title, question.text, question.button, color, { isAsking = false }, ::make)
}
