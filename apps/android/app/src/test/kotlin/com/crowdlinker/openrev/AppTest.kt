package com.crowdlinker.openrev

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.crowdlinker.openrev.connect.CodeReader
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.MemorySecrets
import com.crowdlinker.openrev.kit.Origin
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Response
import com.crowdlinker.openrev.kit.ServerAddress
import com.crowdlinker.openrev.kit.Transport
import com.crowdlinker.openrev.kit.Website
import com.crowdlinker.openrev.model.AppModel
import com.crowdlinker.openrev.model.ReportSettings
import com.crowdlinker.openrev.model.formats
import com.crowdlinker.openrev.model.showShortcuts
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.screens.Journey
import com.crowdlinker.openrev.screens.Moment
import com.crowdlinker.openrev.screens.MomentKind
import com.crowdlinker.openrev.screens.Visit
import com.google.zxing.BarcodeFormat
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.qrcode.QRCodeWriter
import java.nio.file.Files
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** What the app decides by itself, without a server. */
@RunWith(AndroidJUnit4::class)
class AppTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    private suspend fun until(done: suspend () -> Boolean): Boolean {
        repeat(100) {
            if (done()) return true
            delay(50)
        }
        return false
    }

    /** Whoever may no longer see revenue has none of it left on their device: not in reports, nor in widgets. */
    @Test fun forgetsAmountsWithThePermission() = runBlocking {
        val folder = Files.createTempDirectory("app").toFile()
        val preferences = context.getSharedPreferences(folder.name, Context.MODE_PRIVATE)
        val scope = CoroutineScope(Dispatchers.Default)
        var body = """{"data":{"visitors":5,"revenue":12300}}"""
        val store = AccountStore(folder.resolve("accounts"), folder.resolve("cache"), MemorySecrets(), Transport { Response(200, body.encodeToByteArray()) })
        val app = AppModel(store, preferences, scope)
        val website = Website("a", "a.example", "A", ZoneId.of("UTC"), "USD")
        val site = checkNotNull(app.add(Account(address = ServerAddress.candidates("https://example.com").first(), kind = Account.Kind.PERSON, websites = listOf(website)), "ort_test"))

        val read = Endpoints.overview(site.scope(Period.Last7Days))
        app.learned(site.client.load(read).value, site)
        assertTrue(app.seesRevenue(site))
        assertEquals(12300.0, site.client.saved(read)?.value?.revenue)
        store.save(Glance(date = Instant.now(), visitors = 5, revenue = 12300.0), website, site.account)

        body = """{"data":{"visitors":5}}"""
        // Another report says so first: the saved one still has the amount.
        app.learned(site.client.load(Endpoints.overview(site.scope(Period.Today))).value, site)
        assertFalse(app.seesRevenue(site))
        assertTrue(until { site.client.saved(read) == null })
        assertTrue(until { store.glance(website, site.account)?.revenue == null })
        // After a restart too.
        assertFalse(AppModel(store, preferences, scope).seesRevenue(site))
    }

    /** The menu ticks what the charts show, also when the server chose something that isn't offered. */
    @Test fun periodMenuFollowsTheServer() {
        val settings = ReportSettings(Period.Last30Days)
        fun expect(offered: List<Granularity>, shown: Granularity) = assertEquals(offered to shown, settings.steps())
        val (day, week, month) = listOf(Granularity.DAY, Granularity.WEEK, Granularity.MONTH)
        expect(listOf(day, week), day)
        settings.shown = week
        expect(listOf(day, week), week)
        settings.shown = month
        expect(listOf(day, week, month), month)
        // A new choice counts until its answer is there.
        settings.choose(week)
        expect(listOf(day, week), week)
        settings.choose(Period.Today)
        expect(listOf(Granularity.HOUR), Granularity.HOUR)
    }

    @Test fun refundsHaveNoMinus() {
        fun title(json: String) = Payment.read(Json.parseToJsonElement(json) as JsonObject).title(Formats(), "USD")
        assertEquals("Refunded $49", title("""{"id":"1","ts":0,"type":"refund","revenue":-4900}"""))
        assertEquals("Paid $49.50", title("""{"id":"2","ts":0,"type":"new","revenue":4950}"""))
        assertEquals("Renewed for €49", title("""{"id":"3","ts":0,"type":"renewal","revenue":4900,"revenue_currency":"EUR"}"""))
    }

    /** A long journey starts with its newest visits, and a visit without steps still takes a line. */
    @Test fun shortensAJourney() {
        fun visit(id: String, steps: Int) = Visit(id, Instant.now(), null as Origin?, Duration.ZERO, List(steps) { Moment("$id$it", Instant.now(), MomentKind.PAGE, "/") })
        val visits = listOf(visit("a", 3), visit("b", 0), visit("c", 5), visit("d", 1))
        assertEquals(listOf(3, 0, 2), Journey.newest(visits, 6).map { it.moments.size })
        assertEquals(listOf("a", "b"), Journey.newest(visits, 4).map { it.id })
        assertEquals(listOf(3, 0, 5, 1), Journey.newest(visits, 80).map { it.moments.size })
        assertTrue(Journey.newest(emptyList(), 80).isEmpty())
    }

    // Android's own languages

    @Test fun writesDatesAndNumbersWithAndroid() {
        val formats = context.formats()
        assertEquals("Dec 3, 2026", formats.date(LocalDate.of(2026, 12, 3)))
        assertEquals("12.4K", formats.count(12_400))
        assertEquals("$1,234", formats.money(123_400.0, "USD"))
        val noon = Instant.parse("2026-12-03T15:04:00Z")
        assertEquals("3:04 PM", formats.time(noon, ZoneId.of("UTC")).replace('\u202F', ' '))
        assertEquals("United States", formats.country("US"))
    }

    // The scanner

    @Test fun readsCodesDarkAndLight() {
        val link = "openrev://connect?url=https%3A%2F%2Fstats.example.com&code=" + "ab".repeat(20)
        val matrix = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 400, 400)
        val pixels = IntArray(400 * 400) { if (matrix[it % 400, it / 400]) 0xFF000000.toInt() else 0xFFFFFFFF.toInt() }
        assertEquals(link, CodeReader().read(RGBLuminanceSource(400, 400, pixels)))
        assertEquals(link, CodeReader().read(RGBLuminanceSource(400, 400, IntArray(pixels.size) { pixels[it] xor 0xFFFFFF })))
        assertNull(CodeReader().read(RGBLuminanceSource(400, 400, IntArray(pixels.size) { -1 })))
    }

    // Shortcuts

    @Test fun offersWebsitesAsShortcuts() {
        val manager = context.getSystemService(android.content.pm.ShortcutManager::class.java)
        val app = AppModel(
            AccountStore(Files.createTempDirectory("a").toFile(), Files.createTempDirectory("b").toFile(), MemorySecrets()), context.getSharedPreferences("shortcuts", 0), CoroutineScope(Dispatchers.Default),
        )
        runBlocking { app.addDemo() }
        context.showShortcuts(app.sites)
        assertEquals(listOf("Lumen", "Fable & Clay", "Find a visitor"), manager.dynamicShortcuts.sortedBy { it.rank }.map { it.shortLabel.toString() })
        context.showShortcuts(emptyList())
        assertTrue(manager.dynamicShortcuts.isEmpty())
    }
}
