package com.crowdlinker.openrev.model

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.DeviceKind
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Funnel
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.HeatmapPages
import com.crowdlinker.openrev.kit.Note
import com.crowdlinker.openrev.kit.PairingLink
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.SectionPath
import com.crowdlinker.openrev.kit.ServerSection

enum class AppSection(val title: String, @param:DrawableRes val icon: Int) {
    TODAY("Today", R.drawable.ic_today_on),
    REPORTS("Reports", R.drawable.ic_reports_on),
    REVENUE("Revenue", R.drawable.ic_money_on),
    VISITORS("Visitors", R.drawable.ic_visitors_on),

    /** What has no tab of its own. Where there's a sidebar it lists these screens itself. */
    MORE("More", R.drawable.ic_more_on),
}

/** Where a tap leads. */
sealed interface Route {
    /** The same reports, for visits with these filters. */
    data class Segment(val filters: List<Filter>) : Route
    data class Breakdown(val dimension: ReportDimension, val filters: List<Filter>) : Route
    data class FunnelSteps(val funnel: Funnel, val filters: List<Filter>) : Route
    data class Payments(val filters: List<Filter>) : Route
    data class Visitor(val id: String, val name: String) : Route

    /** A screen behind "More". */
    data class At(val place: Place) : Route

    /** Everything that needs somebody. */
    data object NeedsAttention : Route
    data class Test(val key: String, val name: String) : Route
    data class Form(val id: String, val name: String) : Route
    data object Profit : Route
    data object Retention : Route
    data object FailedPayments : Route
    data object Traced : Route
    data object AiPages : Route
    /** A page that the server brings along. */
    data class Section(val to: SectionPath, val title: String) : Route
    data class Watch(val recording: String) : Route

    /** Recorded visits that saw this page. */
    data class Visits(val page: HeatmapPages.Address, val device: DeviceKind) : Route
    data class Heat(val page: HeatmapPages.Address) : Route
    data class BeforeAndAfter(val note: Note) : Route
}

/** What a screen holds on to while another one covers it, or the device is turned. */
class Keep {
    private val items = HashMap<String, Any>()

    @Suppress("UNCHECKED_CAST")
    fun <T : Any> get(key: String, make: () -> T): T = items.getOrPut(key, make) as T
}

val LocalKeep = staticCompositionLocalOf { Keep() }

/** Like `remember`, for as long as the screen is in its section's stack. */
@Composable
fun <T : Any> keep(key: String, make: () -> T): T {
    val keep = LocalKeep.current
    return remember(keep, key) { keep.get(key, make) }
}

/** A screen in a section's stack. The first one has no route. */
class Entry(val route: Route?) {
    val keep = Keep()
}

/** The period and filters of a stack of screens. */
class ReportSettings(period: Period) {
    var period by mutableStateOf(period)
        private set
    var filters by mutableStateOf(emptyList<Filter>())

    /** Null for what suits the period. */
    var granularity by mutableStateOf<Granularity?>(null)
        private set

    /** What the server chose, or fell back to, for the charts on screen. */
    var shown by mutableStateOf<Granularity?>(null)

    fun choose(period: Period) {
        this.period = period
        choose(null as Granularity?)
    }

    fun choose(granularity: Granularity?) {
        this.granularity = granularity
        shown = null
    }

    /** The steps to choose from, and the one the charts have. */
    fun steps(): Pair<List<Granularity>, Granularity> {
        val offered = period.granularities
        val shown = shown ?: granularity ?: offered.first()
        return (if (shown in offered) offered else offered + shown) to shown
    }

    /** The filters that apply everywhere, and those that led to a screen. None twice: the server counts them. */
    fun filters(route: List<Filter>): List<Filter> = filters + route.filter { it !in filters }
}

sealed interface Sheet {
    data object Websites : Sheet
    data object Settings : Sheet
    data object Connect : Sheet
    data object Scan : Sheet
    data class Pair(val link: PairingLink) : Sheet
}

/** What the window shows. It outlives turning the device, and the section and website outlive the process. */
class WindowModel(private val saved: SavedStateHandle) : ViewModel() {
    private var currentSite by mutableStateOf(saved.get<String>("site"))
    private var currentSection by mutableStateOf(AppSection.entries.firstOrNull { it.name == saved.get<String>("section") } ?: AppSection.TODAY)

    val siteId: String? get() = currentSite
    var section: AppSection
        get() = currentSection
        set(value) {
            currentSection = value
            saved["section"] = value.name
        }

    private val stacks = AppSection.entries.associateWith { mutableStateListOf(Entry(null)) }

    /** What the Today screen leads to starts with today. The other sections share their period. */
    val today = ReportSettings(Period.Today)
    val reports = ReportSettings(Period.Last30Days)
    var sheet by mutableStateOf<Sheet?>(null)

    var watch by mutableStateOf(Watch())
        private set

    /** Counts how often someone asked for fresh figures. */
    var refreshes by mutableIntStateOf(0)
        private set
    var isSearching by mutableStateOf(false)

    fun stack(section: AppSection): SnapshotStateList<Entry> = stacks.getValue(section)
    fun settings(section: AppSection): ReportSettings = if (section == AppSection.TODAY) today else reports

    fun go(route: Route) {
        stack(section).add(Entry(route))
    }

    fun back(): Boolean {
        val stack = stack(section)
        if (stack.size < 2) return false
        stack.removeAt(stack.lastIndex)
        return true
    }

    /** Choosing the section that's open leads back to its first screen. */
    fun choose(section: AppSection) {
        if (section == this.section) while (back()) { /* One screen less. */ }
        this.section = section
    }

    /** What the sidebar leads to. Like the other sections, the one that's open goes back to its first screen. */
    fun choose(place: Place) = chooseFirst(Route.At(place))
    fun choose(section: ServerSection) = chooseFirst(section.route)

    /** What's first after More's own list. */
    val first: Route? get() = stack(AppSection.MORE).getOrNull(1)?.route

    private fun chooseFirst(route: Route) {
        val stack = stack(AppSection.MORE)
        if (route == first) {
            while (stack.size > 2) stack.removeAt(stack.lastIndex)
        } else {
            stack.clear()
            stack.addAll(listOf(Entry(null), Entry(route)))
        }
        section = AppSection.MORE
    }

    /** The screen behind "More" that's open there. */
    val place: Place? get() = (stack(AppSection.MORE).getOrNull(1)?.route as? Route.At)?.place

    fun open(site: Site?) {
        if (currentSite == site?.id) return
        currentSite = site?.id
        saved["site"] = site?.id
        // Filters and screens belong to the website they were made for.
        for (stack in stacks.values) {
            stack.clear()
            stack.add(Entry(null))
        }
        watch = Watch()
        today.filters = emptyList()
        reports.filters = emptyList()
    }

    fun refresh() {
        refreshes += 1
    }
}
