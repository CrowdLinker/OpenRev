package com.crowdlinker.openrev.kit.demo

import java.time.Instant

/**
 * The demo's visits and payments as rows of a real OpenRev database, so the app's tests run against a server with something in
 * it, and the demo's figures can be checked against the server's.
 */
internal object DemoExport {
    /** What belongs to a payment's visit, not to the payment. */
    private val ofTheVisit = setOf(
        "source", "channel", "referrer_domain", "country", "region", "city", "device", "browser", "os", "utm_campaign", "entry_page",
        "visitor_name",
    )

    /**
     * Calls `write` with one JSON object per row: its table, when it comes to exist, and its columns. Rows up to `ahead` seconds
     * from now are included, for a server that should look alive while tests run.
     */
    fun rows(date: Instant, ahead: Double, write: (CharSequence) -> Unit) {
        val now = date.toEpochMilli()
        val line = StringBuilder()
        fun row(table: String, at: Long, columns: Json) {
            line.setLength(0)
            write(line.json(mapOf("table" to table, "at" to at, "row" to columns)))
        }

        for (catalog in DemoCatalog.all) {
            val world = DemoWorld(catalog, date)
            val outside = DemoOutside(world)
            val site = catalog.id
            val end = minOf(now + (ahead * 1000).toLong(), world.horizon - 1)
            row(
                "sites", 0,
                mapOf(
                    "id" to site, "domain" to catalog.domain, "name" to catalog.name, "timezone" to catalog.timeZone.id, "currency" to catalog.currency,
                    "settings" to text(mapOf("kpiGoal" to catalog.kpiGoal)), "created_at" to (world.visits.firstOrNull()?.start ?: now),
                ),
            )
            for (funnel in catalog.funnels) {
                val steps = text(funnel.steps.map(DemoReports::json))
                row("funnels", 0, mapOf("id" to funnel.id, "site_id" to site, "name" to funnel.name, "steps" to steps, "created_at" to now))
            }

            // Asked as of the end, so visits are complete: the loader adds each row when its time comes.
            val reports = DemoReports(world, end + DemoWorld.DAY, emptyMap())
            val names = Names(catalog)
            val sales = world.sales.filter { it.visitor != null }.groupBy { it.visitor }
            fun visitId(index: Int): String? = if (index < 0) null else DemoWorld.id("visit", site, index)

            /** A visitor as they are at `time`, or now if that's later. */
            fun writeVisitor(visitor: Int, time: Long, until: Long) {
                val known = maxOf(now, until)
                val own = world.visits(visitor)
                val past = own.filter { world.visits[it].start <= maxOf(now, time) }
                val person = world.people[visitor]?.takeIf { it.since <= known }
                val plan = sales[visitor]?.lastOrNull { it.time <= known }?.let { catalog.plans[it.plan].name }
                val props = (if (plan == null) emptyMap() else mapOf("plan" to plan)) + ("newsletter" to "yes")
                row(
                    "visitors", time,
                    mapOf(
                        "site_id" to site, "id" to DemoWorld.id("visitor", site, visitor), "first_seen" to world.visits[own.first()].start,
                        "last_seen" to world.visits[past.last()].start, "sessions" to past.size, "user_id" to person?.userId, "name" to person?.name,
                        "email" to person?.email,
                        "props" to if (person == null) null else text(props),
                    ),
                )
            }

            for ((index, visit) in world.visits.withIndex()) {
                if (visit.start > end) break
                val place = catalog.places[visit.place]
                val source = catalog.sources[visit.source]
                row(
                    "sessions", visit.start,
                    names.origin(visit) + mapOf(
                        "id" to visitId(index), "site_id" to site, "visitor_id" to DemoWorld.id("visitor", site, visit.visitor), "started_at" to visit.start,
                        "last_seen_at" to visit.end, "duration" to visit.duration, "pageviews" to visit.pageCount, "goals" to visit.goals.countOneBits(),
                        "is_new" to if (visit.isNew) 1 else 0, "exit_page" to catalog.pages[visit.exitPage].path, "hostname" to catalog.domain,
                        "utm_source" to source.utmSource.ifEmpty { null }, "utm_medium" to source.utmMedium.ifEmpty { null }, "ref" to source.ref.ifEmpty { null },
                        "latitude" to place.latitude, "longitude" to place.longitude, "language" to "en",
                    ),
                )
                for (event in reports.events(index, visit)) {
                    row("events", event["ts"] as Long, event + mapOf("site_id" to site, "props" to event["props"]?.let(::text)))
                }
                // One row per visitor, written again with each visit and payment after now.
                val isLast = world.visits(visit.visitor).last { world.visits[it].start <= maxOf(now, visit.start) } == index
                if (isLast) writeVisitor(visit.visitor, visit.start, visit.end)
            }

            for (day in outside.days(0, end + 1)) {
                for (searches in outside.searches(day)) {
                    row(
                        "search_stats", 0,
                        mapOf(
                            "site_id" to site, "ts" to day, "query" to searches.keyword.query, "page" to searches.keyword.page, "clicks" to searches.clicks,
                            "impressions" to searches.impressions, "position" to searches.positions,
                        ),
                    )
                }
                for (crawl in outside.crawls(day)) {
                    row("crawler_stats", 0, mapOf("site_id" to site, "ts" to day, "bot" to crawl.crawler.name, "path" to crawl.path, "hits" to crawl.hits))
                }
            }
            for (cost in world.costs(0, end + 1)) {
                val source = catalog.sources[cost.source]
                val id = DemoWorld.id("cost${cost.source}", site, (cost.start / DemoWorld.DAY).toInt())
                row(
                    "costs", 0,
                    mapOf(
                        "id" to id, "site_id" to site, "cost_key" to id, "day_from" to "${cost.day}", "day_to" to "${cost.day}", "monthly" to 0, "amount" to cost.amount,
                        "currency" to catalog.currency, "cost" to cost.amount, "cost_currency" to catalog.currency, "channel" to source.channel, "source" to source.name,
                        "campaign" to source.campaign, "origin" to "api", "created_at" to now, "updated_at" to now,
                    ),
                )
            }
            for (note in outside.notes) row("notes", 0, mapOf("id" to note.id, "site_id" to site, "ts" to note.time, "text" to note.text, "created_at" to note.time))
            for (mention in outside.mentions) {
                val post = mention.post
                val kind = if (post.isProfile) "bio" else "post"
                row(
                    "social_posts", 0,
                    mapOf(
                        "site_id" to site, "platform" to post.platform, "id" to mention.id, "kind" to kind, "url" to mention.url, "author" to post.author,
                        "author_name" to post.name,
                        "text" to post.text, "created_at" to mention.time, "likes" to post.likes, "reposts" to post.reposts, "replies" to post.replies,
                        "views" to post.views,
                        "links" to text(post.links), "updated_at" to now,
                    ),
                )
                for (path in post.links) {
                    row(
                        "social_links", 0,
                        mapOf("site_id" to site, "platform" to post.platform, "post_id" to mention.id, "path" to path, "kind" to kind, "created_at" to mention.time),
                    )
                }
            }

            for (sale in world.sales) {
                if (sale.time > end) break
                if (sale.time > now && sale.visitor != null) writeVisitor(sale.visitor, sale.time, sale.time)
                row(
                    "payments", sale.time,
                    reports.payment(sale).filterKeys { it !in ofTheVisit } + mapOf(
                        "site_id" to site, "first_session_id" to visitId(sale.firstVisit), "last_session_id" to visitId(sale.lastVisit),
                        "touch_session_id" to visitId(sale.touchVisit),
                        "billing_interval_count" to if (sale.subscription == null) null else 1, "created_at" to sale.time, "match_reason" to untraced(sale),
                    ),
                )
            }
        }
    }

    private fun text(value: Any): String = StringBuilder().json(value).toString()
}
