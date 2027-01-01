package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.rounded
import com.crowdlinker.openrev.kit.start
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import java.util.BitSet
import java.util.TreeMap
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.sign
import kotlin.math.sqrt

// The reports that compare or explain: profit, customers who stay, revenue with a source, who comes back and when, and what
// changed after a note. They follow the server's definitions (profit.ts, customer-retention.ts, traced.ts, timing.ts,
// before-after.ts), and the tests in `server` check that both give the same figures.

// What the ads cost

internal class DemoCost(val day: LocalDate, val start: Long, val source: Int, val amount: Double)

/** The ads' costs of the days that begin in a range, a bill for each day. */
internal fun DemoWorld.costs(from: Long, to: Long): List<DemoCost> = DemoOutside(this).days(from, to).flatMap { day ->
    val date = Instant.ofEpochMilli(day).atZone(catalog.timeZone).toLocalDate()
    // On a normal day now, by the source they're for.
    val daily = if (catalog.id == DemoCatalog.lumen.id) listOf(2 to 4900.0, 13 to 2900.0) else listOf(2 to 3600.0)
    daily.map { (source, amount) ->
        val random = DemoRandom(DemoRandom.day(day) + source.toULong())
        val growth = maxOf(0.25, 1 - (horizon - day).toDouble() / DemoWorld.DAY / 600)
        DemoCost(date, day, source, (amount * growth * (0.75 + random.unit() * 0.5)).rounded())
    }
}

/** Why nothing says where a sale came from. Null when something does. */
internal fun untraced(sale: DemoWorld.Sale): String? = when {
    sale.touchVisit >= 0 || sale.isRefund -> null
    sale.kind == DemoWorld.Sale.Kind.RENEWAL -> "earlier_sale_untraced"
    sale.customer % 3 == 0 -> "script_blocked"
    else -> "no_visitor_id"
}

private val CostGroup.dimension: ReportDimension
    get() = when (this) {
        CostGroup.CHANNEL -> ReportDimension.CHANNEL
        CostGroup.SOURCE -> ReportDimension.SOURCE
        else -> ReportDimension.CAMPAIGN
    }

private fun DemoReports.sourceOf(visit: Int): DemoCatalog.Source? = if (visit < 0) null else catalog.sources[world.visits[visit].source]

/** A source's name in a group. Two channels can have sources of the same name. */
private data class GroupKey(val value: String, val channel: String?)

private fun key(group: ReportDimension, source: DemoCatalog.Source?) = GroupKey(
    when {
        source == null -> BreakdownRow.UNATTRIBUTED
        group == ReportDimension.CHANNEL -> source.channel
        group == ReportDimension.SOURCE -> source.name
        else -> source.campaign
    },
    if (group == ReportDimension.SOURCE) source?.channel else null,
)

// Profit

private class Sums {
    var meta = ""
    var new = 0.0
    var renewals = 0.0
    var refunds = 0.0
    var cost = 0.0
    var customers = 0

    /** What new customers paid, by days since their first payment. */
    val byAge = TreeMap<Long, Double>()

    val revenue: Double get() = new + renewals - refunds

    fun toJson(): Json {
        // The share of the costs they've paid back, and the day on which they had.
        var sum = 0.0
        var days: Long? = null
        for ((age, amount) in byAge) {
            sum += amount
            if (sum >= cost && days == null) days = age
        }
        // Refunds since then may have taken it below again.
        if (sum < cost) days = null
        val hasCost = cost > 0
        return mapOf(
            "revenue" to revenue, "new_revenue" to new, "renewal_revenue" to renewals, "refunds" to refunds, "cost" to cost, "profit" to revenue - cost,
            "roas" to if (hasCost) revenue / cost else null, "new_roas" to if (hasCost) new / cost else null, "new_customers" to customers,
            "cost_per_customer" to if (hasCost && customers > 0) (cost / customers).rounded() else null, "new_customers_revenue" to sum,
            "paid_back" to if (hasCost) sum / cost else null, "payback_days" to if (hasCost) days else null,
        )
    }
}

private val costDimensions = setOf(ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.CAMPAIGN)

/** Filters that nobody can apply to a cost: one has no country. */
private val DemoReports.unmatched: List<String> get() = filters.map { it.dimension }.filter { it !in costDimensions }.map { it.code }.distinct().sorted()

private class SumsBy(val total: Sums, val rows: Map<GroupKey, Sums>, val leftOut: Double)

private fun DemoReports.sums(group: ReportDimension): SumsBy {
    val total = Sums()
    val rows = HashMap<GroupKey, Sums>()
    fun add(source: DemoCatalog.Source?, isVisit: Boolean = true, change: (Sums) -> Unit) {
        change(total)
        val row = rows.getOrPut(key(group, source)) { Sums() }
        // Costs know a name, but no website.
        if (isVisit) row.meta = maxOf(row.meta, source?.domain.orEmpty())
        change(row)
    }
    eachSale(range.from, range.to) { sale ->
        add(sourceOf(sale.touchVisit)) {
            when (sale.kind) {
                DemoWorld.Sale.Kind.NEW -> it.new += sale.amount
                DemoWorld.Sale.Kind.RENEWAL -> it.renewals += sale.amount
                DemoWorld.Sale.Kind.REFUND -> it.refunds += sale.amount
            }
        }
    }
    // Those won in the range, and all they've paid up to now.
    val first = HashMap<Int, DemoWorld.Sale>()
    eachSale(range.from, range.to) { sale -> if (sale.kind == DemoWorld.Sale.Kind.NEW) first.putIfAbsent(customerKey(sale), sale) }
    for (sale in world.sales) {
        if (sale.time > now) break
        val won = first[customerKey(sale)] ?: continue
        // As the server counts days: whole ones, rounded toward the payment.
        add(sourceOf(won.touchVisit)) { it.byAge.merge((sale.time - won.time) / DemoWorld.DAY, sale.revenue, Double::plus) }
    }
    for (sale in first.values) add(sourceOf(sale.touchVisit)) { it.customers += 1 }

    var leftOut = 0.0
    val onCosts = Predicate(filters.filter { it.dimension in costDimensions }, catalog)
    for (cost in world.costs(range.from, minOf(range.to, world.horizon))) {
        val visit = DemoWorld.Visit(
            start = 0, visitor = 0, duration = 0, pages = 0, pageCount = 1, goals = 0, source = cost.source, place = 0, machine = 0, isNew = false, link = DemoWorld.NO_LINK,
        )
        if (!onCosts.matches(visit)) continue
        if (unmatched.isNotEmpty()) leftOut += cost.amount else add(catalog.sources[cost.source], isVisit = false) { it.cost += cost.amount }
    }
    return SumsBy(total, rows, leftOut)
}

/** The whole answer: the totals are next to the rows. */
internal fun DemoReports.profit(by: CostGroup, limit: Int): Json {
    val sums = sums(by.dimension)
    // Visits with the row's name, whatever channel they came by. Like the server, they aren't filtered by what was paid.
    val visitors = HashMap<String, BitSet>()
    eachVisit(range.from, range.to) { _, visit -> visitors.getOrPut(key(by.dimension, catalog.sources[visit.source]).value) { BitSet() }.set(visit.visitor) }
    val rows = sums.rows.entries.sortedWith(
        compareByDescending<Map.Entry<GroupKey, Sums>> { it.value.cost }.thenByDescending { it.value.revenue }.thenBy { it.key.value },
    )
    return mapOf(
        "group" to by.dimension.code, "attribution" to "last_non_direct", "costs_included" to unmatched.isEmpty(), "ad_platforms" to emptyList<String>(),
        "unmatched_filters" to unmatched, "costs_left_out" to sums.leftOut, "deleted_visits_revenue" to 0, "totals" to sums.total.toJson(), "count" to rows.size,
        "unmatched_installs" to null,
        "data" to rows.take(limit).map { (key, row) ->
            val hasPaid = row.new != 0.0 || row.renewals != 0.0 || row.refunds != 0.0
            row.toJson() + mapOf(
                "value" to key.value, "meta" to row.meta.ifEmpty { null }, "visitors" to (visitors[key.value]?.cardinality() ?: 0),
                "note" to when {
                    row.cost > 0 -> if (hasPaid) null else "costs_without_revenue"
                    hasPaid && unmatched.isEmpty() -> "revenue_without_costs"
                    else -> null
                },
            ) + if (by == CostGroup.SOURCE) mapOf("channel" to key.channel) else emptyMap()
        },
    )
}

// Customers who stay

private class Segment(val from: Long, val to: Long, val paidUntil: Long)
private enum class Standing { PAYING, LEFT, NOT_ASKED, TOO_EARLY }

private fun standing(segments: List<Segment>, mark: Long, now: Long): Standing {
    if (mark > now) return Standing.TOO_EARLY
    if (segments.isEmpty()) return Standing.LEFT
    val index = segments.indexOfFirst { mark in it.from until it.to }
    if (index < 0) {
        val ended = segments.filter { it.to <= mark }.maxOfOrNull { it.to } ?: return Standing.LEFT
        val next = segments.firstOrNull { it.from > mark } ?: return Standing.LEFT
        return if (next.from - ended <= 30 * DemoWorld.DAY) Standing.PAYING else Standing.LEFT
    }
    val segment = segments[index]
    // Only waiting for a late renewal.
    if (segment.to == Long.MAX_VALUE && segment.paidUntil <= mark) return Standing.TOO_EARLY
    val firstEnd = segments[0].paidUntil
    return if ((index > 0 || segment.from >= firstEnd - 7 * DemoWorld.DAY) && firstEnd <= mark) Standing.PAYING else Standing.NOT_ASKED
}

private val retentionMonths = listOf(1, 2, 3, 6, 12)

/** The whole answer: the totals are next to the rows. */
internal fun DemoReports.retention(by: CostGroup, limit: Int): Json {
    class Tally {
        var meta = ""
        var customers = 0
        var subscribers = 0
        val counts = List(retentionMonths.size) { HashMap<Standing, Int>() }
    }

    val group = by.dimension
    val money = sums(group)
    val hasCosts = unmatched.isEmpty()
    val total = Tally()
    val rows = HashMap<GroupKey, Tally>()
    var firstAnswer: Long? = null

    val charges = HashMap<Int, MutableList<DemoWorld.Sale>>()
    val refunds = HashMap<Int, Int>()
    for (sale in world.sales) {
        if (sale.time > now) break
        val subscription = sale.subscription ?: continue
        if (!sale.isRefund) {
            charges.getOrPut(subscription) { mutableListOf() }.add(sale)
        } else {
            val index = charges[subscription]?.indexOfLast { it.amount == sale.amount } ?: -1
            if (index >= 0) refunds[subscription] = index
        }
    }
    val won = HashSet<Int>()
    eachSale(range.from, range.to) { sale ->
        if (sale.kind != DemoWorld.Sale.Kind.NEW || !won.add(customerKey(sale))) return@eachSale
        val source = sourceOf(sale.touchVisit)
        val row = rows.getOrPut(key(group, source)) { Tally() }
        row.meta = maxOf(row.meta, source?.domain.orEmpty())
        row.customers += 1
        total.customers += 1
        val subscription = sale.subscription ?: return@eachSale
        row.subscribers += 1
        total.subscribers += 1
        // A charge that was given back bought nothing.
        val paid = charges[subscription].orEmpty().filterIndexed { i, charge -> refunds[subscription] != i && charge.time < now }
        val length = if (catalog.plans[sale.plan].interval == DemoCatalog.Plan.Interval.YEAR) 365.25 else 365.25 / 12
        val segments = paid.mapIndexed { i, charge ->
            val end = charge.time + (length * DemoWorld.DAY).toLong()
            val grace = end + 7 * DemoWorld.DAY
            val next = paid.getOrNull(i + 1)?.time
            val to = if (next != null) (if (next <= grace) next else end) else if (now < grace) Long.MAX_VALUE else end
            Segment(charge.time, to, end)
        }
        var answered = false
        for ((i, month) in retentionMonths.withIndex()) {
            val mark = sale.time + (month * 365.25 / 12 * DemoWorld.DAY).rounded().toLong() + 7 * DemoWorld.DAY
            val standing = standing(segments, mark, now)
            row.counts[i].merge(standing, 1, Int::plus)
            total.counts[i].merge(standing, 1, Int::plus)
            if (source != null && !answered && standing != Standing.NOT_ASKED && (segments.firstOrNull()?.paidUntil ?: 0) <= mark) {
                answered = true
                firstAnswer = minOf(firstAnswer ?: mark, mark)
            }
        }
    }

    fun json(tally: Tally, sums: Sums?): Json {
        val costs = sums?.takeIf { hasCosts && it.cost > 0 }?.toJson().orEmpty()
        return mapOf("customers" to tally.customers, "subscribers" to tally.subscribers) + listOf("cost", "cost_per_customer", "paid_back", "payback_days").associateWith { costs[it] } +
            mapOf(
                "months" to retentionMonths.zip(tally.counts) { month, count ->
                    val paying = count[Standing.PAYING] ?: 0
                    val asked = paying + (count[Standing.LEFT] ?: 0)
                    mapOf(
                        "month" to month, "asked" to asked, "still_paying" to paying, "share" to if (asked >= 10) paying.toDouble() / asked else null,
                        "not_asked_yet" to (count[Standing.NOT_ASKED] ?: 0), "canceled" to 0, "too_early" to (count[Standing.TOO_EARLY] ?: 0),
                    )
                },
            )
    }
    val sorted = rows.entries.sortedWith(
        compareBy<Map.Entry<GroupKey, Tally>> { it.key.value == BreakdownRow.UNATTRIBUTED }.thenByDescending { it.value.subscribers }.thenByDescending { it.value.customers }
            .thenBy { it.key.value },
    )
    return mapOf(
        "group" to group.code, "attribution" to "last_non_direct", "months" to retentionMonths, "min_asked" to 10, "total" to json(total, money.total), "count" to rows.size,
        "costs_included" to hasCosts, "unmatched_filters" to unmatched, "first_answer_at" to firstAnswer,
        "data" to sorted.take(limit).map { (key, tally) ->
            json(tally, money.rows[key]) + mapOf("value" to key.value, "meta" to tally.meta.ifEmpty { null }) +
                if (by == CostGroup.SOURCE) mapOf("channel" to key.channel) else emptyMap()
        },
    )
}

// Revenue with a source

internal fun DemoReports.traced(): Json {
    class Share(var revenue: Double = 0.0, var payments: Int = 0, var traced: Double = 0.0) {
        fun add(sale: DemoWorld.Sale, isTraced: Boolean) {
            revenue += sale.amount
            payments += 1
            if (isTraced) traced += sale.amount
        }

        fun toJson(): Json = mapOf("revenue" to revenue, "payments" to payments, "traced_revenue" to traced, "rate" to if (revenue > 0) traced / revenue else null)
    }

    val total = Share()
    val first = Share()
    val renewals = Share()
    val reasons = HashMap<String, Share>()
    everything.eachSale(range.from, range.to) { sale ->
        if (sale.isRefund) return@eachSale
        val reason = untraced(sale)
        total.add(sale, reason == null)
        (if (sale.kind == DemoWorld.Sale.Kind.NEW) first else renewals).add(sale, reason == null)
        if (reason != null) reasons.getOrPut(reason) { Share() }.add(sale, false)
    }
    val provider = if (catalog.provider == "stripe") "Stripe" else "Shopify"
    // The label, what happened and what to do, in the server's words (src/shared/trace-reasons.ts).
    val words = mapOf(
        "no_visitor_id" to listOf(
            "Checkout didn't say who bought", "$provider sent the sale without a visitor id, so OpenRev can't tell which visit led to it.",
            "Pass the visitor's id when you create the checkout.",
        ),
        "script_blocked" to listOf(
            "Script probably blocked", "Most of your other recent sales carry a visitor id, so your checkout works. This buyer's browser probably blocked the script.",
            "Serve the script from your own domain: ad blockers then leave it alone.",
        ),
        "earlier_sale_untraced" to listOf(
            "First sale has no source", "This renewal or refund belongs to a sale that has no source itself.",
            "Look at that customer's first sale: what fixes it fixes the next ones.",
        ),
    )
    val docs = "https://github.com/CrowdLinker/OpenRev/blob/main/docs"
    val guides = mapOf("no_visitor_id" to "$docs/revenue/${catalog.provider}.md", "script_blocked" to "$docs/tracking/proxy.md")
    val none = mapOf("revenue" to 0, "payments" to 0)
    return total.toJson() + mapOf(
        "first_payments" to first.toJson(), "renewals" to renewals.toJson(),
        "left_out" to mapOf("before_openrev" to none, "outside_website" to none, "set_by_hand" to none, "not_checked" to none),
        "reasons" to reasons.entries.sortedWith(compareByDescending<Map.Entry<String, Share>> { it.value.revenue }.thenBy { it.key }).map { (reason, sales) ->
            val (label, why, fix) = words.getValue(reason)
            mapOf("reason" to reason, "provider" to catalog.provider, "revenue" to sales.revenue, "payments" to sales.payments, "label" to label, "why" to why, "fix" to fix, "guide" to guides[reason])
        },
    )
}

// Who comes back, and when

private const val HOUR = 3_600_000L

internal fun DemoReports.timing(): Json {
    val end = maxOf(range.from, minOf(range.to, now))
    val rules = catalog.timeZone.rules
    fun clock(time: Long): Long = time + rules.getOffset(Instant.ofEpochMilli(time)).totalSeconds * 1000L
    // 1970 began on a Thursday.
    fun cell(time: Long): Int = ((clock(time) / HOUR + 72) % 168).toInt()
    fun whole(time: Long): Long = time - clock(time) % HOUR
    fun week(cells: DoubleArray): Json = DayOfWeek.entries.associate { it.name.lowercase() to cells.slice((it.value - 1) * 24 until it.value * 24) }

    fun grid(first: Long?, count: Int, needed: Int): Json {
        val times = DoubleArray(168)
        if (first == null) return mapOf("from" to null, "from_date" to null, "enough" to false, "missing" to "amount", "times" to week(times))
        val start = maxOf(whole(first), range.from)
        val missing = if (count < needed) "amount" else if (end - start < 14 * DemoWorld.DAY - 2 * HOUR) "days" else null
        for (time in whole(start) until end step HOUR) times[cell(time)] += 1.0
        return mapOf("from" to start, "from_date" to "${range.day(start)}", "enough" to (missing == null), "missing" to missing, "times" to week(times))
    }

    val visitors = BitSet()
    val new = BitSet()
    val hours = HashSet<Pair<Long, Int>>()
    val visited = DoubleArray(168)
    /** When someone was here first, even if that visit isn't among the filtered ones. */
    fun isNew(visitor: Int): Boolean = world.visits[world.visits(visitor).first()].start >= range.from
    eachVisit(range.from, range.to) { _, visit ->
        if (!visitors[visit.visitor]) {
            visitors.set(visit.visitor)
            if (isNew(visit.visitor)) new.set(visit.visitor)
        }
        if (hours.add(whole(visit.start) to visit.visitor)) visited[cell(visit.start)] += 1.0
    }

    class Buyers(var revenue: Double = 0.0, var payments: Int = 0, val people: MutableSet<Int> = HashSet()) {
        fun toJson(): Json = mapOf("revenue" to revenue, "payments" to payments, "customers" to people.size)
    }

    val newBuyers = Buyers()
    val oldBuyers = Buyers()
    val unknown = Buyers()
    var renewals = 0.0
    var refunds = 0.0
    val bought = DoubleArray(168)
    val earned = DoubleArray(168)
    eachSale(range.from, range.to) { sale ->
        when (sale.kind) {
            DemoWorld.Sale.Kind.RENEWAL -> renewals += sale.amount
            DemoWorld.Sale.Kind.REFUND -> refunds += sale.amount
            DemoWorld.Sale.Kind.NEW -> {
                bought[cell(sale.time)] += 1.0
                earned[cell(sale.time)] += sale.amount
                val buyers = if (sale.visitor == null) unknown else if (isNew(sale.visitor)) newBuyers else oldBuyers
                buyers.revenue += sale.amount
                buyers.payments += 1
                buyers.people.add(customerKey(sale))
            }
        }
    }
    fun group(buyers: Buyers, count: Int): Json = buyers.toJson() + mapOf(
        "visitors" to count, "conversion_rate" to if (count > 0) minOf(1.0, buyers.people.size.toDouble() / count) else 0,
        "revenue_per_visitor" to if (count > 0) buyers.revenue / count else 0,
    )

    val sales = bought.sum().toInt()
    val people = visitors.cardinality()
    return mapOf(
        "new" to group(newBuyers, new.cardinality()), "returning" to group(oldBuyers, maxOf(0, people - new.cardinality())), "unknown" to unknown.toJson(),
        "renewal_revenue" to renewals, "refunds" to refunds,
        "hours" to mapOf(
            "visitors" to grid(world.visits.firstOrNull()?.start, people, 500) + mapOf("total" to visited.sum(), "people" to people, "visitors" to week(visited)),
            "payments" to grid(world.sales.firstOrNull { it.kind == DemoWorld.Sale.Kind.NEW }?.time, sales, 100) +
                mapOf("total" to sales, "payments" to week(bought), "revenue" to week(earned)),
        ),
    )
}

// Before and after a note

private class Part(val count: Double = 0.0, val of: Double = 0.0) {
    val rate: Double get() = if (of > 0) minOf(1.0, count / of) else 0.0
    operator fun plus(other: Part) = Part(count + other.count, of + other.of)
}

/** What was there further back: where the change began, and how sure it was then. */
private class Earlier(val from: Double, val z: Double?)

private fun distance(a: Double, b: Double): Double? = if (a + b < 10) null else (a - b) / sqrt(a + b)

private fun distance(a: Part, b: Part): Double? {
    val share = (a.count + b.count) / maxOf(1.0, a.of + b.of)
    val least = minOf(a.of, b.of)
    if (least < 100 || least * share < 5) return null
    val error = sqrt(share * (1 - share) * (1 / a.of + 1 / b.of))
    return if (error > 0) (a.count / a.of - b.count / b.of) / error else 0.0
}

private fun judge(a: Double, b: Double, error: Double, z: Double?, weekly: List<Double>, earlier: Earlier?): Json {
    val change = if (a > 0) b / a - 1 else null
    val steps = weekly.zipWithNext { later, before -> abs(ln(later / before)) }.sorted()
    val middle = steps.size / 2
    val usual = if (steps.size < 3) null else if (steps.size % 2 == 1) steps[middle] else (steps[middle - 1] + steps[middle]) / 2
    val moved = if (a > 0 && b > 0) ln(b / a) else Double.POSITIVE_INFINITY
    val isReal = z != null && abs(z) > 2.58 && (usual == null || abs(moved) > usual)
    val before = earlier?.z
    val isOlder = isReal && before != null && abs(before) > 2.58 && sign(before) == sign(z) &&
        (earlier.from <= 0 || a <= 0 || abs(ln(a / earlier.from)) >= abs(moved) / 2)
    return mapOf(
        "before" to a, "after" to b, "change" to change, "usual" to usual?.let { exp(it) - 1 },
        "range" to if (change != null && z != null) listOf(maxOf(-1.0, change - 1.96 * error), change + 1.96 * error) else null,
        "verdict" to if (z == null) "too_little" else if (!isReal) "none" else if (z > 0) "more" else "less",
    ) + if (isOlder) mapOf("already" to true) else emptyMap()
}

private fun counts(before: Double, after: Double, weekly: List<Double>, weeks: Int): Json {
    val least = maxOf(after, 4.0)
    val near = weekly.take(weeks).sum()
    val far = weekly.drop(weeks).take(weeks).sum()
    return judge(
        before, after, if (before > 0) sqrt(least + least * least / before) / before else 0.0, distance(after, before), weekly.map { it + 0.5 },
        if (weekly.size >= 2 * weeks) Earlier(far, distance(near, far)) else null,
    )
}

private fun shares(before: Part, after: Part, weekly: List<Part>, weeks: Int): Json {
    val a = before.rate
    val least = if (after.of > 0) minOf(1.0, maxOf(after.count, 4.0) / after.of) else 0.0
    val error = if (a > 0 && least > 0) least / a * sqrt((if (before.count > 0) (1 - a) / before.count else 0.0) + (1 - least) / maxOf(after.count, 4.0)) else 0.0
    val near = weekly.take(weeks).fold(Part(), Part::plus)
    val far = weekly.drop(weeks).take(weeks).fold(Part(), Part::plus)
    return judge(
        a, after.rate, error, distance(after, before), weekly.map { (it.count + 0.5) / (it.of + 1) }, if (weekly.size >= 2 * weeks) Earlier(far.rate, distance(near, far)) else null,
    ) + mapOf("people_before" to before.count, "people_after" to after.count)
}

internal fun DemoReports.noteEffect(id: String): Json? {
    val notes = DemoOutside(world).notes
    val note = notes.firstOrNull { it.id == id } ?: return null
    val first = world.visits.firstOrNull()?.start ?: return null
    fun dated(note: DemoOutside.Note): Json = mapOf("id" to note.id, "ts" to note.time, "text" to note.text, "date" to "${range.day(note.time)}")
    val date = range.day(note.time)
    fun start(days: Int): Long = date.plusDays(days.toLong()).start(catalog.timeZone).toEpochMilli()
    fun day(time: Long): String = "${range.day(time)}"
    val possible = maxOf(0, (ChronoUnit.DAYS.between(range.day(first), date).toInt() - 1) / 7)
    val passed = maxOf(0, (ChronoUnit.DAYS.between(date, range.day(now)).toInt() - 1) / 7)
    val weeks = minOf(4, possible, passed)
    val about = mapOf(
        "note" to dated(note), "weeks" to weeks, "weeks_max" to 4, "state" to if (possible == 0) "no_before" else if (passed == 0) "too_early" else "ready",
        "other_notes" to emptyList<Json>(), "caveat" to "Ads, the season and other changes count in these numbers too, so this isn't proof that the note's change made the difference.",
    )
    if (weeks == 0) return about + if (possible > 0) mapOf("look_again" to "${date.plusDays(8)}") else emptyMap()

    class Side(val visitors: Double, val goal: Double, val sales: Double, val buyers: Double, val revenue: Double, val refunds: Double)

    fun side(from: Long, to: Long): Side {
        val totals = everything.overview(from, to)
        var sales = 0
        var revenue = 0.0
        var refunds = 0.0
        val buyers = HashSet<Int>()
        everything.eachSale(from, to) { sale ->
            if (sale.isRefund) refunds += sale.amount
            if (sale.kind != DemoWorld.Sale.Kind.NEW) return@eachSale
            sales += 1
            revenue += sale.amount
            if (sale.visitor != null) buyers.add(sale.visitor)
        }
        return Side((totals["visitors"] as Int).toDouble(), ((totals["kpi"] as Map<*, *>)["visitors"] as Int).toDouble(), sales.toDouble(), buyers.size.toDouble(), revenue, refunds)
    }

    val before = side(start(-7 * weeks), start(0))
    val after = side(start(1), start(1 + 7 * weeks))
    // A week is the sum of its days here: visitors who came on two of them count twice, before and after alike.
    val weekly = (1..minOf(8, possible)).map { week ->
        val sum = side(start(-7 * week), start(-7 * week + 7))
        val days = (0 until 7).map { side(start(-7 * week + it), start(-7 * week + it + 1)) }
        Side(days.sumOf { it.visitors }, days.sumOf { it.goal }, sum.sales, sum.buyers, sum.revenue, sum.refunds)
    }
    fun share(part: (Side) -> Double): Json =
        shares(Part(part(before), before.visitors), Part(part(after), after.visitors), weekly.map { Part(part(it), it.visitors) }, weeks)
    return about + mapOf(
        "before" to mapOf("from" to day(start(-7 * weeks)), "to" to day(start(0) - 1)), "after" to mapOf("from" to day(start(1)), "to" to day(start(1 + 7 * weeks) - 1)),
        "visitors" to counts(before.visitors, after.visitors, weekly.map { it.visitors }, weeks), "goal" to share { it.goal } + mapOf("name" to catalog.kpiGoal),
        "new_sales" to counts(before.sales, after.sales, weekly.map { it.sales }, weeks), "customers" to share { it.buyers },
        "new_revenue" to mapOf("before" to before.revenue, "after" to after.revenue), "refunds" to mapOf("before" to before.refunds, "after" to after.refunds),
        "other_notes" to notes.filter { it.id != id && it.time >= start(-7 * weeks) && it.time < start(1 + 7 * weeks) }.sortedBy { it.time }.map(::dated),
    )
}
