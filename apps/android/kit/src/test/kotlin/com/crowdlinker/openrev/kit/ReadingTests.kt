package com.crowdlinker.openrev.kit

import java.io.File
import java.time.Instant
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Answers at once, or only when it's told to. */
private class Desk(@Volatile var body: String?) : Transport {
    @Volatile
    private var gate: CompletableDeferred<Unit>? = null

    @Volatile
    var count = 0
        private set

    fun hold() { gate = CompletableDeferred() }
    fun release() {
        val open = gate
        gate = null
        open?.complete(Unit)
    }

    override suspend fun send(request: Request): Response {
        val gate = gate
        count += 1
        gate?.await()
        return ok(body ?: throw NoAnswer(NoAnswer.Reason.OFFLINE))
    }
}

/** What screens show while they read. */
class ReadingTests {
    private fun client(desk: Desk, folder: File, id: String = "one") = Client(ServerAddress("https://example.com"), "x", id, desk, ResponseCache(folder))
    private fun people(ids: IntRange) = """{"data":[${ids.joinToString(",") { """{"id":"v$it"}""" }}],"currency":"CHF"}"""

    /** Today, left open overnight: yesterday's total goes away before the server answers, not after. */
    @Test fun anotherDayEmptiesTheScreen() = test {
        for (period in listOf(Period.Today, Period.MonthToDate)) inFolder { folder ->
            var clock: () -> Instant = Instant::now
            val desk = Desk("""{"data":{"visitors":5}}""")
            val reading = Reading<Metrics> { clock() }
            val client = client(desk, folder)
            val endpoint = Endpoints.overview(Scope("a", period))
            reading.read(endpoint, client, utc)
            assertEquals(5L, reading.state.value.value?.visitors)

            desk.hold()
            // A minute later the figure stays while the next one is on its way.
            var next = launch { reading.read(endpoint, client, utc) }
            while (desk.count < 2) yield()
            assertEquals(5L, reading.state.value.value?.visitors)
            assertTrue(reading.state.value.isLoading)
            desk.release()
            next.join()
            assertFalse(reading.state.value.isLoading)

            desk.hold()
            clock = { later(days = 32) }
            next = launch { reading.read(endpoint, client, utc) }
            while (desk.count < 3) yield()
            assertNull(reading.state.value.value)
            desk.release()
            next.join()
            assertEquals(5L, reading.state.value.value?.visitors)
        }
    }

    @Test fun anotherPeriodsFiguresAreMarked() = test {
        inFolder { folder ->
            val desk = Desk("""{"data":{"visitors":5}}""")
            val reading = Reading<Metrics>()
            val week = Endpoints.overview(Scope("a", Period.Last7Days))
            val month = Endpoints.overview(Scope("a", Period.Last30Days))
            reading.read(week, client(desk, folder), utc)
            desk.hold()
            var next = launch { reading.read(month, client(desk, folder), utc) }
            while (desk.count < 2) yield()
            assertTrue(reading.state.value.isOutdated && reading.state.value.value != null)
            desk.body = null
            desk.release()
            next.join()
            assertTrue(reading.state.value.value == null && !reading.state.value.isOutdated && reading.state.value.problem == LoadProblem.Offline)

            reading.read(week, client(desk, folder), utc)
            assertTrue("Saved before", reading.state.value.isSaved && reading.state.value.value?.visitors == 5L && reading.state.value.problem == LoadProblem.Offline)

            desk.hold()
            next = launch { reading.read(week, client(desk, folder, "two"), utc) }
            while (desk.count < 4) yield()
            assertNull("Another key's", reading.state.value.value)
            desk.release()
            next.join()
        }
    }

    @Test fun comingBackKeepsAList() = test {
        inFolder { folder ->
            var clock: () -> Instant = Instant::now
            val desk = Desk(people(0 until 50))
            val list = PagedList<Visitor>({ clock() }) { it.id }
            val client = client(desk, folder)
            fun page(offset: Int) = Endpoints.visitors(Scope("a", Period.Last30Days), offset = offset)
            list.start(client, utc, page = ::page)
            // One came in on the server meanwhile, and pushed another onto this page.
            desk.body = people(49 until 80)
            list.more(client, ::page)
            assertEquals(80, list.state.value.items.size)
            assertFalse(list.state.value.hasMore)
            assertEquals("CHF", list.state.value.currency)

            list.start(client, utc, page = ::page)
            assertEquals("Back from a visitor's page", 80, list.state.value.items.size)
            assertEquals(2, desk.count)

            list.start(client, utc, refresh = 1, page = ::page)
            assertEquals("Someone asked for new ones", 31, list.state.value.items.size)
            clock = { later(seconds = 3600) }
            list.start(client, utc, refresh = 1, page = ::page)
            assertEquals("An hour later it's read again", 4, desk.count)
        }
    }

    @Test fun yesterdaysPeopleArentTodays() = test {
        inFolder { folder ->
            var clock: () -> Instant = Instant::now
            fun list() = PagedList<Visitor>({ clock() }) { it.id }
            val desk = Desk(people(0 until 3))
            val client = client(desk, folder)
            fun page(offset: Int) = Endpoints.visitors(Scope("a", Period.Today), offset = offset)
            val list = list()
            list.start(client, utc, page = ::page)
            desk.body = null

            val sameDay = list()
            sameDay.start(client, utc, page = ::page)
            assertEquals("Saved today", 3, sameDay.state.value.items.size)
            assertEquals(LoadProblem.Offline, sameDay.state.value.problem)
            clock = { later(days = 1) }
            for (old in listOf(list, list())) {
                old.start(client, utc, page = ::page)
                assertTrue(old.state.value.items.isEmpty())
                assertEquals(LoadProblem.Offline, old.state.value.problem)
            }
        }
    }

    /** While other filters load, an empty list doesn't say that there's nothing. */
    @Test fun anEmptyListAsksAgain() = test {
        lateinit var list: PagedList<Visitor>
        val loaded = mutableListOf<Boolean>()
        val client = Client(ServerAddress("https://a.example"), "x", "me", {
            loaded += list.state.value.hasLoaded
            Response(200, """{"status":"success","data":[]}""".encodeToByteArray())
        })
        list = PagedList { it.id }
        for (period in listOf(Period.Today, Period.Last30Days)) {
            list.start(client, utc) { offset -> Endpoints.visitors(Scope("a", period), offset = offset) }
            assertTrue(list.state.value.hasLoaded)
        }
        assertEquals(listOf(false, false), loaded)
    }
}
