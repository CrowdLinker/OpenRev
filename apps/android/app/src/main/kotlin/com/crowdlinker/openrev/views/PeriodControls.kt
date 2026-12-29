package com.crowdlinker.openrev.views

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.model.ReportSettings
import com.crowdlinker.openrev.model.display
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.singular
import com.crowdlinker.openrev.model.title
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.TextStyle

private enum class PeriodSheets { PERIOD, FILTERS }

/** The period and filters: at the bottom of a phone, where a thumb is, and in the toolbar where there's room. */
@Composable
fun PeriodControls(controls: Controls) {
    val settings = LocalSettings.current
    val isWide = LocalIsWide.current
    var sheet by remember { mutableStateOf<PeriodSheets?>(null) }
    Row(horizontalArrangement = Arrangement.spacedBy(if (isWide) 8.dp else 10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (isWide && controls.hasFilters) FilterButton(settings) { sheet = PeriodSheets.FILTERS }
        PeriodMenu(settings, controls.hasChart) { sheet = PeriodSheets.PERIOD }
        if (!isWide && controls.hasFilters) FilterButton(settings) { sheet = PeriodSheets.FILTERS }
    }
    when (sheet) {
        PeriodSheets.PERIOD -> PeriodSheet(settings) { sheet = null }
        PeriodSheets.FILTERS -> FiltersSheet(settings, controls.route) { sheet = null }
        null -> {}
    }
}

@Composable
private fun Control(label: String, tag: String, onClick: () -> Unit, content: @Composable RowScope.() -> Unit) {
    val isWide = LocalIsWide.current
    val look = if (isWide) {
        Modifier.clip(CircleShape).background(palette.card)
    } else {
        Modifier.shadow(6.dp, CircleShape, ambientColor = Color.Black.copy(alpha = 0.3f), spotColor = Color.Black.copy(alpha = 0.3f)).clip(CircleShape).background(palette.floating)
            .border(0.5.dp, palette.separator, CircleShape)
    }
    Row(
        look.clickable(role = Role.Button, onClick = onClick).semantics(mergeDescendants = true) { contentDescription = label }.testTag(tag).heightIn(min = 48.dp)
            .padding(horizontal = 16.dp),
        Arrangement.spacedBy(8.dp), Alignment.CenterVertically, content,
    )
}

@Composable
private fun PeriodMenu(settings: ReportSettings, hasChart: Boolean, custom: () -> Unit) {
    val formats = LocalFormats.current
    val title = settings.period.title(formats)
    var isOpen by remember { mutableStateOf(false) }
    Box {
        Control("Period: $title", "period", { isOpen = true }) {
            Symbol(R.drawable.ic_calendar, size = 18.dp)
            Text(title, color = palette.primary, style = Type.subheadline.medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Symbol(R.drawable.ic_updown, size = 16.dp, tint = palette.secondary)
        }
        DropdownMenu(isOpen, { isOpen = false }) {
            for (period in Period.presets + listOfNotNull(settings.period as? Period.Custom)) {
                ChoiceItem(period.title(formats), period == settings.period) {
                    settings.choose(period)
                    isOpen = false
                }
            }
            Line(Modifier.padding(vertical = 4.dp))
            DropdownMenuItem(
                { Text("Choose days…") },
                {
                    isOpen = false
                    custom()
                },
                leadingIcon = { Symbol(R.drawable.ic_calendar) },
            )
            val (offered, shown) = settings.steps()
            if (hasChart && offered.size > 1) {
                Line(Modifier.padding(vertical = 4.dp))
                for (step in offered) {
                    ChoiceItem(step.title, step == shown) {
                        settings.choose(step)
                        isOpen = false
                    }
                }
            }
        }
    }
}

/** One of several choices in a menu, with a mark at the chosen one. */
@Composable
fun ChoiceItem(text: String, isChosen: Boolean, @DrawableRes icon: Int? = null, onClick: () -> Unit) {
    DropdownMenuItem(
        { Text(text) }, onClick, Modifier.semantics { selected = isChosen },
        leadingIcon = { if (isChosen) Symbol(R.drawable.ic_check, tint = palette.brand) },
        trailingIcon = icon?.let { { Symbol(it, tint = palette.secondary) } },
    )
}

@Composable
private fun FilterButton(settings: ReportSettings, onClick: () -> Unit) {
    val count = settings.filters.size
    val color = if (count > 0) palette.brand else palette.primary
    Control(if (count > 0) "Filters: $count" else "Filters", "filter", onClick) {
        Symbol(R.drawable.ic_filter, size = 20.dp, tint = color)
        if (count > 0) Text("$count", color = color, style = Type.subheadline.medium)
    }
}

/** Any days, chosen on a calendar. */
@Composable
private fun PeriodSheet(settings: ReportSettings, onClose: () -> Unit) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    val today = remember { Instant.now().day(zone) }
    val known = settings.period as? Period.Custom
    var from by remember { mutableStateOf(known?.from ?: today.minusDays(6)) }
    var to by remember { mutableStateOf(known?.to ?: today) }
    AppSheet(onClose, isTall = false) { close ->
        SheetBar("Choose days", { BarButton("Cancel", close) }, {
            BarButton("Show", {
                settings.choose(Period.Custom(minOf(from, to), maxOf(from, to)))
                close()
            }, isMain = true)
        })
        Form {
            FormSection(footer = "Days are those of the website: ${zone.getDisplayName(TextStyle.FULL, formats.locale)}.") {
                DayRow("From", from, today) { from = it }
                Line(start = 16.dp)
                DayRow("To", to, today) { to = it }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DayRow(title: String, day: LocalDate, last: LocalDate, choose: (LocalDate) -> Unit) {
    var isOpen by remember { mutableStateOf(false) }
    FormRow(onClick = { isOpen = true }) {
        SplitRow(end = {
            Text(
                LocalFormats.current.date(day), Modifier.clip(CircleShape).background(palette.fill).padding(horizontal = 12.dp, vertical = 6.dp), palette.primary, style = Type.body,
            )
        }) { Text(title, color = palette.primary, style = Type.body) }
    }
    if (!isOpen) return
    // The picker counts days in UTC.
    fun time(day: LocalDate) = day.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
    val state = rememberDatePickerState(
        time(day), yearRange = 2000..last.year,
        selectableDates = object : SelectableDates {
            override fun isSelectableDate(utcTimeMillis: Long) = utcTimeMillis <= time(last)
            override fun isSelectableYear(year: Int) = year <= last.year
        },
    )
    DatePickerDialog(
        { isOpen = false },
        {
            BarButton("OK", {
                state.selectedDateMillis?.let { choose(Instant.ofEpochMilli(it).atOffset(ZoneOffset.UTC).toLocalDate()) }
                isOpen = false
            }, isMain = true)
        },
        dismissButton = { BarButton("Cancel", { isOpen = false }) },
    ) { DatePicker(state) }
}

private val offered = listOf(
    ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.CAMPAIGN, ReportDimension.PAGE, ReportDimension.ENTRY_PAGE, ReportDimension.COUNTRY, ReportDimension.CITY,
    ReportDimension.DEVICE, ReportDimension.BROWSER, ReportDimension.OS, ReportDimension.GOAL,
)

/** Filters for all reports. */
@Composable
private fun FiltersSheet(settings: ReportSettings, route: List<Filter>, onClose: () -> Unit) {
    val formats = LocalFormats.current
    var dimension by remember { mutableStateOf<ReportDimension?>(null) }
    AppSheet(onClose) { close ->
        val chosen = dimension
        if (chosen != null) {
            BackHandler { dimension = null }
            FilterValues(settings, chosen, { dimension = null }, close)
            return@AppSheet
        }
        SheetBar(
            "Filters", if (settings.filters.isEmpty()) null else ({ BarButton("Clear", { settings.filters = emptyList() }) }),
            { BarButton("Done", close, isMain = true) },
        )
        Form {
            if (settings.filters.isNotEmpty()) {
                FormSection("On") {
                    settings.filters.forEachIndexed { index, filter ->
                        if (index > 0) Line(start = 52.dp)
                        FormRow {
                            SplitRow(spacing = 10.dp, end = {
                                BarIcon(R.drawable.ic_clear, "Remove", { settings.filters -= filter }, tint = palette.secondary)
                            }) {
                                Symbol(filter.dimension.icon, size = 22.dp, tint = palette.brand)
                                Column {
                                    Text("${filter.dimension.singular} ${filter.match.title}", color = palette.secondary, style = Type.footnote)
                                    Text(filter.values.joinToString(", ") { filter.dimension.display(it, formats) }, color = palette.primary, style = Type.body, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                }
            }
            if (settings.filters(route).size < Scope.MAXIMUM_FILTERS) {
                FormSection("Show only…") {
                    offered.forEachIndexed { index, item ->
                        if (index > 0) Line(start = 52.dp)
                        FormRow(Modifier.testTag("filter-${item.code}"), { dimension = item }) {
                            SplitRow(end = { Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary) }, spacing = 14.dp) {
                                Symbol(item.icon, size = 22.dp, tint = palette.brand)
                                Text(item.singular, color = palette.primary, style = Type.body)
                            }
                        }
                    }
                }
            }
        }
    }
}

/** The values a filter can have: those of the period. */
@Composable
private fun FilterValues(settings: ReportSettings, dimension: ReportDimension, back: () -> Unit, done: () -> Unit) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val reading = remember { Reading<Rows<BreakdownRow>>() }
    val state = reading.read(Endpoints.breakdown(dimension, site.scope(settings.period, settings.filters), limit = 300))
    var chosen by remember { mutableStateOf(emptySet<String>()) }
    var match by remember { mutableStateOf(Filter.Match.IS) }
    var text by remember { mutableStateOf("") }
    var search by remember { mutableStateOf("") }

    // Looks for a piece of the value instead of choosing whole ones.
    val isPartial = match == Filter.Match.CONTAINS || match == Filter.Match.DOES_NOT_CONTAIN
    val part = text.trim()
    // Countries and devices come as codes, which nobody types.
    val matches = if (dimension == ReportDimension.COUNTRY || dimension == ReportDimension.DEVICE) listOf(Filter.Match.IS, Filter.Match.IS_NOT) else Filter.Match.entries
    val rows = state.value?.items.orEmpty().filter { row ->
        when {
            row.isUnattributed -> false
            isPartial -> part.isNotEmpty() && row.value.contains(part, ignoreCase = true)
            else -> matches(dimension.display(row.value, formats), search)
        }
    }

    SheetBar(dimension.title, { BarIcon(R.drawable.ic_back, "Back", back) }, {
        BarButton("Use", {
            settings.filters += Filter(dimension, match, if (isPartial) listOf(part) else chosen.sorted())
            done()
        }, Modifier.testTag("use"), isMain = true, isEnabled = if (isPartial) part.isNotEmpty() else chosen.isNotEmpty())
    })
    LazyColumn(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        item {
            FormSection {
                MatchRow(dimension, matches, match) { match = it }
                if (isPartial) {
                    Line(start = 16.dp)
                    val example = if (dimension == ReportDimension.PAGE || dimension == ReportDimension.ENTRY_PAGE) "/blog" else "news"
                    FormRow { PlainField(text, { text = it }, "Part of it, like $example", Modifier.testTag("part")) }
                }
            }
        }
        item {
            Box(Modifier.padding(vertical = 14.dp)) {
                if (!isPartial) SearchField(search, { search = it }, "Search") else if (rows.isNotEmpty()) GroupTitle(if (match == Filter.Match.CONTAINS) "Shows only" else "Leaves out", Modifier.padding(start = 16.dp))
            }
        }
        itemsIndexed(rows, { _, row -> row.id }) { index, row ->
            val isChosen = row.value in chosen
            val isFull = !isPartial && chosen.size >= Scope.MAXIMUM_VALUES && !isChosen
            val toggle = if (isPartial || isFull) Modifier else Modifier.clickable(role = Role.Checkbox) { chosen = if (isChosen) chosen - row.value else chosen + row.value }
            GroupRow(index == 0, index == rows.lastIndex, toggle.testTag("value").semantics { if (!isPartial) selected = isChosen }.alpha(if (isFull) 0.4f else 1f), inset = 16.dp) {
                SplitRow(spacing = 10.dp, end = {
                    Text(formats.count(row.visitors), color = palette.secondary, style = Type.body.digits)
                    if (!isPartial) Symbol(if (isChosen) R.drawable.ic_checked else R.drawable.ic_unchecked, size = 24.dp, tint = if (isChosen) palette.brand else palette.tertiary)
                }) {
                    if (dimension.hasIcons && !isPartial) RowIcon(dimension, row)
                    Text(dimension.display(row.value, formats), color = palette.primary, style = Type.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        item {
            val problem = state.problem
            Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 48.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                if (!isPartial && chosen.size >= Scope.MAXIMUM_VALUES) Text("A filter can have ${Scope.MAXIMUM_VALUES} values.", color = palette.secondary, style = Type.footnote)
                if (rows.isEmpty() && !isPartial) {
                    if (problem != null) ProblemView(problem) else if (state.isFirstLoad) Spinner(Modifier.padding(32.dp)) else Unavailable(R.drawable.ic_search, "No Results", text = "Check the spelling or try a new search.")
                }
            }
        }
    }
}

@Composable
private fun MatchRow(dimension: ReportDimension, matches: List<Filter.Match>, match: Filter.Match, choose: (Filter.Match) -> Unit) {
    var isOpen by remember { mutableStateOf(false) }
    FormRow(Modifier.testTag("match"), { isOpen = true }) {
        SplitRow(spacing = 4.dp, end = {
            Box {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(match.title, color = palette.secondary, style = Type.body)
                    Symbol(R.drawable.ic_updown, size = 16.dp, tint = palette.secondary)
                }
                DropdownMenu(isOpen, { isOpen = false }) {
                    for (item in matches) {
                        ChoiceItem(item.title, item == match) {
                            choose(item)
                            isOpen = false
                        }
                    }
                }
            }
        }) { Text(dimension.singular, color = palette.primary, style = Type.body) }
    }
}

/** Finds text the way people type it: without minding capitals or accents. */
fun matches(text: String, search: String): Boolean = search.isBlank() || plain(text).contains(plain(search.trim()))

private val marks = Regex("\\p{Mn}+")
private fun plain(text: String) = java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFD).replace(marks, "").lowercase()
