import Foundation

/// How a demo website is found and read outside of its visits: searches on Google, crawlers, posts, and notes about it.
extension DemoCatalog {
    struct Keyword: Sendable {
        let query: String
        let page: String
        /// Clicks on a normal day now.
        let clicks: Double
        let ctr: Double
        let position: Double
    }

    struct Crawler: Sendable {
        let name: String
        let company: String
        let category: String
        /// Requests on a normal day now.
        let hits: Double
    }

    struct Post: Sendable {
        var isProfile = false
        let platform: String
        let author: String
        var name: String?
        var text: String?
        var daysAgo = 0
        var hour = 9
        var likes = 0
        var reposts = 0
        var replies = 0
        var views: Int?
        let links: [String]
    }

    struct Note: Sendable {
        let daysAgo: Int
        let text: String
    }

    static let crawlers: [Crawler] = [
        .init(name: "GPTBot", company: "OpenAI", category: "ai_training", hits: 34), .init(name: "ClaudeBot", company: "Anthropic", category: "ai_training", hits: 27),
        .init(name: "OAI-SearchBot", company: "OpenAI", category: "ai_search", hits: 19), .init(name: "ChatGPT-User", company: "OpenAI", category: "ai_user", hits: 23),
        .init(name: "PerplexityBot", company: "Perplexity", category: "ai_search", hits: 12), .init(name: "Claude-User", company: "Anthropic", category: "ai_user", hits: 6),
        .init(name: "Googlebot", company: "Google", category: "search", hits: 41), .init(name: "bingbot", company: "Microsoft", category: "search", hits: 15),
    ]

    private var isLumen: Bool { id == Self.lumen.id }

    var keywords: [Keyword] {
        isLumen
            ? [
                .init(query: "lumen", page: "/", clicks: 21, ctr: 0.46, position: 1.1), .init(query: "revenue analytics", page: "/", clicks: 7, ctr: 0.05, position: 5.2),
                .init(query: "stripe analytics dashboard", page: "/blog/stripe-analytics", clicks: 12, ctr: 0.11, position: 2.7),
                .init(query: "stripe revenue by source", page: "/blog/stripe-analytics", clicks: 6, ctr: 0.14, position: 2.1),
                .init(query: "self hosted analytics", page: "/blog/why-we-self-host", clicks: 9, ctr: 0.06, position: 4.8),
                .init(query: "why self host", page: "/blog/why-we-self-host", clicks: 3, ctr: 0.04, position: 6.3),
                .init(query: "lumen pricing", page: "/pricing", clicks: 8, ctr: 0.52, position: 1.0),
                .init(query: "analytics vs spreadsheets", page: "/compare/spreadsheets", clicks: 4, ctr: 0.09, position: 3.4),
                .init(query: "track mrr in a spreadsheet", page: "/compare/spreadsheets", clicks: 5, ctr: 0.08, position: 3.9),
                .init(query: "lumen docs", page: "/docs/getting-started", clicks: 5, ctr: 0.41, position: 1.2),
            ]
            : [
                .init(query: "fable and clay", page: "/", clicks: 14, ctr: 0.5, position: 1.0), .init(query: "handmade mugs", page: "/products/ember-mug", clicks: 6, ctr: 0.04, position: 7.1),
                .init(query: "stoneware bowls", page: "/products/tide-bowl", clicks: 5, ctr: 0.06, position: 5.5),
                .init(query: "glazing pottery at home", page: "/journal/glazing-at-home", clicks: 7, ctr: 0.12, position: 2.4),
            ]
    }

    /// The accounts are made up, like everything else here, and so are the addresses of their posts.
    var posts: [Post] {
        isLumen
            ? [
                .init(isProfile: true, platform: "x", author: "lumen_example", name: "Lumen", links: ["/"]),
                .init(
                    platform: "x", author: "priya_example", name: "Priya Shah", text: "Finally know which of my blog posts pay the rent. Three evenings of guessing, replaced by one page.",
                    daysAgo: 3, hour: 10, likes: 214, reposts: 31, replies: 18, views: 18_400, links: ["/blog/stripe-analytics"]),
                .init(
                    platform: "x", author: "lumen_example", name: "Lumen", text: "New in Lumen: funnels. See where people leave between your homepage and the first payment.", daysAgo: 11,
                    hour: 15, likes: 96, reposts: 14, replies: 9, views: 9_150, links: ["/changelog", "/"]),
                .init(
                    platform: "hn", author: "tomasz_example", text: "Ask HN: What do you use to see where paying customers come from?", daysAgo: 24, hour: 14, likes: 63, replies: 41,
                    links: ["/compare/spreadsheets", "/"]),
                .init(platform: "hn", author: "lumen_example", text: "Show HN: Lumen, analytics that starts from revenue", daysAgo: 52, hour: 0, likes: 318, replies: 142, links: ["/", "/blog/why-we-self-host"]),
            ]
            : [
                .init(
                    platform: "x", author: "inesm_example", name: "Ines Moreau", text: "My new favourite mug, from a tiny studio.", daysAgo: 6, hour: 18, likes: 41, reposts: 3, replies: 5, views: 2_300,
                    links: ["/products/ember-mug"])
            ]
    }

    var notes: [Note] {
        isLumen
            ? [
                .init(daysAgo: 4, text: "Pricing page rewritten"), .init(daysAgo: 19, text: "Launched on Product Hunt"), .init(daysAgo: 52, text: "Show HN"),
                .init(daysAgo: 160, text: "Mentioned in a large subreddit"),
            ]
            : [.init(daysAgo: 25, text: "Newsletter: the winter collection")]
    }
}

extension DemoWorld {
    /// The day the visits lead up to.
    private var lastDay: CalendarDay { CalendarDay(Date(timeIntervalSince1970: Double(horizon - 1) / 1000), in: catalog.timeZone) }

    private func start(_ day: CalendarDay) -> Int64 { Self.milliseconds(day.date(in: catalog.timeZone)) }

    /// The starts of the days with visits that begin in the range.
    func days(from: Int64, to: Int64) -> [Int64] {
        guard let first = visits.first?.start else { return [] }
        let zone = catalog.timeZone
        let (from, to) = (max(from, start(CalendarDay(Date(timeIntervalSince1970: Double(first) / 1000), in: zone))), min(to, horizon))
        guard from < to else { return [] }
        var day = CalendarDay(Date(timeIntervalSince1970: Double(from) / 1000), in: zone)
        if start(day) < from { day = day.adding(days: 1) }
        var days: [Int64] = []
        while start(day) < to {
            days.append(start(day))
            day = day.adding(days: 1)
        }
        return days
    }

    /// Numbers that are the same for a day and thing whenever they're asked for.
    private func random(_ day: Int64, _ thing: String) -> DemoRandom {
        DemoRandom("\(catalog.id)\(thing)".utf8.reduce(UInt64(7)) { $0 &* 31 &+ UInt64($1) } &+ UInt64(bitPattern: day) &* 0x2545_f491_4f6c_dd1d)
    }

    /// Searches grow with the website: a year ago there were half as many.
    private func growth(_ day: Int64) -> Double { max(0.2, 1 - Double(horizon - day) / Double(Self.dayLength) / 730) }

    struct Searches {
        let keyword: DemoCatalog.Keyword
        let clicks: Int
        let impressions: Int
        /// The sum over all impressions, as Google's own export is stored.
        let positions: Double
    }

    /// Google tells about a day two days later.
    func searches(on day: Int64) -> [Searches] {
        guard day < horizon - 3 * Self.dayLength else { return [] }
        return catalog.keywords.compactMap { keyword in
            var random = random(day, keyword.query)
            let clicks = Int((keyword.clicks * growth(day) * (0.5 + random.unit())).rounded())
            let impressions = max(clicks, Int((Double(clicks) / keyword.ctr * (0.85 + random.unit() * 0.3)).rounded())) + random.below(4)
            guard impressions > 0 else { return nil }
            let position = max(1, keyword.position + random.unit() * 0.8 - 0.4)
            return Searches(keyword: keyword, clicks: clicks, impressions: impressions, positions: (Double(impressions) * position).rounded())
        }
    }

    struct Crawl {
        let crawler: DemoCatalog.Crawler
        let path: String
        let hits: Int
    }

    func crawls(on day: Int64) -> [Crawl] {
        DemoCatalog.crawlers.flatMap { crawler in
            var random = random(day, crawler.name)
            let size = crawler.hits * growth(day) * (0.6 + random.unit() * 0.8) * (catalog.visits.upperBound / 690)
            return catalog.pages.compactMap { page in
                let hits = Int((size * (page.entry + page.next) / 180 * random.unit() * 2).rounded())
                return hits > 0 ? Crawl(crawler: crawler, path: page.path, hits: hits) : nil
            }
        }
    }

    struct Mention {
        let id: String
        let time: Int64
        let post: DemoCatalog.Post
        var url: String { post.platform == "x" ? "https://x.example/\(post.author)/status/\(id)" : "https://news.example/item?id=\(id)" }
    }

    var mentions: [Mention] {
        catalog.posts.enumerated().map { index, post in
            let time = post.isProfile ? 0 : start(lastDay.adding(days: -post.daysAgo)) + Int64(post.hour) * 3_600_000
            return Mention(id: "\(1000 + index)", time: time, post: post)
        }
    }

    var notes: [(id: String, time: Int64, text: String)] {
        catalog.notes.enumerated().map { index, note in
            (Self.id("note", catalog.id, index), start(lastDay.adding(days: -note.daysAgo)) + Self.dayLength / 2, note.text)
        }
    }
}

extension DemoReports {
    /// Without the filters, for reports they don't apply to.
    private var everything: DemoReports { DemoReports(world: world, now: now, range: range) }

    func notes() -> [JSON] {
        world.notes.filter { $0.time >= range.from && $0.time < range.to }.sorted { $0.time < $1.time }
            .map { ["id": $0.id, "ts": $0.time, "text": $0.text, "url": NSNull()] }
    }

    func goalProperties(_ goal: String) -> [JSON] {
        var values: [String: [String: (count: Int, visitors: Set<Int32>)]] = [:]
        guard let number = catalog.goals.firstIndex(of: goal) else { return [] }
        eachVisitAround(from: range.from, to: range.to) { index, visit in
            let time = visit.actionTime + Int64(number)
            guard goals(visit) & (1 << UInt8(number)) != 0, time >= range.from, time < range.to else { return }
            for (key, value) in Self.properties(ofGoal: number, visit: index) {
                values[key, default: [:]][value, default: (0, [])].count += 1
                values[key]?[value]?.visitors.insert(visit.visitor)
            }
        }
        return values.map { key, values in
            [
                "key": key,
                "values": values.map { ($0.key, $0.value.count, $0.value.visitors.count) }.sorted { ($0.2, $1.0) > ($1.2, $0.0) }
                    .map { ["value": $0.0, "completions": $0.1, "visitors": $0.2] as JSON },
            ]
        }
    }

    /// What the demo's websites send with their first goal.
    static func properties(ofGoal goal: Int, visit: Int) -> [String: String] {
        goal == 0 ? ["placement": ["header", "pricing", "header", "footer", "header", "pricing", "article"][visit % 7]] : [:]
    }

    /// Revenue by entry page of the visits from Google that led to it, shared by the clicks each query brought there.
    func searchKeywords(sort: String, limit: Int) -> [JSON] {
        struct Tally { var (clicks, impressions, positions) = (0, 0, 0.0) }
        var tallies: [String: Tally] = [:]
        for day in world.days(from: range.from, to: range.to) {
            for searches in world.searches(on: day) {
                tallies[searches.keyword.query, default: Tally()].clicks += searches.clicks
                tallies[searches.keyword.query]?.impressions += searches.impressions
                tallies[searches.keyword.query]?.positions += searches.positions
            }
        }
        var revenue: [String: Double] = [:]
        everything.eachSale(from: range.from, to: range.to) { _, sale in
            guard sale.touchVisit >= 0 else { return }
            let visit = world.visits[Int(sale.touchVisit)]
            let source = catalog.sources[Int(visit.source)]
            if source.channel == "Organic Search", source.name == "Google" { revenue[catalog.pages[visit.page(0)].path, default: 0] += sale.revenue }
        }
        let clicks = Dictionary(grouping: catalog.keywords, by: \.page).mapValues { $0.reduce(0) { $0 + (tallies[$1.query]?.clicks ?? 0) } }
        let rows = catalog.keywords.compactMap { keyword -> (JSON, clicks: Int, impressions: Int, revenue: Double)? in
            guard let tally = tallies[keyword.query] else { return nil }
            let all = clicks[keyword.page] ?? 0
            let share = all > 0 ? ((revenue[keyword.page] ?? 0) * Double(tally.clicks) / Double(all)).rounded() : 0
            return (
                [
                    "query": keyword.query, "page": keyword.page, "clicks": tally.clicks, "impressions": tally.impressions, "revenue": share,
                    "ctr": Double(tally.clicks) / Double(tally.impressions), "position": tally.positions / Double(tally.impressions),
                ], tally.clicks, tally.impressions, share
            )
        }
        return rows.sorted { a, b in
            let first = sort == "revenue" ? (a.revenue, b.revenue) : sort == "impressions" ? (Double(a.impressions), Double(b.impressions)) : (Double(a.clicks), Double(b.clicks))
            return first.0 != first.1 ? first.0 > first.1 : (a.clicks, a.impressions) > (b.clicks, b.impressions)
        }
        .prefix(limit).map(\.0)
    }

    /// Requests are counted by day, so they cover every day the range touches. The visits from AI are those of the range.
    func crawlers(category: String?) -> JSON {
        let zone = catalog.timeZone
        func day(_ time: Int64) -> CalendarDay { CalendarDay(Date(timeIntervalSince1970: Double(time) / 1000), in: zone) }
        let (first, last) = (day(range.from), day(range.to - 1))
        let interval = range.interval == .hour ? Granularity.day : range.interval
        let whole = DemoRange(query: ["from": first.description, "to": last.description, "interval": interval.rawValue], timeZone: zone, now: now, first: 0)
        let buckets = whole.buckets()
        var series = [[String: Int]](repeating: [:], count: buckets.count)
        var totals: [String: Int] = [:]
        var bots: [String: (hits: Int, pages: Set<String>, last: Int64)] = [:]
        var pages: [String: (hits: Int, bots: Set<String>)] = [:]
        var paths = Set<String>()
        for day in world.days(from: whole.from, to: whole.to) {
            let bucket = max(0, (buckets.firstIndex { $0.start > day } ?? buckets.count) - 1)
            for crawl in world.crawls(on: day) {
                let kind = crawl.crawler.category
                totals[kind, default: 0] += crawl.hits
                series[bucket][kind, default: 0] += crawl.hits
                paths.insert(crawl.path)
                bots[crawl.crawler.name, default: (0, [], 0)].hits += crawl.hits
                bots[crawl.crawler.name]?.pages.insert(crawl.path)
                bots[crawl.crawler.name]?.last = day
                guard category == nil || category == kind else { continue }
                pages[crawl.path, default: (0, [])].hits += crawl.hits
                pages[crawl.path]?.bots.insert(crawl.crawler.name)
            }
        }
        let categories = ["ai_training", "ai_search", "ai_user", "search"]
        var visitors = Set<Int32>()
        var (sessions, revenue) = (0, 0.0)
        func isAI(_ visit: DemoWorld.Visit) -> Bool { catalog.sources[Int(visit.source)].channel == "AI" }
        everything.eachVisit(from: range.from, to: range.to) { _, visit in
            guard isAI(visit) else { return }
            visitors.insert(visit.visitor)
            sessions += 1
        }
        everything.eachSale(from: range.from, to: range.to) { _, sale in if sale.touchVisit >= 0, isAI(world.visits[Int(sale.touchVisit)]) { revenue += sale.revenue } }
        var summary: JSON = [
            "hits": totals.values.reduce(0, +), "crawlers": bots.count, "pages": paths.count, "ai_visitors": visitors.count, "ai_sessions": sessions, "ai_revenue": revenue,
        ]
        for kind in categories { summary[kind] = totals[kind] ?? 0 }
        return [
            "summary": summary,
            "timeseries": zip(buckets, series).map { bucket, hits in
                categories.reduce(into: ["date": bucket.label, "start": bucket.start] as JSON) { $0[$1] = hits[$1] ?? 0 }
            },
            "crawlers": DemoCatalog.crawlers.filter { bots[$0.name] != nil && (category == nil || category == $0.category) }
                .map { crawler in (crawler, bots[crawler.name] ?? (0, [], 0)) }.sorted { $0.1.hits > $1.1.hits }
                .map { crawler, tally in
                    [
                        "name": crawler.name, "operator": crawler.company, "category": crawler.category, "hits": tally.hits, "pages": tally.pages.count, "last_seen": tally.last,
                    ] as JSON
                },
            "pages": pages.sorted { ($0.value.hits, $1.key) > ($1.value.hits, $0.key) }.prefix(50)
                .map { ["path": $0.key, "hits": $0.value.hits, "crawlers": $0.value.bots.sorted()] as JSON },
        ]
    }

    /// Neither X nor Hacker News says which post someone came from: a visit counts for the latest one of the 7 days
    /// before that links to the page it began on, or else for a profile that does.
    func social(platform: String?, limit: Int) -> JSON {
        struct Tally { var (sessions, visitors, revenue, buyers) = (0, Set<Int32>(), 0.0, Set<Int32>()) }
        let sources: [String: String] = ["x": "X", "hn": "Hacker News"].filter { platform == nil || $0.key == platform }
        let mentions = world.mentions.filter { sources[$0.post.platform] != nil }
        var paid: [Int32: Double] = [:]
        everything.eachSale(from: range.from, to: .max) { _, sale in if sale.touchVisit >= 0 { paid[sale.touchVisit, default: 0] += sale.revenue } }
        var tallies: [String: Tally] = [:]
        var totals: [String: (visits: Int, credited: Int, revenue: Double, creditedRevenue: Double)] = [:]
        everything.eachVisit(from: range.from, to: range.to) { index, visit in
            let name = catalog.sources[Int(visit.source)].name
            guard let platform = sources.first(where: { $0.value == name })?.key else { return }
            let revenue = paid[Int32(index)] ?? 0
            totals[platform, default: (0, 0, 0, 0)].visits += 1
            totals[platform]?.revenue += revenue
            let path = catalog.pages[visit.page(0)].path
            let credited = mentions.filter { mention in
                mention.post.platform == platform && mention.post.links.contains(path)
                    && (mention.post.isProfile || (mention.time <= visit.start && mention.time > visit.start - 7 * DemoWorld.dayLength))
            }.max { $0.time < $1.time }
            guard let credited else { return }
            totals[platform]?.credited += 1
            totals[platform]?.creditedRevenue += revenue
            tallies[credited.id, default: Tally()].sessions += 1
            tallies[credited.id]?.visitors.insert(visit.visitor)
            tallies[credited.id]?.revenue += revenue
            if revenue > 0 { tallies[credited.id]?.buyers.insert(visit.visitor) }
        }
        func isPublished(_ mention: DemoWorld.Mention) -> Bool { !mention.post.isProfile && mention.time >= range.from && mention.time < range.to }
        let shown = mentions.filter { isPublished($0) || tallies[$0.id] != nil }.map { ($0, tallies[$0.id] ?? Tally()) }
            .sorted { ($0.1.revenue, $0.1.visitors.count, $0.0.time) > ($1.1.revenue, $1.1.visitors.count, $1.0.time) }
        func json(_ mention: DemoWorld.Mention, _ tally: Tally) -> JSON {
            let post = mention.post
            return [
                "platform": post.platform, "id": mention.id, "url": mention.url, "author": post.author, "author_name": (post.name as Any?) ?? NSNull(), "author_image": NSNull(),
                "text": (post.text as Any?) ?? NSNull(), "created_at": mention.time, "likes": post.likes, "reposts": post.reposts, "replies": post.replies, "views": (post.views as Any?) ?? NSNull(),
                "links": post.links, "sessions": tally.sessions, "visitors": tally.visitors.count, "revenue": tally.revenue, "customers": tally.buyers.count,
            ]
        }
        var summary: JSON = ["mentions": mentions.count(where: isPublished)]
        for platform in sources.keys {
            let total = totals[platform] ?? (0, 0, 0, 0)
            summary[platform] = [
                "mentions": mentions.count { $0.post.platform == platform && isPublished($0) }, "visits": total.visits, "credited_visits": total.credited, "revenue": total.revenue,
                "credited_revenue": total.creditedRevenue,
            ] as JSON
        }
        return [
            "summary": summary, "posts": Array(shown.filter { !$0.0.post.isProfile }.prefix(limit).map(json)),
            "profiles": shown.filter { $0.0.post.isProfile }.map(json),
        ]
    }
}
