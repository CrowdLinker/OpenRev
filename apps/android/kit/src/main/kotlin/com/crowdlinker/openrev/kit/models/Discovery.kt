package com.crowdlinker.openrev.kit

import java.time.Instant
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// How a website is found and read by others: searches, crawlers and posts. Filters don't apply to these reports, and most
// websites have only some of them.

/** A search on Google, from Search Console. */
data class Keyword(
    val query: String,
    val clicks: Long,
    val impressions: Long,
    /** The share of people who saw the website in the results and clicked it. */
    val clickRate: Double,
    /** 1 is the first result. */
    val position: Double,
    /** An estimate: revenue of the pages it leads to, shared by clicks. Null for people who can't see revenue. */
    val revenue: Double?,
    /** The page most of the clicks went to. */
    val page: String?,
) {
    companion object {
        fun read(c: JsonObject) = Keyword(
            c.required("query"), c.count("clicks") ?: 0, c.count("impressions") ?: 0, c.number("ctr") ?: 0.0, c.number("position") ?: 0.0, c.number("revenue"), c.text("page"),
        )
    }
}

// Crawlers

enum class CrawlerCategory(val code: String) {
    TRAINING("ai_training"), SEARCH("ai_search"),

    /** Someone asked an assistant about a page. */
    ASSISTANT("ai_user"),
    SEARCH_ENGINE("search"),
}

/** A page that AI reads, and the people who came to it from an assistant. */
data class AiPage(
    val path: String,
    /** Requests from AI crawlers. Search engines don't count. */
    val reads: Long,
    val training: Long,
    val search: Long,
    val assistant: Long,
    /** People who came from an AI assistant and began their visit here. */
    val visitors: Long,
    val visits: Long,
    /** Null for people who can't see revenue. */
    val customers: Long?,
    val revenue: Double?,
) {
    enum class Sort(val code: String) { READS("reads"), VISITORS("visitors"), REVENUE("revenue") }

    companion object {
        fun read(c: JsonObject) = AiPage(
            c.text("path") ?: "/", c.count("reads") ?: 0, c.count("ai_training") ?: 0, c.count("ai_search") ?: 0, c.count("ai_user") ?: 0, c.count("visitors") ?: 0,
            c.count("sessions") ?: 0, c.count("customers"), c.number("revenue"),
        )
    }
}

data class CrawlerReport(
    val summary: Summary,
    val timeseries: List<Point>,
    val crawlers: List<Crawler>,
    val pages: List<Page>,
    /** Null on servers that don't tell. */
    val aiPages: AiPages?,
) {
    data class AiPages(
        val items: List<AiPage>,
        /** With those that aren't in `items`. */
        val count: Long,
        /** The day the numbers begin on, when that's later than the period. */
        val from: String?,
    )

    /** Requests of each kind. */
    data class Hits(val training: Long, val search: Long, val assistant: Long, val searchEngine: Long) {
        operator fun get(category: CrawlerCategory): Long = when (category) {
            CrawlerCategory.TRAINING -> training
            CrawlerCategory.SEARCH -> search
            CrawlerCategory.ASSISTANT -> assistant
            CrawlerCategory.SEARCH_ENGINE -> searchEngine
        }

        companion object {
            fun read(c: JsonObject) = Hits(c.count("ai_training") ?: 0, c.count("ai_search") ?: 0, c.count("ai_user") ?: 0, c.count("search") ?: 0)
        }
    }

    data class Summary(
        val hits: Long,
        val byCategory: Hits,
        /** People who came from ChatGPT, Claude, Perplexity… */
        val visitorsFromAI: Long,
        val visitsFromAI: Long,
        /** Null for people who can't see revenue, on servers that say so. */
        val revenueFromAI: Double?,
    )

    data class Point(val label: String, val start: Instant, val hits: Hits)

    data class Crawler(
        val name: String,
        val company: String?,
        /** Null for a kind this app doesn't know yet. */
        val category: CrawlerCategory?,
        val hits: Long,
        val pages: Long,
        /** A day: requests aren't counted by the hour. */
        val lastSeen: Instant?,
    )

    data class Page(val path: String, val hits: Long, val crawlers: List<String>)

    companion object {
        fun read(json: JsonElement): CrawlerReport {
            val all = json.asObject()
            val s = all.child("summary") ?: throw UnreadableAnswer("No summary")
            return CrawlerReport(
                Summary(s.count("hits") ?: 0, Hits.read(s), s.count("ai_visitors") ?: 0, s.count("ai_sessions") ?: 0, s.number("ai_revenue")),
                all.list("timeseries") { Point(it.text("date") ?: "", it.requiredTime("start"), Hits.read(it)) },
                all.list("crawlers") { c ->
                    Crawler(
                        c.required("name"), c.text("operator"), CrawlerCategory.entries.firstOrNull { it.code == c.text("category") }, c.count("hits") ?: 0,
                        c.count("pages") ?: 0, c.time("last_seen"),
                    )
                },
                all.list("pages") { Page(it.text("path") ?: "/", it.count("hits") ?: 0, it.texts("crawlers")) },
                all.child("ai_pages")?.let { p -> p.list("rows", AiPage::read).let { AiPages(it, p.count("total") ?: it.size.toLong(), p.text("from")) } },
            )
        }
    }
}

// Posts

/** A post that mentions or links to the website, or a profile that links to it, with the visits it gets credit for. */
data class SocialPost(
    val platform: Platform,
    val postId: String,
    val url: String?,
    val author: String?,
    val authorName: String?,
    val text: String?,
    val date: Instant,
    val likes: Long,
    val reposts: Long,
    val replies: Long,
    val views: Long?,
    /** The website's pages it links to. */
    val links: List<String>,
    val visits: Long,
    val visitors: Long,
    val revenue: Double?,
    val customers: Long?,
) {
    enum class Platform(val code: String) { X("x"), HACKER_NEWS("hn") }

    val id: String get() = "${platform.code}:$postId"

    companion object {
        fun read(c: JsonObject) = SocialPost(
            platform = Platform.entries.firstOrNull { it.code == c.text("platform") } ?: throw UnreadableAnswer("A platform this app doesn't know"),
            postId = c.text("id") ?: "", url = c.link("url"), author = c.text("author"), authorName = c.text("author_name"), text = c.text("text"),
            date = c.time("created_at") ?: LONG_AGO, likes = c.count("likes") ?: 0, reposts = c.count("reposts") ?: 0, replies = c.count("replies") ?: 0,
            views = c.count("views"), links = c.texts("links"), visits = c.count("sessions") ?: 0, visitors = c.count("visitors") ?: 0, revenue = c.number("revenue"),
            customers = c.count("customers"),
        )
    }
}

data class SocialReport(
    val summary: Summary,
    val posts: List<SocialPost>,
    /** Accounts whose profile links to the website. */
    val profiles: List<SocialPost>,
) {
    /** What came from a platform, and how much of it could be matched to a post or profile. */
    data class Totals(val mentions: Long, val visits: Long, val creditedVisits: Long, val revenue: Double?, val creditedRevenue: Double?) {
        companion object {
            fun read(c: JsonObject) =
                Totals(c.count("mentions") ?: 0, c.count("visits") ?: 0, c.count("credited_visits") ?: 0, c.number("revenue"), c.number("credited_revenue"))
        }
    }

    data class Summary(val mentions: Long, val x: Totals?, val hackerNews: Totals?) {
        operator fun get(platform: SocialPost.Platform): Totals? = if (platform == SocialPost.Platform.X) x else hackerNews

        /** What the posts and profiles brought. Null for people who can't see revenue. */
        val creditedRevenue: Double? get() = listOfNotNull(x?.creditedRevenue, hackerNews?.creditedRevenue).ifEmpty { null }?.sum()
    }

    val isEmpty: Boolean get() = posts.isEmpty() && profiles.isEmpty()

    companion object {
        fun read(json: JsonElement): SocialReport {
            val all = json.asObject()
            val s = all.child("summary") ?: throw UnreadableAnswer("No summary")
            return SocialReport(
                Summary(s.count("mentions") ?: 0, s.child("x")?.let(Totals::read), s.child("hn")?.let(Totals::read)),
                all.list("posts", SocialPost::read), all.list("profiles", SocialPost::read),
            )
        }
    }
}
