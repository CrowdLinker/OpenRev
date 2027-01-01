package com.crowdlinker.openrev.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Funnel
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.model.Attention
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.PlaceGroup
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.SECTIONS_TITLE
import com.crowdlinker.openrev.model.Watched
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.route
import com.crowdlinker.openrev.model.symbol
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.CardShape
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.GroupTitle
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.LinedLinks
import com.crowdlinker.openrev.views.LinkRow
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWatched
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.reachingOut
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import com.crowdlinker.openrev.views.title

/** On a phone: what has no tab of its own. */
@Composable
fun MoreScreen() {
    val watched = LocalWatched.current
    Page("More", "more", maxWidth = 752.dp) {
        if (watched.sections.isNotEmpty()) {
            val go = LocalGo.current
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                GroupTitle(SECTIONS_TITLE, Modifier.padding(start = 16.dp))
                Column(Modifier.clip(CardShape).background(palette.card)) {
                    watched.sections.forEachIndexed { index, section ->
                        if (index > 0) Line(start = 54.dp)
                        SplitRow(
                            Modifier.clickable(role = Role.Button) { go(section.route) }.testTag("place-server-${section.id}").heightIn(min = 54.dp).padding(16.dp, 8.dp), 14.dp,
                            {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    if (section.badge > 0) Text("${section.badge}", color = palette.secondary, style = Type.body.digits)
                                    Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary)
                                }
                            },
                        ) {
                            Symbol(section.symbol, size = 24.dp, tint = palette.brand)
                            Text(section.title, color = palette.primary, style = Type.body)
                        }
                    }
                }
            }
        }
        for (group in PlaceGroup.entries) {
            val places = watched.places(group)
            if (places.isEmpty()) continue
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                GroupTitle(group.title, Modifier.padding(start = 16.dp))
                Column(Modifier.clip(CardShape).background(palette.card)) {
                    places.forEachIndexed { index, place ->
                        if (index > 0) Line(start = 54.dp)
                        PlaceRow(place, watched)
                    }
                }
            }
        }
    }
}

@Composable
private fun PlaceRow(place: Place, watched: Watched) {
    val go = LocalGo.current
    SplitRow(
        Modifier.clickable(role = Role.Button) { go(Route.At(place)) }.testTag("place-${place.name.lowercase()}").heightIn(min = 54.dp).padding(16.dp, 8.dp), 14.dp,
        { Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary) },
    ) {
        Symbol(place.icon, size = 24.dp, tint = palette.brand)
        Column {
            Text(place.title, color = palette.primary, style = Type.body)
            watched.status(place)?.let { Text(it, color = if (watched.badge(place) > 0) palette.red else palette.secondary, style = Type.footnote) }
        }
    }
}

@Composable
fun PlaceScreen(place: Place) = when (place) {
    Place.HEALTH -> HealthScreen()
    Place.SPEED -> SpeedScreen()
    Place.TESTS -> TestsScreen()
    Place.FUNNELS -> FunnelsScreen()
    Place.FORMS -> FormsScreen()
    Place.RECORDINGS -> RecordingsScreen()
    Place.HEATMAPS -> HeatmapsScreen()
    Place.SEARCHES -> KeywordsScreen()
    Place.SOCIAL -> SocialScreen()
    Place.CRAWLERS -> CrawlersScreen()
}

// What needs somebody

@Composable
private fun needsAttention(watched: Watched): List<Attention> {
    val app = LocalApp.current
    val account = LocalSite.current.account
    return watched.attention { app.hasOpened(it, account) }
}

/** On Today, and only when there is something. Never more than one: the worst, and how many others. */
@Composable
fun AttentionCard() {
    val go = LocalGo.current
    val all = needsAttention(LocalWatched.current)
    val worst = all.firstOrNull() ?: return
    Column(Modifier.fillMaxWidth().clip(CardShape).background(palette.card).border(1.dp, (if (worst.isProblem) palette.red else palette.brand).copy(alpha = 0.5f), CardShape).padding(14.dp)) {
        Column(Modifier.reachingOut()) { LinkRow(worst.route, Modifier.testTag("attention")) { AttentionLabel(worst) } }
        if (all.size > 1) {
            Line(Modifier.padding(top = 8.dp))
            TextAction("${all.size - 1} more", { go(Route.NeedsAttention) }, Modifier.testTag("attention-more"), Type.subheadline.medium)
        }
    }
}

@Composable
private fun AttentionLabel(item: Attention) {
    Row(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(12.dp)) {
        Symbol(item.icon, size = 22.dp, tint = if (item.isProblem) palette.red else palette.brand)
        Column(Modifier.weight(1f), Arrangement.spacedBy(3.dp)) {
            Text(item.title, color = palette.primary, style = Type.subheadline.semibold)
            Text(item.text, color = palette.secondary, style = Type.footnote, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
fun AttentionScreen() {
    val watched = LocalWatched.current
    val all = needsAttention(watched)
    ReportPage(watched.health, "Needs attention", "attention-list") {
        Card { if (all.isEmpty()) EmptyReport("Nothing needs attention", "", R.drawable.ic_check_circle) else LinedLinks(all) { item -> LinkRow(item.route) { AttentionLabel(item) } } }
    }
}

// Funnels

@Composable
fun FunnelsScreen() {
    val state = keep("funnels") { Reading<Rows<Funnel>>() }.read(Endpoints.funnels(LocalSite.current.websiteId))
    ReportPage(state, "Funnels", "funnels", "How many people get from one step to the next.") {
        Card {
            CardContent(state, 200.dp) { rows ->
                if (rows.items.isEmpty()) {
                    EmptyReport("No funnels yet", "Funnels you make in the dashboard show up here.", Place.FUNNELS.icon)
                } else {
                    LinedLinks(rows.items) { funnel ->
                        LinkRow(Route.FunnelSteps(funnel, emptyList()), Modifier.testTag("funnel-link")) {
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(funnel.name, color = palette.primary, style = Type.subheadline.medium)
                                Text(if (funnel.steps.size == 1) "1 step" else "${funnel.steps.size} steps", color = palette.secondary, style = Type.footnote)
                            }
                        }
                    }
                }
            }
        }
    }
}
