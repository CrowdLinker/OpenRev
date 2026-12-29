package com.crowdlinker.openrev.views

import androidx.annotation.DrawableRes
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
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
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Trend

val CardShape = RoundedCornerShape(18.dp)

/** An icon beside words that say the same, so TalkBack skips it. */
@Composable
fun Symbol(@DrawableRes icon: Int, modifier: Modifier = Modifier, size: Dp = 20.dp, tint: Color = palette.primary) {
    // Icons grow with the text beside them.
    val scale = LocalDensity.current.fontScale.coerceIn(1f, 1.6f)
    Icon(painterResource(icon), null, modifier.size(size * scale), tint)
}

/** Text on one line that shrinks before it's cut. */
@Composable
fun FitText(text: String, style: TextStyle, modifier: Modifier = Modifier, color: Color = palette.primary, smallest: Float = 0.6f, maxLines: Int = 1) {
    Text(
        text, modifier, color, style = style, maxLines = maxLines, overflow = TextOverflow.Ellipsis,
        autoSize = TextAutoSize.StepBased(minFontSize = (style.fontSize.value * smallest).sp, maxFontSize = style.fontSize, stepSize = 0.5.sp),
    )
}

/** The first content that fits in the width, or the last. */
@Composable
fun FirstThatFits(modifier: Modifier = Modifier, vararg contents: @Composable () -> Unit) {
    SubcomposeLayout(modifier) { constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        for ((index, content) in contents.withIndex()) {
            val isLast = index == contents.lastIndex
            val placed = subcompose(index, content).map { it.measure(if (isLast) loose else loose.copy(maxWidth = Constraints.Infinity)) }
            val width = placed.maxOfOrNull { it.width } ?: 0
            if (isLast || width <= constraints.maxWidth) {
                val height = placed.maxOfOrNull { it.height } ?: 0
                return@SubcomposeLayout layout(width.coerceIn(constraints.minWidth, constraints.maxWidth), height) { placed.forEach { it.placeRelative(0, 0) } }
            }
        }
        layout(constraints.minWidth, 0) {}
    }
}

/** Facts on one line, as many as fit: a whole one less is better than half of one. */
@Composable
fun FactsLine(facts: List<String>, style: TextStyle, modifier: Modifier = Modifier, color: Color = palette.secondary) {
    @Composable
    fun line(count: Int, lines: Int) = Text(facts.take(count).joinToString(" · "), color = color, style = style, maxLines = lines, overflow = TextOverflow.Ellipsis)
    if (isLargeText || facts.size < 2) {
        Box(modifier) { line(facts.size, if (isLargeText) 4 else 1) }
    } else {
        FirstThatFits(modifier, *Array(facts.size) { index -> { line(facts.size - index, 1) } })
    }
}

/**
 * As many equal columns as fit.
 *
 * @param fillsWidth fewer views than columns share the whole width.
 */
@Composable
fun AdaptiveGrid(minimum: Dp, spacing: Dp, lineSpacing: Dp, modifier: Modifier = Modifier, fillsWidth: Boolean = false, content: @Composable () -> Unit) {
    Layout(content, modifier) { views, constraints ->
        val gap = spacing.roundToPx()
        val lineGap = lineSpacing.roundToPx()
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else minimum.roundToPx()
        val fitting = maxOf(1, (width + gap) / (maxOf(1, minimum.roundToPx()) + gap))
        val count = if (fillsWidth) minOf(fitting, maxOf(1, views.size)) else fitting
        val column = maxOf(0, (width - gap * (count - 1)) / count)
        val lines = views.map { it.measure(Constraints.fixedWidth(column)) }.chunked(count)
        val heights = lines.map { line -> line.maxOf { it.height } }
        layout(width, heights.sum() + lineGap * maxOf(0, heights.size - 1)) {
            var y = 0
            lines.forEachIndexed { index, line ->
                line.forEachIndexed { place, view -> view.placeRelative(place * (column + gap), y) }
                y += heights[index] + lineGap
            }
        }
    }
}

/** Side by side when there's room, below each other when not. */
@Composable
fun Columns(minimum: Dp = 310.dp, content: @Composable () -> Unit) {
    // Large text needs wider columns, and a phone has just one.
    val width = if (LocalIsWide.current) minOf(520.dp, minimum * maxOf(1f, LocalDensity.current.fontScale)) else minimum
    AdaptiveGrid(width, 16.dp, 16.dp, Modifier.fillMaxWidth(), fillsWidth = true, content = content)
}

@Composable
fun Card(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) = Card(null, modifier, content = content)

/** A titled block of a screen. */
@Composable
fun Card(
    title: String?, modifier: Modifier = Modifier, spacing: Dp = 12.dp, accessory: (@Composable () -> Unit)? = null, content: @Composable ColumnScope.() -> Unit,
) {
    Column(modifier.fillMaxWidth().clip(CardShape).background(palette.card).padding(16.dp), Arrangement.spacedBy(spacing)) {
        if (title != null) {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f).semantics { heading() }, palette.primary, style = Type.headline)
                accessory?.invoke()
            }
        }
        content()
    }
}

/** A link in a card's corner: 48 high to touch, without pushing the title down. */
@Composable
fun SeeAll(onClick: () -> Unit, modifier: Modifier = Modifier, text: String = "See all") {
    Text(text, modifier.touchable(RoundedCornerShape(8.dp), onClick), palette.brand, style = Type.subheadline, maxLines = 1)
}

/**
 * Something small to tap. Compose widens the area that reacts to 48dp by itself; what it shows stays as small as on the iPhone.
 */
fun Modifier.touchable(shape: RoundedCornerShape, onClick: () -> Unit): Modifier = this.clip(shape).clickable(role = Role.Button, onClick = onClick)

/** Text that acts, in a list or below one. */
@Composable
fun TextAction(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, style: TextStyle = Type.subheadline) {
    Box(modifier.defaultMinSize(minHeight = 44.dp).clickable(null, null, role = Role.Button, onClick = onClick), Alignment.CenterStart) {
        Text(text, color = palette.brand, style = style)
    }
}

enum class ButtonLook { FILLED, TINTED, QUIET }

/** The iPhone's capsule buttons. */
@Composable
fun CapsuleButton(
    text: String, onClick: () -> Unit, modifier: Modifier = Modifier, look: ButtonLook = ButtonLook.FILLED, isSmall: Boolean = false, isEnabled: Boolean = true, isWorking: Boolean = false,
) {
    val colors = palette
    val back = when (look) {
        ButtonLook.FILLED -> colors.brand
        ButtonLook.TINTED -> colors.brand.copy(alpha = 0.13f)
        ButtonLook.QUIET -> Color.Transparent
    }
    val front = if (look == ButtonLook.FILLED) Color.White else colors.brand
    Box(
        modifier.alpha(if (isEnabled || isWorking) 1f else 0.4f).clip(CircleShape).background(back)
            .clickable(isEnabled && !isWorking, role = Role.Button, onClick = onClick)
            .defaultMinSize(minHeight = if (isSmall) 34.dp else 50.dp).padding(horizontal = if (isSmall) 12.dp else 20.dp, vertical = 6.dp),
        Alignment.Center,
    ) {
        if (isWorking) {
            CircularProgressIndicator(Modifier.size(22.dp).semantics { contentDescription = "Loading" }, front, 2.5.dp)
        } else {
            Text(text, color = front, style = if (isSmall) Type.footnote.medium else Type.headline, textAlign = TextAlign.Center)
        }
    }
}

/** One of a few choices, side by side like on the iPhone, or below each other when the text is large. */
@Composable
fun <T> Segments(options: List<T>, chosen: T, title: (T) -> String, modifier: Modifier = Modifier, choose: (T) -> Unit) {
    val colors = palette
    val isStacked = isLargeText

    @Composable
    fun segment(option: T, modifier: Modifier) {
        val isChosen = option == chosen
        val shape = RoundedCornerShape(if (isStacked) 12.dp else 50.dp)
        Box(
            modifier.then(if (isChosen) Modifier.shadow(1.5.dp, shape).background(colors.thumb, shape) else Modifier).clip(shape)
                .selectable(isChosen, role = Role.RadioButton) { choose(option) }.heightIn(min = 30.dp).padding(horizontal = 6.dp, vertical = 4.dp),
            Alignment.Center,
        ) { FitText(title(option), if (isChosen) Type.footnote.semibold else Type.footnote.medium, smallest = 0.75f) }
    }

    val shape = RoundedCornerShape(if (isStacked) 14.dp else 50.dp)
    val box = modifier.fillMaxWidth().clip(shape).background(colors.fill).padding(2.dp).selectableGroup()
    if (isStacked) {
        Column(box) { for (option in options) segment(option, Modifier.fillMaxWidth()) }
    } else {
        Row(box) { for (option in options) segment(option, Modifier.weight(1f)) }
    }
}

/** How a figure changed: an arrow, a percentage and a color, so it never depends on color alone. */
@Composable
fun ChangeLabel(trend: Trend, style: TextStyle, modifier: Modifier = Modifier, isBetterWhenLower: Boolean = false) {
    val text = LocalFormats.current.change(trend.change) ?: return
    val color = when (trend.direction) {
        Trend.Direction.UP -> if (isBetterWhenLower) palette.red else palette.money
        Trend.Direction.DOWN -> if (isBetterWhenLower) palette.money else palette.red
        else -> palette.secondary
    }
    Row(modifier.clearAndSetSemantics { contentDescription = "$text compared with before" }, Arrangement.spacedBy(1.dp), Alignment.CenterVertically) {
        val size = (style.fontSize.value * 0.95f).dp
        when (trend.direction) {
            Trend.Direction.UP -> Symbol(R.drawable.ic_up_right, size = size, tint = color)
            Trend.Direction.DOWN -> Symbol(R.drawable.ic_down_right, size = size, tint = color)
            else -> {}
        }
        Text(text, color = color, style = style.medium.digits, maxLines = 1)
    }
}

/** Whether the person asked Android for less motion. */
@Composable
fun reducesMotion(): Boolean {
    val resolver = LocalContext.current.contentResolver
    return remember { android.provider.Settings.Global.getFloat(resolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/** The dot of people who are there right now. It pulses, unless the person asked for less motion. */
@Composable
fun LiveDot(modifier: Modifier = Modifier) {
    val color = palette.money
    val phase = if (reducesMotion()) {
        0f
    } else {
        val transition = rememberInfiniteTransition("live")
        transition.animateFloat(0f, 1f, infiniteRepeatable(tween(1600, easing = LinearOutSlowInEasing), RepeatMode.Restart), "pulse").value
    }
    Canvas(modifier.size(8.dp)) {
        drawCircle(color.copy(alpha = 0.35f * (1 - phase)), size.minDimension / 2 * (1 + 1.2f * phase))
        drawCircle(color)
    }
}

/** Figures of the period chosen before fade until the new ones arrive. */
@Composable
fun Modifier.outdated(isOutdated: Boolean): Modifier {
    val alpha by animateFloatAsState(if (isOutdated) 0.35f else 1f, tween(200), label = "outdated")
    return this.alpha(alpha)
}

/** Runs when this is on the screen or will be after a little more scrolling, so that what's far below isn't asked for in vain. */
@Composable
fun Modifier.onNear(action: () -> Unit): Modifier {
    var isNear by remember { mutableStateOf(false) }
    val height = LocalWindowInfo.current.containerSize.height
    return if (isNear) this else onGloballyPositioned { view ->
        if (!isNear && (height == 0 || view.boundsInWindowUnclipped() < height * 1.5f)) {
            isNear = true
            action()
        }
    }
}

private fun androidx.compose.ui.layout.LayoutCoordinates.boundsInWindowUnclipped(): Float = localToWindow(androidx.compose.ui.geometry.Offset.Zero).y

/** A gray shape where text will be. */
@Composable
fun Placeholder(sample: String, style: TextStyle, modifier: Modifier = Modifier) {
    Text(sample, modifier.semantics { hideFromAccessibility() }.testTag("loading").clip(RoundedCornerShape(6.dp)).background(palette.quaternary), Color.Transparent, style = style, maxLines = 1)
}

/** A share, as a bar behind a row's text. */
@Composable
fun BoxScope.ShareBar(share: Double, color: Color) {
    Box(Modifier.matchParentSize()) {
        if (share > 0) {
            Box(Modifier.fillMaxHeight().fillMaxWidth(share.coerceIn(0.0, 1.0).toFloat()).widthIn(min = 4.dp).clip(RoundedCornerShape(8.dp)).background(color.copy(alpha = 0.11f)))
        }
    }
}

@Composable
fun Line(modifier: Modifier = Modifier, start: Dp = 0.dp) = HorizontalDivider(modifier.padding(start = start), 0.5.dp, palette.separator)

/** A small figure with its name. */
class Fact(val title: String, val value: String, val trend: Trend = Trend.none, val isBetterWhenLower: Boolean = false)

@Composable
fun Facts(items: List<Fact>, modifier: Modifier = Modifier, width: Dp = 88.dp) {
    AdaptiveGrid(width * LocalDensity.current.fontScale, 12.dp, 12.dp, modifier.fillMaxWidth().padding(top = 4.dp)) {
        for (item in items) {
            Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
                FitText(item.title, Type.footnote, color = palette.secondary, smallest = 0.7f)
                FitText(item.value, Type.subheadline.semibold.digits, smallest = 0.7f)
                ChangeLabel(item.trend, Type.caption, isBetterWhenLower = item.isBetterWhenLower)
            }
        }
    }
}

/** Like an outline that only shows when chosen. */
fun Modifier.chosen(isChosen: Boolean, color: Color, shape: RoundedCornerShape): Modifier = if (isChosen) border(2.dp, color, shape) else this

/** A row that spreads its first part and keeps its last one whole. */
@Composable
fun SplitRow(modifier: Modifier = Modifier, spacing: Dp = 12.dp, end: @Composable () -> Unit, start: @Composable RowScope.() -> Unit) {
    Row(modifier.fillMaxWidth(), Arrangement.spacedBy(spacing), Alignment.CenterVertically) {
        Row(Modifier.weight(1f), Arrangement.spacedBy(spacing), Alignment.CenterVertically, content = start)
        end()
    }
}
