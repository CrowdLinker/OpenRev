package com.crowdlinker.openrev.kit

import com.crowdlinker.openrev.kit.demo.DemoCatalog
import com.crowdlinker.openrev.kit.demo.DemoReports
import com.crowdlinker.openrev.kit.demo.DemoTransport
import com.crowdlinker.openrev.kit.demo.DemoWorld
import java.time.Duration
import java.time.Instant
import kotlin.math.abs
import kotlin.time.measureTimedValue
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DemoWorldTests {
    private val now = Instant.ofEpochSecond(1_797_964_800) // 22 December 2026, 19:00 UTC

    @Test
    fun isABelievableBusiness() {
        val (world, took) = measureTimedValue { DemoWorld(DemoCatalog.lumen, now) }
        val cut = now.toEpochMilli()
        val sales = world.sales.filter { it.time < cut }
        val month = sales.filter { it.time >= cut - 30 * DemoWorld.DAY }
        val visitors = world.visits.filter { it.start < cut && it.start >= cut - 30 * DemoWorld.DAY }.map { it.visitor }.toSet().size
        val new = month.filter { it.kind == DemoWorld.Sale.Kind.NEW && it.visitor != null }
        println(
            "visits ${world.visits.size} visitors ${world.visitorCount} sales ${sales.size} took $took; month: visitors $visitors new ${new.size} " +
                "renewals ${month.count { it.kind == DemoWorld.Sale.Kind.RENEWAL }} refunds ${month.count { it.isRefund }} revenue ${month.sumOf { it.revenue } / 100}",
        )
        assertTrue(new.size.toDouble() / visitors in 0.005..0.04)
        assertTrue(new.size > 80)
        assertTrue(sales.any { it.visitor == null })
        assertTrue(world.visits.all { it.pageCount in 1..8 && it.duration > 0 })
        assertTrue(world.sales.all { it.visitor == null || it.touchVisit >= 0 })
        println("shop ${DemoWorld(DemoCatalog.fable, now).sales.count { it.time >= cut - 30 * DemoWorld.DAY }}")
    }

    @Test
    fun daysStayTheSame() {
        val world = DemoWorld(DemoCatalog.fable, now)
        val later = DemoWorld(DemoCatalog.fable, now + Duration.ofDays(5))
        val again = DemoWorld(DemoCatalog.fable, now)
        assertEquals(world.visits.size, again.visits.size)
        assertTrue(world.visits.zip(again.visits).all { (a, b) -> a.sameAs(b) })
        // The same number of visits on a day a week ago, give or take growth: the curve is stretched over more days.
        fun visits(world: DemoWorld): Int {
            val from = now.toEpochMilli() - 7 * DemoWorld.DAY
            return world.firstVisit(from + DemoWorld.DAY) - world.firstVisit(from)
        }
        assertTrue(abs(visits(world) - visits(later)) < visits(world) / 8)
    }

    @Test
    fun someoneIsAlwaysOnline() = runBlocking {
        // Every hour of a day, the small ones too.
        for (hour in 0 until 24) {
            val date = Instant.ofEpochSecond(1_790_000_000L + hour * 3600)
            val client = Client(DemoTransport.address, DemoTransport.TOKEN, transport = DemoTransport(clock = { date }))
            for (website in DemoTransport.websites) {
                val live = client.load(Endpoints.realtime(website.id)).value
                assertTrue("${website.name} at $hour", live.visitors >= 3 && live.sessions.size >= 3)
                assertEquals(live.sessions.size, live.sessions.map { it.id }.toSet().size)
            }
        }
    }

    /** Finding someone by their id looks at all of them, in another way than ids are written. */
    @Test
    fun idsLeadBackToTheirNumber() {
        for (number in listOf(0, 1, 77, 9_999)) assertEquals(number, DemoWorld.number(DemoWorld.id("visitor", "demo-lumen", number), "visitor", "demo-lumen", 10_000))
        val other = DemoWorld.id("visitor", "demo-lumen", 10_000)
        assertTrue(Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}").matches(other))
        for (id in listOf(other, "", "nobody", other.take(8))) assertEquals(null, DemoWorld.number(id, "visitor", "demo-lumen", 10_000))
    }
}

class GoodDayTests {
    @Test
    fun areLate() {
        for (minute in 0 until 1440 step 37) {
            val now = Instant.ofEpochSecond(1_797_897_600L + minute * 60)
            val days = DemoCatalog.lumen.lateDays(now)
            assertEquals(21, days.map { it.variant }.toSet().size)
            val time = now.atZone(days[0].timeZone)
            assertEquals(18 to 38, time.hour to time.minute)
        }
    }

    /** Only a few: each takes a while. */
    @Test
    fun choosesTheBest() {
        val now = Instant.ofEpochSecond(1_797_897_600)
        val days = DemoCatalog.lumen.lateDays(now).take(3)
        assertEquals(days.maxOf { it.progress(now) }, DemoCatalog.best(days, now).progress(now), 0.0)
    }

    /**
     * The day in the iPhone app's App Store pictures (apps/ios/AppStore/screenshots), made on 24 December 2026 at 07:37 UTC.
     * All these figures can be read there: both apps make up the same business.
     */
    @Test
    fun isTheSameOnAnIPhone() {
        val now = Instant.parse("2026-12-24T07:37:00Z")
        val catalog = DemoCatalog.lumen.lateDays(now)[7]
        val world = DemoWorld(catalog, now)
        fun reports(period: String) = DemoReports(world, now.toEpochMilli(), mapOf("period" to period))

        val today = reports("today")
        val range = today.range
        val totals = today.overview(range.from, range.to)
        assertEquals(listOf<Any?>(240_100.0, 591), listOf(totals["revenue"], totals["visitors"]))
        val yesterday = today.overview(range.from - range.length, now.toEpochMilli() - range.length)
        assertEquals(listOf<Any?>(152_200.0, 548), listOf(yesterday["revenue"], yesterday["visitors"]))
        assertEquals(7, today.realtime()["visitors"])
        val sales = today.payments(6, 0).map { sale ->
            val time = Instant.ofEpochMilli(sale["ts"] as Long).atZone(catalog.timeZone)
            listOf(sale["name"], sale["amount"], sale["type"], sale["description"], sale["source"], "${time.hour}:${time.minute}").joinToString()
        }
        assertEquals(
            listOf(
                "Hana Popescu, 14900.0, new, Business, ChatGPT, 18:18", "Jonas Weber, 4900.0, renewal, Team, Google, 17:57", "Maya Tanaka, 1900.0, renewal, Solo, Newsletter, 17:24",
                "Felix Haddad, 4900.0, renewal, Team, GitHub, 16:55", "Samuel Murphy, 19000.0, new, Solo yearly, Newsletter, 16:28", "Hana Novak, 1900.0, renewal, Solo, ChatGPT, 16:23",
            ),
            sales,
        )

        val month = reports("30d")
        val figures = month.overview(month.range.from, month.range.to)
        assertEquals(listOf<Any?>(2_470_900.0, 6_679_100.0, 9_500.0, 1764), listOf("new_revenue", "renewal_revenue", "refunds", "payments").map(figures::get))
        assertEquals("17.7 20.8 47.7", listOf("visitors", "sessions", "pageviews").joinToString(" ") { "${((figures[it] as Int) / 100.0).rounded() / 10}" })
        assertEquals(8_910_000.0, (month.mrr()["summary"] as Map<*, *>)["mrr"] as Double, 5_000.0)
    }
}
