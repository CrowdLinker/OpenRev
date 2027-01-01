package com.crowdlinker.openrev.screens

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.AiPage
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.CrawlerCategory
import com.crowdlinker.openrev.kit.CrawlerReport
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.GoalProperty
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.Keyword
import com.crowdlinker.openrev.kit.KeywordSort
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.Note
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Rows
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.SocialPost
import com.crowdlinker.openrev.kit.SocialReport
import com.crowdlinker.openrev.kit.demo.main
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Place
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.purpose
import com.crowdlinker.openrev.model.summary
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.Avatar
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.ChartPart
import com.crowdlinker.openrev.views.ChartValue
import com.crowdlinker.openrev.views.ChoiceItem
import com.crowdlinker.openrev.views.Columns
import com.crowdlinker.openrev.views.Controls
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.EmptyReport
import com.crowdlinker.openrev.views.Fact
import com.crowdlinker.openrev.views.Facts
import com.crowdlinker.openrev.views.FactsLine
import com.crowdlinker.openrev.views.FirstThatFits
import com.crowdlinker.openrev.views.FitText
import com.crowdlinker.openrev.views.Footnote
import com.crowdlinker.openrev.views.Hint
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.Lined
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalCurrency
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalIsWide
import com.crowdlinker.openrev.views.LocalSettings
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.Page
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.SearchField
import com.crowdlinker.openrev.views.SeeAll
import com.crowdlinker.openrev.views.Segments
import com.crowdlinker.openrev.views.ShareBar
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.StatusBanner
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.TimelineChart
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.address
import com.crowdlinker.openrev.views.color
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.matches
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.outdated
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.reachingOut
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import kotlin.math.max

// How the website is found: searches, posts and crawlers. The server has them for websites that have set them up, and doesn't filter
// them, so there's no filter button here.

@Composable
private fun currency(): String = LocalCurrency.current ?: LocalSite.current.currency

/** Two lines at the end of a row. */
@Composable
private fun EndLines(main: String, detail: String, detailColor: Color = palette.secondary) {
    Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(main, color = palette.primary, style = Type.subheadline.medium.digits, maxLines = 1)
        Text(detail, color = detailColor, style = Type.footnote.digits, maxLines = 1)
    }
}

// Searches

@Composable
fun KeywordRow(keyword: Keyword, showsMoney: Boolean) {
    val formats = LocalFormats.current
    val revenue = keyword.revenue?.takeIf { showsMoney && it > 0 }
    SplitRow(Modifier.semantics(mergeDescendants = true) {}, end = {
        EndLines(
            if (keyword.clicks == 1L) "1 click" else "${formats.count(keyword.clicks)} clicks",
            revenue?.let { formats.money(it, currency()) } ?: "${formats.count(keyword.impressions)} views", if (revenue != null) palette.money else palette.secondary,
        )
    }) {
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(keyword.query, color = palette.primary, style = Type.subheadline, maxLines = 2, overflow = TextOverflow.Ellipsis)
            FitText("Position ${formats.decimal(keyword.position)}, ${formats.percent(keyword.clickRate)} click it", Type.footnote, color = palette.secondary, smallest = 0.8f)
        }
    }
}

@Composable
fun KeywordsScreen() {
    val site = LocalSite.current
    val showsMoney = LocalApp.current.seesRevenue(site)
    var sort by keep("sort") { mutableStateOf(KeywordSort.CLICKS) }
    var search by keep("search") { mutableStateOf("") }
    var length by keep("length") { mutableIntStateOf(80) }
    val state = keep("keywords") { Reading<Rows<Keyword>>() }.read(Endpoints.searchKeywords(site.scope(LocalSettings.current.period), sort, 500))
    val orders = listOfNotNull(KeywordSort.CLICKS to "Most clicks", KeywordSort.IMPRESSIONS to "Most views", (KeywordSort.REVENUE to "Most revenue").takeIf { showsMoney })
    Page(
        "Searches", "keywords", Controls(hasFilters = false),
        actions = { OrderMenu("Order") { close -> for ((order, name) in orders) ChoiceItem(name, order == sort) { sort = order; close() } } },
        header = { SearchField(search, { search = it }, "Find in this list") },
    ) {
        StatusBanner(state)
        Card {
            CardContent(state, 480.dp) { rows ->
                val shown = rows.items.filter { matches(it.query, search) }
                if (shown.isEmpty()) {
                    if (search.isEmpty()) {
                        EmptyReport("No searches in this period", "They come from Google Search Console, once it's connected to your website in the dashboard.", Place.SEARCHES.icon)
                    } else {
                        EmptyNote("Nothing matches.")
                    }
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) { for (keyword in shown.take(length)) KeywordRow(keyword, showsMoney) }
                    if (shown.size > length) TextAction("Show more", { length += 80 })
                }
            }
        }
        Footnote("From Google Search Console, which is about two days behind." + if (showsMoney) " Revenue is an estimate, from the pages each search led to." else "")
    }
}

// Posts

@Composable
fun SocialPostRow(post: SocialPost, showsMoney: Boolean, isProfile: Boolean = false) {
    val formats = LocalFormats.current
    val links = LocalUriHandler.current
    val isX = post.platform == SocialPost.Platform.X
    val author = post.authorName ?: post.author ?: post.platform.title
    val byline = listOfNotNull(
        post.author?.takeIf { post.authorName != null }?.let { if (isX) "@$it" else it }, post.platform.title, if (isProfile) null else formats.shortDay(post.date, LocalSite.current.zone),
    ).joinToString(" · ")
    val url = post.url
    val open = if (url == null) Modifier else Modifier.clip(RoundedCornerShape(10.dp)).clickable(onClickLabel = "Open the post", role = Role.Button) { links.openUri(url) }
    Column(open.fillMaxWidth().semantics(mergeDescendants = true) {}.testTag("post"), Arrangement.spacedBy(8.dp)) {
        SplitRow(spacing = 10.dp, end = {
            Column(horizontalAlignment = Alignment.End) {
                val revenue = post.revenue
                if (showsMoney && revenue != null && revenue > 0) Text(formats.money(revenue, currency()), color = palette.money, style = Type.footnote.semibold.digits, maxLines = 1)
                Text(Phrase.visitors(post.visitors, formats), color = palette.secondary, style = Type.footnote.digits, maxLines = 1)
            }
        }) {
            Avatar(author, 32.dp)
            Column {
                Text(author, color = palette.primary, style = Type.subheadline.semibold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(byline, color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (!isProfile) {
            post.text?.let { Text(it, color = palette.primary, style = Type.subheadline, maxLines = 4, overflow = TextOverflow.Ellipsis) }
            Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                if (isX) Reaction(post.likes, R.drawable.ic_heart, "likes") else Reaction(post.likes, R.drawable.ic_arrow_up, "points")
                if (isX) Reaction(post.reposts, R.drawable.ic_repost, "reposts")
                Reaction(post.replies, R.drawable.ic_comment, "replies")
                post.views?.let { Reaction(it, R.drawable.ic_eye, "views") }
            }
        }
        if (post.links.isNotEmpty()) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Symbol(R.drawable.ic_link, size = 16.dp, tint = palette.secondary)
                Text(post.links.joinToString(", "), color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            }
        }
    }
}

@Composable
private fun Reaction(count: Long, @DrawableRes icon: Int, name: String) {
    Row(Modifier.clearAndSetSemantics { contentDescription = "$count $name" }, Arrangement.spacedBy(4.dp), Alignment.CenterVertically) {
        Symbol(icon, size = 14.dp, tint = palette.secondary)
        Text(LocalFormats.current.count(count), color = palette.secondary, style = Type.footnote.digits, maxLines = 1)
    }
}

@Composable
fun SocialScreen() {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val showsMoney = LocalApp.current.seesRevenue(site)
    val chosen = keep("platform") { mutableStateOf<SocialPost.Platform?>(null) }
    val platform = chosen.value
    val state = keep("social") { Reading<SocialReport>() }.read(Endpoints.social(site.scope(LocalSettings.current.period)))
    Page("Social", "social", Controls(hasFilters = false), maxWidth = 792.dp) {
        StatusBanner(state)
        Segments(listOf(null) + SocialPost.Platform.entries, platform, { it?.title ?: "All" }, Modifier.widthIn(max = 420.dp).align(Alignment.CenterHorizontally)) { chosen.value = it }
        Card {
            CardContent(state, 420.dp) { report ->
                val totals = SocialPost.Platform.entries.filter { platform == null || it == platform }.mapNotNull { item -> report.summary[item]?.let { item to it } }
                val revenue = totals.mapNotNull { it.second.creditedRevenue }
                Facts(
                    buildList {
                        add(Fact("Posts", formats.count(totals.sumOf { it.second.mentions })))
                        for ((item, total) in totals) add(Fact("Visits from ${item.title}", formats.count(total.visits)))
                        if (showsMoney && revenue.isNotEmpty()) add(Fact("Revenue", formats.money(revenue.sum(), currency())))
                    },
                    width = 135.dp,
                )
                val posts = report.posts.filter { platform == null || it.platform == platform }
                if (posts.isEmpty()) EmptyReport("No posts in this period", "Posts on X and Hacker News that link to your website show up here.", Place.SOCIAL.icon)
                for (post in posts) {
                    Line()
                    SocialPostRow(post, showsMoney)
                }
            }
        }
        val profiles = state.value?.profiles.orEmpty().filter { platform == null || it.platform == platform }
        if (profiles.isNotEmpty()) {
            Card("Link in their profile") {
                CompositionLocalProvider(LocalCurrency provides state.currency) { for (profile in profiles) SocialPostRow(profile, showsMoney, isProfile = true) }
            }
        }
        Footnote(
            "X and Hacker News don't say which post someone came from. A visit counts for the newest post that links to the page it began on, up to 7 days before, or else for a profile that does.",
        )
    }
}

// Crawlers

@Composable
fun CrawlersScreen() {
    val app = LocalApp.current
    val site = LocalSite.current
    val formats = LocalFormats.current
    val go = LocalGo.current
    val chosen = keep("category") { mutableStateOf<CrawlerCategory?>(null) }
    var selection by keep("selection") { mutableStateOf<Int?>(null) }
    val category = chosen.value
    val state = keep("crawlers") { Reading<CrawlerReport>() }.read(Endpoints.crawlers(site.scope(LocalSettings.current.period), category))
    LaunchedEffect(state.value) { selection = null }

    Page("Crawlers", "crawlers", Controls(hasFilters = false)) {
        StatusBanner(state)
        Card {
            CardContent(state, 420.dp) { report ->
                if (report.summary.hits == 0L) {
                    EmptyReport(
                        "No crawlers in this period", "Crawlers don't run the tracking script, so your server has to report them. The dashboard has the few lines it needs.", Place.CRAWLERS.icon,
                    )
                    return@CardContent
                }
                val interval = state.loaded?.report?.range?.interval?.let { if (it == Granularity.HOUR) Granularity.DAY else it } ?: Granularity.DAY
                CrawlerChart(report, category, interval, selection) { selection = it }
                Kinds(report.summary, category) { chosen.value = if (category == it) null else it }
            }
        }
        val report = state.value ?: return@Page
        Card("Visits from AI") {
            Facts(
                buildList {
                    add(Fact("Visitors", formats.count(report.summary.visitorsFromAI)))
                    add(Fact("Visits", formats.count(report.summary.visitsFromAI)))
                    val revenue = report.summary.revenueFromAI
                    if (app.seesRevenue(site) && revenue != null) add(Fact("Revenue", formats.money(revenue, state.currency ?: site.currency)))
                },
            )
            Text("People who came from an answer of ChatGPT, Claude, Perplexity and others.", color = palette.secondary, style = Type.footnote)
        }
        val read = report.aiPages?.items.orEmpty()
        if (read.isNotEmpty()) {
            Card("What AI reads, and what it brings you", accessory = { SeeAll({ go(Route.AiPages) }, Modifier.testTag("all-ai-pages")) }) {
                CompositionLocalProvider(LocalCurrency provides state.currency) { Lined(read.take(5)) { AiPageRow(it, report.summary.hits > 0) } }
            }
        }
        Columns {
            if (report.crawlers.isNotEmpty()) {
                Card("Crawlers") {
                    for (crawler in report.crawlers) {
                        SplitRow(Modifier.semantics(mergeDescendants = true) {}, 10.dp, {
                            EndLines(if (crawler.hits == 1L) "1 request" else "${formats.count(crawler.hits)} requests", if (crawler.pages == 1L) "1 page" else "${formats.count(crawler.pages)} pages")
                        }) {
                            Box(Modifier.size(10.dp).background(palette.color(crawler.category), CircleShape))
                            Column {
                                Text(crawler.name, color = palette.primary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(
                                    listOfNotNull(crawler.company, crawler.lastSeen?.let { formats.shortDay(it, site.zone) }).joinToString(" · "), color = palette.secondary, style = Type.footnote,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
            if (report.pages.isNotEmpty()) {
                Card("Pages they read") {
                    for (page in report.pages.take(20)) {
                        SplitRow(Modifier.semantics(mergeDescendants = true) {}, 10.dp, { Text(formats.count(page.hits), color = palette.primary, style = Type.subheadline.medium.digits) }) {
                            Column {
                                Text(page.path, color = palette.primary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                                Text(page.crawlers.joinToString(", "), color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
            }
        }
        Footnote("Crawlers are told apart by the name they give, which anyone can copy.")
    }
}

@Composable
private fun CrawlerChart(report: CrawlerReport, category: CrawlerCategory?, interval: Granularity, selection: Int?, select: (Int?) -> Unit) {
    val formats = LocalFormats.current
    val colors = palette
    val shown = category?.let(::listOf) ?: CrawlerCategory.entries
    val points = report.timeseries
    val selected = selection?.let(points::getOrNull)
    val hits = selected?.hits ?: report.summary.byCategory
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Text(selected?.let { formats.bucket(it.label, interval, long = true) } ?: "Requests", color = palette.secondary, style = Type.subheadline)
        FitText(formats.count(shown.sumOf { hits[it] }), Type.largeTitle.digits, smallest = 0.5f)
    }
    TimelineChart(
        points.map { point ->
            val parts = shown.map { ChartPart(point.hits[it].toDouble(), colors.color(it)) }
            ChartValue(point.label, parts.sumOf { it.value }, parts)
        },
        interval, true, colors.color(category ?: CrawlerCategory.TRAINING), { formats.count(it.toLong()) }, selection, "Requests over time",
        Modifier.fillMaxWidth().height(if (LocalIsWide.current) 280.dp else 200.dp), tag = "crawler-chart", select = select,
    )
}

/** The chart's colors, which also choose what it shows. */
@Composable
private fun Kinds(summary: CrawlerReport.Summary, category: CrawlerCategory?, choose: (CrawlerCategory) -> Unit) {
    Column(Modifier.reachingOut()) {
        for (kind in CrawlerCategory.entries) {
            val isChosen = kind == category
            SplitRow(
                Modifier.clip(RoundedCornerShape(8.dp)).background(if (isChosen) palette.brand.copy(alpha = 0.12f) else Color.Transparent)
                    .selectable(isChosen, role = Role.Checkbox) { choose(kind) }.testTag("kind-${kind.code}").alpha(if (category == null || isChosen) 1f else 0.5f).padding(8.dp, 8.dp),
                10.dp, { Text(LocalFormats.current.count(summary.byCategory[kind]), color = palette.primary, style = Type.subheadline.medium.digits) },
            ) {
                Box(Modifier.size(10.dp).background(palette.color(kind), CircleShape))
                FirstThatFits(
                    Modifier,
                    {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(kind.title, color = palette.primary, style = Type.subheadline, maxLines = 1)
                            Text(kind.purpose, color = palette.secondary, style = Type.footnote, maxLines = 1)
                        }
                    },
                    { Text(kind.title, color = palette.primary, style = Type.subheadline, maxLines = 1) },
                )
            }
        }
    }
}

// What AI reads

@Composable
private fun AiPageRow(page: AiPage, showsReads: Boolean) {
    val formats = LocalFormats.current
    val showsMoney = LocalApp.current.seesRevenue(LocalSite.current)
    val revenue = page.revenue?.takeIf { showsMoney && it > 0 }
    SplitRow(Modifier.semantics(mergeDescendants = true) {}, 10.dp, {
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(1.dp)) {
            if (showsReads) {
                Text(if (page.reads == 1L) "Read once" else "Read ${formats.count(page.reads)} times", color = palette.primary, style = Type.subheadline.medium.digits, maxLines = 1)
            }
            if (revenue != null) Text(formats.money(revenue, currency()), color = palette.money, style = Type.footnote.medium.digits, maxLines = 1)
        }
    }) {
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(address(page.path), color = palette.primary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            FactsLine(
                listOfNotNull(
                    if (page.visitors == 1L) "1 visitor from AI" else "${formats.count(page.visitors)} visitors from AI",
                    page.customers?.takeIf { showsMoney && it > 0 }?.let { "${formats.count(it)} bought" },
                ),
                Type.footnote.digits,
            )
        }
    }
}

@Composable
fun AiPagesScreen() {
    val site = LocalSite.current
    val formats = LocalFormats.current
    val showsMoney = LocalApp.current.seesRevenue(site)
    var sort by keep("sort") { mutableStateOf(AiPage.Sort.READS) }
    var unvisited by keep("unvisited") { mutableStateOf(false) }
    val state = keep("ai-pages") { Reading<CrawlerReport>() }.read(Endpoints.aiPages(site.scope(LocalSettings.current.period), sort, unvisited, 100))
    val orders = listOfNotNull(AiPage.Sort.READS to "Most read", AiPage.Sort.VISITORS to "Most visitors", (AiPage.Sort.REVENUE to "Most revenue").takeIf { showsMoney })
    ReportPage(
        state, "Read by AI", "ai-pages",
        if (showsMoney) "Each row is a page: how often AI read it, how many visitors AI assistants sent to it, how many of them bought, and the revenue."
        else "Each row is a page: how often AI read it, and how many visitors AI assistants sent to it.",
        Controls(hasFilters = false),
        actions = { OrderMenu("Order") { close -> for ((order, name) in orders) ChoiceItem(name, order == sort) { sort = order; close() } } },
    ) {
        Segments(listOf(false, true), unvisited, { if (it) "Read, no visitors" else "All pages" }, Modifier.widthIn(max = 420.dp)) { unvisited = it }
        Card {
            CardContent(state, 480.dp) { report ->
                val pages = report.aiPages
                val rows = pages?.items.orEmpty()
                if (rows.isEmpty()) {
                    EmptyReport(if (unvisited) "AI sent visitors to every page it read" else "No pages in this period", "")
                } else {
                    Lined(rows) { AiPageRow(it, report.summary.hits > 0) }
                    if (pages != null && pages.count > rows.size) Hint("The first ${rows.size} of ${formats.count(pages.count, compact = false)} pages.")
                }
            }
        }
        state.value?.aiPages?.from?.let {
            Footnote("Counted from ${formats.bucket(it, Granularity.DAY, long = true)} on. Daily totals of the days before don't say which page a visitor from AI started on.")
        }
    }
}

// A goal

/** What a goal brought, on top of the reports about the people who completed it. */
@Composable
fun GoalCard(filter: Filter, scope: Scope) {
    val app = LocalApp.current
    val site = LocalSite.current
    val formats = LocalFormats.current
    val name = filter.values.first()
    val rest = scope.without(filter)
    val goals = keep("goal $name") { Reading<Rows<BreakdownRow>>() }.read(Endpoints.breakdown(ReportDimension.GOAL, rest, limit = 500))
    val properties = keep("goal properties $name") { Reading<Rows<GoalProperty>>() }.read(Endpoints.goalProperties(name, rest))
    val overview = keep("goal overview $name") { Reading<Metrics>() }.read(Endpoints.overview(rest))
    Card(modifier = Modifier.testTag("goal")) {
        CardContent(goals, 80.dp) { rows ->
            val goal = rows.items.firstOrNull { it.value == name }
            if (goal == null) {
                EmptyNote("Nobody completed this goal in this period.")
            } else {
                Facts(
                    buildList {
                        add(Fact("People", formats.count(goal.visitors)))
                        add(Fact("Completed", formats.count(goal.completions ?: goal.visitors)))
                        val all = overview.value?.visitors ?: 0
                        if (all > 0) add(Fact("Of all visitors", formats.percent(minOf(1.0, goal.visitors.toDouble() / all))))
                        if (app.seesRevenue(site)) {
                            goal.customers?.let { add(Fact("Customers", formats.count(it))) }
                            goal.conversionRate?.let { add(Fact("Paid", formats.percent(it))) }
                            goal.revenue?.let { add(Fact("Revenue", formats.money(it, currency()))) }
                        }
                    },
                )
            }
        }
        // Servers that don't know this report yet have nothing to say here.
        for (property in properties.value?.items.orEmpty()) {
            Column(Modifier.outdated(properties.isOutdated), Arrangement.spacedBy(8.dp)) {
                Line()
                Text(property.key, Modifier.semantics { heading() }, palette.primary, style = Type.subheadline.semibold)
                val most = maxOf(1L, property.values.maxOfOrNull { it.visitors } ?: 1L).toDouble()
                Column(Modifier.reachingOut(), Arrangement.spacedBy(2.dp)) {
                    for (entry in property.values.take(6)) {
                        Box(Modifier.semantics(mergeDescendants = true) {}) {
                            ShareBar(entry.visitors / most, palette.brand)
                            SplitRow(Modifier.padding(8.dp, 6.dp), end = { Text(Phrase.visitors(entry.visitors, formats), color = palette.secondary, style = Type.subheadline.digits, maxLines = 1) }) {
                                Text(entry.value.ifEmpty { "None" }, color = palette.primary, style = Type.subheadline, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
            }
        }
    }
}

// Notes

/** What someone wrote on the chart in the dashboard. */
@Composable
fun NotesList(notes: List<Note>, modifier: Modifier = Modifier) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    val go = LocalGo.current
    var showsAll by keep("all notes") { mutableStateOf(false) }
    Column(modifier.fillMaxWidth().testTag("notes"), Arrangement.spacedBy(8.dp)) {
        for (note in notes.asReversed().take(if (showsAll) 200 else 3)) {
            Row(
                Modifier.clickable(onClickLabel = "Show what changed after it", role = Role.Button) { go(Route.BeforeAndAfter(note)) }.semantics(mergeDescendants = true) {}.testTag("note"),
                Arrangement.spacedBy(8.dp),
            ) {
                Symbol(R.drawable.ic_flag, size = 16.dp, tint = palette.orange)
                Text(formats.shortDay(note.date, zone), color = palette.secondary, style = Type.footnote)
                Text(note.text, Modifier.weight(1f, fill = false), palette.primary, style = Type.footnote, maxLines = 3, overflow = TextOverflow.Ellipsis)
                Symbol(R.drawable.ic_next, size = 14.dp, tint = palette.tertiary)
            }
        }
        if (notes.size > 3) TextAction(if (showsAll) "Show fewer" else "Show all ${notes.size}", { showsAll = !showsAll }, style = Type.footnote)
    }
}
