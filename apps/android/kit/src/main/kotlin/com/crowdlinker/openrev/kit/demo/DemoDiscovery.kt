package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.AiPage
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.kit.rounded
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.kit.demo.DemoRange.Companion.indexOf
import java.time.Instant
import java.time.LocalDate
import java.util.BitSet

/** How a demo website is found and read outside of its visits: searches on Google, crawlers, posts, and notes about it. */
internal class DemoPresence private constructor(val keywords: List<Keyword>, val posts: List<Post>, val notes: List<Note>) {
    /** @param clicks on a normal day now. */
    class Keyword(val query: String, val page: String, val clicks: Double, val ctr: Double, val position: Double)

    /** @param hits requests on a normal day now. */
    class Crawler(val name: String, val company: String, val category: String, val hits: Double)

    class Post(
        val isProfile: Boolean = false,
        val platform: String,
        val author: String,
        val name: String? = null,
        val text: String? = null,
        val daysAgo: Int = 0,
        val hour: Int = 9,
        val likes: Int = 0,
        val reposts: Int = 0,
        val replies: Int = 0,
        val views: Int? = null,
        val links: List<String>,
    )

    class Note(val daysAgo: Int, val text: String)

    companion object {
        fun of(catalog: DemoCatalog): DemoPresence = if (catalog.id == DemoCatalog.fable.id) fable else lumen

        val crawlers = listOf(
            Crawler(name = "GPTBot", company = "OpenAI", category = "ai_training", hits = 34.0),
            Crawler(name = "ClaudeBot", company = "Anthropic", category = "ai_training", hits = 27.0),
            Crawler(name = "OAI-SearchBot", company = "OpenAI", category = "ai_search", hits = 19.0),
            Crawler(name = "ChatGPT-User", company = "OpenAI", category = "ai_user", hits = 23.0),
            Crawler(name = "PerplexityBot", company = "Perplexity", category = "ai_search", hits = 12.0),
            Crawler(name = "Claude-User", company = "Anthropic", category = "ai_user", hits = 6.0),
            Crawler(name = "Googlebot", company = "Google", category = "search", hits = 41.0),
            Crawler(name = "bingbot", company = "Microsoft", category = "search", hits = 15.0),
        )

        private val lumen = DemoPresence(
            keywords = listOf(
                Keyword(query = "lumen", page = "/", clicks = 21.0, ctr = 0.46, position = 1.1),
                Keyword(query = "revenue analytics", page = "/", clicks = 7.0, ctr = 0.05, position = 5.2),
                Keyword(query = "stripe analytics dashboard", page = "/blog/stripe-analytics", clicks = 12.0, ctr = 0.11, position = 2.7),
                Keyword(query = "stripe revenue by source", page = "/blog/stripe-analytics", clicks = 6.0, ctr = 0.14, position = 2.1),
                Keyword(query = "self hosted analytics", page = "/blog/why-we-self-host", clicks = 9.0, ctr = 0.06, position = 4.8),
                Keyword(query = "why self host", page = "/blog/why-we-self-host", clicks = 3.0, ctr = 0.04, position = 6.3),
                Keyword(query = "lumen pricing", page = "/pricing", clicks = 8.0, ctr = 0.52, position = 1.0),
                Keyword(query = "analytics vs spreadsheets", page = "/compare/spreadsheets", clicks = 4.0, ctr = 0.09, position = 3.4),
                Keyword(query = "track mrr in a spreadsheet", page = "/compare/spreadsheets", clicks = 5.0, ctr = 0.08, position = 3.9),
                Keyword(query = "lumen docs", page = "/docs/getting-started", clicks = 5.0, ctr = 0.41, position = 1.2),
            ),
            posts = listOf(
                Post(isProfile = true, platform = "x", author = "lumen_example", name = "Lumen", links = listOf("/")),
                Post(
                    platform = "x", author = "priya_example", name = "Priya Shah",
                    text = "Finally know which of my blog posts pay the rent. Three evenings of guessing, replaced by one page.",
                    daysAgo = 3, hour = 10, likes = 214, reposts = 31, replies = 18, views = 18_400, links = listOf("/blog/stripe-analytics"),
                ),
                Post(
                    platform = "x", author = "lumen_example", name = "Lumen",
                    text = "New in Lumen: funnels. See where people leave between your homepage and the first payment.", daysAgo = 11,
                    hour = 15, likes = 96, reposts = 14, replies = 9, views = 9_150, links = listOf("/changelog", "/"),
                ),
                Post(
                    platform = "hn", author = "tomasz_example", text = "Ask HN: What do you use to see where paying customers come from?", daysAgo = 24, hour = 14,
                    likes = 63, replies = 41,
                    links = listOf("/compare/spreadsheets", "/"),
                ),
                Post(
                    platform = "hn", author = "lumen_example", text = "Show HN: Lumen, analytics that starts from revenue", daysAgo = 52, hour = 0, likes = 318,
                    replies = 142, links = listOf("/", "/blog/why-we-self-host"),
                ),
            ),
            notes = listOf(
                Note(daysAgo = 4, text = "Pricing page rewritten"), Note(daysAgo = 19, text = "Launched on Product Hunt"), Note(daysAgo = 52, text = "Show HN"),
                Note(daysAgo = 160, text = "Mentioned in a large subreddit"),
            ),
        )

        private val fable = DemoPresence(
            keywords = listOf(
                Keyword(query = "fable and clay", page = "/", clicks = 14.0, ctr = 0.5, position = 1.0),
                Keyword(query = "handmade mugs", page = "/products/ember-mug", clicks = 6.0, ctr = 0.04, position = 7.1),
                Keyword(query = "stoneware bowls", page = "/products/tide-bowl", clicks = 5.0, ctr = 0.06, position = 5.5),
                Keyword(query = "glazing pottery at home", page = "/journal/glazing-at-home", clicks = 7.0, ctr = 0.12, position = 2.4),
            ),
            posts = listOf(
                Post(
                    platform = "x", author = "inesm_example", name = "Ines Moreau", text = "My new favourite mug, from a tiny studio.", daysAgo = 6, hour = 18,
                    likes = 41, reposts = 3, replies = 5, views = 2_300,
                    links = listOf("/products/ember-mug"),
                ),
            ),
            notes = listOf(Note(daysAgo = 25, text = "Newsletter: the winter collection")),
        )
    }
}

/** What happens to a demo world's website outside of its visits. Days are the moments they start. */
internal class DemoOutside(private val world: DemoWorld) {
    private val catalog = world.catalog
    private val zone = catalog.timeZone
    private val presence = DemoPresence.of(catalog)

    /** The day the visits lead up to. */
    private val lastDay: LocalDate = Instant.ofEpochMilli(world.horizon - 1).day(zone)

    val keywords: List<DemoPresence.Keyword> get() = presence.keywords

    private fun start(day: LocalDate): Long = day.start(zone).toEpochMilli()
    private fun day(time: Long): LocalDate = Instant.ofEpochMilli(time).day(zone)

    /** The days with visits that begin in the range. */
    fun days(from: Long, to: Long): List<Long> {
        val first = world.visits.firstOrNull()?.start ?: return emptyList()
        val begin = maxOf(from, start(day(first)))
        val end = minOf(to, world.horizon)
        if (begin >= end) return emptyList()
        return generateSequence(day(begin)) { it.plusDays(1) }.map(::start).dropWhile { it < begin }.takeWhile { it < end }.toList()
    }

    /** Numbers that are the same for a day and thing whenever they're asked for. */
    private fun random(day: Long, thing: String) = DemoRandom(DemoRandom.seed(thing, DemoRandom.seed(catalog.id, 7uL, 31uL), 31uL) + DemoRandom.day(day))

    /** Searches grow with the website: a year ago there were half as many. */
    private fun growth(day: Long): Double = maxOf(0.2, 1 - (world.horizon - day).toDouble() / DemoWorld.DAY / 730)

    /** @param positions the sum over all impressions, as Google's own export is stored. */
    class Searches(val keyword: DemoPresence.Keyword, val clicks: Int, val impressions: Int, val positions: Double)

    /** Google tells about a day two days later. */
    fun searches(day: Long): List<Searches> {
        if (day >= world.horizon - 3 * DemoWorld.DAY) return emptyList()
        return presence.keywords.mapNotNull { keyword ->
            val random = random(day, keyword.query)
            val clicks = (keyword.clicks * growth(day) * (0.5 + random.unit())).rounded().toInt()
            val impressions = maxOf(clicks, (clicks / keyword.ctr * (0.85 + random.unit() * 0.3)).rounded().toInt()) + random.below(4)
            if (impressions == 0) return@mapNotNull null
            val position = maxOf(1.0, keyword.position + random.unit() * 0.8 - 0.4)
            Searches(keyword, clicks, impressions, (impressions * position).rounded())
        }
    }

    class Crawl(val crawler: DemoPresence.Crawler, val path: String, val hits: Int)

    fun crawls(day: Long): List<Crawl> = DemoPresence.crawlers.flatMap { crawler ->
        val random = random(day, crawler.name)
        val size = crawler.hits * growth(day) * (0.6 + random.unit() * 0.8) * (catalog.visits.endInclusive / 690)
        catalog.pages.mapNotNull { page ->
            val hits = (size * (page.entry + page.next) / 180 * random.unit() * 2).rounded().toInt()
            if (hits > 0) Crawl(crawler, page.path, hits) else null
        }
    }

    class Mention(val id: String, val time: Long, val post: DemoPresence.Post) {
        val url: String get() = if (post.platform == "x") "https://x.example/${post.author}/status/$id" else "https://news.example/item?id=$id"
    }

    val mentions: List<Mention>
        get() = presence.posts.mapIndexed { index, post ->
            Mention("${1000 + index}", if (post.isProfile) 0 else start(lastDay.minusDays(post.daysAgo.toLong())) + post.hour * 3_600_000L, post)
        }

    class Note(val id: String, val time: Long, val text: String)

    val notes: List<Note>
        get() = presence.notes.mapIndexed { index, note ->
            Note(DemoWorld.id("note", catalog.id, index), start(lastDay.minusDays(note.daysAgo.toLong())) + DemoWorld.DAY / 2, note.text)
        }
}

// The reports about it. Filters don't apply to them.

internal fun DemoReports.notes(): List<Json> = DemoOutside(world).notes.filter { it.time in range.from until range.to }.sortedBy { it.time }
    .map { mapOf("id" to it.id, "ts" to it.time, "text" to it.text, "url" to null) }

/** Revenue by entry page of the visits from Google that led to it, shared by the clicks each query brought there. */
internal fun DemoReports.searchKeywords(sort: String, limit: Int): List<Json> {
    class Tally(var clicks: Int = 0, var impressions: Int = 0, var positions: Double = 0.0)
    class Row(val json: Json, val clicks: Int, val impressions: Int, val revenue: Double)

    val outside = DemoOutside(world)
    val tallies = HashMap<String, Tally>()
    for (day in outside.days(range.from, range.to)) {
        for (searches in outside.searches(day)) {
            val tally = tallies.getOrPut(searches.keyword.query) { Tally() }
            tally.clicks += searches.clicks
            tally.impressions += searches.impressions
            tally.positions += searches.positions
        }
    }
    val revenue = HashMap<String, Double>()
    everything.eachSale(range.from, range.to) { sale ->
        if (sale.touchVisit < 0) return@eachSale
        val visit = world.visits[sale.touchVisit]
        val source = catalog.sources[visit.source]
        if (source.channel == "Organic Search" && source.name == "Google") revenue.merge(catalog.pages[visit.entryPage].path, sale.revenue, Double::plus)
    }
    val clicks = outside.keywords.groupBy { it.page }.mapValues { (_, keywords) -> keywords.sumOf { tallies[it.query]?.clicks ?: 0 } }
    val rows = outside.keywords.mapNotNull { keyword ->
        val tally = tallies[keyword.query] ?: return@mapNotNull null
        val all = clicks.getValue(keyword.page)
        val share = if (all > 0) ((revenue[keyword.page] ?: 0.0) * tally.clicks / all).rounded() else 0.0
        val json = mapOf(
            "query" to keyword.query, "page" to keyword.page, "clicks" to tally.clicks, "impressions" to tally.impressions, "revenue" to share,
            "ctr" to tally.clicks.toDouble() / tally.impressions, "position" to tally.positions / tally.impressions,
        )
        Row(json, tally.clicks, tally.impressions, share)
    }
    val first: (Row) -> Double = when (sort) {
        "revenue" -> { row -> row.revenue }
        "impressions" -> { row -> row.impressions.toDouble() }
        else -> { row -> row.clicks.toDouble() }
    }
    return rows.sortedWith(compareByDescending(first).thenByDescending { it.clicks }.thenByDescending { it.impressions }).take(limit).map { it.json }
}

/** Requests are counted by day, so they cover every day the range touches. The visits from AI are those of the range. */
internal fun DemoReports.crawlers(category: String?, pageSort: String?, unvisited: Boolean, limit: Int): Json {
    class Bot(var hits: Int = 0, val pages: MutableSet<String> = mutableSetOf(), var last: Long = 0)
    class Page(var hits: Int = 0, val bots: MutableSet<String> = mutableSetOf())

    val outside = DemoOutside(world)
    val interval = if (range.interval == Granularity.HOUR) Granularity.DAY else range.interval
    val whole = DemoRange(mapOf("from" to "${range.day(range.from)}", "to" to "${range.day(range.to - 1)}", "interval" to interval.code), catalog.timeZone, now, 0)
    val buckets = whole.buckets()
    val series = buckets.map { HashMap<String, Int>() }
    val totals = HashMap<String, Int>()
    val bots = HashMap<String, Bot>()
    val pages = HashMap<String, Page>()
    val paths = mutableSetOf<String>()
    for (day in outside.days(whole.from, whole.to)) {
        val bucket = series[buckets.indexOf(day)]
        for (crawl in outside.crawls(day)) {
            val kind = crawl.crawler.category
            totals.merge(kind, crawl.hits, Int::plus)
            bucket.merge(kind, crawl.hits, Int::plus)
            paths.add(crawl.path)
            val bot = bots.getOrPut(crawl.crawler.name) { Bot() }
            bot.hits += crawl.hits
            bot.pages.add(crawl.path)
            bot.last = day
            if (category != null && category != kind) continue
            val page = pages.getOrPut(crawl.path) { Page() }
            page.hits += crawl.hits
            page.bots.add(crawl.crawler.name)
        }
    }
    val categories = listOf("ai_training", "ai_search", "ai_user", "search")
    fun isAI(visit: DemoWorld.Visit): Boolean = catalog.sources[visit.source].channel == "AI"
    val visitors = BitSet()
    var sessions = 0
    var revenue = 0.0
    everything.eachVisit(range.from, range.to) { _, visit ->
        if (!isAI(visit)) return@eachVisit
        visitors.set(visit.visitor)
        sessions += 1
    }
    everything.eachSale(range.from, range.to) { sale -> if (sale.touchVisit >= 0 && isAI(world.visits[sale.touchVisit])) revenue += sale.revenue }
    val shown = DemoPresence.crawlers.filter { category == null || category == it.category }.mapNotNull { crawler -> bots[crawler.name]?.let { crawler to it } }
    return mapOf(
        "summary" to mapOf(
            "hits" to totals.values.sum(), "crawlers" to bots.size, "pages" to paths.size, "ai_visitors" to visitors.cardinality(), "ai_sessions" to sessions,
            "ai_revenue" to revenue,
        ) + categories.associateWith { totals[it] ?: 0 },
        "timeseries" to buckets.zip(series) { bucket, hits -> mapOf("date" to bucket.label, "start" to bucket.start) + categories.associateWith { hits[it] ?: 0 } },
        "crawlers" to shown.sortedByDescending { (_, bot) -> bot.hits }.map { (crawler, bot) ->
            mapOf(
                "name" to crawler.name, "operator" to crawler.company, "category" to crawler.category, "hits" to bot.hits, "pages" to bot.pages.size,
                "last_seen" to bot.last,
            )
        },
        "pages" to pages.entries.sortedWith(compareByDescending<Map.Entry<String, Page>> { it.value.hits }.thenBy { it.key }).take(50)
            .map { (path, page) -> mapOf("path" to path, "hits" to page.hits, "crawlers" to page.bots.sorted()) },
        "ai_pages" to aiPages(outside.days(whole.from, whole.to).flatMap(outside::crawls), pageSort, unvisited, limit),
    )
}

/** What AI read on each page, and what the visits that assistants sent to it brought. The category doesn't narrow it. */
private fun DemoReports.aiPages(crawls: List<DemoOutside.Crawl>, sort: String?, unvisited: Boolean, limit: Int): Json {
    class Page(val reads: HashMap<String, Int> = HashMap(), val visitors: BitSet = BitSet(), var visits: Int = 0, val buyers: BitSet = BitSet(), var revenue: Double = 0.0)

    val pages = HashMap<String, Page>()
    fun landing(visit: DemoWorld.Visit): Page? =
        if (catalog.sources[visit.source].channel == "AI") pages.getOrPut(catalog.pages[visit.entryPage].path) { Page() } else null
    for (crawl in crawls) if (crawl.crawler.category != "search") pages.getOrPut(crawl.path) { Page() }.reads.merge(crawl.crawler.category, crawl.hits, Int::plus)
    everything.eachVisit(range.from, range.to) { _, visit ->
        val page = landing(visit) ?: return@eachVisit
        page.visitors.set(visit.visitor)
        page.visits += 1
    }
    everything.eachSale(range.from, range.to) { sale ->
        val page = (if (sale.touchVisit >= 0) landing(world.visits[sale.touchVisit]) else null) ?: return@eachSale
        page.revenue += sale.revenue
        if (sale.kind == DemoWorld.Sale.Kind.NEW && sale.visitor != null) page.buyers.set(sale.visitor)
    }
    val rows = pages.filter { (_, page) -> !unvisited || page.reads.isNotEmpty() && page.visitors.isEmpty }.map { (path, page) ->
        mapOf(
            "path" to path, "reads" to page.reads.values.sum(), "ai_training" to (page.reads["ai_training"] ?: 0), "ai_search" to (page.reads["ai_search"] ?: 0),
            "ai_user" to (page.reads["ai_user"] ?: 0), "visitors" to page.visitors.cardinality(), "sessions" to page.visits, "customers" to page.buyers.cardinality(),
            "revenue" to page.revenue,
        )
    }
    val by = if (AiPage.Sort.entries.any { it.code == sort }) sort else AiPage.Sort.READS.code
    fun number(key: String?): (Map<String, Any>) -> Double = { (it.getValue(key!!) as Number).toDouble() }
    val order = compareByDescending(number(by)).thenByDescending(number("reads")).thenByDescending(number("visitors")).thenBy { it.getValue("path") as String }
    return mapOf("rows" to rows.sortedWith(order).take(limit), "total" to rows.size, "sort" to by, "from" to null)
}

/**
 * Neither X nor Hacker News says which post someone came from: a visit counts for the latest one of the 7 days before that
 * links to the page it began on, or else for a profile that does.
 */
internal fun DemoReports.social(platform: String?, limit: Int): Json {
    class Tally(var sessions: Int = 0, val visitors: BitSet = BitSet(), var revenue: Double = 0.0, val buyers: BitSet = BitSet())
    class Total(var visits: Int = 0, var credited: Int = 0, var revenue: Double = 0.0, var creditedRevenue: Double = 0.0)

    val platforms = mapOf("x" to "X", "hn" to "Hacker News").filterKeys { platform == null || it == platform }
    val platformOf = catalog.sources.map { source -> platforms.entries.firstOrNull { it.value == source.name }?.key }
    val mentions = DemoOutside(world).mentions.filter { it.post.platform in platforms }
    val paid = HashMap<Int, Double>()
    everything.eachSale(range.from, Long.MAX_VALUE) { sale -> if (sale.touchVisit >= 0) paid.merge(sale.touchVisit, sale.revenue, Double::plus) }
    val tallies = HashMap<String, Tally>()
    val totals = platforms.mapValues { Total() }
    everything.eachVisit(range.from, range.to) { index, visit ->
        val from = platformOf[visit.source] ?: return@eachVisit
        val revenue = paid[index] ?: 0.0
        val total = totals.getValue(from)
        total.visits += 1
        total.revenue += revenue
        val path = catalog.pages[visit.entryPage].path
        val credited = mentions.filter { mention ->
            mention.post.platform == from && path in mention.post.links &&
                (mention.post.isProfile || (mention.time <= visit.start && mention.time > visit.start - 7 * DemoWorld.DAY))
        }.maxByOrNull { it.time } ?: return@eachVisit
        total.credited += 1
        total.creditedRevenue += revenue
        val tally = tallies.getOrPut(credited.id) { Tally() }
        tally.sessions += 1
        tally.visitors.set(visit.visitor)
        tally.revenue += revenue
        if (revenue > 0) tally.buyers.set(visit.visitor)
    }
    fun isPublished(mention: DemoOutside.Mention): Boolean = !mention.post.isProfile && mention.time in range.from until range.to
    val shown = mentions.filter { isPublished(it) || it.id in tallies }.map { it to (tallies[it.id] ?: Tally()) }.sortedWith(
        compareByDescending<Pair<DemoOutside.Mention, Tally>> { it.second.revenue }.thenByDescending { it.second.visitors.cardinality() }.thenByDescending { it.first.time },
    )
    fun json(mention: DemoOutside.Mention, tally: Tally): Json {
        val post = mention.post
        return mapOf(
            "platform" to post.platform, "id" to mention.id, "url" to mention.url, "author" to post.author, "author_name" to post.name,
            "author_image" to null, "text" to post.text,
            "created_at" to mention.time, "likes" to post.likes, "reposts" to post.reposts, "replies" to post.replies, "views" to post.views, "links" to post.links,
            "sessions" to tally.sessions, "visitors" to tally.visitors.cardinality(), "revenue" to tally.revenue, "customers" to tally.buyers.cardinality(),
        )
    }
    val (profiles, posts) = shown.partition { it.first.post.isProfile }
    return mapOf(
        "summary" to mapOf("mentions" to mentions.count(::isPublished)) + totals.mapValues { (platform, total) ->
            mapOf(
                "mentions" to mentions.count { it.post.platform == platform && isPublished(it) }, "visits" to total.visits, "credited_visits" to total.credited,
                "revenue" to total.revenue, "credited_revenue" to total.creditedRevenue,
            )
        },
        "posts" to posts.take(limit).map { (mention, tally) -> json(mention, tally) },
        "profiles" to profiles.map { (mention, tally) -> json(mention, tally) },
    )
}
