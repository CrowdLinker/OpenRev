package com.crowdlinker.openrev.kit

import java.time.DayOfWeek
import java.time.Instant
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// When people come and buy, what changed after a note, and who installed the app.

data class TimingReport(
    /** Null without cookies, where everyone is new each day. */
    val newVisitors: Group?,
    val returning: Group?,
    /** Purchases that no visitor is known for. Null for people who can't see revenue. */
    val unknown: Buyers?,
    val renewalRevenue: Double?,
    val refunds: Double?,
    val visits: Hours?,
    /** Null for people who can't see revenue. */
    val purchases: Hours?,
) {
    data class Buyers(val revenue: Double, val payments: Long, val customers: Long)

    data class Group(
        val visitors: Long,
        /** Null for people who can't see revenue. */
        val buyers: Buyers?,
        val conversionRate: Double?,
        val revenuePerVisitor: Double?,
    )

    /** What there was in each hour of the week. */
    data class Hours(
        /** From which day it counts. */
        val fromDate: String?,
        /** Whether there's enough to see a pattern in, and if not, what's missing. */
        val isEnough: Boolean,
        val missing: Missing?,
        val total: Long,
        val amounts: Week,
        /** With purchases: what they brought. */
        val revenue: Week?,
        /** How many times each hour was in the range. */
        val times: Week,
    ) {
        enum class Missing(val code: String) { DAYS("days"), AMOUNT("amount") }

        /** What the week is about: what purchases brought, and how many people came. */
        val shown: Week get() = revenue ?: amounts

        /** The average of one such hour. */
        fun average(day: DayOfWeek, hour: Int): Double = times[day, hour].let { if (it > 0) shown[day, hour] / it else 0.0 }

        val highest: Double get() = DayOfWeek.entries.maxOf { day -> (0..23).maxOf { average(day, it) } }

        /** The weekday and the hour with the most. Whole rows and columns: a single hour of one day is often chance. */
        val busiest: Pair<DayOfWeek, Int>?
            get() = if (total == 0L || !isEnough) null else {
                DayOfWeek.entries.maxBy { day -> (0..23).sumOf { average(day, it) } } to (0..23).maxBy { hour -> DayOfWeek.entries.sumOf { average(it, hour) } }
            }
    }

    /** 24 numbers for each day, from Monday on. */
    data class Week(val days: List<List<Double>>) {
        operator fun get(day: DayOfWeek, hour: Int): Double = days.getOrNull(day.value - 1)?.getOrNull(hour) ?: 0.0

        companion object {
            fun read(c: JsonObject) = Week(DayOfWeek.entries.map { c.numbers(it.name.lowercase()) })
        }
    }

    companion object {
        private fun buyers(c: JsonObject) = c.number("revenue")?.let { Buyers(it, c.count("payments") ?: 0, c.count("customers") ?: 0) }

        private fun group(c: JsonObject) = Group(c.count("visitors") ?: 0, buyers(c), c.number("conversion_rate"), c.number("revenue_per_visitor"))

        private fun hours(c: JsonObject, key: String) = Hours(
            c.text("from_date"), c.flag("enough"), Hours.Missing.entries.firstOrNull { it.code == c.text("missing") }, c.count("total") ?: 0,
            Week.read(c.child(key) ?: throw UnreadableAnswer("No $key")), c.child("revenue")?.let(Week::read), Week.read(c.child("times") ?: throw UnreadableAnswer("No times")),
        )

        fun read(json: JsonElement): TimingReport {
            val c = json.asObject()
            val hours = c.child("hours") ?: throw UnreadableAnswer("No hours")
            return TimingReport(
                c.child("new")?.let(::group), c.child("returning")?.let(::group), c.child("unknown")?.let(::buyers), c.number("renewal_revenue"), c.number("refunds"),
                hours.child("visitors")?.let { attempt { hours(it, "visitors") } }, hours.child("payments")?.let { attempt { hours(it, "payments") } },
            )
        }
    }
}

// Before and after a note

/** What changed in the weeks after a note. */
data class NoteEffect(
    val note: Note,
    val state: State,
    /** The day there's something to see, when it's too early. */
    val lookAgain: String?,
    /** On each side. */
    val weeks: Long,
    val before: Days?,
    val after: Days?,
    val visitors: Result?,
    val isEstimated: Boolean,
    val goal: String?,
    /** The share of visitors who completed the goal. */
    val goalRate: Result?,
    val newSales: Result?,
    /** The share of visitors who bought something new. */
    val customers: Result?,
    val newRevenue: Amounts?,
    val refunds: Amounts?,
    /** Older payments are still being converted to another currency, so there are no amounts yet. */
    val isConverting: Boolean,
    /** In the same weeks. */
    val otherNotes: List<OtherNote>,
    val otherNotesLeftOut: Long,
    /** Why this isn't proof, in the server's words. */
    val caveat: String,
) {
    enum class State(val code: String) { READY("ready"), TOO_EARLY("too_early"), NO_BEFORE("no_before") }

    /** Days on the website's calendar, both included. */
    data class Days(val from: String, val to: String)

    data class Amounts(val before: Double, val after: Double)

    data class OtherNote(val id: String, val date: Instant, val text: String)

    sealed interface Result {
        data class Change(
            val before: Double,
            val after: Double,
            /** 0.25 is 25% more. Null when there was nothing before. */
            val change: Double?,
            /** Where the true change likely is. */
            val low: Double?,
            val high: Double?,
            /** How much it changes from week to week anyway. */
            val usual: Double?,
            val verdict: Verdict,
            /** It was already going that way. */
            val isOlder: Boolean,
        ) : Result

        /** The first one came on this day: before it, OpenRev may just not have known of them. */
        data class Unknown(val first: String) : Result
    }

    enum class Verdict(val code: String) { MORE("more"), LESS("less"), NONE("none"), TOO_LITTLE("too_little") }

    companion object {
        private fun result(c: JsonObject): Result? {
            c.text("first")?.let { return Result.Unknown(it) }
            val range = c.numbers("range").takeIf { it.size == 2 }
            return Result.Change(
                c.number("before") ?: return null, c.number("after") ?: return null, c.number("change"), range?.get(0), range?.get(1), c.number("usual"),
                Verdict.entries.firstOrNull { it.code == c.text("verdict") } ?: Verdict.TOO_LITTLE, c.flag("already"),
            )
        }

        private fun days(c: JsonObject) = Days(c.text("from") ?: "", c.text("to") ?: "")
        private fun amounts(c: JsonObject) = c.number("before")?.let { before -> c.number("after")?.let { Amounts(before, it) } }

        fun read(json: JsonElement): NoteEffect {
            val c = json.asObject()
            return NoteEffect(
                note = Note.read(c.child("note") ?: throw UnreadableAnswer("No note")),
                state = State.entries.firstOrNull { it.code == c.text("state") } ?: throw UnreadableAnswer("A state this app doesn't know"),
                lookAgain = c.text("look_again"), weeks = c.count("weeks") ?: 0, before = c.child("before")?.let(::days), after = c.child("after")?.let(::days),
                visitors = c.child("visitors")?.let(::result), isEstimated = c.flag("estimated"), goal = c.child("goal")?.text("name"), goalRate = c.child("goal")?.let(::result),
                newSales = c.child("new_sales")?.let(::result), customers = c.child("customers")?.let(::result), newRevenue = c.child("new_revenue")?.let(::amounts),
                refunds = c.child("refunds")?.let(::amounts), isConverting = c.flag("converting"),
                otherNotes = c.list("other_notes") { OtherNote(it.required("id"), it.requiredTime("ts"), it.text("text") ?: "") },
                otherNotesLeftOut = c.count("other_notes_left_out") ?: 0, caveat = c.text("caveat") ?: "",
            )
        }
    }
}

// App installs

enum class InstallGroup(val code: String) { CAMPAIGN("campaign"), AD_GROUP("ad_group"), AD("ad") }

data class InstallReport(
    val installs: Long,
    /** Of those: nothing is known about where they came from. */
    val unknown: Long,
    /** People who had the app before. */
    val reinstalls: Long,
    /** What these people have paid since. Null for people who can't see revenue. */
    val revenue: Double?,
    val customers: Long?,
    val rows: List<Row>,
    /** Apple's own totals. The same installs can be in the others, so they're never added up. */
    val appleTotals: List<AppleTotal>,
) {
    data class Row(
        /** How the source is known: `website`, `apple`, `none`… */
        val basis: String,
        val source: String?,
        val adPlatform: String?,
        val campaign: String?,
        val adGroup: String?,
        val ad: String?,
        val installs: Long,
        /** Of those, after a tap on an ad and after only seeing it. */
        val clicks: Long,
        val views: Long,
        val reinstalls: Long,
        val revenue: Double?,
        val customers: Long?,
        val id: String,
    )

    data class AppleTotal(val network: String, val sourceIdentifier: String?, val installs: Long, val views: Long, val redownloads: Long, val reengagements: Long)

    /** Most websites have no app. */
    val isEmpty: Boolean get() = installs == 0L && reinstalls == 0L && appleTotals.isEmpty()

    companion object {
        fun read(json: JsonElement): InstallReport {
            val c = json.asObject()
            return InstallReport(
                installs = c.count("installs") ?: throw UnreadableAnswer("No installs"), unknown = c.count("unknown") ?: 0, reinstalls = c.count("reinstalls") ?: 0,
                revenue = c.number("revenue"), customers = c.count("customers"),
                rows = c.list("rows") { r ->
                    Row(
                        r.text("basis") ?: "none", r.text("source"), r.text("ad_platform"), r.text("campaign") ?: r.text("campaign_id"), r.text("ad_group") ?: r.text("ad_group_id"),
                        r.text("ad") ?: r.text("ad_id"), r.count("installs") ?: 0, r.count("clicks") ?: 0, r.count("views") ?: 0, r.count("reinstalls") ?: 0, r.number("revenue"),
                        r.count("customers"),
                        listOf("basis", "source", "ad_platform", "campaign_id", "campaign", "ad_group_id", "ad_group", "ad_id", "ad").joinToString("\u0000") { r.text(it) ?: "" },
                    )
                },
                appleTotals = c.list("apple_totals") {
                    AppleTotal(
                        it.text("network") ?: "", it.text("source_identifier"), it.count("installs") ?: 0, it.count("views") ?: 0, it.count("redownloads") ?: 0,
                        it.count("reengagements") ?: 0,
                    )
                },
            )
        }
    }
}
