package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.kit.start
import java.time.DayOfWeek
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.math.PI
import kotlin.math.pow
import kotlin.math.sin

/** SplitMix64: small, fast, and the same on every device. */
internal class DemoRandom(seed: ULong) {
    private var state = seed

    fun next(): ULong {
        state += 0x9e37_79b9_7f4a_7c15uL
        var z = state
        z = (z xor (z shr 30)) * 0xbf58_476d_1ce4_e5b9uL
        z = (z xor (z shr 27)) * 0x94d0_49bb_1331_11ebuL
        return z xor (z shr 31)
    }

    /** 0 up to 1. */
    fun unit(): Double = (next() shr 11).toLong() / 9_007_199_254_740_992.0
    fun chance(p: Double): Boolean = unit() < p
    fun below(n: Int): Int = (next() % maxOf(1, n).toULong()).toInt()

    companion object {
        /** A seed from text, which must be ASCII: each character counts as one byte. */
        fun seed(text: String, start: ULong, factor: ULong): ULong {
            var seed = start
            for (character in text) seed = seed * factor + character.code.toULong()
            return seed
        }

        /** The numbers of a day begin here. */
        fun day(start: Long): ULong = start.toULong() * 0x2545_f491_4f6c_dd1duL
    }
}

/** A cumulative table for picking by weight. */
internal class DemoWeights(weights: List<Double>) {
    private val sums = DoubleArray(weights.size)

    init {
        var total = 0.0
        weights.forEachIndexed { i, weight ->
            total += weight
            sums[i] = total
        }
    }

    fun pick(random: DemoRandom): Int {
        val target = random.unit() * sums.last()
        for (i in sums.indices) if (target < sums[i]) return i
        return 0
    }
}

/**
 * Every visit and payment of a made-up business, up to the end of today. The same day always has the same visits, so figures
 * don't change between launches, and today's grow as the day goes on.
 *
 * @param months of history before this one.
 */
internal class DemoWorld(val catalog: DemoCatalog, now: Instant, months: Int = 15) {
    /** Times are epoch milliseconds, as in OpenRev's database. */
    class Visit(
        val start: Long,
        val visitor: Int,
        val duration: Int,
        /** Up to 8 page numbers, one per byte. */
        private val pages: Long,
        val pageCount: Int,
        /** One bit per goal. */
        val goals: Int,
        val source: Int,
        val place: Int,
        val machine: Int,
        val isNew: Boolean,
        /** The outbound link that was clicked, or `NO_LINK`. */
        val link: Int,
    ) {
        fun page(i: Int): Int = (pages ushr (i * 8) and 0xff).toInt()
        fun pageTime(i: Int): Long = start + duration.toLong() * i / pageCount

        /** Goals and links come shortly after the last page. */
        val actionTime: Long get() = minOf(end, pageTime(pageCount - 1) + 4000)
        val end: Long get() = start + duration
        val entryPage: Int get() = page(0)
        val exitPage: Int get() = page(pageCount - 1)
        fun reached(goal: Int): Boolean = goals and (1 shl goal) != 0
        fun sameAs(other: Visit): Boolean = start == other.start && visitor == other.visitor && pages == other.pages
    }

    /** @param since when they signed up: they have no name before. */
    class Person(val index: Int, val since: Long) {
        val name: String
            get() = DemoCatalog.firstNames[index % DemoCatalog.firstNames.size] + " " + DemoCatalog.lastNames[(index / 7 + index * 5) % DemoCatalog.lastNames.size]
        val email: String get() = "${name.lowercase().replace(' ', '.')}$index@mail.example"
        val userId: String get() = "user_$index"
    }

    class Sale(
        val time: Long,
        val kind: Kind,
        val plan: Int,
        /** Minor units, positive. */
        val amount: Double,
        /** Null when the payment couldn't be linked to a visit. */
        val visitor: Int?,
        val customer: Int,
        val subscription: Int?,
    ) {
        enum class Kind(val code: String) { NEW("new"), RENEWAL("renewal"), REFUND("refund") }

        var firstVisit = -1
        var lastVisit = -1

        /** The visit that gets the credit: the last one that wasn't direct. */
        var touchVisit = -1

        val isRefund: Boolean get() = kind == Kind.REFUND
        val revenue: Double get() = if (isRefund) -amount else amount
    }

    private class Comeback(val visitor: Int, val source: Int, val buys: Boolean)
    private class Subscription(val id: Int, val customer: Int, val visitor: Int?, val plan: Int)
    private class Renewal(val time: Long, val subscription: Subscription)
    private class Arrival(val time: Long, val comeback: Comeback?)

    val visits: List<Visit>
    val sales: List<Sale>
    val people: Map<Int, Person>

    /** The end of the last generated day. */
    val horizon: Long

    /** `visitsOf` from `offsets[v]` to `offsets[v + 1]` are visitor v's visits, oldest first. */
    private val offsets: IntArray
    private val visitsOf: IntArray

    val visitorCount: Int get() = offsets.size - 1
    fun visits(visitor: Int): List<Int> = visitsOf.asList().subList(offsets[visitor], offsets[visitor + 1])

    init {
        val zone = catalog.timeZone
        val today = now.day(zone)
        // Starts on the first of a month, so history stays the same all month long.
        val first = today.withDayOfMonth(1).minusMonths(months.toLong())
        val start = first.start(zone).toEpochMilli()
        val dayCount = ChronoUnit.DAYS.between(first, today).toInt() + 1

        val sourcePick = DemoWeights(catalog.sources.map { it.weight })
        val placePick = DemoWeights(catalog.places.map { it.weight })
        val machinePick = DemoWeights(catalog.machines.map { it.weight })
        val entryPick = DemoWeights(catalog.pages.map { it.entry })
        val nextPick = DemoWeights(catalog.pages.map { it.next })
        val planPick = DemoWeights(catalog.plans.map { it.weight })
        val siteSeed = DemoRandom.seed(catalog.id, 17uL + catalog.variant.toULong(), 31uL)

        val visits = ArrayList<Visit>(dayCount * catalog.visits.endInclusive.toInt())
        val sales = ArrayList<Sale>()
        val people = HashMap<Int, Person>()
        // Where and on what each visitor browses: they keep it when they come back.
        val places = Numbers()
        val machines = Numbers()
        val comebacks = HashMap<Int, MutableList<Comeback>>()
        val renewals = HashMap<Int, MutableList<Renewal>>()
        val refunds = HashMap<Int, MutableList<Sale>>()
        var customers = 0
        var subscriptions = 0

        val spikes = catalog.spikes.associateBy { dayCount - 1 - it.daysAgo }

        for (day in 0 until dayCount) {
            val date = first.plusDays(day.toLong())
            val dayStart = date.start(zone).toEpochMilli()
            // Seeded by the date, not by the position, so a day is the same whenever the history starts.
            val ofDay = DemoRandom(siteSeed + DemoRandom.day(dayStart))

            fun schedule(subscription: Subscription, after: Long, interval: DemoCatalog.Plan.Interval) {
                val next = after + ((if (interval == DemoCatalog.Plan.Interval.MONTH) 365.25 / 12 else 365.25) * DAY).toLong()
                renewals.getOrPut(((next - start) / DAY).toInt()) { mutableListOf() }.add(Renewal(next, subscription))
            }

            fun buy(time: Long, visitor: Int?, random: DemoRandom) {
                customers += 1
                val planIndex = planPick.pick(random)
                val plan = catalog.plans[planIndex]
                var subscription: Int? = null
                if (plan.interval != null) {
                    subscriptions += 1
                    subscription = subscriptions
                    schedule(Subscription(subscriptions, customers, visitor, planIndex), time, plan.interval)
                }
                sales.add(Sale(time, Sale.Kind.NEW, planIndex, plan.price, visitor, customers, subscription))
                if (random.chance(0.03)) {
                    val delay = 1 + random.below(3)
                    refunds.getOrPut(day + delay) { mutableListOf() }
                        .add(Sale(time + delay * DAY, Sale.Kind.REFUND, planIndex, plan.price, visitor, customers, subscription))
                }
            }

            // Visits: more on weekdays, more over time, with some noise.
            val progress = day.toDouble() / maxOf(1, dayCount - 1)
            val growth = catalog.visits.start + (catalog.visits.endInclusive - catalog.visits.start) * progress.pow(1.25)
            val weekly = if (date.dayOfWeek == DayOfWeek.SUNDAY || date.dayOfWeek == DayOfWeek.SATURDAY) 0.72 else 1.06
            val spike = spikes[day]
            val base = growth * weekly * (0.9 + ofDay.unit() * 0.2)
            val count = (base * (1 + (spike?.size ?: 0.0))).toInt()

            // Times of day follow a soft curve that peaks in the afternoon.
            fun time(): Long {
                while (true) {
                    val hour = ofDay.unit() * 24
                    if (ofDay.unit() < 0.68 + 0.32 * sin((hour - 8.5) / 24 * 2 * PI)) return dayStart + (hour * 3_600_000).toLong()
                }
            }
            val arrivals = ArrayList<Arrival>(count + 8)
            repeat(count) { arrivals.add(Arrival(time(), null)) }
            for (comeback in comebacks.remove(day).orEmpty()) arrivals.add(Arrival(time(), comeback))
            arrivals.sortWith { a, b -> a.time.compareTo(b.time) }

            for ((index, arrival) in arrivals.withIndex()) {
                // Each visit has its own numbers, so adding one doesn't change the ones after it.
                val random = DemoRandom(siteSeed xor (dayStart.toULong() + index.toULong() * 0x9e37_79b9uL))
                val comeback = arrival.comeback
                val buysNow = comeback?.buys == true
                val visitor: Int
                val source: Int
                var isNew = false
                if (comeback != null) {
                    visitor = comeback.visitor
                    source = comeback.source
                } else if (places.size > 400 && random.chance(0.17)) {
                    // Someone who came in the last weeks.
                    val recent = minOf(places.size, 6000)
                    visitor = places.size - 1 - (random.unit().pow(1.8) * (recent - 1)).toInt()
                    source = if (random.chance(0.45)) 0 else sourcePick.pick(random)
                } else {
                    visitor = places.size
                    isNew = true
                    source = if (spike != null && random.chance(spike.size / (1 + spike.size))) spike.source else sourcePick.pick(random)
                    places.add(placePick.pick(random))
                    machines.add(machinePick.pick(random))
                }
                val intent = catalog.sources[source].intent

                var pages = 0L
                var pageCount = 0
                var seesPricing = false
                fun see(page: Int) {
                    pages = pages or (page.toLong() shl (pageCount * 8))
                    pageCount += 1
                    if (page == catalog.pricingPage) seesPricing = true
                }
                see(entryPick.pick(random))
                while (pageCount < 5 && random.chance(if (pageCount == 1) 0.52 else 0.6)) see(nextPick.pick(random))
                val interested = buysNow || random.chance(0.17 * (0.5 + intent / 2))
                if (interested && !seesPricing) see(catalog.pricingPage)

                var goals = 0
                if (interested && visitor !in people && comeback == null && random.chance(minOf(0.9, catalog.signupRate / 0.15 * intent))) goals = goals or 1
                if (random.chance(0.045)) goals = goals or 4
                if (catalog.goals.size > 3 && random.chance(0.02)) goals = goals or 8

                val bounced = pageCount == 1 && goals == 0
                val seconds = if (bounced) 4 + random.unit() * 50 else pageCount * (18 + 95 * random.unit()) + 12
                var buys = buysNow
                if (goals and 1 != 0 && random.chance(catalog.purchaseRate)) {
                    // Some pay right away, others come back for it in the next two weeks.
                    if (random.chance(0.45)) {
                        buys = true
                    } else {
                        val later = day + 1 + random.below(13)
                        comebacks.getOrPut(later) { mutableListOf() }.add(Comeback(visitor, if (random.chance(0.6)) 0 else source, true))
                    }
                }
                if (buys) goals = goals or 2

                val visit = Visit(
                    start = arrival.time, visitor = visitor, duration = (seconds * 1000).toInt(), pages = pages, pageCount = pageCount, goals = goals, source = source,
                    place = places[visitor], machine = machines[visitor], isNew = isNew, link = if (random.chance(0.03)) random.below(catalog.links.size) else NO_LINK,
                )
                visits.add(visit)
                if (goals and 1 != 0) people[visitor] = Person(people.size, visit.actionTime)
                if (buys) buy(visit.actionTime + 2000, visitor, random)
            }

            // Money that comes without a visit: renewals, refunds, and the odd payment nobody can link.
            for (renewal in renewals.remove(day).orEmpty()) {
                if (ofDay.chance(0.055)) continue // cancelled
                val old = renewal.subscription
                val upgrades = ofDay.chance(0.025) && old.plan < 2
                val subscription = if (upgrades) Subscription(old.id, old.customer, old.visitor, old.plan + 1) else old
                val plan = catalog.plans[subscription.plan]
                sales.add(Sale(renewal.time, Sale.Kind.RENEWAL, subscription.plan, plan.price, subscription.visitor, subscription.customer, subscription.id))
                if (plan.interval != null) schedule(subscription, renewal.time, plan.interval)
            }
            sales += refunds.remove(day).orEmpty()
            if (ofDay.chance(0.12)) buy(time(), null, ofDay)
        }

        // The busiest order in the app is by time.
        visits.sortWith { a, b -> if (a.start != b.start) a.start.compareTo(b.start) else a.visitor.compareTo(b.visitor) }
        sales.sortWith { a, b -> if (a.time != b.time) a.time.compareTo(b.time) else a.customer.compareTo(b.customer) }

        val offsets = IntArray(places.size + 1)
        for (visit in visits) offsets[visit.visitor + 1] += 1
        for (i in 1 until offsets.size) offsets[i] += offsets[i - 1]
        val next = offsets.copyOf()
        val visitsOf = IntArray(visits.size)
        visits.forEachIndexed { i, visit -> visitsOf[next[visit.visitor]++] = i }

        for (sale in sales) {
            val visitor = sale.visitor ?: continue
            for (i in offsets[visitor] until offsets[visitor + 1]) {
                val index = visitsOf[i]
                if (visits[index].start > sale.time + 3_600_000) break
                if (sale.firstVisit < 0) sale.firstVisit = index
                sale.lastVisit = index
                if (catalog.sources[visits[index].source].channel != "Direct") sale.touchVisit = index
            }
            if (sale.touchVisit < 0) sale.touchVisit = sale.lastVisit
        }

        this.visits = visits
        this.sales = sales
        this.people = people
        this.offsets = offsets
        this.visitsOf = visitsOf
        horizon = today.plusDays(1).start(zone).toEpochMilli()
    }

    /** The first visit that starts at `time` or later. */
    fun firstVisit(from: Long): Int = lowerBound(visits.size) { visits[it].start < from }
    fun firstSale(from: Long): Int = lowerBound(sales.size) { sales[it].time < from }

    /** A list of numbers without an object for each. */
    private class Numbers {
        private var items = IntArray(1024)
        var size = 0
            private set

        operator fun get(i: Int): Int = items[i]
        fun add(number: Int) {
            if (size == items.size) items = items.copyOf(size * 2)
            items[size++] = number
        }
    }

    companion object {
        /** In milliseconds. */
        const val DAY = 86_400_000L
        const val NO_LINK = 255

        private inline fun lowerBound(count: Int, before: (Int) -> Boolean): Int {
            var low = 0
            var high = count
            while (low < high) {
                val middle = (low + high) / 2
                if (before(middle)) low = middle + 1 else high = middle
            }
            return low
        }

        private fun idRandom(kind: String, site: String, number: Int) = DemoRandom(DemoRandom.seed(site, DemoRandom.seed(kind, number.toULong() + 7uL, 131uL), 131uL))

        /** Ids shaped like the tracker's, made from a kind and a number. */
        fun id(kind: String, site: String, number: Int): String {
            val random = idRandom(kind, site, number)
            val halves = longArrayOf(random.next().toLong(), random.next().toLong())
            val text = StringBuilder(36)
            for (position in 0 until 32) {
                if (position == 8 || position == 12 || position == 16 || position == 20) text.append('-')
                val digit = (halves[position / 16] ushr (60 - position % 16 * 4) and 15).toInt()
                text.append(if (position == 12) '4' else if (position == 16) 'a' else "0123456789abcdef"[digit])
            }
            return text.toString()
        }

        /** Which number an id was made from. Compares its beginning first: writing out an id for everyone takes a phone a while. */
        fun number(id: String, kind: String, site: String, count: Int): Int? {
            val start = id.take(8).toULongOrNull(16) ?: return null
            return (0 until count).firstOrNull { idRandom(kind, site, it).next() shr 32 == start && id(kind, site, it) == id }
        }
    }
}
