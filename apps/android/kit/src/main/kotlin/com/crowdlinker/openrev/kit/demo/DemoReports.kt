package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.parse
import com.crowdlinker.openrev.kit.rounded
import com.crowdlinker.openrev.kit.text
import com.crowdlinker.openrev.kit.texts
import com.crowdlinker.openrev.kit.demo.DemoRange.Companion.indexOf
import java.util.BitSet
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** An object of JSON: text, numbers, null, lists and other objects. */
internal typealias Json = Map<String, Any?>

/**
 * Answers the API's questions from a demo world. Follows the server's definitions (src/server/services/stats.ts and mrr.ts);
 * the tests in `server` check that both give the same figures for the same visits.
 */
internal class DemoReports(val world: DemoWorld, val now: Long, val range: DemoRange, val filters: List<Filter> = emptyList()) {
    constructor(world: DemoWorld, now: Long, query: Map<String, String>) :
        this(world, now, DemoRange(query, world.catalog.timeZone, now, world.visits.firstOrNull()?.start ?: now), filters(query["filters"]))

    val catalog: DemoCatalog get() = world.catalog
    val accepts = Predicate(filters, catalog)
    val names = Names(catalog)

    /** Without the filters, for reports they don't apply to. */
    val everything: DemoReports get() = if (filters.isEmpty()) this else DemoReports(world, now, range)

    // Visits as of now

    /** A visit that's going on has only the pages seen so far. */
    private fun pages(visit: DemoWorld.Visit): Int = if (visit.end <= now) visit.pageCount else (0 until visit.pageCount).count { visit.pageTime(it) <= now }
    private fun acted(visit: DemoWorld.Visit): Boolean = visit.actionTime <= now
    fun goals(visit: DemoWorld.Visit): Int = if (acted(visit)) visit.goals else 0
    private fun reached(visit: DemoWorld.Visit, goal: Int): Boolean = acted(visit) && visit.reached(goal)
    private fun bounced(visit: DemoWorld.Visit): Boolean = pages(visit) <= 1 && goals(visit) == 0
    private fun duration(visit: DemoWorld.Visit): Long = minOf(visit.end, now) - visit.start
    private fun lastSeen(visit: DemoWorld.Visit): Long = minOf(visit.end, now)

    inline fun eachVisit(from: Long, to: Long, body: (Int, DemoWorld.Visit) -> Unit) {
        val end = minOf(to, now + 1)
        for (i in world.firstVisit(from) until world.visits.size) {
            val visit = world.visits[i]
            if (visit.start >= end) return
            if (accepts.matches(visit)) body(i, visit)
        }
    }

    /** Visits with events in the range: they can have started a little before it. */
    inline fun eachVisitAround(from: Long, to: Long, body: (Int, DemoWorld.Visit) -> Unit) = eachVisit(from - 3_600_000, to, body)

    inline fun eachSale(from: Long, to: Long, body: (DemoWorld.Sale) -> Unit) = eachNumberedSale(from, to) { _, sale -> body(sale) }

    inline fun eachNumberedSale(from: Long, to: Long, body: (Int, DemoWorld.Sale) -> Unit) {
        val end = minOf(to, now + 1)
        for (i in world.firstSale(from) until world.sales.size) {
            val sale = world.sales[i]
            if (sale.time >= end) return
            if (filters.isEmpty() || (sale.touchVisit >= 0 && accepts.matches(world.visits[sale.touchVisit]))) body(i, sale)
        }
    }

    // Totals

    /** What visits and sales add up to. Visitors are numbers from 0 on, so a set of them is a row of bits. */
    private inner class Tally {
        val visitors = BitSet()
        val buyers = BitSet()
        val converted = BitSet()
        var sessions = 0
        var pageviews = 0
        var bounces = 0
        var completions = 0
        var time = 0L
        var revenue = 0.0
        var payments = 0

        val bounceRate: Double get() = average(bounces.toDouble(), sessions)
        val averageDuration: Double get() = average(time / 1000.0, sessions)

        fun add(visit: DemoWorld.Visit) {
            visitors.set(visit.visitor)
            sessions += 1
            pageviews += pages(visit)
            if (bounced(visit)) bounces += 1
            time += duration(visit)
        }

        fun add(sale: DemoWorld.Sale) {
            revenue += sale.revenue
            if (!sale.isRefund) payments += 1
            if (sale.kind == DemoWorld.Sale.Kind.NEW && sale.visitor != null) buyers.set(sale.visitor)
        }
    }

    fun overview(from: Long, to: Long): Json {
        val tally = Tally()
        val new = BitSet()
        eachVisit(from, to) { _, visit ->
            tally.add(visit)
            if (visit.isNew) new.set(visit.visitor)
        }
        var refunds = 0.0
        var newRevenue = 0.0
        var renewals = 0.0
        val customers = mutableSetOf<Int>()
        eachSale(from, to) { sale ->
            tally.add(sale)
            when (sale.kind) {
                DemoWorld.Sale.Kind.REFUND -> refunds += sale.amount
                DemoWorld.Sale.Kind.NEW -> newRevenue += sale.amount
                DemoWorld.Sale.Kind.RENEWAL -> renewals += sale.amount
            }
            if (!sale.isRefund) customers.add(customerKey(sale))
        }
        var conversions = 0
        val kpi = catalog.goals.indexOf(catalog.kpiGoal)
        eachVisitAround(from, to) { _, visit ->
            if (!reached(visit, kpi) || visit.actionTime !in from until to) return@eachVisitAround
            conversions += 1
            tally.converted.set(visit.visitor)
        }
        val visitors = tally.visitors.cardinality()
        val converted = tally.converted.cardinality()
        return mapOf(
            "visitors" to visitors, "new_visitors" to new.cardinality(), "returning_visitors" to maxOf(0, visitors - new.cardinality()), "sessions" to tally.sessions,
            "pageviews" to tally.pageviews, "bounce_rate" to tally.bounceRate, "avg_session_duration" to tally.averageDuration, "revenue" to tally.revenue,
            "refunds" to refunds,
            "new_revenue" to newRevenue, "renewal_revenue" to renewals, "payments" to tally.payments, "customers" to customers.size,
            "conversion_rate" to minOf(1.0, average(tally.buyers.cardinality().toDouble(), visitors)), "revenue_per_visitor" to average(tally.revenue, visitors),
            "currency" to catalog.currency,
            "kpi" to mapOf(
                "goal" to catalog.kpiGoal, "conversions" to conversions, "visitors" to converted, "conversion_rate" to average(converted.toDouble(), visitors),
            ),
        )
    }

    /** Visitors for payments linked to one, otherwise the customer. */
    fun customerKey(sale: DemoWorld.Sale): Int = sale.visitor ?: (-1 - sale.customer)

    fun timeseries(): List<Json> {
        val buckets = range.buckets()
        val tallies = buckets.map { Tally() }
        eachVisit(range.from, range.to) { _, visit -> tallies[buckets.indexOf(visit.start)].add(visit) }
        eachSale(range.from, range.to) { sale -> tallies[buckets.indexOf(sale.time)].add(sale) }
        val kpi = catalog.goals.indexOf(catalog.kpiGoal)
        eachVisitAround(range.from, range.to) { _, visit ->
            if (reached(visit, kpi) && inRange(visit.actionTime)) tallies[buckets.indexOf(visit.actionTime)].converted.set(visit.visitor)
        }
        return buckets.zip(tallies) { bucket, t ->
            mapOf(
                "date" to bucket.label, "start" to bucket.start, "visitors" to t.visitors.cardinality(), "sessions" to t.sessions, "pageviews" to t.pageviews,
                "bounce_rate" to t.bounceRate, "avg_session_duration" to t.averageDuration, "revenue" to t.revenue, "payments" to t.payments,
                "customers" to t.buyers.cardinality(), "conversions" to t.converted.cardinality(),
            )
        }
    }

    private fun inRange(time: Long): Boolean = time >= range.from && time < range.to

    // Breakdowns

    fun breakdown(dimension: ReportDimension, sort: String, limit: Int): List<Json> {
        val tallies = HashMap<String, Tally>()
        val metas = HashMap<String, String>()
        val total = BitSet()
        fun tally(key: String): Tally = tallies.getOrPut(key) { Tally() }

        when (dimension) {
            ReportDimension.PAGE -> {
                val pageFilters = filters.filter { it.dimension == ReportDimension.PAGE }
                val shown = catalog.pages.map { page -> pageFilters.all { Predicate.matches(it, page.path) } }
                eachVisitAround(range.from, range.to) { _, visit ->
                    for (i in 0 until pages(visit)) {
                        if (!inRange(visit.pageTime(i)) || !shown[visit.page(i)]) continue
                        val t = tally(catalog.pages[visit.page(i)].path)
                        t.visitors.set(visit.visitor)
                        t.pageviews += 1
                    }
                }
                // A page gets credit for every payment by someone who saw it before.
                eachSale(range.from, range.to) { sale ->
                    val visitor = sale.visitor ?: return@eachSale
                    val seen = mutableSetOf<Int>()
                    for (index in world.visits(visitor)) {
                        val visit = world.visits[index]
                        for (i in 0 until visit.pageCount) if (visit.pageTime(i) <= sale.time) seen.add(visit.page(i))
                    }
                    for (page in seen) if (shown[page]) tally(catalog.pages[page].path).add(sale)
                }
            }
            ReportDimension.GOAL, ReportDimension.OUTBOUND -> {
                fun happened(visit: DemoWorld.Visit): List<String> = when {
                    !acted(visit) || !inRange(visit.actionTime) -> emptyList()
                    dimension == ReportDimension.OUTBOUND -> if (visit.link == DemoWorld.NO_LINK) emptyList() else listOf(catalog.links[visit.link])
                    visit.goals == 0 -> emptyList()
                    else -> catalog.goals.filterIndexed { goal, _ -> visit.reached(goal) }
                }
                eachVisitAround(range.from, range.to) { _, visit ->
                    for (name in happened(visit)) {
                        val t = tally(name)
                        t.visitors.set(visit.visitor)
                        t.completions += 1
                    }
                }
                if (dimension == ReportDimension.GOAL) {
                    eachVisit(range.from, range.to) { _, visit -> total.set(visit.visitor) }
                    // Payments in the range by people who completed the goal in it. Filters apply to the goal's visit.
                    everything.eachSale(range.from, range.to) { sale ->
                        val visitor = sale.visitor ?: return@eachSale
                        val done = world.visits(visitor).map { world.visits[it] }.filter(accepts::matches).flatMapTo(mutableSetOf(), ::happened)
                        for (name in done) tally(name).add(sale)
                    }
                }
            }
            else -> {
                // Visits of the same source, place, machine or page have the same key: it's put together once.
                val keys = arrayOfNulls<String>(256)
                fun key(visit: DemoWorld.Visit): String {
                    val part = names.part(dimension, visit)
                    keys[part]?.let { return it }
                    val value = names.value(dimension, visit)
                    val meta = names.meta(dimension, visit)
                    val key = if (dimension == ReportDimension.REGION || dimension == ReportDimension.CITY) "$meta\u0000$value" else value
                    if (meta.isNotEmpty()) metas[key] = meta
                    keys[part] = key
                    return key
                }
                eachVisit(range.from, range.to) { _, visit -> tally(key(visit)).add(visit) }
                eachSale(range.from, range.to) { sale -> tally(if (sale.touchVisit >= 0) key(world.visits[sale.touchVisit]) else BreakdownRow.UNATTRIBUTED).add(sale) }
            }
        }

        class Row(val value: String, val json: Json, val visitors: Double, val revenue: Double, val conversion: Double)

        val rows = tallies.map { (key, t) ->
            val visitors = t.visitors.cardinality()
            val buyers = t.buyers.cardinality()
            val conversion = if (dimension == ReportDimension.GOAL) average(visitors.toDouble(), total.cardinality()) else minOf(1.0, average(buyers.toDouble(), visitors))
            val value = key.substringAfterLast('\u0000')
            val json = mutableMapOf(
                "value" to value, "meta" to metas[key], "visitors" to visitors, "revenue" to t.revenue, "payments" to t.payments, "customers" to buyers,
                "conversion_rate" to conversion, "revenue_per_visitor" to average(t.revenue, visitors),
            )
            when {
                dimension == ReportDimension.PAGE -> json["pageviews"] = t.pageviews
                dimension == ReportDimension.GOAL || dimension == ReportDimension.OUTBOUND -> json["completions"] = t.completions
                // Money without a visit has no figures about visits.
                t.sessions > 0 -> {
                    json["sessions"] = t.sessions
                    json["pageviews"] = t.pageviews
                    json["bounce_rate"] = t.bounceRate
                    json["avg_session_duration"] = t.averageDuration
                }
            }
            Row(value, json, visitors.toDouble(), t.revenue, conversion)
        }
        val first: (Row) -> Double = when (sort) {
            "revenue" -> { row -> row.revenue }
            "conversion_rate" -> { row -> row.conversion }
            else -> { row -> row.visitors }
        }
        return rows.sortedWith(compareByDescending(first).thenByDescending { it.revenue }.thenByDescending { it.visitors }.thenBy { it.value }).take(limit).map { it.json }
    }

    // Funnels

    fun funnel(funnel: DemoCatalog.Funnel): List<Json> {
        val reached = mutableListOf<Map<Int, Long>>()
        for (step in funnel.steps) {
            val before = reached.lastOrNull()
            val times = HashMap<Int, Long>()
            fun reach(visitor: Int, time: Long) {
                if (!inRange(time) || time > now) return
                if (before != null && time < (before[visitor] ?: return)) return
                times[visitor] = minOf(times[visitor] ?: Long.MAX_VALUE, time)
            }
            when (step.type) {
                "payment" -> eachSale(range.from, range.to) { sale -> if (!sale.isRefund && sale.visitor != null) reach(sale.visitor, sale.time) }
                "goal" -> {
                    val goal = catalog.goals.indexOf(step.value)
                    eachVisitAround(range.from, range.to) { _, visit -> if (reached(visit, goal)) reach(visit.visitor, visit.actionTime) }
                }
                else -> {
                    val counts = catalog.pages.map { if (step.match == "starts_with") it.path.startsWith(step.value.orEmpty()) else it.path == step.value }
                    eachVisitAround(range.from, range.to) { _, visit ->
                        for (i in 0 until visit.pageCount) if (counts[visit.page(i)]) reach(visit.visitor, visit.pageTime(i))
                    }
                }
            }
            reached.add(times)
        }
        return funnel.steps.mapIndexed { i, step ->
            var revenue = 0.0
            everything.eachSale(range.from, range.to) { sale -> if (sale.visitor != null && sale.visitor in reached[i]) revenue += sale.revenue }
            val count = reached[i].size
            val before = reached[maxOf(0, i - 1)].size
            mapOf(
                "step" to json(step), "visitors" to count, "revenue" to revenue, "conversion_rate" to average(count.toDouble(), reached[0].size),
                "step_conversion_rate" to average(count.toDouble(), before), "dropoff" to maxOf(0, before - count),
            )
        }
    }

    // Recurring revenue

    private class Subscription(val first: Long, val visit: Int, val segments: List<Segment>) {
        class Segment(val from: Long, val to: Long, val mrr: Double)

        fun mrr(time: Long): Double = segments.firstOrNull { time >= it.from && time < it.to }?.mrr ?: 0.0
    }

    private fun subscriptions(): List<Subscription> {
        val grace = 7 * DemoWorld.DAY
        val charges = sortedMapOf<Int, MutableList<DemoWorld.Sale>>()
        val end = minOf(range.to + grace, now)
        for (sale in world.sales) {
            if (sale.time >= end) break
            if (sale.subscription != null && !sale.isRefund) charges.getOrPut(sale.subscription) { mutableListOf() }.add(sale)
        }
        return charges.values.mapNotNull { own ->
            val visit = own[0].touchVisit
            if (filters.isNotEmpty() && (visit < 0 || !accepts.matches(world.visits[visit]))) return@mapNotNull null
            val segments = own.mapIndexed { i, charge ->
                val yearly = catalog.plans[charge.plan].interval == DemoCatalog.Plan.Interval.YEAR
                val paidUntil = charge.time + ((if (yearly) 365.25 else 365.25 / 12) * DemoWorld.DAY).toLong()
                val next = own.getOrNull(i + 1)
                val to = when {
                    next != null -> if (next.time <= paidUntil + grace) next.time else paidUntil
                    now < paidUntil + grace -> Long.MAX_VALUE
                    else -> paidUntil
                }
                Subscription.Segment(charge.time, to, (if (yearly) charge.amount / 12 else charge.amount).rounded())
            }
            Subscription(own[0].time, visit, segments)
        }
    }

    private class Changes {
        var new = 0.0
        var expansion = 0.0
        var reactivation = 0.0
        var contraction = 0.0
        var churn = 0.0
        var joined = 0
        var left = 0

        fun add(other: Changes) {
            new += other.new
            expansion += other.expansion
            reactivation += other.reactivation
            contraction += other.contraction
            churn += other.churn
            joined += other.joined
            left += other.left
        }

        val json: Json
            get() = mapOf(
                "new" to new, "expansion" to expansion, "reactivation" to reactivation, "contraction" to contraction, "churn" to churn, "new_subscribers" to joined,
                "churned_subscribers" to left,
            )
    }

    private fun changes(subscriptions: List<Subscription>, a: Long, b: Long): Changes {
        val changes = Changes()
        for (subscription in subscriptions) {
            val before = subscription.mrr(a)
            val after = subscription.mrr(b)
            when {
                before == after -> {}
                before == 0.0 && subscription.first > a -> {
                    changes.new += after
                    changes.joined += 1
                }
                before == 0.0 -> changes.reactivation += after
                after == 0.0 -> {
                    changes.churn -= before
                    changes.left += 1
                }
                after > before -> changes.expansion += after - before
                else -> changes.contraction += after - before
            }
        }
        return changes
    }

    fun mrr(): Json {
        val all = subscriptions()
        val start = range.from - 1
        val end = minOf(range.to, now) - 1
        val buckets = range.buckets()
        val sums = Changes()
        val points = mutableListOf<Json>()
        buckets.forEachIndexed { i, bucket ->
            if (bucket.start > now) return@forEachIndexed
            val to = minOf(buckets.getOrNull(i + 1)?.start ?: range.to, range.to, now) - 1
            val change = changes(all, maxOf(bucket.start, range.from) - 1, to)
            sums.add(change)
            val amounts = all.map { it.mrr(to) }
            points.add(change.json + mapOf("date" to bucket.label, "start" to bucket.start, "mrr" to amounts.sum(), "subscribers" to amounts.count { it > 0 }))
        }
        val before = all.map { it.mrr(start) to it.mrr(end) }
        val existing = before.filter { it.first > 0 }
        val mrrStart = existing.sumOf { it.first }
        val mrrEnd = before.sumOf { it.second }
        val subscribers = before.count { it.second > 0 }
        fun ratio(part: Double, whole: Double): Double? = if (whole > 0) part / whole else null
        val summary = mapOf(
            "mrr" to mrrEnd, "arr" to mrrEnd * 12, "subscribers" to subscribers, "arpu" to average(mrrEnd, subscribers).rounded(), "mrr_start" to mrrStart,
            "subscribers_start" to existing.size, "net_change" to mrrEnd - mrrStart,
            "churn_rate" to ratio(existing.count { it.second == 0.0 }.toDouble(), existing.size.toDouble()),
            "revenue_churn_rate" to ratio(existing.sumOf { maxOf(0.0, it.first - it.second) }, mrrStart),
            "net_revenue_retention" to ratio(existing.sumOf { it.second }, mrrStart), "assumed_interval" to 0,
        )
        return mapOf("summary" to sums.json + summary, "timeseries" to points)
    }

    fun mrrBreakdown(dimension: ReportDimension): List<Json> {
        class Group(var mrr: Double = 0.0, var subscribers: Int = 0, var new: Double = 0.0, var joined: Int = 0, var churned: Double = 0.0)

        val start = range.from - 1
        val end = minOf(range.to, now) - 1
        val groups = HashMap<String, Group>()
        val metas = HashMap<String, String>()
        for (subscription in subscriptions()) {
            var key = BreakdownRow.UNATTRIBUTED
            if (subscription.visit >= 0) {
                val visit = world.visits[subscription.visit]
                key = names.value(dimension, visit)
                metas[key] = catalog.sources[visit.source].domain
            }
            val before = subscription.mrr(start)
            val after = subscription.mrr(end)
            if (after > 0) {
                val group = groups.getOrPut(key) { Group() }
                group.mrr += after
                group.subscribers += 1
                if (subscription.first in start + 1..end) {
                    group.new += after
                    group.joined += 1
                }
            } else if (before > 0) {
                groups.getOrPut(key) { Group() }.churned += before
            }
        }
        val order = compareByDescending<Map.Entry<String, Group>> { it.value.mrr }.thenByDescending { it.value.new }.thenBy { it.key }
        return groups.entries.sortedWith(order).map { (key, group) ->
            mapOf(
                "value" to key, "meta" to metas[key]?.ifEmpty { null }, "mrr" to group.mrr, "subscribers" to group.subscribers, "new_mrr" to group.new,
                "new_subscribers" to group.joined, "churned_mrr" to group.churned,
            )
        }
    }

    fun lifetimeValue(dimension: ReportDimension): List<Json> {
        class Customer(val first: Long, var value: Double = 0.0, var renewals: Int = 0, var orders: Int = 0, var visit: Int = -1)
        class Group(var customers: Int = 0, var revenue: Double = 0.0, var renewals: Int = 0, var repeats: Int = 0)

        val customers = HashMap<Int, Customer>()
        for (sale in world.sales) {
            if (sale.time > now) break
            val customer = customers.getOrPut(customerKey(sale)) { Customer(sale.time) }
            customer.value += sale.revenue
            if (sale.kind == DemoWorld.Sale.Kind.RENEWAL) customer.renewals += 1
            if (!sale.isRefund) customer.orders += 1
            if (sale.firstVisit >= 0) customer.visit = sale.firstVisit
        }
        val groups = HashMap<String, Group>()
        val metas = HashMap<String, String>()
        for (customer in customers.values) {
            if (!inRange(customer.first)) continue
            var key = BreakdownRow.UNATTRIBUTED
            if (customer.visit >= 0) {
                val visit = world.visits[customer.visit]
                key = names.value(dimension, visit)
                metas[key] = maxOf(metas[key].orEmpty(), catalog.sources[visit.source].domain)
            }
            val group = groups.getOrPut(key) { Group() }
            group.customers += 1
            group.revenue += customer.value
            group.renewals += customer.renewals
            if (customer.orders > 1) group.repeats += 1
        }
        return groups.entries.sortedWith(compareByDescending<Map.Entry<String, Group>> { it.value.revenue }.thenBy { it.key }).map { (key, group) ->
            mapOf(
                "value" to key, "meta" to metas[key]?.ifEmpty { null }, "customers" to group.customers, "revenue" to group.revenue,
                "avg_ltv" to group.revenue / group.customers, "renewals" to group.renewals, "repeat_rate" to group.repeats.toDouble() / group.customers,
            )
        }
    }

    // People

    private fun visitorId(visitor: Int): String = DemoWorld.id("visitor", catalog.id, visitor)
    private fun visitId(index: Int): String = DemoWorld.id("visit", catalog.id, index)

    private fun known(visitor: Int): DemoWorld.Person? = world.people[visitor]?.takeIf { it.since <= now }

    private fun identity(visitor: Int): Json {
        val person = known(visitor)
        return mapOf("user_id" to person?.userId, "name" to person?.name, "email" to person?.email, "image" to null)
    }

    private fun past(visitor: Int): List<Int> = world.visits(visitor).filter { world.visits[it].start <= now }

    private fun visitor(visitor: Int, sales: List<DemoWorld.Sale>): Json {
        val past = past(visitor).map { world.visits[it] }
        if (past.isEmpty()) return emptyMap()
        return names.origin(past.first()).filterKeys { it in LISTED } + identity(visitor) + mapOf(
            "id" to visitorId(visitor), "first_seen" to past.first().start, "last_seen" to past.maxOf(::lastSeen), "sessions" to past.size,
            "revenue" to sales.sumOf { it.revenue }, "payments" to sales.count { !it.isRefund },
        )
    }

    fun visitors(search: String, customersOnly: Boolean, goal: String?, limit: Int, offset: Int): List<Json> {
        class Found(val visitor: Int, val latest: Long)

        val sales = world.sales.asSequence().takeWhile { it.time <= now }.filter { it.visitor != null }.groupBy { it.visitor }
        val text = search.lowercase()
        val number = if (text.isEmpty()) null else DemoWorld.number(text, "visitor", catalog.id, world.visitorCount)
        val goalNumber = goal?.let(catalog.goals::indexOf)
        val candidates = BitSet()
        eachVisit(range.from, range.to) { _, visit -> candidates.set(visit.visitor) }
        val found = mutableListOf<Found>()
        var visitor = candidates.nextSetBit(0)
        while (visitor >= 0) {
            val paid = !customersOnly || sales[visitor].orEmpty().any { !it.isRefund }
            val isNamed = text.isEmpty() || visitor == number || known(visitor)?.let { text in "${it.name} ${it.email} ${it.userId}".lowercase() } == true
            if (paid && isNamed) {
                val past = past(visitor)
                if (goalNumber == null || (goalNumber >= 0 && past.any { reached(world.visits[it], goalNumber) })) found.add(Found(visitor, world.visits[past.last()].start))
            }
            visitor = candidates.nextSetBit(visitor + 1)
        }
        return found.sortedWith(compareByDescending<Found> { it.latest }.thenByDescending { it.visitor }).drop(offset).take(limit)
            .map { visitor(it.visitor, sales[it.visitor].orEmpty()) }
    }

    fun profile(id: String): Json? {
        val visitor = DemoWorld.number(id, "visitor", catalog.id, world.visitorCount) ?: return null
        val visits = past(visitor).reversed()
        if (visits.isEmpty()) return null
        val sales = world.sales.filter { it.visitor == visitor && it.time <= now }
        val person = visitor(visitor, emptyList()).filterKeys { it !in LISTED && it != "revenue" && it != "payments" }.toMutableMap()
        if (known(visitor) != null) {
            person["props"] = (sales.lastOrNull()?.let { mapOf("plan" to catalog.plans[it.plan].name) } ?: emptyMap()) + ("newsletter" to "yes")
        }
        return mapOf(
            "visitor" to person,
            "sessions" to visits.map { index ->
                val visit = world.visits[index]
                names.origin(visit) + mapOf(
                    "id" to visitId(index), "visitor_id" to id, "started_at" to visit.start, "last_seen_at" to lastSeen(visit), "duration" to duration(visit),
                    "pageviews" to pages(visit), "goals" to goals(visit).countOneBits(),
                )
            },
            "events" to visits.flatMap { events(it, world.visits[it]) }.map { it - "visitor_id" }.sortedByDescending { it["ts"] as Long },
            "payments" to sales.reversed().map { sale -> payment(sale).filterKeys { it !in ON_PAYMENTS && it != "visitor_name" } },
            "revenue" to sales.sumOf { it.revenue },
        )
    }

    fun events(index: Int, visit: DemoWorld.Visit): List<Json> {
        val session = visitId(index)
        val visitor = visitorId(visit.visitor)
        fun event(number: Int, time: Long, type: String, name: String?, page: Int, props: Json? = null): Json = mapOf(
            "id" to DemoWorld.id("event$number", catalog.id, index), "session_id" to session, "visitor_id" to visitor, "ts" to time, "type" to type, "name" to name,
            "path" to catalog.pages[page].path, "hostname" to catalog.domain, "props" to props,
        )

        val events = (0 until pages(visit)).mapTo(mutableListOf()) { event(it, visit.pageTime(it), "pageview", null, visit.page(it)) }
        if (!acted(visit)) return events
        catalog.goals.forEachIndexed { i, goal ->
            if (visit.reached(i)) events.add(event(10 + i, visit.actionTime + i, "goal", goal, visit.exitPage, properties(i, index).ifEmpty { null }))
        }
        if (visit.link != DemoWorld.NO_LINK) events.add(event(20, visit.actionTime + 9, "outbound", catalog.links[visit.link], visit.exitPage))
        return events
    }

    fun payment(sale: DemoWorld.Sale): Json {
        val number = (sale.time % 1_000_000_007).toInt() xor sale.customer
        val identity = sale.visitor?.let(::identity)
        val touch = if (sale.touchVisit >= 0) names.origin(world.visits[sale.touchVisit]).filterKeys { it in ON_PAYMENTS } else emptyMap()
        val customer = if (identity == null) mapOf("email" to "customer${sale.customer}@mail.example")
            else mapOf("visitor_name" to identity["name"], "name" to identity["name"], "email" to identity["email"])
        return touch + mapOf(
            "id" to DemoWorld.id("payment", catalog.id, number), "provider" to catalog.provider, "transaction_id" to "demo_$number", "type" to sale.kind.code,
            "amount" to sale.amount, "currency" to catalog.currency, "revenue" to sale.revenue, "revenue_currency" to catalog.currency, "ts" to sale.time,
            "customer_id" to "cus_${sale.customer}", "subscription_id" to sale.subscription?.let { "sub_$it" },
            "billing_interval" to if (sale.subscription != null) catalog.plans[sale.plan].interval?.code else null, "description" to catalog.plans[sale.plan].name,
            "visitor_id" to sale.visitor?.let(::visitorId),
        ) + customer
    }

    fun payments(limit: Int, offset: Int): List<Json> {
        val found = mutableListOf<DemoWorld.Sale>()
        eachSale(range.from, range.to, found::add)
        return found.asReversed().drop(offset).take(limit).map(::payment)
    }

    fun realtime(): Json {
        class Live(val index: Int, val visit: DemoWorld.Visit, val isStaying: Boolean)

        val live = mutableListOf<Live>()
        val recent = mutableListOf<Json>()
        eachVisit(now - 90 * MINUTE, now + 1) { index, visit ->
            if (lastSeen(visit) > now - 5 * MINUTE) live.add(Live(index, visit, false))
            if (visit.end + 1000 > now - 30 * MINUTE) for (event in events(index, visit)) if (event["ts"] as Long > now - 30 * MINUTE) recent.add(names.origin(visit) + event)
        }
        // Whenever someone looks around, somebody is there: at a quiet hour the last few people stay longer.
        val company = 1 + (catalog.visits.endInclusive / 100).toInt()
        val visitors = live.mapTo(mutableSetOf()) { it.visit.visitor }
        if (live.size < company) {
            val latest = mutableListOf<Live>()
            eachVisit(now - DemoWorld.DAY, now + 1) { index, visit -> latest.add(Live(index, visit, true)) }
            for (item in latest.asReversed()) if (live.size < company && visitors.add(item.visit.visitor)) live.add(item)
        }
        val payments = mutableListOf<DemoWorld.Sale>()
        eachSale(now - DemoWorld.DAY + 1, now + 1, payments::add)
        return mapOf(
            "visitors" to visitors.size,
            "sessions" to live.sortedByDescending { lastSeen(it.visit) }.map { session(it.index, it.visit, it.isStaying) },
            "recent_events" to recent.sortedByDescending { it["ts"] as Long }.take(50),
            "recent_payments" to payments.asReversed().take(20).map(::payment),
        )
    }

    private fun session(index: Int, visit: DemoWorld.Visit, isStaying: Boolean): Json {
        val place = catalog.places[visit.place]
        val seen = (0 until maxOf(1, pages(visit))).map(visit::page)
        var score = 0.013 * catalog.sources[visit.source].intent
        if (!visit.isNew) score *= 1.6
        if (seen.size >= 3) score *= 1.3
        if (goals(visit) != 0) score *= 1.5
        if (catalog.pricingPage in seen) score *= 2.2
        if (known(visit.visitor) != null) score *= 1.5
        return names.origin(visit) + identity(visit.visitor) + mapOf(
            "id" to visitId(index), "visitor_id" to visitorId(visit.visitor), "started_at" to if (isStaying) maxOf(visit.start, now - 8 * MINUTE) else visit.start,
            "last_seen_at" to if (isStaying) now else lastSeen(visit), "pageviews" to pages(visit), "page" to catalog.pages[seen.last()].path,
            "latitude" to place.latitude, "longitude" to place.longitude, "is_new" to if (visit.isNew) 1 else 0, "buyer_score" to minOf(0.99, score),
        )
    }

    // Goals

    fun goalProperties(goal: String): List<Json> {
        class Entry(var count: Int = 0, val visitors: BitSet = BitSet())

        val number = catalog.goals.indexOf(goal)
        if (number < 0) return emptyList()
        val properties = LinkedHashMap<String, HashMap<String, Entry>>()
        eachVisitAround(range.from, range.to) { index, visit ->
            if (!reached(visit, number) || !inRange(visit.actionTime + number)) return@eachVisitAround
            for ((key, value) in properties(number, index)) {
                val entry = properties.getOrPut(key) { HashMap() }.getOrPut(value) { Entry() }
                entry.count += 1
                entry.visitors.set(visit.visitor)
            }
        }
        return properties.map { (key, values) ->
            val sorted = values.entries.sortedWith(compareByDescending<Map.Entry<String, Entry>> { it.value.visitors.cardinality() }.thenBy { it.key })
            mapOf("key" to key, "values" to sorted.map { (value, entry) -> mapOf("value" to value, "completions" to entry.count, "visitors" to entry.visitors.cardinality()) })
        }
    }

    companion object {
        private const val MINUTE = 60_000L

        /** What the server's lists of people say about their visit. A visitor's own page has all of it, per visit. */
        private val LISTED = setOf("source", "channel", "referrer_domain", "country", "city", "device", "browser", "os", "entry_page")
        private val ON_PAYMENTS = setOf("source", "channel", "referrer_domain", "country", "city", "device", "utm_campaign")

        private fun average(total: Double, count: Int): Double = if (count > 0) total / count else 0.0

        fun json(step: DemoCatalog.Funnel.Step): Json = buildMap {
            put("type", step.type)
            put("label", step.label)
            step.value?.let { put("value", it) }
            step.match?.let { put("match", it) }
        }

        /** What the demo's websites send with their first goal. */
        fun properties(goal: Int, visit: Int): Map<String, String> = if (goal == 0) mapOf("placement" to PLACEMENTS[visit % PLACEMENTS.size]) else emptyMap()
        private val PLACEMENTS = listOf("header", "pricing", "header", "footer", "header", "pricing", "article")

        /** Reads what `Scope` writes. */
        private fun filters(text: String?): List<Filter> {
            val items = text?.let { parse(it.encodeToByteArray()) } as? JsonArray ?: return emptyList()
            return items.map { item ->
                val filter = item as? JsonObject ?: return emptyList()
                Filter(
                    ReportDimension.of(filter.text("dim")) ?: return emptyList(), Filter.Match.entries.firstOrNull { it.code == filter.text("op") } ?: return emptyList(),
                    filter.texts("values"),
                )
            }
        }
    }
}

/** A visit's value for each dimension. */
internal class Names(private val catalog: DemoCatalog) {
    fun value(dimension: ReportDimension, visit: DemoWorld.Visit): String {
        val source = catalog.sources[visit.source]
        val place = catalog.places[visit.place]
        val machine = catalog.machines[visit.machine]
        return when (dimension) {
            ReportDimension.CHANNEL -> source.channel
            ReportDimension.SOURCE -> source.name
            ReportDimension.REFERRER -> source.domain
            ReportDimension.CAMPAIGN -> source.campaign
            ReportDimension.UTM_SOURCE -> source.utmSource
            ReportDimension.UTM_MEDIUM -> source.utmMedium
            ReportDimension.REF -> source.ref
            ReportDimension.ENTRY_PAGE -> catalog.pages[visit.entryPage].path
            ReportDimension.EXIT_PAGE -> catalog.pages[visit.exitPage].path
            ReportDimension.HOSTNAME -> catalog.domain
            ReportDimension.COUNTRY -> place.country
            ReportDimension.REGION -> place.region
            ReportDimension.CITY -> place.city
            ReportDimension.DEVICE -> machine.device
            ReportDimension.BROWSER -> machine.browser
            ReportDimension.OS -> machine.os
            ReportDimension.UTM_TERM, ReportDimension.UTM_CONTENT, ReportDimension.PAGE, ReportDimension.OUTBOUND, ReportDimension.GOAL -> ""
        }
    }

    /** The number of the source, place, machine or page that `value` and `meta` depend on. */
    fun part(dimension: ReportDimension, visit: DemoWorld.Visit): Int = when (dimension) {
        ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.REFERRER, ReportDimension.CAMPAIGN, ReportDimension.UTM_SOURCE, ReportDimension.UTM_MEDIUM,
        ReportDimension.REF,
        -> visit.source
        ReportDimension.ENTRY_PAGE -> visit.entryPage
        ReportDimension.EXIT_PAGE -> visit.exitPage
        ReportDimension.COUNTRY, ReportDimension.REGION, ReportDimension.CITY -> visit.place
        ReportDimension.DEVICE, ReportDimension.BROWSER, ReportDimension.OS -> visit.machine
        ReportDimension.HOSTNAME, ReportDimension.UTM_TERM, ReportDimension.UTM_CONTENT, ReportDimension.PAGE, ReportDimension.OUTBOUND, ReportDimension.GOAL -> 0
    }

    fun meta(dimension: ReportDimension, visit: DemoWorld.Visit): String = when (dimension) {
        ReportDimension.SOURCE -> catalog.sources[visit.source].domain
        ReportDimension.REGION, ReportDimension.CITY -> catalog.places[visit.place].country
        else -> ""
    }

    fun origin(visit: DemoWorld.Visit): Json {
        fun text(dimension: ReportDimension): String? = value(dimension, visit).ifEmpty { null }
        return mapOf(
            "source" to text(ReportDimension.SOURCE), "channel" to text(ReportDimension.CHANNEL), "referrer_domain" to text(ReportDimension.REFERRER),
            "utm_campaign" to text(ReportDimension.CAMPAIGN), "country" to text(ReportDimension.COUNTRY), "region" to text(ReportDimension.REGION),
            "city" to text(ReportDimension.CITY), "device" to text(ReportDimension.DEVICE), "browser" to text(ReportDimension.BROWSER), "os" to text(ReportDimension.OS),
            "entry_page" to text(ReportDimension.ENTRY_PAGE),
        )
    }
}

/** Filters, prepared once for all visits. */
internal class Predicate(filters: List<Filter>, catalog: DemoCatalog) {
    /** Whether each source, place, machine… passes. Looking up a table beats comparing text 200,000 times. */
    private val sources = BooleanArray(catalog.sources.size) { true }
    private val places = BooleanArray(catalog.places.size) { true }
    private val machines = BooleanArray(catalog.machines.size) { true }

    // Filters on pages, goals and links: which ones count, and whether a visit must have one of them or none.
    private class Pages(val allowed: List<Boolean>, val wanted: Boolean, val position: Position)
    private class Goals(val mask: Int, val wanted: Boolean)
    private class Links(val allowed: List<Boolean>, val wanted: Boolean)

    private enum class Position { ANY, ENTRY, EXIT }

    private val pages = mutableListOf<Pages>()
    private val goals = mutableListOf<Goals>()
    private val links = mutableListOf<Links>()
    private var never = false
    private val passesAll = filters.isEmpty()

    init {
        val names = Names(catalog)
        fun visit(source: Int = 0, place: Int = 0, machine: Int = 0) = DemoWorld.Visit(
            start = 0, visitor = 0, duration = 0, pages = 0, pageCount = 1, goals = 0, source = source, place = place, machine = machine, isNew = false,
            link = DemoWorld.NO_LINK,
        )
        for (filter in filters) {
            val match = when (filter.match) {
                Filter.Match.IS_NOT -> Filter.Match.IS
                Filter.Match.DOES_NOT_CONTAIN -> Filter.Match.CONTAINS
                else -> filter.match
            }
            val positive = filter.copy(match = match)
            val wanted = match == filter.match
            when (filter.dimension) {
                ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.REFERRER, ReportDimension.CAMPAIGN, ReportDimension.UTM_SOURCE, ReportDimension.UTM_MEDIUM,
                ReportDimension.UTM_TERM, ReportDimension.UTM_CONTENT, ReportDimension.REF,
                -> for (i in sources.indices) sources[i] = sources[i] && matches(filter, names.value(filter.dimension, visit(source = i)))
                ReportDimension.COUNTRY, ReportDimension.REGION, ReportDimension.CITY ->
                    for (i in places.indices) places[i] = places[i] && matches(filter, names.value(filter.dimension, visit(place = i)))
                ReportDimension.DEVICE, ReportDimension.BROWSER, ReportDimension.OS ->
                    for (i in machines.indices) machines[i] = machines[i] && matches(filter, names.value(filter.dimension, visit(machine = i)))
                ReportDimension.HOSTNAME -> never = never || !matches(filter, catalog.domain)
                ReportDimension.PAGE -> pages.add(Pages(catalog.pages.map { matches(positive, it.path) }, wanted, Position.ANY))
                ReportDimension.ENTRY_PAGE -> pages.add(Pages(catalog.pages.map { matches(filter, it.path) }, true, Position.ENTRY))
                ReportDimension.EXIT_PAGE -> pages.add(Pages(catalog.pages.map { matches(filter, it.path) }, true, Position.EXIT))
                ReportDimension.GOAL -> goals.add(Goals(catalog.goals.foldIndexed(0) { i, mask, goal -> if (matches(positive, goal)) mask or (1 shl i) else mask }, wanted))
                ReportDimension.OUTBOUND -> links.add(Links(catalog.links.map { matches(positive, it) }, wanted))
            }
        }
    }

    fun matches(visit: DemoWorld.Visit): Boolean {
        if (passesAll) return true
        if (never || !sources[visit.source] || !places[visit.place] || !machines[visit.machine]) return false
        for (filter in pages) {
            val found = when (filter.position) {
                Position.ANY -> (0 until visit.pageCount).any { filter.allowed[visit.page(it)] }
                Position.ENTRY -> filter.allowed[visit.entryPage]
                Position.EXIT -> filter.allowed[visit.exitPage]
            }
            if (found != filter.wanted) return false
        }
        for (filter in goals) if ((visit.goals and filter.mask != 0) != filter.wanted) return false
        for (filter in links) if ((visit.link != DemoWorld.NO_LINK && filter.allowed[visit.link]) != filter.wanted) return false
        return true
    }

    companion object {
        fun matches(filter: Filter, value: String): Boolean = when (filter.match) {
            Filter.Match.IS -> value in filter.values
            Filter.Match.IS_NOT -> value !in filter.values
            Filter.Match.CONTAINS -> filter.values.any { value.contains(it, ignoreCase = true) }
            Filter.Match.DOES_NOT_CONTAIN -> filter.values.none { value.contains(it, ignoreCase = true) }
        }
    }
}
