package com.crowdlinker.openrev.kit

import java.time.Instant
import kotlin.math.floor
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Reports that are about money as a whole. A server refuses them to people who can't see revenue.

/** What costs and profit are grouped by. Ad groups and ads are only known for connected ad accounts. */
enum class CostGroup(val code: String) {
    CHANNEL("channel"), SOURCE("source"), CAMPAIGN("utm_campaign"), AD_GROUP("ad_group"), AD("ad");

    companion object {
        /** What a visit says by itself. */
        val ofVisits = listOf(CHANNEL, SOURCE, CAMPAIGN)
    }
}

enum class AttributionModel(val code: String) {
    LAST_NON_DIRECT("last_non_direct"), LAST_TOUCH("last_touch"), FIRST_TOUCH("first_touch");

    companion object {
        fun of(code: String?): AttributionModel? = entries.firstOrNull { it.code == code }
    }
}

/** What new customers paid back of what they cost. */
data class Payback(
    /** Null without costs. */
    val costPerCustomer: Double?,
    /** 1 is all of it. Null without costs. */
    val share: Double?,
    /** Days after the first payment. Null when they haven't paid it all back. */
    val days: Long?,
) {
    companion object {
        fun read(c: JsonObject) = Payback(c.number("cost_per_customer"), c.number("paid_back"), c.count("payback_days"))
    }
}

data class ProfitNumbers(
    /** Sales and renewals, less refunds. */
    val revenue: Double,
    val newRevenue: Double,
    val renewalRevenue: Double,
    val refunds: Double,
    val cost: Double,
    val profit: Double,
    /** Revenue for each unit of cost. Null without costs. */
    val returnOnSpend: Double?,
    /** The same without renewals. */
    val newReturnOnSpend: Double?,
    val newCustomers: Long,
    /** All they have paid up to today. */
    val newCustomersRevenue: Double,
    val payback: Payback,
) {
    companion object {
        fun read(c: JsonObject) = ProfitNumbers(
            revenue = c.number("revenue") ?: 0.0, newRevenue = c.number("new_revenue") ?: 0.0, renewalRevenue = c.number("renewal_revenue") ?: 0.0,
            refunds = c.number("refunds") ?: 0.0, cost = c.number("cost") ?: 0.0, profit = c.number("profit") ?: 0.0, returnOnSpend = c.number("roas"),
            newReturnOnSpend = c.number("new_roas"), newCustomers = c.count("new_customers") ?: 0, newCustomersRevenue = c.number("new_customers_revenue") ?: 0.0,
            payback = Payback.read(c),
        )
    }
}

data class ProfitRow(
    val value: String,
    /** With sources: the channel the row is about. */
    val channel: String?,
    val meta: String?,
    /** The names at the ad platform, for connected accounts. */
    val adPlatform: String?,
    val campaign: String?,
    val adGroup: String?,
    val clicks: Long?,
    val impressions: Long?,
    val visitors: Long,
    val installs: Installs?,
    val note: Note?,
    val numbers: ProfitNumbers,
    val id: String,
) {
    val isUnattributed: Boolean get() = value == BreakdownRow.UNATTRIBUTED

    /** What keeps the row from being a comparison. */
    enum class Note(val code: String) {
        COSTS_WITHOUT_VISITS("costs_without_visits"), AD_GROUPS_NOT_TAGGED("ad_groups_not_tagged"), COSTS_WITHOUT_REVENUE("costs_without_revenue"),
        REVENUE_WITHOUT_COSTS("revenue_without_costs"), NOT_COMPARABLE("not_comparable")
    }

    /** App installs these ads led to. */
    data class Installs(
        /** Null when it isn't known which ones were theirs. */
        val installs: Long?,
        val costPerInstall: Double?,
        /** What these people have paid since. */
        val revenue: Double,
        val customers: Long,
        /** False when there may be more. */
        val isComplete: Boolean,
    )

    companion object {
        fun read(c: JsonObject) = ProfitRow(
            value = c.text("value") ?: "", channel = c.text("channel"), meta = c.text("meta"), adPlatform = c.text("ad_platform"), campaign = c.text("campaign"),
            adGroup = c.text("ad_group"), clicks = c.count("clicks"), impressions = c.count("impressions"), visitors = c.count("visitors") ?: 0,
            installs = c.child("app_installs")?.let { i ->
                Installs(i.count("installs"), i.number("cost_per_install"), i.number("revenue") ?: 0.0, i.count("customers") ?: 0, i.flag("complete"))
            },
            note = Note.entries.firstOrNull { it.code == c.text("note") }, numbers = ProfitNumbers.read(c),
            id = listOf("value", "channel", "ad_platform", "campaign_id", "ad_group_id", "ad_id").joinToString("\u0000") { c.text(it) ?: "" },
        )
    }
}

data class ProfitReport(
    val attribution: AttributionModel?,
    /** False when a filter is set that costs can't follow. */
    val includesCosts: Boolean,
    /** The filters that costs can't follow. */
    val unmatchedFilters: List<String>,
    /** Platforms whose costs come from a connected account. */
    val adPlatforms: List<String>,
    /** Costs that don't say what's filtered by. */
    val costsLeftOut: Double,
    /** Revenue whose visit has been deleted since, so no row has it. */
    val deletedVisitsRevenue: Double,
    val totals: ProfitNumbers,
    val rows: List<ProfitRow>,
    /** With those that aren't in `rows`. */
    val count: Long,
) {
    /** The website has costs to compare revenue with. */
    val hasCosts: Boolean get() = totals.cost > 0 || costsLeftOut > 0

    /** What the report can be grouped by here. */
    val groups: List<CostGroup>
        get() = CostGroup.ofVisits + listOfNotNull(CostGroup.AD_GROUP.takeIf { adPlatforms.isNotEmpty() }, CostGroup.AD.takeIf { "meta_ads" in adPlatforms })

    companion object {
        /** Reads the whole answer: the rows are its data, and the totals are next to them. */
        fun read(json: JsonElement): ProfitReport {
            val all = json.asObject()
            val rows = all.list("data", ProfitRow::read)
            return ProfitReport(
                attribution = AttributionModel.of(all.text("attribution")), includesCosts = all.flag("costs_included"), unmatchedFilters = all.texts("unmatched_filters"), adPlatforms = all.texts("ad_platforms"),
                costsLeftOut = all.number("costs_left_out") ?: 0.0, deletedVisitsRevenue = all.number("deleted_visits_revenue") ?: 0.0,
                totals = ProfitNumbers.read(all.child("totals") ?: throw UnreadableAnswer("No totals")), rows = rows, count = all.count("count") ?: rows.size.toLong(),
            )
        }
    }
}

// Do customers stay?

data class RetentionNumbers(
    /** People who bought for the first time, also those who bought only once. */
    val customers: Long,
    /** Those who subscribed. The months are about them. */
    val subscribers: Long,
    val months: List<Month>,
    /** Null when there are none to compare with. */
    val cost: Double?,
    val payback: Payback,
) {
    data class Month(
        val month: Int,
        /** Subscribers whose answer is known: they paid again, or left. */
        val asked: Long,
        val stillPaying: Long,
        /** Null when too few were asked. */
        val share: Double?,
        /** Their payment still covers this month. */
        val notAskedYet: Long,
        /** Of those: canceled already. */
        val canceled: Long,
        /** This month isn't over for them. */
        val tooEarly: Long,
    )

    companion object {
        fun read(c: JsonObject) = RetentionNumbers(
            customers = c.count("customers") ?: 0, subscribers = c.count("subscribers") ?: 0,
            months = c.list("months") { m ->
                Month(
                    m.count("month")?.toInt() ?: throw UnreadableAnswer("No month"), m.count("asked") ?: 0, m.count("still_paying") ?: 0, m.number("share"),
                    m.count("not_asked_yet") ?: 0, m.count("canceled") ?: 0, m.count("too_early") ?: 0,
                )
            },
            cost = c.number("cost"), payback = Payback.read(c),
        )
    }
}

data class RetentionRow(val value: String, val channel: String?, val meta: String?, val numbers: RetentionNumbers) {
    val id: String get() = "${channel ?: ""}\u0000$value"
    val isUnattributed: Boolean get() = value == BreakdownRow.UNATTRIBUTED

    companion object {
        fun read(c: JsonObject) = RetentionRow(c.text("value") ?: "", c.text("channel"), c.text("meta"), RetentionNumbers.read(c))
    }
}

data class RetentionReport(
    /** Which months the report is about, such as 1, 3, 6 and 12. */
    val months: List<Int>,
    /** A share needs this many people. */
    val fewestAsked: Long,
    val includesCosts: Boolean,
    /** When the first subscriber with a known source is asked, or was. Null without any. */
    val firstAnswerAt: Instant?,
    val total: RetentionNumbers,
    val rows: List<RetentionRow>,
    val count: Long,
) {
    /** Some month of some group can be read already. */
    val hasAnswers: Boolean get() = rows.any { row -> !row.isUnattributed && row.numbers.months.any { it.asked > 0 } }

    companion object {
        /** Reads the whole answer. */
        fun read(json: JsonElement): RetentionReport {
            val all = json.asObject()
            val rows = all.list("data", RetentionRow::read)
            return RetentionReport(
                months = (all["months"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.content?.toDoubleOrNull()?.toInt() },
                fewestAsked = all.count("min_asked") ?: 0, includesCosts = all.flag("costs_included"), firstAnswerAt = all.time("first_answer_at"),
                total = RetentionNumbers.read(all.child("total") ?: throw UnreadableAnswer("No total")), rows = rows, count = all.count("count") ?: rows.size.toLong(),
            )
        }
    }
}

// How much revenue has a source

data class Sales(val revenue: Double, val payments: Long) {
    companion object {
        fun read(c: JsonObject) = Sales(c.number("revenue") ?: 0.0, c.count("payments") ?: 0)
    }
}

data class TracedShare(
    val sales: Sales,
    /** What of it is credited to a visit. */
    val tracedRevenue: Double,
    /** Null without revenue. */
    val rate: Double?,
) {
    /** Rounded down, so that it's only 100% when nothing is missing. From the whole amounts: 0.29 × 100 is 28.999…. */
    val shown: Double?
        get() {
            if (rate == null || sales.revenue <= 0) return null
            fun of(parts: Double) = floor(tracedRevenue * parts / sales.revenue)
            return if (of(100.0) == 99.0) of(1000.0) / 1000 else of(100.0) / 100
        }

    companion object {
        fun read(c: JsonObject) = TracedShare(Sales.read(c), c.number("traced_revenue") ?: 0.0, c.number("rate"))
    }
}

data class TracedReport(
    val total: TracedShare,
    val firstPayments: TracedShare?,
    val renewals: TracedShare?,
    /** Why the rest has no source, biggest first. */
    val reasons: List<Reason>,
    /** Sales that no set-up could have traced: they aren't in the share. */
    val leftOut: List<LeftOut>,
) {
    data class Reason(
        /** The server's code for it. */
        val reason: String?,
        val provider: String,
        val sales: Sales,
        /** In the server's words. Null on servers that only have the code. */
        val label: String?,
        val why: String?,
        val fix: String?,
        /** A page that explains how, when there is one. */
        val guide: String?,
    )

    data class LeftOut(val kind: Kind, val sales: Sales) {
        enum class Kind(val code: String) {
            BEFORE_OPENREV("before_openrev"), OUTSIDE_WEBSITE("outside_website"), SET_BY_HAND("set_by_hand"), NOT_CHECKED("not_checked")
        }
    }

    companion object {
        fun read(json: JsonElement): TracedReport {
            val c = json.asObject()
            val leftOut = c.child("left_out")
            return TracedReport(
                TracedShare.read(c), c.child("first_payments")?.let(TracedShare::read), c.child("renewals")?.let(TracedShare::read),
                c.list("reasons") { Reason(it.text("reason"), it.text("provider") ?: "", Sales.read(it), it.text("label"), it.text("why"), it.text("fix"), it.text("guide")?.takeIf { url -> url.startsWith("https://") }) },
                LeftOut.Kind.entries.mapNotNull { kind -> leftOut?.child(kind.code)?.let { LeftOut(kind, Sales.read(it)) } }.filter { it.sales.payments > 0 },
            )
        }
    }
}

// Failed payments and refunds

data class FailedNumbers(
    /** People with a bill that failed, and those of them who have paid since. */
    val billPeople: Long,
    val billPaidLater: Long,
    /** People with a bill that's still open, and what they owe. */
    val openPeople: Long,
    val openAmount: Double,
    /** People whose first purchase failed, and those of them who bought after all. */
    val firstPeople: Long,
    val firstPaidLater: Long,
    val sales: Double,
    val refunds: Double,
    /** Null without sales. */
    val refundedShare: Double?,
) {
    companion object {
        fun read(c: JsonObject) = FailedNumbers(
            c.count("bill_people") ?: 0, c.count("bill_paid_later") ?: 0, c.count("open_people") ?: 0, c.number("open_amount") ?: 0.0, c.count("first_people") ?: 0,
            c.count("first_paid_later") ?: 0, c.number("sales") ?: 0.0, c.number("refunds") ?: 0.0, c.number("refunded_share"),
        )
    }
}

data class FailedReport(
    val total: FailedNumbers,
    val reasons: List<Reason>,
    val rows: List<Row>,
    val count: Long,
    /** First purchases over the day's limit: they're in no other number. */
    val aboveLimit: Long,
) {
    val isEmpty: Boolean get() = rows.isEmpty() && aboveLimit == 0L

    data class Reason(val reason: String?, val text: String, val billPeople: Long, val firstPeople: Long)

    data class Row(
        val value: String,
        val meta: String?,
        val numbers: FailedNumbers,
        /** The most common reason, in words. */
        val billReason: String?,
        val firstReason: String?,
    ) {
        val isUnattributed: Boolean get() = value == BreakdownRow.UNATTRIBUTED
    }

    companion object {
        /** Reads the whole answer. */
        fun read(json: JsonElement): FailedReport {
            val all = json.asObject()
            val rows = all.list("data") { Row(it.text("value") ?: "", it.text("meta"), FailedNumbers.read(it), it.text("bill_reason_text"), it.text("first_reason_text")) }
            return FailedReport(
                FailedNumbers.read(all.child("total") ?: throw UnreadableAnswer("No total")),
                all.list("reasons") { Reason(it.text("reason"), it.required("text"), it.count("bill_people") ?: 0, it.count("first_people") ?: 0) },
                rows, all.count("count") ?: rows.size.toLong(), all.count("above_limit") ?: 0,
            )
        }
    }
}
