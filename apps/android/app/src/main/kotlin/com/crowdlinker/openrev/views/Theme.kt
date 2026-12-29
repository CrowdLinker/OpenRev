package com.crowdlinker.openrev.views

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.CrawlerCategory
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.model.AppModel
import com.crowdlinker.openrev.model.Metric
import com.crowdlinker.openrev.model.ReportSettings
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.Site
import com.crowdlinker.openrev.model.WindowModel

/** The iPhone app's colors, light and dark. */
@Immutable
class Palette(
    val isDark: Boolean,
    /** OpenRev's violet. */
    val brand: Color,
    /** Money is always this green, and nothing else is. */
    val money: Color,
    val page: Color,
    val card: Color,
    val primary: Color,
    val secondary: Color,
    val tertiary: Color,
    val quaternary: Color,
    val separator: Color,
    /** Behind segments and quiet buttons. */
    val fill: Color,
    val red: Color,
    val orange: Color,
    val cyan: Color,
    val gray: Color,
    /** What floats over the page: the tabs and the period. */
    val floating: Color,
    val thumb: Color,
)

val LightPalette = Palette(
    isDark = false, brand = Color(0xFF5B4CF5), money = Color(0xFF047857), page = Color(0xFFF2F2F7), card = Color.White, primary = Color.Black,
    secondary = Color(0x993C3C43), tertiary = Color(0x4D3C3C43), quaternary = Color(0x2E3C3C43), separator = Color(0x4A3C3C43), fill = Color(0x1F767680),
    red = Color(0xFFFF3B30), orange = Color(0xFFFF9500), cyan = Color(0xFF32ADE6), gray = Color(0xFF8E8E93), floating = Color(0xF7FCFCFE), thumb = Color.White,
)

val DarkPalette = Palette(
    isDark = true, brand = Color(0xFF8A78FF), money = Color(0xFF34D399), page = Color.Black, card = Color(0xFF1C1C1E), primary = Color.White,
    secondary = Color(0x99EBEBF5), tertiary = Color(0x4DEBEBF5), quaternary = Color(0x2EEBEBF5), separator = Color(0x99545458), fill = Color(0x3D767680),
    red = Color(0xFFFF453A), orange = Color(0xFFFF9F0A), cyan = Color(0xFF64D2FF), gray = Color(0xFF8E8E93), floating = Color(0xF72A2A2D), thumb = Color(0xFF636366),
)

fun Palette.channel(name: String): Color = when (name) {
    "Organic Search" -> Color(0.23f, 0.51f, 0.96f)
    "Paid Search" -> Color(0.11f, 0.31f, 0.85f)
    "Organic Social" -> Color(0.93f, 0.28f, 0.60f)
    "Paid Social" -> Color(0.75f, 0.09f, 0.36f)
    "AI" -> Color(0.55f, 0.36f, 0.96f)
    "Email" -> Color(0.96f, 0.62f, 0.04f)
    "Referral" -> Color(0.06f, 0.73f, 0.51f)
    "Affiliate" -> Color(0.08f, 0.72f, 0.65f)
    "Display" -> Color(0.98f, 0.45f, 0.09f)
    "Paid Other" -> Color(0.94f, 0.27f, 0.27f)
    else -> gray
}

fun Palette.color(metric: Metric): Color = if (metric.isMoney) money else brand

fun Palette.color(category: CrawlerCategory?): Color = when (category) {
    CrawlerCategory.TRAINING -> brand
    CrawlerCategory.SEARCH -> cyan
    CrawlerCategory.ASSISTANT -> orange
    CrawlerCategory.SEARCH_ENGINE, null -> gray
}

/** The color of someone or something without a picture, always the same for a name. */
fun namedColor(name: String): Color {
    val hash = name.codePoints().toArray().fold(7u) { hash, point -> hash * 31u + point.toUInt() }
    return Color.hsv((hash % 360u).toFloat(), 0.55f, 0.72f)
}

/** A little lighter at the top. */
fun Color.gradient(): Brush = Brush.verticalGradient(listOf(lerp(this, Color.White, 0.2f), this))

@OptIn(ExperimentalTextApi::class)
private fun inter(size: Float) = FontFamily(
    listOf(FontWeight.Normal, FontWeight.Medium, FontWeight.SemiBold, FontWeight.Bold).map { weight ->
        Font(R.font.inter, weight, variationSettings = FontVariation.Settings(FontVariation.weight(weight.weight), FontVariation.Setting("opsz", size)))
    },
)

private val Text = inter(14f)
private val Display = inter(32f)

/** Text styles with the iPhone's names and sizes. */
object Type {
    private fun style(size: Int, line: Int, weight: FontWeight = FontWeight.Normal, family: FontFamily = Text, spacing: Double = -0.012) = TextStyle(
        fontFamily = family, fontSize = size.sp, lineHeight = line.sp, fontWeight = weight, letterSpacing = spacing.em, platformStyle = PlatformTextStyle(includeFontPadding = false),
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )

    val headlineFigure = style(52, 60, FontWeight.Bold, Display, -0.02)
    val largeTitle = style(34, 41, FontWeight.Bold, Display, -0.02)
    val title2 = style(22, 28, FontWeight.SemiBold, Display, -0.015)
    val title3 = style(20, 25, FontWeight.SemiBold, Display, -0.012)
    val headline = style(17, 22, FontWeight.SemiBold)
    val body = style(16, 22)
    val subheadline = style(15, 20)
    val footnote = style(13, 18, spacing = -0.005)
    val caption = style(12, 16, spacing = 0.0)
    val caption2 = style(11, 14, spacing = 0.0)
}

val TextStyle.medium: TextStyle get() = copy(fontWeight = FontWeight.Medium)
val TextStyle.semibold: TextStyle get() = copy(fontWeight = FontWeight.SemiBold)
val TextStyle.bold: TextStyle get() = copy(fontWeight = FontWeight.Bold)

/** Digits that are all as wide, so figures don't jump. */
val TextStyle.digits: TextStyle get() = copy(fontFeatureSettings = "tnum")

val LocalPalette = staticCompositionLocalOf { LightPalette }
val LocalApp = staticCompositionLocalOf<AppModel> { error("No app") }
val LocalWindow = staticCompositionLocalOf<WindowModel> { error("No window") }
val LocalSite = compositionLocalOf { Site.placeholder }
val LocalSettings = staticCompositionLocalOf<ReportSettings> { error("No settings") }
val LocalFormats = compositionLocalOf { Formats() }

/** The currency of the answer that's shown. The website's own can have changed since the app last asked. */
val LocalCurrency = compositionLocalOf<String?> { null }

/** Room for a sidebar and columns. */
val LocalIsWide = compositionLocalOf { false }

/** Opens the screen of a route on top of this one. Null where there's no such place: rows don't act then. */
val LocalGo = staticCompositionLocalOf<(Route) -> Unit> { {} }

val palette: Palette
    @Composable @ReadOnlyComposable
    get() = LocalPalette.current

/** Text so large that rows need another shape. */
val isLargeText: Boolean
    @Composable @ReadOnlyComposable
    get() = LocalDensity.current.fontScale >= 1.5f

@Composable
fun OpenRevTheme(isDark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val palette = if (isDark) DarkPalette else LightPalette
    val raised = if (isDark) Color(0xFF2C2C2E) else Color.White
    val base = if (isDark) darkColorScheme() else lightColorScheme()
    val colors = base.copy(
        primary = palette.brand, onPrimary = Color.White, primaryContainer = palette.brand, onPrimaryContainer = Color.White, secondary = palette.brand, tertiary = palette.brand,
        secondaryContainer = palette.brand.copy(alpha = 0.16f), onSecondaryContainer = palette.primary, background = palette.page, onBackground = palette.primary,
        surface = palette.page, onSurface = palette.primary, onSurfaceVariant = if (isDark) Color(0xFFA0A0A6) else Color(0xFF6C6C72), surfaceTint = Color.Transparent,
        surfaceContainerLowest = palette.page, surfaceContainerLow = palette.page, surfaceContainer = raised, surfaceContainerHigh = raised, surfaceContainerHighest = raised,
        outline = palette.separator, outlineVariant = palette.separator, error = palette.red, onError = Color.White,
    )
    val typography = Typography().run {
        copy(
            bodyLarge = Type.body, bodyMedium = Type.subheadline, bodySmall = Type.footnote, labelLarge = Type.subheadline.medium, labelMedium = Type.caption.medium,
            labelSmall = Type.caption2.medium, titleLarge = Type.title3, titleMedium = Type.headline, titleSmall = Type.subheadline.medium, headlineLarge = Type.largeTitle,
            headlineMedium = Type.title2, headlineSmall = Type.title2,
        )
    }
    MaterialTheme(colors, typography = typography) { CompositionLocalProvider(LocalPalette provides palette, content = content) }
}
