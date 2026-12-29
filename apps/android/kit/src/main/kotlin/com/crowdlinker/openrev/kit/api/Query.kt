package com.crowdlinker.openrev.kit

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

// A day on the website's calendar, whatever the phone's time zone, is a `LocalDate`.

fun Instant.day(zone: ZoneId): LocalDate = atZone(zone).toLocalDate()
fun LocalDate.start(zone: ZoneId): Instant = atStartOfDay(zone).toInstant()

/** The first day of its week, which begins on Monday as on the server. */
val LocalDate.monday: LocalDate get() = with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))

/** Reads the date part of `2026-12-22` and `2026-12-22T15:00`. */
fun day(text: String?): LocalDate? {
    val parts = text?.take(10)?.split('-')?.map { it.toIntOrNull() ?: return null } ?: return null
    return if (parts.size == 3) runCatching { LocalDate.of(parts[0], parts[1], parts[2]) }.getOrNull() else null
}

sealed class Period(val code: String) {
    data object Today : Period("today")
    data object Yesterday : Period("yesterday")
    data object Last24Hours : Period("24h")
    data object Last7Days : Period("7d")
    data object Last30Days : Period("30d")
    data object Last90Days : Period("90d")
    data object WeekToDate : Period("wtd")
    data object MonthToDate : Period("mtd")
    data object YearToDate : Period("ytd")
    data object Last12Months : Period("12m")
    data object AllTime : Period("all")

    /** Both days are included. */
    data class Custom(val from: LocalDate, val to: LocalDate) : Period("custom")

    val parameters: List<Pair<String, String>>
        get() = if (this is Custom) listOf("from" to minOf(from, to).toString(), "to" to maxOf(from, to).toString()) else listOf("period" to code)

    /** Granularities that make a readable chart, the server's own choice first. The server refuses hours past 31 days. */
    val granularities: List<Granularity>
        get() = when (this) {
            Today, Yesterday, Last24Hours -> listOf(Granularity.HOUR)
            Last7Days, WeekToDate -> listOf(Granularity.DAY, Granularity.HOUR)
            Last30Days -> listOf(Granularity.DAY, Granularity.WEEK)
            MonthToDate -> listOf(Granularity.DAY, Granularity.HOUR, Granularity.WEEK)
            Last90Days -> listOf(Granularity.DAY, Granularity.WEEK, Granularity.MONTH)
            YearToDate, AllTime -> listOf(Granularity.MONTH, Granularity.WEEK, Granularity.DAY)
            Last12Months -> listOf(Granularity.MONTH, Granularity.WEEK)
            is Custom -> {
                val days = ChronoUnit.DAYS.between(minOf(from, to), maxOf(from, to)) + 1
                when {
                    days <= 2 -> listOf(Granularity.HOUR)
                    days <= 31 -> listOf(Granularity.DAY, Granularity.HOUR, Granularity.WEEK)
                    days <= 120 -> listOf(Granularity.DAY, Granularity.WEEK, Granularity.MONTH)
                    days <= 400 -> listOf(Granularity.WEEK, Granularity.MONTH, Granularity.DAY)
                    else -> listOf(Granularity.MONTH, Granularity.WEEK)
                }
            }
        }

    companion object {
        val presets: List<Period> by lazy {
            listOf(Today, Yesterday, Last24Hours, Last7Days, Last30Days, Last90Days, WeekToDate, MonthToDate, YearToDate, Last12Months, AllTime)
        }
    }
}

enum class ReportDimension(val code: String) {
    CHANNEL("channel"), SOURCE("source"), REFERRER("referrer"), CAMPAIGN("utm_campaign"), UTM_SOURCE("utm_source"), UTM_MEDIUM("utm_medium"),
    UTM_TERM("utm_term"), UTM_CONTENT("utm_content"), REF("ref"), PAGE("page"), ENTRY_PAGE("entry_page"), EXIT_PAGE("exit_page"), HOSTNAME("hostname"),
    OUTBOUND("outbound"), COUNTRY("country"), REGION("region"), CITY("city"), DEVICE("device"), BROWSER("browser"), OS("os"), GOAL("goal");

    companion object {
        fun of(code: String?): ReportDimension? = entries.firstOrNull { it.code == code }
    }
}

data class Filter(val dimension: ReportDimension, val match: Match, val values: List<String>) {
    enum class Match(val code: String) { IS("is"), IS_NOT("is_not"), CONTAINS("contains"), DOES_NOT_CONTAIN("not_contains") }

    constructor(dimension: ReportDimension, value: String) : this(dimension, Match.IS, listOf(value))

    val id: String get() = "${dimension.code} ${match.code} ${values.joinToString("|")}"
}

/** What a report covers: a website, a period and filters. */
data class Scope(
    /** Null with a website key, which only knows its own website. */
    val websiteId: String?,
    val period: Period,
    val filters: List<Filter> = emptyList(),
) {
    /** The same scope, narrowed. A filter that's already there isn't repeated. */
    fun filtered(filter: Filter): Scope = if (filter in filters || filters.size >= MAXIMUM_FILTERS) this else copy(filters = filters + filter)

    /** For what filters don't apply to. */
    val unfiltered: Scope get() = copy(filters = emptyList())

    /** The same without a filter, for the report of just that filter's value. */
    fun without(filter: Filter): Scope = copy(filters = filters.filter { it != filter })

    val parameters: List<Pair<String, String>>
        get() = buildList {
            websiteId?.let { add("websiteId" to it) }
            addAll(period.parameters)
            if (filters.isNotEmpty()) {
                val json = buildJsonArray {
                    for (filter in filters) add(buildJsonObject {
                        put("dim", filter.dimension.code)
                        put("op", filter.match.code)
                        putJsonArray("values") { filter.values.forEach { add(JsonPrimitive(it)) } }
                    })
                }
                add("filters" to json.toString())
            }
        }

    companion object {
        /** The server refuses more. */
        const val MAXIMUM_FILTERS = 10

        /** The server ignores a filter's further values. */
        const val MAXIMUM_VALUES = 20
    }
}
