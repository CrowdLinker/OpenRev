package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.CostGroup
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.InstallGroup
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.rounded
import com.crowdlinker.openrev.kit.start
import java.time.LocalDate
import java.util.BitSet
import kotlin.math.abs
import kotlin.math.pow
import kotlin.math.sqrt

// Site Health, page speed, app installs, failed payments and forms of the demo. Their numbers follow the demo's visits and sales,
// so they fit the other reports. Titles and advice are the server's own sentences.

private val DemoReports.isLumen: Boolean get() = catalog.id == DemoCatalog.lumen.id

/** The same for a thing whenever it's asked for, from 0 up to 1. */
private fun DemoReports.chance(thing: String, number: Int): Double =
    DemoRandom(DemoRandom.seed(catalog.id + thing, number.toULong() * 0x9e37_79b9_7f4a_7c15uL, 31uL)).unit()

private fun MutableMap<String, Int>.count(key: String, by: Int = 1) = merge(key, by, Int::plus)

/** Most first, and the same order every time. */
private fun Map<String, Int>.most(): List<Map.Entry<String, Int>> = entries.sortedWith(compareByDescending<Map.Entry<String, Int>> { it.value }.thenBy { it.key })

// Site Health

internal fun DemoReports.health(): Json {
    val hour = 3_600_000L
    fun ago(days: Double): Long = now - (days * DemoWorld.DAY).toLong()
    fun problem(kind: String, target: String, level: String, visits: Int, revenue: Double, title: String, text: String, fix: String, daysAgo: Double, ended: Double? = null) = mapOf(
        "kind" to kind, "target" to target, "level" to level, "visits" to visits, "revenue" to revenue, "title" to title, "text" to text, "fix" to fix,
        "started_at" to ago(daysAgo), "ended_at" to ended?.let(::ago),
    )
    val slow = "Open Speed to see on which devices and in which countries. Large images, heavy scripts and a slow server are the usual causes."
    val problems = if (isLumen) listOf(
        problem(
            "not_found", "/pricing-2026", "medium", 38, 9800.0, "/pricing-2026 doesn't exist (404)",
            "38 visits ended up there in the last 7 days. Most came from newsletter.example.",
            "Put the page back or redirect its address to the right one, and correct the link if it's yours.", daysAgo = 3.2,
        ),
        problem(
            "slow_page", "/compare/spreadsheets", "low", 1180, 61_200.0, "/compare/spreadsheets is slow",
            "One in four loads has a main content time (LCP) of 4.6 s or worse, which Google calls poor. 1,180 visitors saw it in the last 30 days.", slow, daysAgo = 9.0,
        ),
    ) else listOf(
        problem(
            "page_error", "/products/moss-vase", "high", 57, 26_700.0, "/products/moss-vase gives an error (500)",
            "57 visits ended up there in the last 7 days. Most came from your page /collections/tableware. 12 visits came from ads you pay for.",
            "Look for this address in your server's error log, or ask whoever builds your website.", daysAgo = 0.4,
        ),
    )
    val ended = problem(
        "slow_page", "/", "low", 2210, 88_000.0, "/ is slow",
        "One in four loads has a main content time (LCP) of 4.2 s or worse, which Google calls poor. 2,210 visitors saw it in the last 30 days.", slow, daysAgo = 24.0, ended = 11.0,
    )
    fun outage(daysAgo: Double, minutes: Int, reason: Any) =
        mapOf("started_at" to ago(daysAgo), "ended_at" to ago(daysAgo) + minutes * 60_000L, "reason" to reason, "sure" to true)
    val minutes = if (isLumen) listOf(0.0, 12.0, 12.0) else listOf(0.0, 0.0, 41.0)
    var pageviews = 0
    everything.eachVisit(now - 7 * DemoWorld.DAY, now + 1) { _, visit -> pageviews += visit.pageCount }
    return mapOf(
        "problems" to problems, "ignored" to emptyList<Json>(), "ended" to listOf(ended), "checked_at" to now - 23 * 60_000, "last_pageview" to now - 40_000,
        "pageviews" to pageviews, "enough" to true, "status_share" to 1,
        "site_check" to mapOf("on" to true, "checked_at" to now - 7 * hour, "outcome" to "ok", "pages" to catalog.pages.size),
        "uptime" to mapOf(
            "on" to true, "path" to "/", "state" to "up", "why" to null, "checked_at" to now - 130_000, "every_minutes" to 5, "jobs_wait" to false,
            "periods" to listOf(1, 7, 30).zip(minutes) { days, down -> mapOf("days" to days, "up" to 1 - down / (days * 1440), "measured" to 1) },
            "outages" to listOf(if (isLumen) outage(5.3, 12, 503) else outage(16.8, 41, "unreachable")),
        ),
        "page_errors" to mapOf("on" to true, "collected" to true, "left_out" to emptyList<Json>()),
    )
}

// Speed

/** @param typical what three out of four loads of an ordinary page need. */
private class SpeedLimit(val key: String, val good: Double, val poor: Double, val typical: Double)

private val speedLimits = listOf(
    SpeedLimit("lcp", 2500.0, 4000.0, 1900.0), SpeedLimit("inp", 200.0, 500.0, 140.0), SpeedLimit("cls", 0.1, 0.25, 0.05), SpeedLimit("fcp", 1800.0, 3000.0, 1150.0),
    SpeedLimit("ttfb", 800.0, 1800.0, 420.0),
)

private fun DemoReports.speedStats(loads: Int, slowness: Double, seed: String, number: Int): Json = speedLimits.associate { metric ->
    if (loads == 0) return@associate metric.key to null
    val value = metric.typical * slowness * (0.9 + chance(seed + metric.key, number) * 0.2)
    fun within(limit: Double) = (1 - 0.25 * (value / limit).pow(1.9)).coerceIn(0.02, 0.99)
    val good = within(metric.good)
    val notPoor = within(metric.poor)
    metric.key to mapOf(
        "p75" to if (metric.key == "cls") (value * 1000).rounded() / 1000 else value.rounded(),
        "rating" to if (value <= metric.good) "good" else if (value <= metric.poor) "needs_work" else "poor", "samples" to loads, "few" to (loads < 50), "good" to good,
        "needs_work" to maxOf(0.0, notPoor - good), "poor" to 1 - maxOf(good, notPoor),
    )
}

internal fun DemoReports.speed(device: String?): Json {
    class Page(var loads: Int = 0, val visitors: BitSet = BitSet())
    class Side(var visits: Int = 0, var buyers: Int = 0, var revenue: Double = 0.0) {
        val rate: Double get() = if (visits > 0) buyers.toDouble() / visits else 0.0
        fun toJson(): Json = mapOf("visits" to visits, "conversions" to buyers, "conversion_rate" to rate, "revenue" to revenue)
    }

    val reports = everything
    val interval = if (range.interval == Granularity.HOUR) Granularity.DAY else range.interval
    val pages = HashMap<String, Page>()
    val devices = HashMap<String, Int>()
    val countries = HashMap<String, Int>()
    val browsers = HashMap<String, Int>()
    val byDay = HashMap<LocalDate, Int>()
    var total = 0
    val fast = Side()
    val late = Side()
    val sides = HashMap<Int, Side>()
    reports.eachVisit(range.from, range.to) { index, visit ->
        val machine = catalog.machines[visit.machine]
        devices.count(machine.device, visit.pageCount)
        if (device != null && machine.device != device) return@eachVisit
        total += visit.pageCount
        for (i in 0 until visit.pageCount) {
            val page = pages.getOrPut(catalog.pages[visit.page(i)].path) { Page() }
            page.loads += 1
            page.visitors.set(visit.visitor)
        }
        countries.count(catalog.places[visit.place].country, visit.pageCount)
        browsers.count(machine.browser, visit.pageCount)
        byDay.merge(range.day(visit.start), visit.pageCount, Int::plus)
        val side = if (chance("slow visit", index) < (if (machine.device == "mobile") 0.34 else 0.2)) late else fast
        sides[index] = side
        side.visits += 1
    }
    val paid = reports.breakdown(ReportDimension.PAGE, "visitors", 1000).associate { it["value"] as String to it["revenue"] as Double }
    // Who waits buys less often: some of the slow visits that led to a sale count as fast ones.
    reports.eachNumberedSale(range.from, range.to) { number, sale ->
        if (sale.kind != DemoWorld.Sale.Kind.NEW) return@eachNumberedSale
        val side = sides[sale.touchVisit] ?: return@eachNumberedSale
        val counted = if (side === late && chance("patience", number) < 0.25) fast else side
        counted.buyers += 1
        counted.revenue += sale.amount
    }
    val all = (fast.buyers + late.buyers).toDouble() / maxOf(1, fast.visits + late.visits)
    val error = sqrt(all * (1 - all) * (1.0 / maxOf(1, fast.visits) + 1.0 / maxOf(1, late.visits)))
    val apart = fast.rate - late.rate
    val verdict = if (late.visits * all < 5 || late.visits < 100) "too_little" else if (abs(apart) <= 2.58 * error) "none" else if (apart > 0) "fast" else "slow"

    val onDevice = when (device) {
        "mobile" -> 1.35
        "desktop" -> 0.9
        else -> 1.0
    }
    fun slowness(page: String): Double = onDevice * when {
        page.startsWith("/compare") || page.startsWith("/collections") -> 2.35
        page == "/features" || page.startsWith("/products/tide") -> 1.5
        else -> 0.95
    }

    class Row(val path: String, val visitors: Int, val revenue: Double, val stats: Json) {
        val json: Json get() = mapOf("page" to path, "visitors" to visitors, "revenue" to revenue) + stats
    }

    val rows = pages.entries.sortedWith(compareByDescending<Map.Entry<String, Page>> { it.value.visitors.cardinality() }.thenBy { it.key })
        .map { (path, page) -> Row(path, page.visitors.cardinality(), paid[path] ?: 0.0, speedStats(page.loads, slowness(path), path, 1)) }
    val fixes = rows.flatMap { row ->
        speedLimits.take(3).mapNotNull { metric ->
            val stat = row.stats[metric.key] as? Map<*, *> ?: return@mapNotNull null
            if (stat["rating"] == "good" || stat["few"] == true) return@mapNotNull null
            val share = 1 - stat["good"] as Double
            share * row.revenue to mapOf(
                "page" to row.path, "metric" to metric.key, "p75" to stat["p75"], "rating" to stat["rating"], "share" to share, "visitors" to row.visitors, "revenue" to row.revenue,
            )
        }
    }
    fun named(loads: Map<String, Int>, factor: (String) -> Double) = loads.most().map { (value, count) -> mapOf("value" to value) + speedStats(count, factor(value), value, 2) }
    val far = setOf("IN", "AU", "NZ", "ZA", "KE", "JP", "SG", "BR")
    val buckets = DemoRange(mapOf("from" to "${range.day(range.from)}", "to" to "${range.day(range.to - 1)}", "interval" to interval.code), catalog.timeZone, now, 0).buckets()
    val starts = byDay.map { (day, loads) -> day.start(catalog.timeZone).toEpochMilli() to loads }
    return mapOf(
        "enabled" to true, "sample_rate" to 1, "device" to device, "interval" to interval.code, "summary" to speedStats(total, 1.05 * onDevice, "all", 0),
        "timeseries" to buckets.mapIndexed { i, bucket ->
            val end = buckets.getOrNull(i + 1)?.start ?: Long.MAX_VALUE
            val loads = starts.sumOf { (start, loads) -> if (start >= bucket.start && start < end) loads else 0 }
            mapOf("date" to bucket.label, "start" to bucket.start) + speedStats(loads, 1.05 * onDevice, "day", (bucket.start / DemoWorld.DAY).toInt())
        },
        "fix_first" to fixes.sortedByDescending { it.first }.take(5).map { it.second }, "converted_by" to "purchase", "goal" to null,
        "visits" to mapOf("fast" to fast.toJson(), "slow" to late.toJson(), "verdict" to verdict), "visits_from" to null, "pages" to rows.take(50).map { it.json },
        "devices" to named(devices) { if (it == "mobile") 1.35 else if (it == "tablet") 1.1 else 0.9 },
        "countries" to named(countries) { (if (it in far) 1.45 else 0.95) * onDevice }.take(50), "browsers" to named(browsers) { if (it == "Firefox") 1.1 else onDevice },
    )
}

// Failed payments

private val failedReasons = mapOf(
    "insufficient_funds" to "Not enough money on the card or account", "expired" to "The card has expired", "declined" to "The bank refused it without saying why",
    "authentication" to "The buyer didn't confirm it with their bank",
)

/** The whole answer: the totals are next to the rows. */
internal fun DemoReports.failedPayments(by: CostGroup, limit: Int): Json {
    class Tally {
        var bills = 0
        var billsPaid = 0
        var open = 0
        var first = 0
        var firstPaid = 0
        var owed = 0.0
        var sales = 0.0
        var refunds = 0.0
        val billReasons = HashMap<String, Int>()
        val firstReasons = HashMap<String, Int>()
        var meta = ""

        fun toJson(): Json = mapOf(
            "bill_people" to bills, "bill_paid_later" to billsPaid, "open_people" to open, "open_amount" to owed, "first_people" to first, "first_paid_later" to firstPaid,
            "sales" to sales, "refunds" to refunds, "refunded_share" to if (sales > 0) refunds / sales else null,
        )
    }

    fun reason(seed: String, number: Int): String = chance(seed, number).let {
        if (it < 0.46) "insufficient_funds" else if (it >= 0.68) "declined" else if (seed == "bill") "expired" else "authentication"
    }

    val dimension = when (by) {
        CostGroup.CHANNEL -> ReportDimension.CHANNEL
        CostGroup.SOURCE -> ReportDimension.SOURCE
        else -> ReportDimension.CAMPAIGN
    }
    val total = Tally()
    val rows = HashMap<String, Tally>()
    fun add(visit: Int, change: (Tally) -> Unit) {
        val row = rows.getOrPut(if (visit < 0) BreakdownRow.UNATTRIBUTED else names.value(dimension, world.visits[visit])) { Tally() }
        if (visit >= 0) row.meta = maxOf(row.meta, catalog.sources[world.visits[visit].source].domain)
        change(total)
        change(row)
    }

    // Shopify doesn't say which payments failed.
    val tells = catalog.provider == "stripe"
    /** The last charge of each subscription, and when the next one was due. */
    val ends = HashMap<Int, Pair<DemoWorld.Sale, Long>>()
    for (sale in world.sales) {
        if (sale.time > now) break
        if (sale.subscription == null || sale.isRefund) continue
        val length = if (catalog.plans[sale.plan].interval == DemoCatalog.Plan.Interval.YEAR) 365.25 else 365.25 / 12
        ends[sale.subscription] = sale to sale.time + (length * DemoWorld.DAY).toLong()
    }
    eachSale(range.from, range.to) { sale ->
        val number = (sale.time / 1000).toInt() xor sale.customer
        add(sale.touchVisit) { if (sale.isRefund) it.refunds += sale.amount else it.sales += sale.amount }
        if (!tells) return@eachSale
        if (sale.kind == DemoWorld.Sale.Kind.RENEWAL && chance("late", number) < 0.055) {
            add(sale.touchVisit) {
                it.bills += 1
                it.billsPaid += 1
                it.billReasons.count(reason("bill", number))
            }
        } else if (sale.kind == DemoWorld.Sale.Kind.NEW && chance("again", number) < 0.06) {
            add(sale.touchVisit) {
                it.first += 1
                it.firstPaid += 1
                it.firstReasons.count(reason("first", number))
            }
        }
    }
    if (tells) {
        for ((subscription, end) in ends) {
            val (sale, due) = end
            if (due < range.from || due >= minOf(range.to, now) || chance("unpaid", subscription) >= 0.5) continue
            if (filters.isNotEmpty() && (sale.touchVisit < 0 || !accepts.matches(world.visits[sale.touchVisit]))) continue
            add(sale.touchVisit) {
                it.bills += 1
                it.open += 1
                it.owed += sale.amount
                it.billReasons.count(reason("bill", subscription))
            }
        }
        // They began to pay, and gave up.
        eachVisit(range.from, range.to) { index, visit ->
            if (goals(visit) and 1 == 0 || goals(visit) and 2 != 0 || chance("gave up", index) >= 0.06) return@eachVisit
            add(index) {
                it.first += 1
                it.firstReasons.count(reason("first", index))
            }
        }
    }
    val shown = rows.entries.filter { (_, row) -> row.bills > 0 || row.first > 0 || row.refunds > 0 }
        .sortedWith(compareByDescending<Map.Entry<String, Tally>> { it.value.bills + it.value.first }.thenByDescending { it.value.refunds }.thenBy { it.key })
    val reasons = (total.billReasons.keys + total.firstReasons.keys).associateWith { (total.billReasons[it] ?: 0) + (total.firstReasons[it] ?: 0) }
    return mapOf(
        "group" to by.code, "attribution" to "last_non_direct", "total" to total.toJson(), "count" to shown.size, "above_limit" to 0,
        "data" to shown.take(limit).map { (value, row) ->
            val bill = row.billReasons.most().firstOrNull()?.key
            val first = row.firstReasons.most().firstOrNull()?.key
            row.toJson() + mapOf(
                "value" to value, "meta" to row.meta.ifEmpty { null }, "bill_reason" to bill, "bill_reason_text" to failedReasons[bill], "first_reason" to first,
                "first_reason_text" to failedReasons[first],
            )
        },
        "reasons" to reasons.most().map { (reason, _) ->
            mapOf("reason" to reason, "text" to failedReasons[reason], "bill_people" to (total.billReasons[reason] ?: 0), "first_people" to (total.firstReasons[reason] ?: 0))
        },
    )
}

// App installs

internal fun DemoReports.installs(by: InstallGroup): Json {
    /** @param daily installs on a normal day now. */
    class Kind(val daily: Double, val json: Json)

    fun play(adGroup: String, number: Int, daily: Double) = Kind(
        daily,
        mapOf("basis" to "play", "source" to "Google", "ad_platform" to "google_ads", "campaign_id" to "2001", "campaign" to "brand-search") +
            if (by == InstallGroup.CAMPAIGN) emptyMap() else mapOf("ad_group_id" to "300$number", "ad_group" to adGroup),
    )
    val kinds = if (!isLumen) emptyList() else (if (by == InstallGroup.CAMPAIGN) listOf(play("", 0, 3.1)) else listOf(play("Name", 1, 2.1), play("Alternatives", 2, 1.0))) + listOf(
        Kind(2.2, mapOf("basis" to "apple_ads", "source" to "Apple Ads", "ad_platform" to "apple_ads", "campaign_id" to "7001", "campaign" to "Lumen in search")),
        Kind(4.4, mapOf("basis" to "website")), Kind(5.2, mapOf("basis" to "none")),
    )
    val days = DemoOutside(world).days(range.from, minOf(range.to, now + 1))
    var all = 0
    var again = 0
    var unknown = 0
    val rows = kinds.mapNotNull { kind ->
        var installs = 0
        var back = 0
        var revenue = 0.0
        var customers = 0
        for (start in days) {
            val today = (start / DemoWorld.DAY).toInt()
            val growth = maxOf(0.2, 1 - (world.horizon - start).toDouble() / DemoWorld.DAY / 500)
            val count = (kind.daily * growth * 2 * chance("installs${kind.daily}", today) + 0.5).toInt()
            installs += count
            if (chance("reinstalls${kind.daily}", today) < 0.16) back += 1
            for (i in 0 until count) {
                if (chance("app buyer${kind.daily}$i", today) >= 0.07 || start >= now - 3 * DemoWorld.DAY) continue
                customers += 1
                revenue += if (chance("app plan${kind.daily}$i", today) < 0.7) 1900 else 4900
            }
        }
        if (installs == 0 && back == 0) return@mapNotNull null
        all += installs
        again += back
        if (kind.json["basis"] == "none") unknown = installs
        installs to kind.json + mapOf(
            "installs" to installs, "clicks" to if ("campaign" in kind.json) installs else 0, "views" to 0, "reinstalls" to back, "revenue" to revenue, "customers" to customers,
        )
    }
    return mapOf(
        "group" to by.code, "installs" to all, "unknown" to unknown, "reinstalls" to again, "apple_totals" to emptyList<Json>(),
        "rows" to rows.sortedByDescending { it.first }.map { it.second },
    )
}

// Forms

/** @param answered the share of people asked who answer. */
private class DemoForm(val id: String, val name: String, val trigger: String, val questions: List<Question>, val answered: Double) {
    /** @param asksSource it asks where people heard of the business, so it can be compared with what was tracked. */
    class Question(val id: String, val type: String, val title: String, val options: List<String> = emptyList(), val asksSource: Boolean = false)

    class Response(val id: String, val time: Long, val visit: Int, val sale: DemoWorld.Sale?, val option: Int? = null, val score: Int? = null, val text: String? = null)

    companion object {
        val lumen = listOf(
            DemoForm(
                "demo-form-heard", "How did you hear about us?", "sale",
                listOf(
                    Question(
                        "heard", "one", "How did you hear about us?",
                        listOf("A search engine", "ChatGPT or another AI", "A friend or colleague", "X or Reddit", "A newsletter", "Somewhere else"), asksSource = true,
                    ),
                    Question("almost", "long", "What almost stopped you from buying?"),
                ),
                answered = 0.62,
            ),
            DemoForm(
                "demo-form-missing", "Two quick questions", "seconds",
                listOf(Question("likely", "score", "How likely are you to recommend Lumen?"), Question("missing", "long", "What were you looking for?")), answered = 0.11,
            ),
        )
        val fable = listOf(
            DemoForm(
                "demo-form-found", "A question about your order", "sale",
                listOf(Question("for", "one", "Who is it for?", listOf("For me", "A gift", "For a restaurant or shop")), Question("stars", "stars", "How was ordering?")), answered = 0.48,
            ),
        )
        val texts = mapOf(
            "almost" to listOf(
                "I wasn't sure it works with two Stripe accounts. It does.", "Nothing really, the docs answered everything.", "The yearly price was hard to find.",
                "I thought I'd have to change my checkout.", "My co-founder wanted to see a demo first.", "Wanted to know where the data is stored.",
                "Comparing with our spreadsheet took a while.",
            ),
            "missing" to listOf(
                "A comparison with what I use now.", "Just looking around for now.", "Does it work without cookies?", "An example of a report.", "Pricing for a small team.",
                "How long it takes to set up.",
            ),
        )
    }
}

private val DemoReports.forms: List<DemoForm> get() = if (isLumen) DemoForm.lumen else DemoForm.fable

/** How often a form was shown, and what came back, oldest first. */
private fun DemoReports.responses(form: DemoForm, from: Long, to: Long): Pair<Int, List<DemoForm.Response>> {
    var shown = 0
    val all = mutableListOf<DemoForm.Response>()
    fun text(question: String, number: Int): String? {
        val texts = DemoForm.texts.getValue(question)
        return if (chance("writes $question", number) < 0.38) texts[(chance("words $question", number) * texts.size).toInt()] else null
    }
    if (form.trigger == "sale") {
        everything.eachNumberedSale(from, to) { number, sale ->
            if (sale.kind != DemoWorld.Sale.Kind.NEW || sale.touchVisit < 0 || sale.time + 40_000 > now) return@eachNumberedSale
            shown += 1
            if (chance(form.id, number) >= form.answered) return@eachNumberedSale
            val id = DemoWorld.id(form.id, catalog.id, number)
            val time = sale.time + 40_000
            if (isLumen) {
                val tracked = when (catalog.sources[world.visits[sale.touchVisit].source].channel) {
                    "Organic Search", "Paid Search" -> 0
                    "AI" -> 1
                    "Organic Social" -> 3
                    "Email" -> 4
                    else -> null
                }
                // People who came directly heard of it somewhere, and some remember it differently.
                val option = tracked?.takeIf { chance("remembers", number) < 0.72 } ?: listOf(2, 1, 2, 0, 3, 5, 2)[(chance("heard", number) * 7).toInt()]
                all.add(DemoForm.Response(id, time, sale.touchVisit, sale, option, text = text("almost", number)))
            } else {
                val options = form.questions[0].options.size
                val option = minOf(options - 1, (chance("for", number).pow(1.5) * options).toInt())
                all.add(DemoForm.Response(id, time, sale.touchVisit, sale, option, if (chance("stars", number) < 0.72) 5 else if (chance("fewer stars", number) < 0.7) 4 else 3))
            }
        }
    } else {
        everything.eachVisit(from, to) { index, visit ->
            if (goals(visit) and 3 != 0 || visit.end > now || (0 until visit.pageCount).none { visit.page(it) == catalog.pricingPage }) return@eachVisit
            shown += 1
            if (chance(form.id, index) >= form.answered) return@eachVisit
            val score = listOf(10, 9, 9, 8, 10, 7, 8, 9, 6, 4)[(chance("score", index) * 10).toInt()]
            all.add(DemoForm.Response(DemoWorld.id(form.id, catalog.id, index), visit.end, index, null, score = score, text = text("missing", index)))
        }
    }
    return shown to all
}

internal fun DemoReports.formList(): List<Json> = forms.map { form ->
    val (shown, responses) = responses(form, 0, now + 1)
    mapOf(
        "id" to form.id, "name" to form.name, "status" to "live", "on" to form.trigger, "questions" to form.questions.size, "shown" to shown, "responses" to responses.size,
        "updated_at" to now - 40 * DemoWorld.DAY,
    )
}

/** Without a period, all answers there are. */
internal fun DemoReports.formResults(id: String, isAllTime: Boolean): Json? {
    val form = forms.firstOrNull { it.id == id } ?: return null
    val (shown, responses) = if (isAllTime) responses(form, 0, now + 1) else responses(form, range.from, range.to)
    fun money(some: List<DemoForm.Response>): Json = mapOf("customers" to some.count { it.sale != null }, "revenue" to some.sumOf { it.sale?.amount ?: 0.0 }, "bought_after" to 0)
    fun row(id: String, label: String, some: List<DemoForm.Response>, of: Int): Json =
        mapOf("id" to id, "label" to label, "share" to if (of > 0) some.size.toDouble() / of else 0, "gone" to false, "people" to some.size) + money(some)
    val questions = form.questions.map { question ->
        mapOf("id" to question.id, "type" to question.type, "title" to question.title, "gone" to false) + when (question.type) {
            "one" -> {
                val answered = responses.filter { it.option != null }
                mapOf("people" to answered.size, "rows" to question.options.mapIndexed { i, label -> row("$i", label, answered.filter { it.option == i }, answered.size) }) +
                    if (!question.asksSource) emptyMap() else mapOf(
                        "tracked" to question.options.indices.flatMap { i ->
                            answered.filter { it.option == i && it.sale != null }.groupBy { catalog.sources[world.visits[it.visit].source].name }.entries
                                .sortedWith(compareByDescending<Map.Entry<String, List<DemoForm.Response>>> { it.value.size }.thenBy { it.key }).take(3)
                                .map { (source, some) -> mapOf("id" to "$i", "state" to "traced", "source" to source.ifEmpty { null }) + money(some) }
                        },
                    )
            }
            "stars", "score" -> {
                val answered = responses.filter { it.score != null }
                val scores = if (question.type == "stars") 5 downTo 1 else 10 downTo 0
                val rows = scores.map { score -> row("$score", "$score", answered.filter { it.score == score }, answered.size) }
                val about = mapOf("people" to answered.size, "rows" to rows)
                if (answered.isEmpty()) about else about + mapOf("average" to answered.sumOf { it.score ?: 0 }.toDouble() / answered.size) +
                    if (question.type == "stars") emptyMap() else {
                        val apart = answered.count { (it.score ?: 0) >= 9 } - answered.count { (it.score ?: 0) <= 6 }
                        mapOf("nps" to (apart * 100.0 / answered.size).rounded().toInt())
                    }
            }
            else -> responses.count { it.text != null }.let { mapOf("people" to it, "written" to it, "rows" to emptyList<Json>()) }
        }
    }
    return mapOf(
        "form" to mapOf("id" to form.id, "name" to form.name, "status" to "live", "on" to form.trigger, "updated_at" to now - 40 * DemoWorld.DAY), "questions" to questions,
        "early" to (responses.size < 30), "hidden" to false, "can_read_answers" to true,
        "totals" to mapOf("people" to responses.size, "shown" to shown, "responses" to responses.size, "completed" to responses.size) + money(responses),
    )
}

/** The newest first. `next` is where the page after this one begins. */
internal fun DemoReports.formAnswers(id: String, writtenOnly: Boolean, before: String?, limit: Int): Pair<List<Json>, String?>? {
    val form = forms.firstOrNull { it.id == id } ?: return null
    val all = responses(form, 0, now + 1).second.asReversed().filter { !writtenOnly || it.text != null }
    val start = if (before == null) 0 else all.indexOfFirst { it.id == before } + 1
    val page = all.drop(start).take(limit)
    val rows = page.map { response ->
        val visit = world.visits[response.visit]
        val source = catalog.sources[visit.source]
        val answers = form.questions.mapNotNull { question ->
            val picked = response.option?.takeIf { question.type == "one" }?.let { question.options[it] }
            val score = response.score?.takeIf { question.type == "stars" || question.type == "score" }
            val text = response.text?.takeIf { question.type == "long" }
            if (picked == null && score == null && text == null) null else mapOf("question" to question.title, "picked" to listOfNotNull(picked), "score" to score, "text" to text)
        }
        mapOf(
            "id" to response.id, "ts" to response.time, "completed" to true, "path" to catalog.pages[visit.exitPage].path, "source" to source.name.ifEmpty { null },
            "channel" to source.channel, "visitor_id" to DemoWorld.id("visitor", catalog.id, visit.visitor), "answers" to answers,
        )
    }
    return rows to if (all.size > start + page.size) page.lastOrNull()?.id else null
}
