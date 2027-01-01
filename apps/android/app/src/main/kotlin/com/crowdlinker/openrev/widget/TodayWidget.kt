package com.crowdlinker.openrev.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.DashPathEffect
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.graphics.createBitmap
import androidx.core.net.toUri
import androidx.datastore.preferences.core.Preferences
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.appWidgetBackground
import androidx.glance.appwidget.provideContent
import androidx.glance.appwidget.state.getAppWidgetState
import androidx.glance.background
import androidx.glance.currentState
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ContentScale
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.semantics.contentDescription
import androidx.glance.semantics.semantics
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextAlign
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import com.crowdlinker.openrev.MainActivity
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.Trend
import com.crowdlinker.openrev.model.DIRECT
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.formats
import com.crowdlinker.openrev.views.DarkPalette
import com.crowdlinker.openrev.views.LightPalette
import com.crowdlinker.openrev.views.Palette
import com.crowdlinker.openrev.views.namedColor
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlin.math.max

/** How a website's day goes, next to yesterday, on the home screen. */
class TodayWidget : GlanceAppWidget() {
    // Its chart is a picture, drawn for the size the widget has.
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val first = Widgets.content(context, WidgetSettings.of(getAppWidgetState(context, id)))
        provideContent {
            val settings = WidgetSettings.of(currentState<Preferences>())
            val changes by Widgets.changes.collectAsState()
            val content by produceState(first, settings, changes) { value = Widgets.content(context, settings) }
            GlanceView(content, settings.figure)
        }
    }
}

class TodayWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget = TodayWidget()

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        super.onUpdate(context, appWidgetManager, appWidgetIds)
        Widgets.start(context)
        Widgets.loadNow(context)
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        Widgets.stop(context)
    }
}

private fun color(of: (Palette) -> Color): ColorProvider = androidx.glance.color.ColorProvider(of(LightPalette), of(DarkPalette))

private val primary = color { it.primary }
private val secondary = color { it.secondary }
private val money = color { it.money }

private fun style(size: TextUnit, color: ColorProvider = primary, weight: FontWeight = FontWeight.Normal) = TextStyle(color, size, weight)

/** The figures, written out. */
private class Day(val content: GlanceContent.Figures, chosen: GlanceFigure, val formats: Formats, now: Instant) {
    val glance = content.glance
    val isMoney = chosen == GlanceFigure.REVENUE && glance.revenue != null
    val color = if (isMoney) money else color { it.brand }
    val title = if (isMoney) "Revenue today" else "Visitors today"
    val revenue = glance.revenue?.let { formats.money(it, content.currency) }
    val main = if (isMoney) revenue ?: "–" else formats.count(glance.visitors)
    val trend = if (isMoney) Trend(glance.revenue, glance.revenueBefore) else Trend(glance.visitors.toDouble(), glance.visitorsBefore?.toDouble())
    val today = if (isMoney) glance.revenueToday else glance.visitorsToday
    val yesterday = if (isMoney) glance.revenueYesterday else glance.visitorsYesterday

    /** Widgets are refreshed now and then. Figures older than an hour say from when they are. */
    val age = if (Duration.between(glance.date, now) > Duration.ofHours(1)) formats.time(glance.date, ZoneId.systemDefault()) else null
}

/** A widget at any size. */
@Composable
fun GlanceView(content: GlanceContent, figure: GlanceFigure, now: Instant = Instant.now()) {
    val context = LocalContext.current
    val size = LocalSize.current
    val open = Intent(Intent.ACTION_VIEW, content.link?.toUri(), context, MainActivity::class.java)
    val isLow = size.height < 140.dp
    val padding = if (isLow || size.width < 140.dp) 12.dp else 16.dp
    Box(
        GlanceModifier.fillMaxSize().appWidgetBackground().background(ImageProvider(R.drawable.widget_background)).clickable(actionStartActivity(open)).padding(padding),
        Alignment.Center,
    ) {
        when (content) {
            is GlanceContent.Message -> MessageGlance(content)
            is GlanceContent.Figures -> {
                val day = Day(content, figure, context.formats(), now)
                val room = DpSize(size.width - padding * 2, size.height - padding * 2)
                when {
                    size.width < 230.dp -> SmallGlance(day, isLow, room.width)
                    size.height < 230.dp -> MediumGlance(day, isLow, room)
                    else -> LargeGlance(day, room)
                }
            }
        }
    }
}

@Composable
private fun MainFigure(day: Day, largest: Int, width: Dp) {
    // Glance can't shrink text to fit, and a digit is a little over half as wide as it's high.
    val scale = LocalContext.current.resources.configuration.fontScale
    val fits = width.value / (day.main.length * 0.6f) / scale
    Text(day.main, style = style(fits.coerceIn(14f, largest.toFloat()).sp, weight = FontWeight.Bold), maxLines = 1)
}

/** An arrow, a percentage and a color, so it never depends on color alone. */
@Composable
private fun Change(day: Day, size: TextUnit) {
    val text = day.formats.change(day.trend.change) ?: return
    val (icon, color) = when (day.trend.direction) {
        Trend.Direction.UP -> R.drawable.ic_up_right to money
        Trend.Direction.DOWN -> R.drawable.ic_down_right to color { it.red }
        else -> null to secondary
    }
    Row(GlanceModifier.semantics { contentDescription = "$text compared with yesterday" }, verticalAlignment = Alignment.CenterVertically) {
        if (icon != null) {
            Image(ImageProvider(icon), null, GlanceModifier.size(size.value.dp), colorFilter = ColorFilter.tint(color))
            Spacer(GlanceModifier.width(2.dp))
        }
        Text(text, style = style(size, color, FontWeight.Medium), maxLines = 1)
    }
}

@Composable
private fun SiteName(name: String, modifier: GlanceModifier = GlanceModifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Box(GlanceModifier.size(18.dp), Alignment.Center) {
            // Android before 12 can't round corners of its own.
            Image(ImageProvider(R.drawable.widget_tile), null, GlanceModifier.fillMaxSize(), colorFilter = ColorFilter.tint(ColorProvider(namedColor(name))))
            Text(name.take(1).uppercase().ifEmpty { "•" }, style = style(10.sp, ColorProvider(Color.White), FontWeight.Bold))
        }
        Spacer(GlanceModifier.width(6.dp))
        Text(name, style = style(13.sp, weight = FontWeight.Medium), maxLines = 1)
    }
}

@Composable
private fun Online(day: Day) {
    val online = day.glance.online ?: 0
    if (day.age != null) {
        Text(day.age, GlanceModifier.semantics { contentDescription = "As of ${day.age}" }, style(11.sp, secondary), 1)
    } else if (online > 0) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Image(ImageProvider(R.drawable.widget_dot), null, GlanceModifier.size(6.dp), colorFilter = ColorFilter.tint(money))
            Spacer(GlanceModifier.width(5.dp))
            Text("${day.formats.count(online)} online", style = style(11.sp, weight = FontWeight.Medium), maxLines = 1)
        }
    }
}

@Composable
private fun SmallGlance(day: Day, isLow: Boolean, width: Dp) {
    Column(GlanceModifier.fillMaxSize()) {
        SiteName(day.content.name)
        Spacer(GlanceModifier.defaultWeight())
        if (!isLow) Text(day.title, style = style(12.sp, secondary), maxLines = 1)
        MainFigure(day, if (isLow) 24 else 34, width)
        Change(day, 12.sp)
        Spacer(GlanceModifier.defaultWeight())
        if (isLow) return@Column
        Row(GlanceModifier.fillMaxWidth()) {
            val other = if (day.isMoney) Phrase.visitors(day.glance.visitors, day.formats) else day.revenue
            Text(other.orEmpty(), GlanceModifier.defaultWeight(), style(12.sp, if (day.isMoney) primary else money, FontWeight.Medium), 1)
            if (day.age != null) Text(day.age, GlanceModifier.semantics { contentDescription = "As of ${day.age}" }, style(12.sp, secondary), 1)
        }
    }
}

@Composable
private fun MediumGlance(day: Day, isLow: Boolean, room: DpSize) {
    val side = minOf(140.dp, room.width * 0.48f)
    val height = room.height - if (day.age == null) 20.dp else 0.dp
    Row(GlanceModifier.fillMaxSize()) {
        Box(GlanceModifier.width(side)) { SmallGlance(day, isLow, side) }
        Spacer(GlanceModifier.width(14.dp))
        Column(GlanceModifier.defaultWeight(), horizontalAlignment = Alignment.End) {
            if (day.age == null) {
                Online(day)
                Spacer(GlanceModifier.height(6.dp))
            }
            Race(day, DpSize(room.width - side - 14.dp, height))
        }
    }
}

@Composable
private fun LargeGlance(day: Day, room: DpSize) {
    // What the rows around the chart need.
    val sources = if (room.height >= 260.dp) day.glance.sources else emptyList()
    val height = room.height - 150.dp - if (sources.isEmpty()) 0.dp else 15.dp + 23.dp * sources.size
    Column(GlanceModifier.fillMaxSize()) {
        Row(GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            SiteName(day.content.name, GlanceModifier.defaultWeight())
            Online(day)
        }
        Spacer(GlanceModifier.height(10.dp))
        Text(day.title, style = style(12.sp, secondary), maxLines = 1)
        Row(verticalAlignment = Alignment.Bottom) {
            MainFigure(day, 40, room.width - 80.dp)
            Spacer(GlanceModifier.width(8.dp))
            Box(GlanceModifier.padding(bottom = 6.dp)) { Change(day, 15.sp) }
        }
        if (height >= 30.dp) Box(GlanceModifier.fillMaxWidth().defaultWeight()) { Race(day, DpSize(room.width, height)) } else Spacer(GlanceModifier.defaultWeight())
        Spacer(GlanceModifier.height(10.dp))
        Row(GlanceModifier.fillMaxWidth()) {
            val facts = listOfNotNull(
                if (day.isMoney) "Visitors" to day.formats.count(day.glance.visitors) else day.revenue?.let { "Revenue" to it },
                day.glance.conversionRate?.let { "Conversion" to day.formats.percent(it) },
                day.glance.revenuePerVisitor?.let { "Per visitor" to day.formats.money(it, day.content.currency, Formats.MoneyStyle.REGULAR) },
            )
            for ((title, value) in facts) {
                Column(GlanceModifier.defaultWeight()) {
                    Text(title, style = style(11.sp, secondary), maxLines = 1)
                    Text(value, style = style(15.sp, weight = FontWeight.Medium), maxLines = 1)
                }
            }
        }
        if (sources.isEmpty()) return@Column
        Spacer(GlanceModifier.height(8.dp))
        Box(GlanceModifier.fillMaxWidth().height(1.dp).background(color { it.separator })) {}
        // Glance shows ten children of a column and drops the others, so these have their own.
        Column(GlanceModifier.fillMaxWidth()) {
            for (source in sources) {
                Row(GlanceModifier.fillMaxWidth().padding(top = 5.dp)) {
                    Text(source.name.ifEmpty { DIRECT }, GlanceModifier.defaultWeight(), style(13.sp), 1)
                    Text(day.formats.count(source.visitors), style = style(13.sp, secondary), maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun MessageGlance(message: GlanceContent.Message) {
    Column(GlanceModifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        Image(ImageProvider(message.icon), null, GlanceModifier.size(24.dp), colorFilter = ColorFilter.tint(secondary))
        Spacer(GlanceModifier.height(8.dp))
        Text(message.text, style = TextStyle(primary, 13.sp, textAlign = TextAlign.Center), maxLines = 5)
    }
}

/** Today's line next to yesterday's. Two pictures in one color each, so Android can give them the colors of light and dark. */
@Composable
private fun Race(day: Day, size: DpSize) {
    val metrics = LocalContext.current.resources
    val density = metrics.displayMetrics.density
    // Widgets may only take so much memory.
    val scale = minOf(density, 1000f / max(size.width.value, size.height.value))
    val width = (size.width.value * scale).toInt()
    val height = (size.height.value * scale).toInt()
    if (width < 10 || height < 10) return
    val isRtl = metrics.configuration.layoutDirection == View.LAYOUT_DIRECTION_RTL
    val hours = Glance.hours(day.today, day.yesterday)
    val most = max(1.0, (day.today + day.yesterday).maxOfOrNull { it.value } ?: 1.0)

    fun picture(draw: Canvas.((Glance.Sample) -> Pair<Float, Float>) -> Unit): Bitmap {
        val bitmap = createBitmap(width, height)
        val edge = 5 * scale
        Canvas(bitmap).draw { sample ->
            val x = edge + (sample.hour / hours).toFloat() * (width - 2 * edge)
            (if (isRtl) width - x else x) to height - edge - (sample.value / most).toFloat() * (height - 2 * edge)
        }
        return bitmap
    }

    fun line(samples: List<Glance.Sample>, place: (Glance.Sample) -> Pair<Float, Float>) = Path().apply {
        samples.forEachIndexed { index, sample ->
            val (x, y) = place(sample)
            if (index == 0) moveTo(x, y) else lineTo(x, y)
        }
    }

    fun pen(wide: Float) = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = android.graphics.Color.BLACK
        style = Paint.Style.STROKE
        strokeWidth = wide * scale
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }

    val before = picture { place ->
        val pen = pen(1.5f).apply {
            alpha = 128
            pathEffect = DashPathEffect(floatArrayOf(3 * scale, 4 * scale), 0f)
        }
        drawPath(line(day.yesterday, place), pen)
    }
    val now = picture { place ->
        if (day.today.size < 2) return@picture
        val path = line(day.today, place)
        val area = Path(path).apply {
            lineTo(place(day.today.last()).first, height.toFloat())
            lineTo(place(day.today.first()).first, height.toFloat())
            close()
        }
        val black = android.graphics.Color.BLACK
        drawPath(area, Paint(Paint.ANTI_ALIAS_FLAG).apply { shader = LinearGradient(0f, 0f, 0f, height.toFloat(), black and 0x4DFFFFFF, black and 0x05FFFFFF, Shader.TileMode.CLAMP) })
        drawPath(path, pen(2.5f))
        val (x, y) = place(day.today.last())
        drawCircle(x, y, 3.8f * scale, Paint(Paint.ANTI_ALIAS_FLAG))
    }
    Box(GlanceModifier.width(size.width).height(size.height)) {
        Image(ImageProvider(before), null, GlanceModifier.fillMaxSize(), ContentScale.FillBounds, ColorFilter.tint(color { if (it.isDark) Color(0xFFEBEBF5) else Color(0xFF3C3C43) }))
        Image(ImageProvider(now), null, GlanceModifier.fillMaxSize(), ContentScale.FillBounds, ColorFilter.tint(day.color))
    }
}
