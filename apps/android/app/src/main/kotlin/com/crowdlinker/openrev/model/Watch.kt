package com.crowdlinker.openrev.model

import android.graphics.drawable.Icon
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.key
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.FormSummary
import com.crowdlinker.openrev.kit.HealthReport
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.RecordingState
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.SectionTone
import com.crowdlinker.openrev.kit.ServerSection
import com.crowdlinker.openrev.kit.Uptime
import com.crowdlinker.openrev.kit.WebsiteTest
import com.crowdlinker.openrev.kit.WebsiteTests

/** The headings of what's behind "More". */
enum class PlaceGroup(val title: String) { WEBSITE("Your website"), VISITORS("What visitors do"), FOUND("How they find you") }

/** A screen behind "More". Where there's a sidebar, it's listed there instead. */
enum class Place(val title: String, @param:DrawableRes val icon: Int, val group: PlaceGroup) {
    HEALTH("Health", R.drawable.ic_health, PlaceGroup.WEBSITE),
    SPEED("Speed", R.drawable.ic_speed, PlaceGroup.WEBSITE),
    RECORDINGS("Recordings", R.drawable.ic_play, PlaceGroup.VISITORS),
    HEATMAPS("Heatmaps", R.drawable.ic_fire, PlaceGroup.VISITORS),
    TESTS("Tests", R.drawable.ic_tests, PlaceGroup.VISITORS),
    FUNNELS("Funnels", R.drawable.ic_filter, PlaceGroup.VISITORS),
    FORMS("Forms", R.drawable.ic_forms, PlaceGroup.VISITORS),
    SEARCHES("Searches", R.drawable.ic_search, PlaceGroup.FOUND),
    SOCIAL("Social", R.drawable.ic_social, PlaceGroup.FOUND),
    CRAWLERS("Crawlers", R.drawable.ic_sparkles, PlaceGroup.FOUND),
}

/** What the app keeps an eye on while a website is open: what needs somebody, and which screens its server has. */
class Watch {
    val health = Reading<HealthReport>()
    val tests = Reading<WebsiteTests>()
    val forms = Reading<Rows<FormSummary>>()
    val recordings = Reading<RecordingState>()

    /** What the server brings along. Most bring nothing. */
    val sections = Reading<Rows<ServerSection>>()
}

/** The server is too old to know this report. */
val Reading.State<*>.isUnknown: Boolean get() = loaded == null && (problem == LoadProblem.Missing || problem is LoadProblem.NotFound)

/** Something that needs somebody. */
data class Attention(val id: String, @param:DrawableRes val icon: Int, val isProblem: Boolean, val title: String, val text: String, val route: Route)

val ServerSection.route: Route get() = Route.Section(to, title)

@get:DrawableRes
val ServerSection.symbol: Int
    get() = when (icon) {
        ServerSection.Icon.STAR -> R.drawable.ic_star
        ServerSection.Icon.CHAT -> R.drawable.ic_comment
        ServerSection.Icon.CHECK -> R.drawable.ic_check_circle
        ServerSection.Icon.CHART -> R.drawable.ic_trend
        ServerSection.Icon.SEARCH -> R.drawable.ic_search
        ServerSection.Icon.PERSON -> R.drawable.ic_person
        ServerSection.Icon.GLOBE -> R.drawable.ic_globe
        ServerSection.Icon.BELL -> R.drawable.ic_bell
        ServerSection.Icon.LIST -> R.drawable.ic_list
        ServerSection.Icon.BULB -> R.drawable.ic_bulb
        null -> R.drawable.ic_stack
    }

/** What the sections have in common that a server brings along. */
const val SECTIONS_TITLE = "From your OpenRev"

/** What `Watch` knows right now. */
data class Watched(
    val health: Reading.State<HealthReport> = Reading.State(), val tests: Reading.State<WebsiteTests> = Reading.State(), val forms: Reading.State<Rows<FormSummary>> = Reading.State(),
    val recordings: Reading.State<RecordingState> = Reading.State(), val brought: Reading.State<Rows<ServerSection>> = Reading.State(),
) {
    /** Screens that this server is too old for. Speed came with Health. */
    val missing: Set<Place> = buildSet {
        if (health.isUnknown) addAll(listOf(Place.HEALTH, Place.SPEED))
        if (tests.isUnknown) add(Place.TESTS)
        if (forms.isUnknown) add(Place.FORMS)
        if (recordings.isUnknown) addAll(listOf(Place.RECORDINGS, Place.HEATMAPS))
    }

    val sections: List<ServerSection> get() = brought.value?.items.orEmpty()

    fun places(group: PlaceGroup): List<Place> = Place.entries.filter { it.group == group && it !in missing }

    /** How many things need somebody there. */
    fun badge(place: Place): Int = if (place == Place.HEALTH) health.value?.urgent?.size ?: 0 else 0

    /** How it stands there, in a few words. */
    fun status(place: Place): String? = when (place) {
        Place.HEALTH -> health.value?.let { report ->
            when {
                report.uptime?.state == Uptime.State.DOWN -> "Your website is down"
                report.problems.size == 1 -> "1 problem"
                report.problems.isNotEmpty() -> "${report.problems.size} problems"
                report.checkedAt != null && report.hasEnoughVisits -> "No problems found"
                else -> null
            }
        }
        Place.TESTS -> tests.value?.let { all ->
            val running = all.tests.count { it.status == WebsiteTest.Status.LIVE }
            val on = all.flags.count { it.status == WebsiteTest.Status.LIVE }
            listOfNotNull(
                if (running == 0) null else if (running == 1) "1 test running" else "$running tests running", if (on == 0) null else if (on == 1) "1 flag on" else "$on flags on",
            ).joinToString(", ").ifEmpty { null }
        }
        Place.FORMS -> forms.value?.items?.count { it.status == FormSummary.Status.LIVE }?.takeIf { it > 0 }?.let { "$it live" }
        else -> null
    }

    /** The worst first. Tests that were decided count until someone has opened them. */
    fun attention(isOpened: (WebsiteTest) -> Boolean): List<Attention> =
        health.value?.urgent.orEmpty().map {
            Attention(it.id, if (it.isOutage) R.drawable.ic_bolt else R.drawable.ic_warning, true, it.title, it.text, Route.At(Place.HEALTH))
        } + sections.mapNotNull { section ->
            val card = section.today?.takeIf { it.tone == SectionTone.NEEDS || it.tone == SectionTone.BAD } ?: return@mapNotNull null
            val route = card.to?.let { Route.Section(it, card.title) } ?: section.route
            Attention("section-${section.id}", section.symbol, card.tone == SectionTone.BAD, card.title, card.text ?: card.label ?: section.title, route)
        } + tests.value?.items.orEmpty().filter { it.isNews() && !isOpened(it) }.map {
            Attention(it.id, R.drawable.ic_tests, false, it.name, it.outcome ?: "This test is over.", Route.Test(it.key, it.name))
        }
}
