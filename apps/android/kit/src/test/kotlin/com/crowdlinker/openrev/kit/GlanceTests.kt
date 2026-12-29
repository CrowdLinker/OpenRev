package com.crowdlinker.openrev.kit

import java.io.File
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.delay
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GlanceTests {
    private val zone = ZoneId.of("America/New_York")
    private val website = Website("a", "a.example", "A", zone, "USD")
    private val address = ServerAddress("https://example.com")

    // A Tuesday afternoon in New York.
    private val now = seconds(1_790_100_000L)

    /** A day that brings a visitor in the first hour, two in the second and so on, each with a dollar. */
    private inner class Day(private val before: suspend (Request) -> Unit = {}) : Transport {
        private val today = now.day(zone).start(zone)
        private val hours = Duration.between(today, now).toHours().toInt() + 1
        val visitors = hours * (hours + 1) / 2

        override suspend fun send(request: Request): Response {
            before(request)
            return ok(
                when {
                    request.path.endsWith("/overview") ->
                        """{"data":{"visitors":$visitors,"revenue":${visitors * 100},"conversion_rate":0.5,"revenue_per_visitor":100,"currency":"USD"},
                           "previous":{"visitors":7,"revenue":700},"previous_range":{"from":1,"to":2}}"""
                    request.path.endsWith("/timeseries") -> {
                        val start = if ("period=yesterday" in request.url) today.minusSeconds(86_400) else today
                        val points = (0 until 24).map { """{"start":${start.plusSeconds(it * 3600L).toEpochMilli()},"visitors":${it + 1},"revenue":${(it + 1) * 100}}""" }
                        """{"data":[${points.joinToString(",")}]}"""
                    }
                    request.path.endsWith("/breakdowns/source") -> """{"data":[{"value":"__unattributed__","visitors":0},{"value":"","visitors":4},{"value":"Google","visitors":3},
                        {"value":"X","visitors":2},{"value":"Bing","visitors":1}]}"""
                    request.path.endsWith("/realtime") -> """{"data":{"visitors":3,"sessions":[],"recent_events":[]}}"""
                    else -> throw IllegalArgumentException(request.url)
                },
            )
        }
    }

    private fun client(transport: Transport, cache: ResponseCache? = null) = Client(address, "x", "one", transport, cache)

    @Test fun readsTheDay() = test {
        val day = Day()
        val glance = Glance.load(client(day), website.id, now)
        val overview = client(day).load(Endpoints.overview(Scope(website.id, Period.Today)))
        assertEquals(day.visitors.toLong(), glance.visitors)
        assertEquals(overview.value.revenue, glance.revenue)
        assertEquals(overview.report.previous?.visitors, glance.visitorsBefore)
        assertEquals(700.0, glance.revenueBefore!!, 0.0)
        assertEquals("USD", glance.currency)
        // The lines end where the figures are: revenue adds up, and the last hour ends now.
        assertEquals(glance.revenue, glance.revenueToday.last().value)
        assertEquals(24.0, glance.revenueYesterday.last().hour, 0.0)
        val start = now.day(zone).start(zone)
        assertEquals(Duration.between(start, now).toMillis() / 3_600_000.0, glance.visitorsToday.last().hour, 0.001)
        assertEquals(listOf("", "Google", "X"), glance.sources.map { it.name })
        assertEquals(3L, glance.online)
    }

    /** For someone who can't see revenue there's no trace of it. */
    @Test fun hidesRevenue() = test {
        val glance = Glance.load(
            client(Transport { request ->
                if (request.path.endsWith("/overview")) ok("""{"data":{"visitors":5},"previous":{"visitors":7,"revenue":700}}""") else Day().send(request)
            }),
            website.id, now,
        )
        assertTrue(glance.revenue == null && glance.revenueBefore == null && glance.revenueToday.isEmpty() && glance.revenueYesterday.isEmpty())
        assertFalse(glance.visitorsToday.isEmpty())
    }

    @Test fun isOnlyTodaysUntilMidnight() {
        val midnight = now.day(zone).plusDays(1).start(zone)
        val glance = Glance(date = now, visitors = 5)
        assertTrue(glance.isToday(midnight.minusSeconds(1), zone))
        assertFalse(glance.isToday(midnight, zone))
    }

    @Test fun savesUntilTheAccountGoes() = test {
        inFolder { folder ->
            val store = AccountStore(folder, File(folder, "cache"), MemorySecrets())
            val account = Account(address = address, kind = Account.Kind.PERSON, websites = listOf(website))
            val glance = Glance(
                date = now, visitors = 7, revenue = 1200.0, revenueToday = listOf(Glance.Sample(1.0, 1200.0)), sources = listOf(Glance.Source("", 7)),
            )
            store.save(listOf(account))
            store.save(glance, website, account)
            assertEquals(glance, store.glance(website, account))
            // Another key may belong to someone who sees less.
            val other = Account(id = account.id, address = account.address, kind = Account.Kind.PERSON, websites = listOf(website))
            assertNull(store.glance(website, other))
            store.forgetAnswers(account)
            assertNull(store.glance(website, account))
        }
    }

    /** Only the totals answer. */
    @Test fun showsTotalsWithoutTheRest() = test {
        val glance = Glance.load(client(Day { if (!it.path.endsWith("overview")) throw NoAnswer(NoAnswer.Reason.TIMED_OUT) }), website.id)
        assertTrue(glance.visitors > 0 && glance.revenueToday.isEmpty() && glance.sources.isEmpty() && glance.online == null)
    }

    @Test fun failsWithoutTotals() = test {
        expect(LoadProblem.TimedOut) { Glance.load(client(Day { if (it.path.endsWith("overview")) throw NoAnswer(NoAnswer.Reason.TIMED_OUT) }), website.id) }
    }

    @Test fun longDaysFit() {
        assertEquals(24.0, Glance.hours(emptyList(), emptyList()), 0.0)
        assertEquals(25.0, Glance.hours(listOf(Glance.Sample(9.0, 1.0)), listOf(Glance.Sample(25.0, 3.0))), 0.0)
    }

    /** Only the totals answer in time. */
    @Test fun doesNotWaitForTheRest() = test {
        val start = Instant.now()
        val glance = Glance.load(client(Day { if (!it.path.endsWith("overview")) delay(60_000) }), website.id, patience = 200)
        assertNotNull(glance.revenue)
        assertTrue(glance.revenueToday.isEmpty())
        assertTrue(Duration.between(start, Instant.now()).seconds < 30)
    }

    @Test fun remembersWhatTheAppShowed() = test {
        inFolder { folder ->
            val client = client(Day(), ResponseCache(folder))
            assertNull(Glance.saved(client, website.id))
            val loaded = Glance.load(client, website.id, now)
            val saved = Glance.saved(client, website.id)!!
            assertEquals(loaded.revenue, saved.revenue)
            assertEquals(loaded.visitors, saved.visitors)
            assertEquals(loaded.sources, saved.sources)
            assertFalse(saved.revenueToday.isEmpty())
            assertNull(saved.online)
        }
    }
}
