package com.crowdlinker.openrev.kit

import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TurnsTests {
    private val server = ServerAddress("https://example.com")
    private val body = """{"data":{"visitors":5}}"""

    private fun answer(timing: String? = null) = Response(200, body.encodeToByteArray(), if (timing == null) emptyMap() else mapOf("server-timing" to timing))

    /** Time passes only in the test. */
    private fun TestScope.turns() = Turns({ currentTime / 1000.0 }, { delay((it * 1000).toLong()) })

    @Test fun twoAtATimeForEachServer() = runTest {
        val turns = turns()
        val desk = List(5) { CompletableDeferred<Response>() }
        val asked = mutableListOf<Int>()
        fun ask(number: Int, at: ServerAddress = server) = async { runCatching { turns.take(at) { asked += number; desk[number].await() } } }
        val reports = (0..3).map { ask(it) }
        runCurrent()
        assertEquals(listOf(0, 1), asked)
        ask(4, ServerAddress("https://other.example"))
        runCurrent()
        assertEquals("Another server has turns of its own", listOf(0, 1, 4), asked)
        desk[0].complete(answer())
        runCurrent()
        assertEquals(listOf(0, 1, 4, 2), asked)
        // One that fails gives its turn back too.
        desk[1].completeExceptionally(NoAnswer(NoAnswer.Reason.TIMED_OUT))
        runCurrent()
        assertEquals(listOf(0, 1, 4, 2, 3), asked)
        for (left in 2..4) desk[left].complete(answer())
        assertEquals(1, reports.count { it.await().isFailure })
        assertEquals("A server that says nothing about its database is never waited for", 0L, currentTime)
    }

    @Test fun restsWhenTheDatabaseWorkedALot() = runTest {
        val turns = turns()
        turns.take(server) {
            delay(3_000)
            answer("cache;dur=1, db;dur=3000")
        }
        // 3 seconds of work, of which 2 are free: twice the other.
        turns.take(server) { answer("db;dur=0") }
        assertEquals(5_000L, currentTime)
        turns.take(server) { answer() }
        assertEquals(5_000L, currentTime)
        // Up to 2 seconds of work are free.
        turns.take(ServerAddress("https://other.example")) { answer("db;dur=2000") }
        turns.take(ServerAddress("https://other.example")) { answer() }
        assertEquals(5_000L, currentTime)
    }

    @Test fun someoneWhoLeavesNeverAsks() = runTest {
        val turns = turns()
        val desk = List(4) { CompletableDeferred<Response>() }
        val asked = mutableListOf<Int>()
        val reports = desk.indices.map { number -> launch { turns.take(server) { asked += number; desk[number].await() } } }
        runCurrent()
        reports[2].cancel()
        // Whoever leaves while being answered frees the place at once.
        reports[0].cancel()
        runCurrent()
        assertEquals(listOf(0, 1, 3), asked)
        desk[1].complete(answer())
        desk[3].complete(answer())
    }

    @Test fun someoneWhoLeavesDuringARestFreesTheirPlace() = runTest {
        val turns = turns()
        turns.take(server) { answer("db;dur=30000") }
        val gone = List(2) { launch { turns.take(server) { error("Never asked") } } }
        runCurrent()
        gone.forEach { it.cancel() }
        turns.take(server) { answer() }
        assertEquals("The rest is the same: 30 seconds of work, 2 of them free", 56_000L, currentTime)
    }

    /** The wait after "busy" isn't a turn, and signing out never waits for one. */
    @Test fun othersGoOnWhileOneWaits() = test {
        val turns = Turns()
        val waiting = CompletableDeferred<Unit>()
        val again = CompletableDeferred<Unit>()
        val methods = CopyOnWriteArrayList<String>()
        fun client(status: Int, block: CompletableDeferred<Response>? = null) = Client(
            server, "x", transport = { request ->
                methods += request.method
                if (again.isCompleted || status == 200) block?.await() ?: answer() else Response(status, "{}".encodeToByteArray(), mapOf("Retry-After" to "1"))
            }, turns = turns,
            retryDelay = {
                waiting.complete(Unit)
                again.await()
            },
        )
        val read = Endpoints.overview(Scope("a", Period.Today))
        val busy = List(2) { async { client(503).load(read) } }
        waiting.await()
        while (methods.size < 2) delay(5)
        assertEquals(5L, client(200).load(read).value.visitors)
        again.complete(Unit)
        busy.forEach { assertEquals(5L, it.await().value.visitors) }

        val desk = CompletableDeferred<Response>()
        val slow = List(2) { async { client(200, desk).load(read) } }
        while (methods.size < 7) delay(5)
        client(200).signOut()
        assertEquals("DELETE", methods.last())
        desk.complete(answer())
        slow.forEach { it.await() }
    }

    @Test fun readsTheHeader() {
        assertNull(Turns.databaseTime(null))
        assertNull(Turns.databaseTime("cdn;dur=9"))
        assertEquals(1.84, Turns.databaseTime("db;dur=1840"))
        assertEquals(0.02, Turns.databaseTime("cdn;dur=9, db;dur=20"))
    }

    @Test fun neverRestsLongerThanAMinute() {
        val pace = Pace()
        // Two long answers that come together.
        pace.worked(30.0, 100.0)
        pace.worked(30.0, 100.0)
        assertEquals(60.0, pace.rest(100.0), 0.0)
        assertEquals(30.0, pace.rest(130.0), 0.0)
        // Or a server that says anything at all, later or from the start.
        val endless = checkNotNull(Turns.databaseTime("db;dur=" + "9".repeat(400)))
        for (any in listOf(pace, Pace())) {
            any.worked(endless, 200.0)
            assertEquals(60.0, any.rest(200.0), 0.0)
            assertEquals(0.0, any.rest(260.0), 0.0)
        }
    }

    @Test fun twoLongAnswersAtOnceRestAMinute() = runTest {
        val turns = turns()
        val slow = List(2) {
            launch {
                turns.take(server) {
                    delay(30_000)
                    answer("db;dur=30000")
                }
            }
        }
        slow.forEach { it.join() }
        assertEquals(30_000L, currentTime)
        turns.take(server) { answer() }
        assertEquals(90_000L, currentTime)
    }
}
