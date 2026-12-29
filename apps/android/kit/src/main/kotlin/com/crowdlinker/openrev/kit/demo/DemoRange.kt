package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.kit.monday
import com.crowdlinker.openrev.kit.start
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** Date ranges and chart buckets, worked out as the server does (src/server/lib/time.ts). */
internal class DemoRange(query: Map<String, String>, private val timeZone: ZoneId, now: Long, first: Long) {
    class Bucket(val start: Long, val label: String)

    val period: String
    val from: Long
    val to: Long
    val interval: Granularity

    val length: Long get() = to - from

    init {
        val today = day(now)
        fun start(day: LocalDate): Long = day.start(timeZone).toEpochMilli()
        fun days(offset: Long): Long = start(today.plusDays(offset))
        val month = today.withDayOfMonth(1)

        var from = days(-6)
        var to = days(1)
        var period = query["period"] ?: "7d"
        val a = day(query["from"])
        val b = day(query["to"])
        if (a != null && b != null) {
            period = "custom"
            from = start(a)
            to = start(maxOf(a, b).plusDays(1))
        } else {
            when (period) {
                "today" -> from = days(0)
                "yesterday" -> {
                    from = days(-1)
                    to = days(0)
                }
                "24h" -> {
                    to = (now / HOUR + 1) * HOUR
                    from = to - 24 * HOUR
                }
                "30d" -> from = days(-29)
                "90d" -> from = days(-89)
                "wtd" -> from = start(today.monday)
                "mtd" -> from = start(month)
                "ytd" -> from = start(today.withDayOfYear(1))
                "12m" -> from = start(month.minusMonths(11))
                "all" -> from = start(day(minOf(first, now)))
                else -> period = "7d"
            }
        }

        val span = to - from
        var interval = when {
            span <= 2 * DemoWorld.DAY + HOUR -> Granularity.HOUR
            span <= 120 * DemoWorld.DAY -> Granularity.DAY
            span <= 400 * DemoWorld.DAY -> Granularity.WEEK
            else -> Granularity.MONTH
        }
        if (period == "12m" || (period == "all" && span > 400 * DemoWorld.DAY)) interval = Granularity.MONTH
        val asked = Granularity.of(query["interval"])
        if (asked != null && !(asked == Granularity.HOUR && span > 31 * DemoWorld.DAY) && !(asked == Granularity.DAY && span > 3 * 366 * DemoWorld.DAY)) interval = asked
        this.period = period
        this.from = from
        this.to = to
        this.interval = interval
    }

    /** The day of a moment on the website's calendar. */
    fun day(time: Long): LocalDate = Instant.ofEpochMilli(time).day(timeZone)

    fun buckets(): List<Bucket> {
        val buckets = mutableListOf<Bucket>()
        if (interval == Granularity.HOUR) {
            // When the clocks go back, an hour comes twice.
            val labels = mutableSetOf<String>()
            for (time in from until to step HOUR) {
                val hour = Instant.ofEpochMilli(time).atZone(timeZone).hour
                val label = "${day(time)}T${if (hour < 10) "0" else ""}$hour:00"
                if (labels.add(label)) buckets.add(Bucket(time, label))
            }
            return buckets
        }
        var day = day(from)
        while (true) {
            val start = day.start(timeZone).toEpochMilli()
            if (start >= to) return buckets
            val label = when (interval) {
                Granularity.WEEK -> day.monday
                Granularity.MONTH -> day.withDayOfMonth(1)
                else -> day
            }.toString()
            if (buckets.lastOrNull()?.label != label) buckets.add(Bucket(start, label))
            day = day.plusDays(1)
        }
    }

    companion object {
        private const val HOUR = 3_600_000L

        /** The bucket that a moment is in. */
        fun List<Bucket>.indexOf(time: Long): Int {
            val index = binarySearch { it.start.compareTo(time) }
            return if (index >= 0) index else maxOf(0, -index - 2)
        }
    }
}
