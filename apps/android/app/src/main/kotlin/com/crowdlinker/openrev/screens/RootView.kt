package com.crowdlinker.openrev.screens

import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.connect.ConnectSheet
import com.crowdlinker.openrev.connect.PairSheet
import com.crowdlinker.openrev.connect.ScannerSheet
import com.crowdlinker.openrev.connect.WelcomeScreen
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Visitor
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.model.AppModel
import com.crowdlinker.openrev.model.AppSection
import com.crowdlinker.openrev.model.LocalKeep
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.PlaceGroup
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.SECTIONS_TITLE
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.Site
import com.crowdlinker.openrev.model.Watch
import com.crowdlinker.openrev.model.Watched
import com.crowdlinker.openrev.model.WindowModel
import com.crowdlinker.openrev.model.formats
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.route
import com.crowdlinker.openrev.model.sites
import com.crowdlinker.openrev.model.symbol
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.views.BarIcon
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalBottomRoom
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalIsRoot
import com.crowdlinker.openrev.views.LocalIsWide
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWatched
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.Menu
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.reducesMotion
import com.crowdlinker.openrev.views.semibold
import com.crowdlinker.openrev.views.title
import kotlin.math.max
import kotlin.time.Duration.Companion.seconds

private fun sections(app: AppModel, site: Site) = AppSection.entries.filter { it != AppSection.REVENUE || app.seesRevenue(site) }

/** The window: tabs on a phone or in a narrow window, a sidebar where there's room. */
@Composable
fun RootView(app: AppModel, window: WindowModel) {
    val context = LocalContext.current
    val configuration = LocalConfiguration.current
    val formats = remember(configuration) { context.formats() }
    val site = app.site(window.siteId) ?: app.sites.firstOrNull()

    LaunchedEffect(site?.id) {
        window.open(site)
        if (site != null) app.remember(site)
    }
    CompositionLocalProvider(LocalApp provides app, LocalWindow provides window, LocalFormats provides formats) {
        BoxWithConstraints(Modifier.fillMaxSize().background(palette.page).semantics { testTagsAsResourceId = true }) {
            // A phone on its side is wide too, but too low for a sidebar.
            val isWide = maxWidth >= 720.dp && maxHeight >= 480.dp
            if (site == null) {
                WelcomeScreen()
            } else {
                val offered = sections(app, site)
                // Another website, or a changed permission, can take away the section that's open.
                LaunchedEffect(offered, window.section) { if (window.section !in offered) window.section = AppSection.TODAY }
                CompositionLocalProvider(LocalSite provides site, LocalIsWide provides isWide) {
                    // Nothing of one website may stay on screen under another's name.
                    key(site.id) { SiteLayout(offered, isWide) }
                }
            }
        }
        val close = { window.sheet = null }
        when (val sheet = window.sheet) {
            Sheet.Websites -> WebsitesSheet(close)
            Sheet.Settings -> SettingsSheet(close)
            Sheet.Connect -> ConnectSheet(close)
            Sheet.Scan -> ScannerSheet(close) { window.sheet = Sheet.Pair(it) }
            is Sheet.Pair -> PairSheet(sheet.link, close)
            null -> {}
        }
    }
}

/** One website's screens, and what all of them know about it. */
@Composable
private fun SiteLayout(sections: List<AppSection>, isWide: Boolean) {
    val window = LocalWindow.current
    val id = LocalSite.current.websiteId
    val watched = Watched(
        window.watch.health.read(Endpoints.health(id), 300.seconds), window.watch.tests.read(Endpoints.tests(id), 300.seconds), window.watch.forms.read(Endpoints.forms(id)),
        window.watch.recordings.read(Endpoints.recordingState(id)), window.watch.sections.read(Endpoints.sections(id), 300.seconds),
    )
    LaunchedEffect(watched.missing, isWide, window.section, window.place) {
        // An older server doesn't have every screen.
        if (window.place in watched.missing) {
            while (window.stack(AppSection.MORE).size > 1) window.stack(AppSection.MORE).removeAt(1)
            if (isWide && window.section == AppSection.MORE) window.section = AppSection.TODAY
        } else if (isWide && window.section == AppSection.MORE && window.first == null) {
            // A window that got wide has these screens in its sidebar.
            window.choose(Place.entries.first { it !in watched.missing })
        }
    }
    CompositionLocalProvider(LocalWatched provides watched) { if (isWide) TabletLayout(sections - AppSection.MORE) else PhoneLayout(sections) }
}

@Composable
private fun PhoneLayout(sections: List<AppSection>) {
    val window = LocalWindow.current
    val sides = WindowInsets.navigationBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Horizontal)
    val below = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    Box(Modifier.fillMaxSize().windowInsetsPadding(sides)) {
        // The player needs all of a phone's screen.
        val route = window.stack(window.section).last().route
        val isWatching = route is Route.Watch || route is Route.Heat
        CompositionLocalProvider(LocalBottomRoom provides if (isWatching) below else below + 74.dp) { SectionStack(window.section) }
        if (isWatching) return@Box
        Row(
            Modifier.align(Alignment.BottomCenter).padding(start = 16.dp, end = 16.dp, bottom = below + 8.dp).widthIn(max = 480.dp).fillMaxWidth()
                .shadow(10.dp, CircleShape, ambientColor = Color.Black.copy(alpha = 0.35f), spotColor = Color.Black.copy(alpha = 0.35f)).clip(CircleShape).background(palette.floating)
                .border(0.5.dp, palette.separator, CircleShape).padding(4.dp).selectableGroup(),
        ) {
            // Like the iPhone's, the tabs stay readable in one line when all other text grows.
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, density.fontScale.coerceAtMost(1.3f))) {
                for (section in sections) Tab(section, section == window.section, Modifier.weight(1f)) { window.choose(section) }
            }
        }
    }
}

@Composable
private fun Tab(section: AppSection, isChosen: Boolean, modifier: Modifier, choose: () -> Unit) {
    val color = if (isChosen) palette.brand else palette.primary
    Column(
        modifier.clip(CircleShape).background(if (isChosen) palette.fill else Color.Transparent).selectable(isChosen, role = Role.Tab, onClick = choose)
            .testTag("section-${section.name.lowercase()}").heightIn(min = 52.dp).padding(horizontal = 4.dp, vertical = 5.dp),
        Arrangement.Center, Alignment.CenterHorizontally,
    ) {
        Symbol(section.icon, size = 25.dp, tint = color)
        FitText(section.title, Type.caption2.semibold, color = color, smallest = 0.6f)
    }
}

@Composable
private fun TabletLayout(sections: List<AppSection>) {
    val window = LocalWindow.current
    val insets = WindowInsets.navigationBars.union(WindowInsets.displayCutout)
    Row(Modifier.fillMaxSize().windowInsetsPadding(insets.only(WindowInsetsSides.Horizontal))) {
        Sidebar(sections)
        val below = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
        Box(Modifier.weight(1f)) { CompositionLocalProvider(LocalBottomRoom provides below) { SectionStack(window.section) } }
    }
}

@Composable
private fun Sidebar(sections: List<AppSection>) {
    val app = LocalApp.current
    val window = LocalWindow.current
    val current = LocalSite.current
    val watched = LocalWatched.current
    val back = if (palette.isDark) Color(0xFF141416) else Color(0xFFFBFBFD)
    val shape = RoundedCornerShape(12.dp)

    Column(
        Modifier.width(280.dp).fillMaxHeight().background(back).statusBarsPadding().verticalScroll(rememberScrollState()).padding(12.dp).testTag("sidebar"), Arrangement.spacedBy(2.dp),
    ) {
        Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("OpenRev", Modifier.weight(1f).semantics { heading() }, palette.primary, style = Type.title3)
            var isOpen by remember { mutableStateOf(false) }
            Box {
                BarIcon(R.drawable.ic_more, "More", { isOpen = true }, Modifier.testTag("more"))
                Menu(isOpen, { isOpen = false }) {
                    DropdownMenuItem({ Text("Connect another OpenRev") }, { isOpen = false; window.sheet = Sheet.Connect }, leadingIcon = { Symbol(R.drawable.ic_plus) })
                    DropdownMenuItem({ Text("Settings") }, { isOpen = false; window.sheet = Sheet.Settings }, leadingIcon = { Symbol(R.drawable.ic_settings) })
                }
            }
        }
        Column(Modifier.selectableGroup().padding(top = 6.dp), Arrangement.spacedBy(2.dp)) {
            for (section in sections) SidebarRow(section.title, section.icon, section == window.section, "section-${section.name.lowercase()}") { window.choose(section) }
            if (watched.sections.isNotEmpty()) SidebarTitle(SECTIONS_TITLE)
            for (section in watched.sections) {
                val isChosen = window.section == AppSection.MORE && window.first == section.route
                SidebarRow(section.title, section.symbol, isChosen, "place-server-${section.id}", section.badge, isAboutProblems = false) { window.choose(section) }
            }
            for (group in PlaceGroup.entries) {
                val places = watched.places(group)
                if (places.isEmpty()) continue
                SidebarTitle(group.title)
                for (place in places) {
                    val isChosen = window.section == AppSection.MORE && window.place == place
                    SidebarRow(place.title, place.icon, isChosen, "place-${place.name.lowercase()}", watched.badge(place)) { window.choose(place) }
                }
            }
        }
        SidebarTitle("Websites")
        for (site in app.sites) {
            val isChosen = site.id == current.id
            Box(
                Modifier.fillMaxWidth().clip(shape).selectable(isChosen, role = Role.Button) { window.open(site) }.testTag("website-${site.website.id}").padding(12.dp, 8.dp),
            ) { CompositionLocalProvider(LocalSite provides site) { WebsiteRow(isChosen, isCompact = true) } }
        }
    }
}

@Composable
private fun SidebarTitle(text: String) =
    Text(text, Modifier.padding(start = 12.dp, top = 18.dp, bottom = 4.dp).semantics { heading() }, palette.secondary, style = Type.subheadline.semibold)

@Composable
private fun SidebarRow(title: String, @DrawableRes icon: Int, isChosen: Boolean, tag: String, badge: Int = 0, isAboutProblems: Boolean = true, choose: () -> Unit) {
    val color = if (isChosen) palette.brand else palette.primary
    Row(
        Modifier.fillMaxWidth().clip(CircleShape).background(if (isChosen) palette.fill else Color.Transparent).selectable(isChosen, role = Role.Tab, onClick = choose)
            .testTag(tag).heightIn(min = 48.dp).padding(horizontal = 12.dp),
        Arrangement.spacedBy(14.dp), Alignment.CenterVertically,
    ) {
        Symbol(icon, size = 24.dp, tint = color)
        Text(title, Modifier.weight(1f), color, style = Type.body)
        if (badge > 0 && !isAboutProblems) Text("$badge", color = palette.secondary, style = Type.subheadline.semibold.digits)
        if (badge > 0 && isAboutProblems) Text("$badge", Modifier.semantics { contentDescription = if (badge == 1) "1 problem" else "$badge problems" }, palette.red, style = Type.subheadline.semibold.digits)
    }
}

/** A section and the screens it leads to. */
@Composable
private fun SectionStack(section: AppSection) {
    val window = LocalWindow.current
    val stack = window.stack(section)
    // The sidebar takes the place of More's own list.
    val first = if (LocalIsWide.current && section == AppSection.MORE) 2 else 1
    // Back leads through the section, then to Today, and then out of the app, as Android's own apps do.
    BackHandler(stack.size > first || section != AppSection.TODAY) { if (stack.size <= first || !window.back()) window.section = AppSection.TODAY }

    val still = reducesMotion()
    AnimatedContent(
        Triple(section, stack.size, stack.last()),
        transitionSpec = {
            if (still || initialState.first != targetState.first || initialState.second == targetState.second) {
                EnterTransition.None togetherWith ExitTransition.None
            } else if (targetState.second > initialState.second) {
                (slideInHorizontally(tween(280)) { it } + fadeIn(tween(200))) togetherWith (slideOutHorizontally(tween(280)) { -it / 4 } + fadeOut(tween(280)))
            } else {
                (slideInHorizontally(tween(280)) { -it / 4 } + fadeIn(tween(200))) togetherWith (slideOutHorizontally(tween(280)) { it } + fadeOut(tween(280)))
            }
        },
        contentKey = { it.third },
        label = "stack",
    ) { (shown, depth, entry) ->
        CompositionLocalProvider(
            LocalKeep provides entry.keep, LocalIsRoot provides (depth <= first), LocalSettings provides window.settings(shown), LocalGo provides window::go,
        ) { Screen(shown, entry.route) }
    }
}

@Composable
private fun Screen(section: AppSection, route: Route?) {
    when (route) {
        null -> when (section) {
            AppSection.TODAY -> TodayScreen()
            AppSection.REPORTS -> ReportsScreen()
            AppSection.REVENUE -> RevenueScreen()
            AppSection.VISITORS -> VisitorsScreen()
            AppSection.MORE -> MoreScreen()
        }
        is Route.Segment -> ReportsScreen(route.filters)
        is Route.Breakdown -> BreakdownScreen(route.dimension, route.filters)
        is Route.FunnelSteps -> FunnelScreen(route.funnel, route.filters)
        is Route.Payments -> PaymentsScreen(route.filters, isFromToday = section == AppSection.TODAY)
        is Route.Visitor -> VisitorScreen(route.id, route.name)
        is Route.At -> PlaceScreen(route.place)
        Route.NeedsAttention -> AttentionScreen()
        is Route.Test -> TestScreen(route.key, route.name)
        is Route.Form -> FormScreen(route.id, route.name)
        Route.Profit -> ProfitScreen()
        Route.Retention -> RetentionScreen()
        Route.FailedPayments -> FailedPaymentsScreen()
        Route.Traced -> TracedScreen()
        Route.AiPages -> AiPagesScreen()
        is Route.Section -> SectionScreen(route.to, route.title)
        is Route.Watch -> WatchScreen(route.recording)
        is Route.Visits -> RecordingsScreen(route.page, route.device)
        is Route.Heat -> HeatmapScreen(route.page)
        is Route.BeforeAndAfter -> NoteEffectScreen(route.note)
    }
}
