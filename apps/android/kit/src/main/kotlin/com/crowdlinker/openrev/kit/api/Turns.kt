package com.crowdlinker.openrev.kit

import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

/**
 * Lets an app's reports take turns: two at a time for each OpenRev, with rests when it says that its database had a lot of
 * work (docs/api, "Busy websites"). Asking for more at once doesn't get them sooner, and could cost the website visits.
 *
 * @param now seconds since any moment, from a clock that nobody sets: a rest must not grow when the device's time changes.
 */
class Turns internal constructor(
    private val now: () -> Double = { System.nanoTime() / 1e9 },
    private val sleep: suspend (Double) -> Unit = { delay((it * 1000).toLong() + 1) },
) {
    private class Line {
        val places = Semaphore(AT_ONCE)
        private val pace = Pace()

        fun worked(seconds: Double, now: Double) = synchronized(pace) { pace.worked(seconds, now) }
        fun rest(now: Double) = synchronized(pace) { pace.rest(now) }
    }

    private val lines = ConcurrentHashMap<ServerAddress, Line>()

    /** Asks when it's this request's turn. The turn ends with the answer, an error, or when whoever wanted it is gone. */
    internal suspend fun take(server: ServerAddress, ask: suspend () -> Response): Response {
        val line = lines.getOrPut(server) { Line() }
        return line.places.withPermit {
            // The other turn may add to the rest meanwhile.
            while (true) {
                val rest = line.rest(now())
                if (rest <= 0) break
                sleep(rest)
            }
            ask().also { answer -> databaseTime(answer.header("Server-Timing"))?.let { line.worked(it, now()) } }
        }
    }

    companion object {
        /** For the whole process: the app and its widget ask the same servers. */
        val shared = Turns()
        internal const val AT_ONCE = 2
        private val database = Regex("""(?:^|,)\s*db;dur=(\d+)""")

        /** `db;dur=1840`: how long the server's database worked for an answer, in seconds. */
        internal fun databaseTime(timing: String?): Double? = timing?.let(database::find)?.let { it.groupValues[1].toDouble() / 1000 }
    }
}

/**
 * How long to leave a database alone: twice as long as it worked, once that's more than 2 seconds. The same rule as in
 * src/shared/pace.ts, but never longer than a minute, whatever a server says: someone is waiting. Times are in seconds.
 */
internal class Pace {
    /** When the database has had its rest for everything so far, and when the last work was done. */
    private var rested = Double.NEGATIVE_INFINITY
    private var last = Double.NEGATIVE_INFINITY

    /** Adds work that was done just now. Only the time in between was a rest. */
    fun worked(seconds: Double, now: Double) {
        val most = FREE * REST + LONGEST
        // This much work already takes the longest rest. A server could also say a number without an end.
        val work = minOf(seconds, most)
        rested = minOf(maxOf(rested, now - work) + minOf(work, maxOf(0.0, now - last)) + work * REST, now + most)
        last = now
    }

    fun rest(now: Double): Double = maxOf(0.0, rested - now - FREE * REST)

    private companion object {
        const val FREE = 2.0
        const val REST = 2.0
        const val LONGEST = 60.0
    }
}
