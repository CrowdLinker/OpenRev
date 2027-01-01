package com.crowdlinker.openrev.screens

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.DeviceKind
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Heatmap
import com.crowdlinker.openrev.kit.HeatmapPages
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.PagedList
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.Recording
import com.crowdlinker.openrev.kit.RecordingDetail
import com.crowdlinker.openrev.kit.RecordingState
import com.crowdlinker.openrev.kit.RemoteFile
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.Visitor
import com.crowdlinker.openrev.kit.VisitorName
import com.crowdlinker.openrev.model.DIRECT
import com.crowdlinker.openrev.model.DeviceName
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.Watch
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.sourceName
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.views.Badge
import com.crowdlinker.openrev.views.ButtonLook
import com.crowdlinker.openrev.views.CapsuleButton
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.ChoiceItem
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.FullPage
import com.crowdlinker.openrev.views.GroupRow
import com.crowdlinker.openrev.views.LinedLinks
import com.crowdlinker.openrev.views.LinkRow
import com.crowdlinker.openrev.views.ListPage
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWatched
import com.crowdlinker.openrev.views.Menu
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.Player
import com.crowdlinker.openrev.views.Playing
import com.crowdlinker.openrev.views.ProblemView
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.Unavailable
import com.crowdlinker.openrev.views.channel
import com.crowdlinker.openrev.views.chosen
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import kotlin.math.max

private val Recording.Show.title: String
    get() = when (this) {
        Recording.Show.ALL -> "All recordings"
        Recording.Show.PAID -> "Paid"
        Recording.Show.LEFT -> "Reached checkout and left"
        Recording.Show.CHECKOUT -> "Reached checkout"
        Recording.Show.GOAL -> "Reached a goal"
        Recording.Show.TROUBLE -> "Had trouble"
    }

/** `phones`, in a sentence. */
private val DeviceKind.plural: String
    get() = when (this) {
        DeviceKind.DESKTOP -> "computers"
        DeviceKind.MOBILE -> "phones"
        DeviceKind.TABLET -> "tablets"
    }

private const val TURN_ON = "An owner or admin can turn them on in OpenRev under Settings → Session replay."

/** What this phone can't show until somebody allows it: the server says who and how. */
@Composable
private fun WatchProblem(problem: LoadProblem, modifier: Modifier = Modifier) {
    if (problem is LoadProblem.NotAllowed) {
        Unavailable(R.drawable.ic_lock, "This device can't watch yet", modifier.testTag("problem"), problem.text)
    } else {
        ProblemView(problem, modifier)
    }
}

/**
 * Recorded visits. They start with visits from phones, which fit this screen.
 *
 * @param page only visits that saw it.
 */
@Composable
fun RecordingsScreen(page: HeatmapPages.Address? = null, from: DeviceKind? = DeviceKind.MOBILE) {
    val site = LocalSite.current
    val settings = LocalSettings.current
    val sees = LocalApp.current.seesRevenue(site)
    var show by keep("show") { mutableStateOf(Recording.Show.ALL) }
    var device by keep("device") { mutableStateOf(from) }
    val scope = site.scope(settings.period)
    val pageOf = { offset: Int -> Endpoints.recordings(scope, show, device, page, PagedList.PAGE_SIZE, offset) }
    val list = keep("recordings") { PagedList<Recording> { it.id } }
    val state = list.read(listOf(scope, show, device), page = pageOf)
    val all = keep("on") { Reading<RecordingState>() }.read(Endpoints.recordingState(site.websiteId)).value
    val isOn = all?.isOn
    val hasAny = all?.hasAny == true
    val kind = device

    ListPage(
        "Recordings", "recordings", Controls(hasFilters = false),
        header = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Footnote(if (page != null) "Visits that saw ${page.path}" else "What people did on your website, as if you looked over their shoulder. What they typed is hidden.")
                if (isOn == false && hasAny) Footnote("Recordings are off now, so there are no new ones. $TURN_ON")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Choice(listOf(null, DeviceKind.MOBILE, DeviceKind.DESKTOP, DeviceKind.TABLET), device, { it?.plural?.replaceFirstChar(Char::uppercase) ?: "All devices" }, R.drawable.ic_phone, "device") { device = it }
                    Choice(Recording.Show.entries.filter { sees || !it.isAboutMoney }, show, { it.title }, R.drawable.ic_filter, "show") { show = it }
                }
            }
        },
        overlay = {
            val problem = state.problem
            when {
                state.items.isNotEmpty() -> {}
                problem != null -> WatchProblem(problem)
                !state.hasLoaded || state.isLoading -> Spinner()
                isOn == false && !hasAny -> Unavailable(R.drawable.ic_play, "Recordings are off", text = TURN_ON)
                show != Recording.Show.ALL -> Unavailable(R.drawable.ic_play, "No such recordings", text = "Look at another device or period, or at all recordings.") {
                    CapsuleButton("Show all", { show = Recording.Show.ALL }, Modifier.testTag("all-recordings"), ButtonLook.TINTED)
                }
                kind != null -> Unavailable(R.drawable.ic_play, "No recordings from ${kind.plural}", text = "Look at another device or period.") {
                    CapsuleButton("Show all devices", { device = null }, Modifier.testTag("all-devices"), ButtonLook.TINTED)
                }
                else -> Unavailable(R.drawable.ic_play, "No recordings", text = "Look at another period. A new recording shows up a few seconds after the visit starts.")
            }
        },
    ) {
        itemsIndexed(state.items, { _, item -> item.id }) { index, item ->
            val go = LocalGo.current
            CompositionLocalProvider(LocalCurrency provides state.currency) {
                GroupRow(index == 0, index == state.items.lastIndex, Modifier.outdated(state.isOutdated).testTag("recording"), { go(Route.Watch(item.id)) }, inset = 52.dp) { RecordingRow(item) }
            }
        }
        item("end") { ListEnd(list, state, pageOf) }
    }
}

@Composable
private fun <T> Choice(options: List<T>, chosen: T, title: (T) -> String, @DrawableRes icon: Int, tag: String, choose: (T) -> Unit) {
    var isOpen by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.clip(CircleShape).background(palette.card).clickable(role = Role.DropdownList) { isOpen = true }.testTag(tag).heightIn(min = 40.dp).padding(horizontal = 14.dp),
            Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
        ) {
            Symbol(icon, size = 18.dp, tint = palette.brand)
            Text(title(chosen), color = palette.brand, style = Type.subheadline.medium)
        }
        Menu(isOpen, { isOpen = false }) { for (option in options) ChoiceItem(title(option), option == chosen) { choose(option); isOpen = false } }
    }
}

@Composable
private fun RecordingRow(item: Recording) {
    val formats = LocalFormats.current
    val origin = item.origin
    Row(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Symbol(R.drawable.ic_play, size = 26.dp, tint = palette.brand)
        Column(Modifier.weight(1f), Arrangement.spacedBy(3.dp)) {
            Text(item.visitorName, color = palette.primary, style = Type.subheadline.medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Marks(item)
            val place = formats.place(origin.city, origin.country)?.let { "${Formats.flag(origin.country)} $it" }
            Text(listOfNotNull(origin.sourceName ?: origin.channel ?: DIRECT, place).joinToString(" · "), color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(listOfNotNull(formats.dateAndTime(item.startedAt, LocalSite.current.zone), item.entryPage).joinToString(" · "), color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Column(horizontalAlignment = Alignment.End) {
            Text(formats.duration(item.length), color = palette.primary, style = Type.subheadline.medium.digits)
            Text(if (item.pages == 1L) "1 page" else "${formats.count(item.pages)} pages", color = palette.secondary, style = Type.footnote)
        }
    }
}

private val Recording.visitorName: String get() = visitorId?.let { VisitorName.of(it, null, null) } ?: "Visitor"

/** What was special about a visit. */
@Composable
private fun Marks(item: Recording) {
    val formats = LocalFormats.current
    val currency = LocalCurrency.current ?: LocalSite.current.currency
    val marks = buildList {
        if (item.paid == true) add(item.revenue?.takeIf { it > 0 }?.let { "Paid " + formats.money(it, currency, Formats.MoneyStyle.REGULAR) }.let { it ?: "Paid" } to palette.money)
        if (item.reachedCheckout && item.paid != true) add("Reached checkout" to palette.brand)
        if (item.goals > 0) add((if (item.goals == 1L) "1 goal" else "${item.goals} goals") to palette.brand)
        if (item.errors > 0) add((if (item.errors == 1L) "1 error" else "${item.errors} errors") to palette.red)
        if (item.rageClicks > 0) add("Rage clicks" to palette.orange) else if (item.deadClicks > 0) add("Dead clicks" to palette.orange)
    }
    if (marks.isEmpty()) return
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) { for ((text, color) in marks) Badge(text, color) }
}

/** One recording. */
@Composable
fun WatchScreen(id: String) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val go = LocalGo.current
    val state = keep("recording") { Reading<RecordingDetail>() }.read(Endpoints.recording(id, site.websiteId))
    val detail = state.value
    FullPage(
        detail?.recording?.visitorName ?: "Recording", "watch",
        header = {
            val item = detail?.recording ?: return@FullPage
            CompositionLocalProvider(LocalCurrency provides state.currency) {
                val open = item.visitorId?.let { visitor -> { go(Route.Visitor(visitor, item.visitorName)) } }
                Row(
                    (if (open == null) Modifier else Modifier.clip(RoundedCornerShape(10.dp)).clickable(role = Role.Button, onClickLabel = "Show the visitor", onClick = open)).testTag("watched-visitor").fillMaxWidth().heightIn(min = 44.dp),
                    Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), Arrangement.spacedBy(4.dp)) {
                        val parts = listOfNotNull(
                            formats.dateAndTime(item.startedAt, site.zone), item.origin.sourceName ?: item.origin.channel ?: DIRECT, item.origin.device?.let(DeviceName::of), item.origin.browser,
                        )
                        Text(parts.joinToString(" · "), color = palette.secondary, style = Type.footnote, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Marks(item)
                    }
                    if (open != null) Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary)
                }
            }
        },
    ) {
        val problem = state.problem
        when {
            // What plays goes on when the server can't be reached meanwhile.
            detail != null -> Player(remember(id) { Playing("recording", detail.playable, state.currency) { name -> name.toIntOrNull()?.let { RemoteFile.part(id, it, site.websiteId) } } }, Modifier.fillMaxSize())
            problem != null -> WatchProblem(problem)
            else -> Spinner()
        }
    }
}

/** A visitor's recordings, on their page. Nothing where there are none, or nobody may watch. */
@Composable
fun VisitorRecordings(visitor: String) {
    val site = LocalSite.current
    if (Place.RECORDINGS in LocalWatched.current.missing) return
    val state = keep("recordings") { Reading<Rows<Recording>>() }.read(Endpoints.recordingsOf(visitor, site.websiteId))
    val items = state.value?.items?.ifEmpty { null } ?: return
    val formats = LocalFormats.current
    CompositionLocalProvider(LocalCurrency provides state.currency) {
        Card("Recordings") {
            LinedLinks(items) { item ->
                LinkRow(Route.Watch(item.id), Modifier.testTag("visitor-recording")) {
                    Row(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                        Symbol(R.drawable.ic_play, size = 24.dp, tint = palette.brand)
                        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(formats.dateAndTime(item.startedAt, site.zone) + " · " + formats.duration(item.length), color = palette.primary, style = Type.subheadline)
                            Marks(item)
                        }
                    }
                }
            }
        }
    }
}

// Heatmaps

/** Pages that have one. */
@Composable
fun HeatmapsScreen() {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val recordings = LocalWatched.current.recordings
    val state = keep("heatmaps") { Reading<HeatmapPages>() }.read(Endpoints.heatmapPages(site.scope(LocalSettings.current.period)))
    val problem = state.problem
    Page("Heatmaps", "heatmaps", Controls(hasFilters = false)) {
        Footnote("Where people click on a page, and how far down they get.")
        val report = state.value
        // Every key gets this list, but a page of it only a phone that may watch. What the server says to the others is with the recordings.
        val refused = (recordings.problem ?: problem) as? LoadProblem.NotAllowed
        if (refused != null) {
            WatchProblem(refused, Modifier.height(height * 0.7f))
            return@Page
        }
        StatusBanner(state, saysEstimated = false)
        if (report != null && !report.isOn && report.pages.isNotEmpty()) Footnote("Heatmaps are off now, so nothing new is measured. $TURN_ON")
        Card {
            CardContent(state, 240.dp) { all ->
                when {
                    !all.isOn && all.pages.isEmpty() -> EmptyReport("Heatmaps are off", TURN_ON, Place.HEATMAPS.icon)
                    all.pages.isEmpty() -> EmptyReport("Nothing measured in this period", "A page shows up here when people have looked at it.", Place.HEATMAPS.icon)
                    else -> LinedLinks(all.pages) { page ->
                        LinkRow(Route.Heat(page.address), Modifier.testTag("heatmap-link")) {
                            Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(3.dp)) {
                                Text(page.address.path, color = palette.primary, style = Type.subheadline.medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                val views = if (page.views == 1L) "1 page view" else "${formats.count(page.views)} page views"
                                Text(if (page.isFew) "$views · too few to tell much" else views, color = palette.secondary, style = Type.footnote)
                            }
                        }
                    }
                }
            }
        }
    }
}

/** One page's heatmap, first for phones. */
@Composable
fun HeatmapScreen(page: HeatmapPages.Address) {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val go = LocalGo.current
    var device by keep("device") { mutableStateOf(DeviceKind.MOBILE) }
    val state = keep("heatmap") { Reading<Heatmap>() }.read(Endpoints.heatmap(page, site.scope(LocalSettings.current.period), device))
    val map = state.value
    FullPage(
        page.path, "heatmap",
        header = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Segments(DeviceKind.entries.sortedBy { it != DeviceKind.MOBILE }, device, { kind -> DeviceName.of(kind.code) + "s" + (map?.devices?.get(kind)?.let { " ${formats.count(it)}" } ?: "") }, Modifier.widthIn(max = 480.dp).testTag("device")) { device = it }
                TextAction("Watch visits to this page", { go(Route.Visits(page, device)) }, Modifier.testTag("watch-visits"), Type.subheadline.medium)
            }
        },
    ) {
        val problem = state.problem
        when {
            map != null && state.isOutdated -> Spinner()
            map != null && map.views == 0L -> {
                val other = map.devices.filterValues { it > 0 }.maxByOrNull { it.value }?.key
                Unavailable(Place.HEATMAPS.icon, "Nobody looked at it on a ${DeviceName.of(device.code).lowercase()}", text = if (other == null) "Look at another period." else "Other devices have a heatmap.") {
                    if (other != null) CapsuleButton("Show ${other.plural}", { device = other }, Modifier.testTag("other-device"), ButtonLook.TINTED)
                }
            }
            // Coming back to it reads it again. What's on screen stays as it is then, zoomed in and all.
            map != null -> Player(
                remember(map.device, map.pictureId) { Playing("heatmap", map.playable, state.currency) { name -> map.pictureId?.takeIf { name == "picture" }?.let { RemoteFile.picture(it, site.websiteId) } } }, Modifier.fillMaxSize(),
            )
            problem != null -> WatchProblem(problem)
            else -> Spinner()
        }
    }
}
