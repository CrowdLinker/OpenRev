package com.crowdlinker.openrev.views

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.SourceName
import com.crowdlinker.openrev.model.Watched
import com.crowdlinker.openrev.model.display
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.route
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.model.title
import kotlin.math.max

// Small things the reports share.

/** What's known of what the app keeps an eye on. */
val LocalWatched = compositionLocalOf { Watched() }

/** An explanation under a card's content. */
@Composable
fun Hint(text: String, modifier: Modifier = Modifier) = Text(text, modifier.fillMaxWidth(), palette.secondary, style = Type.footnote)

/** A word in a colored capsule. */
@Composable
fun Badge(text: String, color: Color, modifier: Modifier = Modifier) {
    Text(text, modifier.clip(CircleShape).background(color.copy(alpha = 0.14f)).padding(horizontal = 8.dp, vertical = 3.dp), color, style = Type.caption.semibold, maxLines = 1)
}

/** A screen's or card's words when there's nothing to show, and what it needs. */
@Composable
fun EmptyReport(title: String, text: String, @DrawableRes icon: Int? = null) {
    Column(Modifier.fillMaxWidth().padding(vertical = 16.dp), Arrangement.spacedBy(6.dp), Alignment.CenterHorizontally) {
        if (icon != null) Symbol(icon, Modifier.padding(bottom = 2.dp), 26.dp, palette.secondary)
        Text(title, color = palette.primary, style = Type.subheadline.semibold, textAlign = TextAlign.Center)
        if (text.isNotEmpty()) Text(text, color = palette.secondary, style = Type.subheadline, textAlign = TextAlign.Center)
    }
}

/** A row that leads somewhere. */
@Composable
fun LinkRow(route: Route, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val go = LocalGo.current
    SplitRow(
        modifier.clip(RoundedCornerShape(10.dp)).clickable(role = Role.Button) { go(route) }.padding(horizontal = 8.dp, vertical = 6.dp), 10.dp,
        { Symbol(R.drawable.ic_next, size = 18.dp, tint = palette.tertiary) },
    ) { Box(Modifier.weight(1f)) { content() } }
}

/** A share as a bar, from 0 to 1. */
@Composable
fun Meter(share: Double, modifier: Modifier = Modifier, color: Color = palette.brand, height: Dp = 8.dp) {
    Box(modifier.fillMaxWidth().height(height).clip(CircleShape).background(color.copy(alpha = 0.14f))) {
        if (share > 0) Box(Modifier.fillMaxHeight().fillMaxWidth(share.coerceAtMost(1.0).toFloat()).widthIn(min = height).background(color, CircleShape))
    }
}

/** A list's rows with a line between them. */
@Composable
fun <T> Lined(items: List<T>, content: @Composable (T) -> Unit) {
    Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp)) {
        items.forEachIndexed { index, item ->
            if (index > 0) Line()
            content(item)
        }
    }
}

/** The same for rows that can be tapped: they reach out to the card's edge a little. */
@Composable
fun <T> LinedLinks(items: List<T>, content: @Composable (T) -> Unit) {
    Column(Modifier.reachingOut(), Arrangement.spacedBy(6.dp)) {
        items.forEachIndexed { index, item ->
            if (index > 0) Line(Modifier.padding(horizontal = 8.dp))
            content(item)
        }
    }
}

/** A report's screen: what it's about, how fresh it is, and cards below each other. */
@Composable
fun ReportPage(state: Reading.State<*>, title: String, tag: String, explanation: String? = null, controls: Controls? = null, actions: @Composable RowScope.() -> Unit = {}, content: @Composable PageScope.() -> Unit) {
    Page(title, tag, controls, actions = actions) {
        if (explanation != null) Footnote(explanation)
        StatusBanner(state, saysEstimated = false)
        content()
    }
}

/** A name and its value, at the two ends of a line. */
@Composable
fun ValueLine(title: String, value: String, modifier: Modifier = Modifier, style: TextStyle = Type.subheadline) {
    Row(modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, Arrangement.spacedBy(12.dp)) {
        Text(title, Modifier.weight(1f), palette.secondary, style = style)
        Text(value, color = palette.primary, style = style.medium.digits, textAlign = TextAlign.End, modifier = Modifier.widthIn(max = 220.dp))
    }
}

/** A few words with a part of them in another look. */
@Composable
fun MixedText(style: TextStyle, modifier: Modifier = Modifier, color: Color = palette.secondary, write: androidx.compose.ui.text.AnnotatedString.Builder.() -> Unit) =
    Text(buildAnnotatedString(write), modifier, color, style = style)

// Groups: channels, sources, campaigns…

val CostGroup.title: String
    get() = when (this) {
        CostGroup.CHANNEL -> "Channels"
        CostGroup.SOURCE -> "Sources"
        CostGroup.CAMPAIGN -> "Campaigns"
        CostGroup.AD_GROUP -> "Ad groups"
        CostGroup.AD -> "Ads"
    }

/** Null for what only an ad platform knows. */
private val CostGroup.dimension: ReportDimension?
    get() = when (this) {
        CostGroup.CHANNEL -> ReportDimension.CHANNEL
        CostGroup.SOURCE -> ReportDimension.SOURCE
        CostGroup.CAMPAIGN -> ReportDimension.CAMPAIGN
        CostGroup.AD_GROUP, CostGroup.AD -> null
    }

/** The name of a row that belongs to a group, with its picture. */
@Composable
fun GroupName(group: CostGroup, value: String, modifier: Modifier = Modifier, channel: String? = null, meta: String? = null) {
    val formats = LocalFormats.current
    val dimension = group.dimension
    val isUnattributed = value == BreakdownRow.UNATTRIBUTED
    val name = when {
        dimension == null -> value.ifEmpty { "None" }
        group == CostGroup.CHANNEL -> dimension.display(value, formats)
        else -> SourceName.of(dimension.display(value, formats), channel)
    }
    Row(modifier, Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        when (group) {
            CostGroup.CHANNEL -> Box(Modifier.size(10.dp).background(palette.channel(value), CircleShape))
            CostGroup.SOURCE ->
                if (isUnattributed || value.isEmpty()) {
                    Symbol(if (isUnattributed) R.drawable.ic_question else R.drawable.ic_direct, tint = palette.secondary)
                } else {
                    SiteIcon(meta, value)
                }
            else -> {}
        }
        Text(name, color = palette.primary, style = Type.subheadline.medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

/** A period of a screen's own: what the reports are about would be too short. */
@Composable
fun OwnPeriod(periods: List<Period>, chosen: Period, choose: (Period) -> Unit) {
    val formats = LocalFormats.current
    var isOpen by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.clip(CircleShape).background(palette.card).clickable(role = Role.DropdownList) { isOpen = true }.testTag("own-period").heightIn(min = 40.dp).padding(horizontal = 14.dp),
            Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
        ) {
            Symbol(R.drawable.ic_calendar, size = 18.dp, tint = palette.brand)
            Text(chosen.title(formats), color = palette.brand, style = Type.subheadline.medium)
        }
        Menu(isOpen, { isOpen = false }) { for (period in periods) ChoiceItem(period.title(formats), period == chosen) { choose(period); isOpen = false } }
    }
}

/** A question before something changes. */
@Composable
fun Question(title: String, text: String, button: String, color: Color, close: () -> Unit, answer: () -> Unit) {
    AlertDialog(
        close,
        {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                BarButton("Cancel", close)
                BarButton(button, { close(); answer() }, Modifier.testTag("confirm"), isMain = true, color = color)
            }
        },
        Modifier.semantics { testTagsAsResourceId = true },
        title = { Text(title, style = Type.title3) }, text = { Text(text, color = palette.secondary, style = Type.subheadline) },
    )
}
