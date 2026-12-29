package com.crowdlinker.openrev

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import android.widget.FrameLayout
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.core.graphics.createBitmap
import androidx.glance.appwidget.ExperimentalGlanceRemoteViewsApi
import androidx.glance.appwidget.GlanceRemoteViews
import androidx.glance.appwidget.testing.unit.runGlanceAppWidgetUnitTest
import androidx.glance.testing.unit.hasContentDescription
import androidx.glance.testing.unit.hasText
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.demo.DemoTransport
import com.crowdlinker.openrev.model.DIRECT
import com.crowdlinker.openrev.model.Site
import com.crowdlinker.openrev.model.accountStore
import com.crowdlinker.openrev.model.sites
import com.crowdlinker.openrev.widget.GlanceContent
import com.crowdlinker.openrev.widget.GlanceFigure
import com.crowdlinker.openrev.widget.GlanceView
import com.crowdlinker.openrev.widget.WidgetSettings
import com.crowdlinker.openrev.widget.Widgets
import java.io.File
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The widget at every size, and what it says when it has no figures. */
@RunWith(AndroidJUnit4::class)
class WidgetTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val glance: Glance = runBlocking { Glance.load(Site.placeholder.client, DemoTransport.websites[0].id) }
    private val figures = GlanceContent.Figures(glance, "Lumen", "USD", null)

    private val sizes = mapOf("low" to DpSize(150.dp, 110.dp), "small" to DpSize(160.dp, 160.dp), "medium" to DpSize(330.dp, 160.dp), "large" to DpSize(330.dp, 330.dp))

    @Test fun showsRevenueNextToYesterday() = runGlanceAppWidgetUnitTest {
        setContext(context)
        setAppWidgetSize(DpSize(330.dp, 330.dp))
        provideComposable { GlanceView(figures, GlanceFigure.REVENUE, glance.date) }
        onNode(hasText("Revenue today")).assertExists()
        onNode(hasText("${glance.online} online")).assertExists()
        onNode(hasContentDescription("compared with yesterday")).assertExists()
        onNode(hasText("Per visitor")).assertExists()
        for (source in glance.sources) onNode(hasText(source.name.ifEmpty { DIRECT })).assertExists()
    }

    @Test fun showsVisitorsWithoutTheRightToSeeRevenue() = runGlanceAppWidgetUnitTest {
        setContext(context)
        setAppWidgetSize(DpSize(160.dp, 160.dp))
        provideComposable { GlanceView(figures.copy(glance = glance.copy(revenue = null)), GlanceFigure.REVENUE, glance.date) }
        onNode(hasText("Visitors today")).assertExists()
        onNode(hasText("$")).assertDoesNotExist()
    }

    /** Figures older than an hour say from when they are. */
    @Test fun saysItsAge() = runGlanceAppWidgetUnitTest {
        setContext(context)
        setAppWidgetSize(DpSize(160.dp, 160.dp))
        provideComposable { GlanceView(figures, GlanceFigure.REVENUE, glance.date + Duration.ofHours(2)) }
        onNode(hasContentDescription("As of")).assertExists()
    }

    @Test fun saysWhyItHasNoFigures() = runBlocking {
        suspend fun text(settings: WidgetSettings, now: Instant = Instant.now()) = (Widgets.content(context, settings, now) as? GlanceContent.Message)?.text
        assertEquals("Open OpenRev to connect a website.", text(WidgetSettings()))
        val account = com.crowdlinker.openrev.kit.Account(address = DemoTransport.address, kind = com.crowdlinker.openrev.kit.Account.Kind.PERSON, websites = DemoTransport.websites)
        val store = context.accountStore()
        store.save(listOf(account))
        // Never another website instead of one that's gone: it could belong to someone else.
        assertTrue(text(WidgetSettings("gone/gone")).orEmpty().startsWith("This website is no longer connected"))
        val site = store.sites().first()
        store.save(glance, site.website, site.account)
        val content = Widgets.content(context, WidgetSettings(site.id))
        assertEquals(site.link, (content as GlanceContent.Figures).link)
        assertEquals("A new day begins.", text(WidgetSettings(site.id), Instant.now() + Duration.ofDays(1)))
    }

    @OptIn(ExperimentalGlanceRemoteViewsApi::class)
    private fun picture(content: GlanceContent, figure: GlanceFigure, size: DpSize, now: Instant): Bitmap {
        val views = runBlocking { GlanceRemoteViews().compose(context, size) { GlanceView(content, figure, now) }.remoteViews }
        val density = context.resources.displayMetrics.density
        val (width, height) = (size.width.value * density).toInt() to (size.height.value * density).toInt()
        val view = views.apply(context, FrameLayout(context))
        view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
        view.layout(0, 0, width, height)
        return createBitmap(width, height).also { view.draw(Canvas(it)) }
    }

    private fun draw(suffix: String) {
        val folder = File("../screenshots/jvm").apply { mkdirs() }
        fun save(name: String, picture: Bitmap) = folder.resolve("widget-$name$suffix.png").outputStream().use { picture.compress(Bitmap.CompressFormat.PNG, 100, it) }
        for ((name, size) in sizes) save(name, picture(figures, GlanceFigure.REVENUE, size, glance.date))
        save("visitors", picture(figures, GlanceFigure.VISITORS, sizes.getValue("small"), glance.date + Duration.ofHours(2)))
        save("message", picture(GlanceContent.Message("The server doesn't answer.", R.drawable.ic_cloud_off), GlanceFigure.REVENUE, sizes.getValue("small"), glance.date))
    }

    @Test fun everySizeLight() = draw("")
    @Test @Config(qualifiers = "+night") fun everySizeDark() = draw("-dark")
}
