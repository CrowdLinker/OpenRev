package com.crowdlinker.openrev.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.FormAnswers
import com.crowdlinker.openrev.kit.FormResponse
import com.crowdlinker.openrev.kit.FormResults
import com.crowdlinker.openrev.kit.FormSummary
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Loaded
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.Visitor
import com.crowdlinker.openrev.kit.VisitorName
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.Site
import com.crowdlinker.openrev.model.SourceName
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.views.Badge
import com.crowdlinker.openrev.views.ButtonLook
import com.crowdlinker.openrev.views.CapsuleButton
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.Fact
import com.crowdlinker.openrev.views.Facts
import com.crowdlinker.openrev.views.FactsLine
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.Lined
import com.crowdlinker.openrev.views.LinedLinks
import com.crowdlinker.openrev.views.LinkRow
import com.crowdlinker.openrev.views.ListProblem
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWatched
import com.crowdlinker.openrev.views.Meter
import com.crowdlinker.openrev.views.OwnPeriod
import com.crowdlinker.openrev.views.Question
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.SeeAll
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.channel
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

/** Forms that ask visitors something. */
@Composable
fun FormsScreen() {
    val state = LocalWatched.current.forms
    ReportPage(state, "Forms", "forms", "Ask your visitors one question, or a few. The answers show here, next to what OpenRev measures.") {
        Card {
            CardContent(state, 200.dp) { forms ->
                if (forms.items.isEmpty()) {
                    EmptyReport("No forms yet", "Owners and admins of this website can make one in the dashboard.", Place.FORMS.icon)
                } else {
                    LinedLinks(forms.items) { form -> LinkRow(Route.Form(form.id, form.name), Modifier.testTag("form-link")) { FormRow(form) } }
                }
            }
        }
    }
}

private val FormSummary.Trigger.title: String
    get() = when (this) {
        FormSummary.Trigger.SALE -> "After a sale"
        FormSummary.Trigger.SECONDS -> "After some seconds"
        FormSummary.Trigger.SCROLL -> "Down the page"
        FormSummary.Trigger.CLICK -> "With a click"
        FormSummary.Trigger.LEAVE -> "When someone leaves"
        FormSummary.Trigger.CODE -> "From your code"
    }

@Composable
private fun FormRow(form: FormSummary) {
    val formats = LocalFormats.current
    val details = listOfNotNull(
        form.opensOn?.title, if (form.questions == 1L) "1 question" else "${form.questions} questions",
        form.responses?.let { if (it == 1L) "1 answer" else "${formats.count(it)} answers" },
    )
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        Text(form.name, color = palette.primary, style = Type.subheadline.medium)
        when (form.status) {
            FormSummary.Status.LIVE -> Badge("Live", palette.money)
            FormSummary.Status.DRAFT -> Badge("Draft", palette.secondary)
            FormSummary.Status.PAUSED -> Badge("Paused", palette.secondary)
            null -> {}
        }
        Text(details.joinToString(" · "), color = palette.secondary, style = Type.footnote)
    }
}

// One form

@Composable
fun FormScreen(id: String, name: String) {
    val site = LocalSite.current
    val seesRevenue = LocalApp.current.seesRevenue(site)
    var showsAnswers by keep("answers") { mutableStateOf(false) }
    var writtenOnly by keep("written") { mutableStateOf(false) }
    var period by keep("period") { mutableStateOf<Period>(Period.AllTime) }
    val state = keep("form") { Reading<FormResults>() }.read(Endpoints.formResults(id, site.scope(period)))
    val report = state.value
    // Written answers can be personal. An older server doesn't say who may read them, and refuses the others.
    val canRead = report?.canReadAnswers ?: seesRevenue
    ReportPage(state, report?.name ?: name, "form") {
        if (canRead) Segments(listOf(false, true), showsAnswers, { if (it) "Single answers" else "Results" }, Modifier.widthIn(max = 420.dp).testTag("form-part")) { showsAnswers = it }
        if (showsAnswers && canRead) {
            Answers(id, report?.questions.orEmpty(), writtenOnly) { writtenOnly = it }
            return@ReportPage
        }
        OwnPeriod(listOf(Period.AllTime, Period.Last12Months, Period.Last90Days, Period.Last30Days), period) { period = it }
        if (report == null) {
            Card { CardContent(state, 420.dp) {} }
            return@ReportPage
        }
        val status = LocalWatched.current.forms.value?.items?.firstOrNull { it.id == id }?.status
        CompositionLocalProvider(LocalCurrency provides state.currency) {
            Column(Modifier.outdated(state.isOutdated), Arrangement.spacedBy(16.dp)) {
                Results(report, period, status) {
                    writtenOnly = true
                    showsAnswers = true
                }
            }
        }
    }
}

@Composable
private fun Results(report: FormResults, period: Period, status: FormSummary.Status?, read: () -> Unit) {
    val formats = LocalFormats.current
    val site = LocalSite.current
    val currency = LocalCurrency.current ?: site.currency
    val showsMoney = LocalApp.current.seesRevenue(site)
    val totals = report.totals
    if (report.isHidden) Footnote("Only buyers get this form, so how many answered is a number of customers. You see shares, without counts.")
    if (totals != null) {
        Card {
            Facts(
                buildList {
                    add(Fact("Shown", formats.count(totals.shown)))
                    add(Fact("People who answered", formats.count(totals.responses)))
                    totals.buyers?.let { buyers ->
                        val share = if (totals.responses > 0) " (${formats.percent(buyers.customers.toDouble() / totals.responses, 0)})" else ""
                        add(Fact("Customers", formats.count(buyers.customers) + share))
                        if (showsMoney) add(Fact("Revenue", formats.money(buyers.revenue, currency)))
                    }
                },
                width = 130.dp,
            )
        }
        if (report.isEarly && totals.responses > 0) {
            Footnote("It's too early to compare: ${if (totals.responses == 1L) "1 person has" else "${totals.responses} people have"} answered. Wait for at least 30.")
        }
        if (totals.responses == 0L) {
            Card {
                EmptyReport(
                    if (period == Period.AllTime) "No answers yet" else "No answers in this time",
                    if (status == FormSummary.Status.LIVE || status == null) "They show here as soon as someone answers." else "Nobody sees this form until it's live.", Place.FORMS.icon,
                )
            }
            return
        }
    }
    Columns { for (question in report.questions) QuestionCard(question, report, read) }
    Footnote(
        "Everyone counts once, with their latest answer." + if (showsMoney && totals?.buyers != null) {
            " Revenue is everything these people ever paid, less refunds, as far as OpenRev could link their payments to a visitor. Someone who picks two options is in both rows, so rows can add up to " +
                "more than the total. “Bought after” are people who bought something after they answered. Renewals don't count."
        } else "",
    )
}

@Composable
private fun QuestionCard(question: FormResults.Question, report: FormResults, read: () -> Unit) {
    val formats = LocalFormats.current
    val canRead = report.canReadAnswers ?: LocalApp.current.seesRevenue(LocalSite.current)
    Card {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(question.title, Modifier.semantics { heading() }, palette.primary, style = Type.headline)
            val facts = listOfNotNull(
                "Not asked any more".takeIf { question.isGone }, question.people?.let { Phrase.people(it, formats) },
                question.average?.let { "${String.format(Locale.US, "%.1f", it).removeSuffix(".0")} on average" },
                question.netPromoterScore?.roundToInt()?.let { "${if (it > 0) "+" else ""}$it recommendation score (NPS)" },
            )
            if (facts.isNotEmpty()) Text(facts.joinToString(" · "), color = palette.secondary, style = Type.footnote)
        }
        for (row in question.rows) AnswerRow(row)
        val written = question.written ?: 0
        if (written > 0) {
            SplitRow(end = { if (canRead) SeeAll(read, Modifier.testTag("read-answers"), "Read it") }) {
                Text(if (written == 1L) "1 person wrote something." else "${formats.count(written)} people wrote something.", color = palette.secondary, style = Type.footnote)
            }
        } else if (question.rows.isEmpty()) {
            EmptyNote("No answers yet.")
        }
        if (question.tracked.isNotEmpty()) {
            Line()
            SaidAndTracked(question)
        }
    }
}

@Composable
private fun AnswerRow(row: FormResults.Row) {
    val formats = LocalFormats.current
    val site = LocalSite.current
    val revenue = row.buyers?.revenue?.takeIf { it != 0.0 && LocalApp.current.seesRevenue(site) }
    val facts = listOfNotNull(
        row.people?.let { Phrase.people(it, formats) }, row.buyers?.let { Phrase.customers(it.customers, formats) },
        row.buyers?.boughtAfter?.takeIf { it > 0 }?.let { "${formats.count(it)} bought after" },
    )
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        SplitRow(spacing = 8.dp, end = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (revenue != null) Text(formats.money(revenue, LocalCurrency.current ?: site.currency), color = palette.money, style = Type.footnote.medium.digits)
                Text(if (row.share > 0 && row.share < 0.01) "<1%" else formats.percent(row.share, 0), color = palette.primary, style = Type.subheadline.semibold.digits)
            }
        }) { Text(if (row.isGone) "${row.label} (removed)" else row.label, color = palette.primary, style = Type.subheadline) }
        Meter(row.share)
        if (facts.isNotEmpty()) FactsLine(facts, Type.footnote.digits)
    }
}

/** What people said, next to where OpenRev saw them come from. */
@Composable
private fun SaidAndTracked(question: FormResults.Question) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Said and tracked", Modifier.semantics { heading() }, palette.primary, style = Type.subheadline.semibold)
        for ((option, sources) in question.tracked.groupBy { it.option }) {
            Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(3.dp)) {
                Text("Said: ${question.rows.firstOrNull { it.id == option }?.label ?: option}", color = palette.primary, style = Type.footnote.medium)
                for (row in sources.take(3)) {
                    val source = when (row.state) {
                        FormResults.Tracked.State.TRACED -> row.source ?: "Direct"
                        FormResults.Tracked.State.BY_HAND -> "Set by hand"
                        FormResults.Tracked.State.NONE -> "No source"
                    }
                    SplitRow(
                        spacing = 8.dp,
                        end = { Text("${Phrase.customers(row.customers, formats)} · ${formats.money(row.revenue, currency)}", color = palette.secondary, style = Type.footnote.digits) },
                    ) { Text("Tracked: $source", color = palette.secondary, style = Type.footnote) }
                }
                if (sources.size > 3) Text(if (sources.size == 4) "1 more source" else "${sources.size - 3} more sources", color = palette.secondary, style = Type.footnote)
            }
        }
        Hint(
            "The same people's sales, by the source OpenRev measured. Often both are true: someone hears a podcast, then searches for your name. The answers don't change your reports.",
        )
    }
}

// Single answers

/** The pages after the first. */
private class OlderAnswers {
    var items by mutableStateOf(emptyList<FormResponse>())
    var next by mutableStateOf<String?>(null)
    var isReading by mutableStateOf(false)
    var problem by mutableStateOf<LoadProblem?>(null)
    private var first: Loaded<FormAnswers>? = null

    /** Begins again after another first page. */
    fun follow(page: Loaded<FormAnswers>?) {
        if (page === first) return
        first = page
        items = emptyList()
        problem = null
        next = page?.value?.next
    }

    suspend fun more(site: Site, form: String, writtenOnly: Boolean) {
        val cursor = next
        if (isReading || cursor == null) return
        val asked = first
        isReading = true
        problem = null
        try {
            val page = site.client.load(Endpoints.formAnswers(form, site.websiteId, writtenOnly, cursor)).value
            // The list may be another by now.
            if (first !== asked) return
            val known = (asked?.value?.items.orEmpty() + items).mapTo(HashSet()) { it.id }
            items = items + page.items.filter { it.id !in known }
            next = page.next
        } catch (found: LoadProblem) {
            if (first === asked) problem = found
        } finally {
            isReading = false
        }
    }
}

@Composable
private fun Answers(form: String, questions: List<FormResults.Question>, writtenOnly: Boolean, choose: (Boolean) -> Unit) {
    val site = LocalSite.current
    val scope = rememberCoroutineScope()
    val state = keep("first answers") { Reading<FormAnswers>() }.read(Endpoints.formAnswers(form, site.websiteId, writtenOnly))
    val older = keep("older answers") { OlderAnswers() }
    LaunchedEffect(state.loaded) { older.follow(state.loaded) }
    Segments(listOf(false, true), writtenOnly, { if (it) "With text" else "All" }, Modifier.widthIn(max = 320.dp), choose)
    Card(Modifier.testTag("form-answers")) {
        CardContent(state, 420.dp) { page ->
            if (page.items.isEmpty()) {
                EmptyNote(if (writtenOnly) "Nobody wrote anything yet." else "No answers yet.")
                return@CardContent
            }
            Lined(page.items + older.items) { ResponseView(it, questions) }
            val more = { scope.launch { older.more(site, form, writtenOnly) }.let {} }
            val problem = older.problem
            if (problem != null) ListProblem(problem, more)
            else if (older.next != null) CapsuleButton("Show more", more, Modifier.fillMaxWidth().testTag("more-answers"), ButtonLook.TINTED, isWorking = older.isReading)
        }
    }
}

@Composable
private fun ResponseView(response: FormResponse, questions: List<FormResults.Question>) {
    val formats = LocalFormats.current
    val go = LocalGo.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (answer in response.answers) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                questions.firstOrNull { it.id == answer.question }?.let { Text(it.title, color = palette.secondary, style = Type.footnote) }
                val picked = listOfNotNull(answer.score?.let { String.format(Locale.US, "%.1f", it).removeSuffix(".0") }) + answer.picked
                if (picked.isNotEmpty()) Text(picked.joinToString(", "), color = palette.primary, style = Type.subheadline.medium)
                answer.text?.let { SelectionContainer { Text(it, color = palette.primary, style = Type.subheadline) } }
            }
        }
        Text(
            listOfNotNull(
                formats.dateAndTime(response.date, LocalSite.current.zone), response.path, response.source?.let { "from ${SourceName.of(it, response.channel)}" },
                "not finished".takeIf { !response.isComplete },
            ).joinToString(" · "),
            color = palette.secondary, style = Type.footnote,
        )
        response.visitorId?.let { id -> SeeAll({ go(Route.Visitor(id, VisitorName.of(id, null, null))) }, text = "See the visitor") }
    }
}
