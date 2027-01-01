package com.crowdlinker.openrev.views

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventTimeoutCancellationException
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.Granularity
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sqrt

/** A bar can be made of parts in their own colors. */
class ChartPart(val value: Double, val color: Color)

/** One bucket of a chart. */
class ChartValue(val label: String, val value: Double, val parts: List<ChartPart> = emptyList())

/**
 * Where a chart's values go. It fits the data closely, and zero is always there: at the bottom, when there is nothing else to draw.
 */
internal class Scale(values: List<Double>) {
    private val least = minOf(0.0, values.minOrNull() ?: 0.0)
    private val most = maxOf(0.0, values.maxOrNull() ?: 0.0)
    val isEmpty = least == most
    private val room = (most - least) * 0.06
    val low = if (least < 0) least - room else 0.0
    val high = if (isEmpty) 1.0 else most + room

    /** About three round numbers. */
    val marks: List<Double> = if (isEmpty) emptyList() else {
        val raw = (high - low) / 3
        val power = 10.0.pow(floor(log10(raw)))
        val step = listOf(1.0, 2.0, 2.5, 5.0, 10.0).map { it * power }.minBy { abs(log10(it / raw)) }
        (ceil(low / step).toInt()..floor(high / step).toInt()).map { it * step }
    }

    fun share(value: Double): Float = ((value - low) / (high - low)).toFloat()
}

private class Look(val palette: Palette, val measurer: TextMeasurer, val style: TextStyle) {
    fun measure(text: String): TextLayoutResult = measurer.measure(text, style, maxLines = 1, softWrap = false)
}

@Composable
private fun look() = Look(palette, rememberTextMeasurer(64), Type.caption.copy(color = palette.secondary))

/**
 * Draws lines and labels at the trailing side, and returns the plot's rectangle: what's left.
 *
 * @param top room above the plot.
 */
private fun DrawScope.axis(look: Look, scale: Scale, axis: (Double) -> String, top: Float): Rect {
    val isRtl = layoutDirection == LayoutDirection.Rtl
    // Small numbers can round to the same text, such as "1" twice.
    val labels = scale.marks.map { it to axis(it) }.distinctBy { it.second }.map { (mark, text) -> mark to look.measure(text) }
    val gap = 6.dp.toPx()
    val side = labels.maxOfOrNull { it.second.size.width }?.let { it + gap } ?: 0f
    val bottom = size.height - look.measure("0").size.height - 6.dp.toPx()
    val plot = Rect(if (isRtl) side else 0f, top, if (isRtl) size.width else size.width - side, bottom)
    for ((mark, text) in labels) {
        val y = plot.bottom - scale.share(mark) * plot.height
        drawLine(look.palette.secondary.copy(alpha = 0.11f), Offset(plot.left, y), Offset(plot.right, y), 1.dp.toPx() / 1.5f)
        drawText(text, topLeft = Offset(if (isRtl) side - gap - text.size.width else plot.right + gap, y - text.size.height / 2f))
    }
    return plot
}

/** A label under the plot, kept inside it. */
private fun DrawScope.below(plot: Rect, x: Float, text: TextLayoutResult) {
    val left = (x - text.size.width / 2f).coerceIn(plot.left, maxOf(plot.left, size.width - text.size.width))
    drawText(text, topLeft = Offset(left, plot.bottom + 6.dp.toPx()))
}

/** A smooth line that never swings past its points (Fritsch and Carlson's monotone cubic). */
internal fun smooth(points: List<Offset>): Path = Path().apply {
    if (points.isEmpty()) return@apply
    moveTo(points[0].x, points[0].y)
    if (points.size < 3) {
        points.drop(1).forEach { lineTo(it.x, it.y) }
        return@apply
    }
    val slopes = points.zipWithNext { a, b -> if (b.x == a.x) 0f else (b.y - a.y) / (b.x - a.x) }
    val tangents = FloatArray(points.size) { index ->
        when (index) {
            0 -> slopes.first()
            points.lastIndex -> slopes.last()
            else -> if (slopes[index - 1] * slopes[index] <= 0) 0f else (slopes[index - 1] + slopes[index]) / 2
        }
    }
    slopes.forEachIndexed { index, slope ->
        if (slope == 0f) {
            tangents[index] = 0f
            tangents[index + 1] = 0f
        } else {
            val a = tangents[index] / slope
            val b = tangents[index + 1] / slope
            val length = a * a + b * b
            if (length > 9) {
                val factor = 3 / kotlin.math.sqrt(length)
                tangents[index] = factor * a * slope
                tangents[index + 1] = factor * b * slope
            }
        }
    }
    for (index in 0 until points.lastIndex) {
        val a = points[index]
        val b = points[index + 1]
        val third = (b.x - a.x) / 3
        cubicTo(a.x + third, a.y + tangents[index] * third, b.x - third, b.y - tangents[index + 1] * third, b.x, b.y)
    }
}

private fun DrawScope.area(line: Path, points: List<Offset>, plot: Rect, color: Color, strength: Float) {
    if (points.size < 2) return
    val shape = Path().apply {
        addPath(line)
        lineTo(points.last().x, plot.bottom)
        lineTo(points.first().x, plot.bottom)
        close()
    }
    drawPath(shape, Brush.verticalGradient(listOf(color.copy(alpha = strength), color.copy(alpha = 0.02f)), points.minOf { it.y }, plot.bottom))
}

/**
 * A figure over time. Touching it reads a bucket; the caller shows which. TalkBack reads it as something to adjust, bucket by bucket.
 *
 * @param unfinished the bucket that isn't over yet.
 * @param notes buckets that someone wrote a note about.
 */
@Composable
fun TimelineChart(
    values: List<ChartValue>, granularity: Granularity, isTotal: Boolean, color: Color, axis: (Double) -> String, selection: Int?, name: String, modifier: Modifier = Modifier,
    unfinished: Int? = null, notes: Set<Int> = emptySet(), tag: String = "chart", select: (Int?) -> Unit,
) {
    val formats = LocalFormats.current
    val look = look()
    val haptics = LocalHapticFeedback.current
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val large = isLargeText
    val onSelect by rememberUpdatedState<(Int?) -> Unit> { index ->
        if (index != selection) {
            if (index != null) haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
            select(index)
        }
    }
    val drawn = remember { Drawn() }
    val count = values.size
    val scale = Scale(values.map { it.value })
    val spoken = values.getOrNull(selection ?: (count - 1))

    Canvas(
        modifier
            .clearAndSetSemantics {
                contentDescription = name
                testTag = tag
                if (spoken != null) {
                    stateDescription = "${formats.bucket(spoken.label, granularity, long = true)}: ${axis(spoken.value)}"
                    if (count > 1) {
                        progressBarRangeInfo = ProgressBarRangeInfo((selection ?: (count - 1)).toFloat(), 0f..(count - 1).toFloat(), count - 2)
                        setProgress { place ->
                            onSelect(place.roundToInt().coerceIn(0, count - 1))
                            true
                        }
                    }
                }
            }
            .reading(count, isRtl, drawn) { onSelect(it) },
    ) {
        if (count == 0) return@Canvas
        val plot = axis(look, scale, axis, if (notes.isEmpty()) 4.dp.toPx() else 16.dp.toPx())
        drawn.plot = plot
        val step = plot.width / count
        fun x(position: Double): Float = if (isRtl) plot.right - ((position + 0.5) * step).toFloat() else plot.left + ((position + 0.5) * step).toFloat()
        fun y(value: Double): Float = plot.bottom - scale.share(value) * plot.height

        for (note in notes) {
            val at = x(note.toDouble())
            drawLine(look.palette.orange.copy(alpha = 0.7f), Offset(at, plot.top), Offset(at, plot.bottom), 1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(2.dp.toPx(), 3.dp.toPx())))
            flag(at, plot.top - 13.dp.toPx(), look.palette.orange)
        }

        // Half a bar's width, in buckets.
        val half = if (count > 31) 0.4 else 0.34
        val corner = CornerRadius((if (count > 31) 1.5.dp else 3.dp).toPx())
        fun bar(index: Int, from: Double, to: Double, paint: Color, rounded: Boolean) {
            val left = minOf(x(index - half), x(index + half))
            val top = minOf(y(from), y(to))
            val box = Size(abs(x(index + half) - x(index - half)), abs(y(from) - y(to)))
            if (rounded) drawRoundRect(paint, Offset(left, top), box, CornerRadius(minOf(corner.x, box.width / 2), minOf(corner.y, box.height / 2))) else drawRect(paint, Offset(left, top), box)
        }

        val hasBars = count <= 62 && (isTotal || values.any { it.parts.isNotEmpty() })
        if (hasBars) {
            values.forEachIndexed { index, item ->
                val strength = if (selection != null && selection != index) 0.3f else 1f
                if (item.parts.isEmpty()) {
                    bar(index, 0.0, item.value, color.copy(alpha = if (strength == 1f && index == unfinished) 0.45f else strength), true)
                } else {
                    var top = 0.0
                    for (part in item.parts) {
                        bar(index, top, top + part.value, part.color.copy(alpha = strength), false)
                        top += part.value
                    }
                }
            }
        } else {
            val points = values.mapIndexed { index, item -> Offset(x(index.toDouble()), y(item.value)) }
            val line = smooth(points)
            if (isTotal) area(line, points, plot, color, 0.28f)
            drawPath(line, color, style = Stroke(2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
        if (selection != null && selection in values.indices) {
            val at = x(selection.toDouble())
            drawLine(look.palette.secondary.copy(alpha = 0.3f), Offset(at, plot.top), Offset(at, plot.bottom), 1.dp.toPx())
            if (!hasBars) drawCircle(color, 4.5.dp.toPx(), Offset(at, y(values[selection].value)))
        }

        // A few buckets with room for their labels.
        val every = maxOf(1, ceil(count / (if (large) 2.0 else 5.0)).toInt())
        var index = if (count < 4) 0 else every / 2
        while (index < count) {
            below(plot, x(index.toDouble()), look.measure(formats.bucket(values[index].label, granularity)))
            index += every
        }
    }
}

/** A finger on a chart reads the bucket below it, and lets the page scroll when it moves up or down. */
private fun Modifier.reading(count: Int, isRtl: Boolean, drawn: Drawn, select: (Int?) -> Unit): Modifier = pointerInput(count, isRtl) {
    if (count == 0) return@pointerInput
    fun index(x: Float): Int {
        val share = (x - drawn.plot.left) / drawn.plot.width
        return floor((if (isRtl) 1 - share else share) * count).toInt().coerceIn(0, count - 1)
    }
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false)
        val moved = try {
            withTimeout(140) { awaitHorizontalTouchSlopOrCancellation(down.id) { change, _ -> change.consume() } ?: return@withTimeout null }
        } catch (_: PointerEventTimeoutCancellationException) {
            down // Held: that reads a bucket too.
        } ?: return@awaitEachGesture // Lifted, or the page scrolls.
        select(index(moved.position.x))
        while (true) {
            val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
            change.consume()
            if (!change.pressed) break
            select(index(change.position.x))
        }
        select(null)
    }
}

/** One bucket of a chart with dots. Nothing was measured when `value` is null. */
class DotValue(val label: String, val value: Double?, val color: Color)

/** A line across a chart, with a word above it. */
class Limit(val value: Double, val name: String, val color: Color)

/** A dot for each bucket in a color of its own, and the limits it's judged by. */
@Composable
fun DotChart(
    values: List<DotValue>, granularity: Granularity, limits: List<Limit>, axis: (Double) -> String, selection: Int?, name: String, modifier: Modifier = Modifier, tag: String = "chart",
    select: (Int?) -> Unit,
) {
    val formats = LocalFormats.current
    val look = look()
    val haptics = LocalHapticFeedback.current
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val large = isLargeText
    val onSelect by rememberUpdatedState<(Int?) -> Unit> { index ->
        if (index != selection) {
            if (index != null) haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
            select(index)
        }
    }
    val drawn = remember { Drawn() }
    val count = values.size
    val highest = maxOf((limits.maxOfOrNull { it.value } ?: 0.0) * 1.1, (values.mapNotNull { it.value }.maxOrNull() ?: 0.0) * 1.08)
    Canvas(
        modifier
            .clearAndSetSemantics {
                contentDescription = name
                testTag = tag
                values.getOrNull(selection ?: (count - 1))?.let { spoken ->
                    stateDescription = "${formats.bucket(spoken.label, granularity, long = true)}: ${spoken.value?.let(axis) ?: "nothing measured"}"
                    if (count > 1) {
                        progressBarRangeInfo = ProgressBarRangeInfo((selection ?: (count - 1)).toFloat(), 0f..(count - 1).toFloat(), count - 2)
                        setProgress { place ->
                            onSelect(place.roundToInt().coerceIn(0, count - 1))
                            true
                        }
                    }
                }
            }
            .reading(count, isRtl, drawn) { onSelect(it) },
    ) {
        if (count == 0) return@Canvas
        val labels = (listOf(0.0) + limits.map { it.value }).map { it to look.measure(axis(it)) }
        val gap = 6.dp.toPx()
        val side = labels.maxOf { it.second.size.width } + gap
        val bottom = size.height - look.measure("0").size.height - gap
        val plot = Rect(if (isRtl) side else 0f, 4.dp.toPx(), if (isRtl) size.width else size.width - side, bottom)
        drawn.plot = plot
        fun y(value: Double): Float = plot.bottom - (value / highest).toFloat() * plot.height
        fun x(index: Int): Float = ((index + 0.5f) * plot.width / count).let { if (isRtl) plot.right - it else plot.left + it }
        for ((value, text) in labels) {
            drawText(text, topLeft = Offset(if (isRtl) side - gap - text.size.width else plot.right + gap, (y(value) - text.size.height / 2f).coerceAtMost(size.height - text.size.height)))
        }
        drawLine(look.palette.secondary.copy(alpha = 0.11f), Offset(plot.left, plot.bottom), Offset(plot.right, plot.bottom), 1.dp.toPx() / 1.5f)
        val dashes = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 4.dp.toPx()))
        for (limit in limits) {
            val at = y(limit.value)
            drawLine(limit.color.copy(alpha = 0.6f), Offset(plot.left, at), Offset(plot.right, at), 1.dp.toPx(), pathEffect = dashes)
            val text = look.measure(limit.name)
            drawText(text, topLeft = Offset(if (isRtl) plot.right - text.size.width else plot.left, at - text.size.height - 1.dp.toPx()))
        }
        val points = values.mapIndexedNotNull { index, item -> item.value?.let { index to Offset(x(index), y(it)) } }
        drawPath(
            Path().apply { points.forEachIndexed { place, (_, at) -> if (place == 0) moveTo(at.x, at.y) else lineTo(at.x, at.y) } }, look.palette.secondary.copy(alpha = 0.3f),
            style = Stroke(1.5.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
        val small = if (count > 45) 2.dp else 3.5.dp
        for ((index, at) in points) drawCircle(values[index].color, (if (index == selection) 5.5.dp else small).toPx(), at)
        if (selection != null && selection in values.indices) {
            drawLine(look.palette.secondary.copy(alpha = 0.3f), Offset(x(selection), plot.top), Offset(x(selection), plot.bottom), 1.dp.toPx())
        }
        val every = maxOf(1, ceil(count / (if (large) 2.0 else 5.0)).toInt())
        var index = if (count < 4) 0 else every / 2
        while (index < count) {
            below(plot, x(index), look.measure(formats.bucket(values[index].label, granularity)))
            index += every
        }
    }
}

/** Where the values were drawn last, for finding the one under a finger. */
private class Drawn {
    var plot = Rect(0f, 0f, 1f, 1f)
}

private fun DrawScope.flag(x: Float, y: Float, color: Color) {
    val unit = 1.dp.toPx()
    translate(x - 4 * unit, y) {
        drawRoundRect(color, Offset.Zero, Size(1.4f * unit, 10 * unit), CornerRadius(unit))
        drawRoundRect(color, Offset(0.5f * unit, 0.5f * unit), Size(8 * unit, 5.6f * unit), CornerRadius(1.2f * unit))
    }
}

/** Today so far against the day before, both adding up hour by hour. */
@Composable
fun DayRaceChart(today: List<Glance.Sample>, yesterday: List<Glance.Sample>, color: Color, axis: (Double) -> String, modifier: Modifier = Modifier) {
    val formats = LocalFormats.current
    val look = look()
    val large = isLargeText
    val scale = Scale((today + yesterday).map { it.value })
    val hours = Glance.hours(today, yesterday)
    val spoken = "Today compared with yesterday, hour by hour"
    Canvas(
        modifier.clearAndSetSemantics {
            contentDescription = spoken
            val last = today.lastOrNull()
            // What both had added up to by now: the rest is in the headline.
            if (last != null) {
                val before = yesterday.lastOrNull { it.hour <= last.hour }
                stateDescription = "Today ${axis(last.value)}" + (before?.let { ", yesterday by then ${axis(it.value)}" } ?: "")
            }
        },
    ) {
        val isRtl = layoutDirection == LayoutDirection.Rtl
        val plot = axis(look, scale, axis, 6.dp.toPx())
        fun point(sample: Glance.Sample): Offset {
            val share = (sample.hour / hours).toFloat()
            return Offset(if (isRtl) plot.right - share * plot.width else plot.left + share * plot.width, plot.bottom - scale.share(sample.value) * plot.height)
        }
        fun line(points: List<Offset>) = Path().apply { points.forEachIndexed { index, it -> if (index == 0) moveTo(it.x, it.y) else lineTo(it.x, it.y) } }

        val before = yesterday.map(::point)
        drawPath(
            line(before), look.palette.secondary.copy(alpha = 0.3f),
            style = Stroke(1.5.dp.toPx(), cap = StrokeCap.Butt, pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 4.dp.toPx()))),
        )
        val now = today.map(::point)
        clipRect(plot.left - 4.dp.toPx(), 0f, plot.right + 4.dp.toPx(), size.height) {
            area(line(now), now, plot, color, 0.3f)
            drawPath(line(now), color, style = Stroke(2.5.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
            if (now.size > 1) drawCircle(color, 4.5.dp.toPx(), now.last())
        }
        for (hour in if (large) listOf(0, 12) else listOf(0, 6, 12, 18)) {
            val text = look.measure(formats.hour(hour))
            val at = point(Glance.Sample(hour.toDouble(), 0.0)).x
            val left = (if (isRtl) at - text.size.width else at).coerceIn(0f, size.width - text.size.width)
            drawText(text, topLeft = Offset(left, plot.bottom + 6.dp.toPx()))
        }
    }
}

private fun Formats.hour(hour: Int): String = bucket("2026-01-01T${hour.toString().padStart(2, '0')}", Granularity.HOUR)

/** The shape of the last days, without numbers. */
@Composable
fun Sparkline(values: List<Double>, modifier: Modifier = Modifier) {
    val color = palette.brand
    Canvas(modifier) {
        val highest = maxOf(1.0, values.maxOrNull() ?: 1.0)
        val gap = 2.dp.toPx()
        val width = (size.width - gap * (values.size - 1)) / maxOf(1, values.size)
        values.forEachIndexed { index, value ->
            val height = maxOf(2.dp.toPx(), (size.height * value / highest).toFloat())
            val place = if (layoutDirection == LayoutDirection.Rtl) values.lastIndex - index else index
            drawRoundRect(color.copy(alpha = if (index == values.lastIndex) 0.45f else 0.9f), Offset(place * (width + gap), size.height - height), Size(width, height), CornerRadius(1.5.dp.toPx()))
        }
    }
}
