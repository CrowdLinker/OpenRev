package com.crowdlinker.openrev.views

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.text
import kotlin.math.max
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The first screen of a section has no way back, and on a phone the website's name instead of a title. */
val LocalIsRoot = staticCompositionLocalOf { true }

/** How much of the bottom the tabs cover, with Android's own bar. */
val LocalBottomRoom = compositionLocalOf { 0.dp }

/**
 * Which of the period's controls a screen has.
 *
 * @param hasChart where there's a chart, its steps can be chosen.
 * @param hasFilters some reports can't be filtered.
 * @param route what led to the screen: the server counts these filters too.
 */
class Controls(val hasChart: Boolean = false, val hasFilters: Boolean = true, val route: List<Filter> = emptyList())

/** A screen with cards. */
@Composable
fun Page(
    title: String, tag: String, controls: Controls? = null, maxWidth: Dp = 1240.dp, actions: @Composable RowScope.() -> Unit = {}, header: (@Composable () -> Unit)? = null,
    content: @Composable PageScope.() -> Unit,
) {
    Frame(title, tag, controls, actions, header) { bottom ->
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val height = maxHeight - bottom
            Box(Modifier.fillMaxSize().verticalScroll(keep("scroll") { ScrollState(0) }), Alignment.TopCenter) {
                Column(Modifier.widthIn(max = maxWidth).fillMaxWidth().padding(start = 16.dp, top = 4.dp, end = 16.dp, bottom = bottom + 24.dp), Arrangement.spacedBy(16.dp)) {
                    PageScope(height, this).content()
                }
            }
        }
    }
}

/** @param height what's visible of the page, for messages in its middle. */
class PageScope(val height: Dp, column: ColumnScope) : ColumnScope by column

/** A screen with a long list. */
@Composable
fun ListPage(title: String, tag: String, controls: Controls? = null, header: (@Composable () -> Unit)? = null, overlay: @Composable () -> Unit = {}, content: LazyListScope.() -> Unit) {
    Frame(title, tag, controls, {}, header) { bottom ->
        Box(Modifier.fillMaxSize()) {
            LazyColumn(Modifier.fillMaxSize(), keep("list") { LazyListState() }, PaddingValues(16.dp, 4.dp, 16.dp, bottom + 24.dp)) {
                // A list stays at the row it shows first. With this one, a list at its top stays there when rows come in above.
                item("top") { Spacer(Modifier.height(1.dp)) }
                content()
            }
            Box(Modifier.fillMaxSize().padding(bottom = bottom), Alignment.Center) { overlay() }
        }
    }
}

/** A screen that one thing fills, which has gestures of its own. */
@Composable
fun FullPage(title: String, tag: String, header: @Composable () -> Unit, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().background(palette.page).testTag(tag)) {
        TopBar(title) {}
        Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 8.dp)) { header() }
        Box(Modifier.weight(1f).fillMaxWidth().padding(bottom = LocalBottomRoom.current), Alignment.Center) { content() }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Frame(title: String, tag: String, controls: Controls?, actions: @Composable RowScope.() -> Unit, header: (@Composable () -> Unit)?, content: @Composable (bottom: Dp) -> Unit) {
    val window = LocalWindow.current
    val isWide = LocalIsWide.current
    val scope = rememberCoroutineScope()
    var isPulled by remember { mutableStateOf(false) }
    val showsBelow = controls != null && !isWide
    Column(Modifier.fillMaxSize().background(palette.page).testTag(tag)) {
        TopBar(title) {
            actions()
            if (controls != null && isWide) PeriodControls(controls)
        }
        if (header != null) Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 8.dp)) { header() }
        Box(Modifier.weight(1f)) {
            PullToRefreshBox(
                isPulled,
                {
                    // The spinner shows a moment; the screens show the rest themselves.
                    scope.launch {
                        isPulled = true
                        window.refresh()
                        delay(700)
                        isPulled = false
                    }
                },
            ) { content(LocalBottomRoom.current + if (showsBelow) 58.dp else 0.dp) }
            if (controls != null && !isWide) {
                // Or a number could show between the buttons.
                val page = palette.page
                Box(
                    Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(LocalBottomRoom.current + 84.dp)
                        .background(Brush.verticalGradient(0f to page.copy(alpha = 0f), 0.4f to page.copy(alpha = 0.94f), 1f to page)),
                )
                Box(Modifier.align(Alignment.BottomCenter).padding(bottom = LocalBottomRoom.current + 10.dp, start = 16.dp, end = 16.dp)) { PeriodControls(controls) }
            }
        }
    }
}

@Composable
private fun TopBar(title: String, actions: @Composable RowScope.() -> Unit) {
    val window = LocalWindow.current
    val isRoot = LocalIsRoot.current
    val isWide = LocalIsWide.current
    Box(Modifier.fillMaxWidth().statusBarsPadding().heightIn(min = if (isWide) 64.dp else 56.dp).padding(horizontal = 16.dp), Alignment.Center) {
        if (isRoot && !isWide) SiteMenu()
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            if (!isRoot) BarIcon(R.drawable.ic_back, "Back", { window.back() }, Modifier.size(44.dp).clip(CircleShape).background(if (isWide) palette.page else palette.card), palette.primary)
            if (isWide) {
                Text(title, Modifier.weight(1f).semantics { heading() }, palette.primary, style = if (isRoot) Type.largeTitle else Type.title2, maxLines = 1, overflow = TextOverflow.Ellipsis)
                actions()
            } else if (!isRoot) {
                Text(title, Modifier.weight(1f).semantics { heading() }, palette.primary, style = Type.headline, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
                // As wide as the way back, so the title is in the middle.
                Row(Modifier.widthIn(min = 48.dp), Arrangement.End, content = actions)
            }
        }
    }
}

@Composable
private fun SiteMenu() {
    val window = LocalWindow.current
    val site = LocalSite.current
    val open = { window.sheet = Sheet.Websites }
    Row(
        Modifier.clip(CircleShape).clickable(onClick = open).heightIn(min = 48.dp).padding(horizontal = 14.dp).clearAndSetSemantics {
            contentDescription = "Website: ${site.name}"
            role = Role.Button
            testTag = "websites"
            onClick("Show all websites") {
                open()
                true
            }
        },
        Arrangement.spacedBy(7.dp), Alignment.CenterVertically,
    ) {
        SiteIcon(site.website.domain, site.name)
        Text(site.name, Modifier.weight(1f, fill = false), palette.primary, style = Type.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Symbol(R.drawable.ic_down, tint = palette.secondary)
    }
}

// Groups of rows in a long list, like the cards of a form.

/** One row of a group: its corners are round where the group begins and ends. */
@Composable
fun GroupRow(isFirst: Boolean, isLast: Boolean, modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, inset: Dp = 64.dp, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(
        topStart = if (isFirst) 18.dp else 0.dp, topEnd = if (isFirst) 18.dp else 0.dp, bottomStart = if (isLast) 18.dp else 0.dp, bottomEnd = if (isLast) 18.dp else 0.dp,
    )
    Column(Modifier.fillMaxWidth().clip(shape).background(palette.card)) {
        Row(
            modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier).heightIn(min = 52.dp).padding(16.dp, 9.dp),
            Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
        ) {
            Box(Modifier.weight(1f)) { content() }
            if (onClick != null) Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary)
        }
        if (!isLast) Line(start = inset)
    }
}

@Composable
fun GroupHeader(modifier: Modifier = Modifier, content: @Composable RowScope.() -> Unit) {
    Row(modifier.fillMaxWidth().heightIn(min = 44.dp).padding(start = 16.dp, top = 14.dp, end = 4.dp, bottom = 6.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically, content)
}

@Composable
fun GroupTitle(text: String, modifier: Modifier = Modifier) = Text(text, modifier.semantics { heading() }, palette.secondary, style = Type.subheadline.semibold)
