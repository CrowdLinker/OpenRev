import Foundation

// How a website is found and read by others: searches, crawlers and posts. Filters don't apply to these reports, and
// most websites have only some of them.

/// A search on Google, from Search Console.
public struct Keyword: Decodable, Sendable, Hashable, Identifiable {
    public let query: String
    public let clicks: Int
    public let impressions: Int
    /// The share of people who saw the website in the results and clicked it.
    public let clickRate: Double
    /// 1 is the first result.
    public let position: Double
    /// An estimate: revenue of the pages it leads to, shared by clicks. Nil for people who can't see revenue.
    public let revenue: Double?
    /// The page most of the clicks went to.
    public let page: String?
    public var id: String { query }

    enum CodingKeys: String, CodingKey {
        case query, clicks, impressions, position, revenue, page
        case clickRate = "ctr"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        query = try c.decode(String.self, forKey: .query)
        clicks = c.count(.clicks) ?? 0
        impressions = c.count(.impressions) ?? 0
        clickRate = c.number(.clickRate) ?? 0
        position = c.number(.position) ?? 0
        revenue = c.number(.revenue)
        page = c.text(.page)
    }
}

// MARK: - Crawlers

public enum CrawlerCategory: String, Sendable, Hashable, CaseIterable, Identifiable {
    case training = "ai_training"
    case search = "ai_search"
    /// Someone asked an assistant about a page.
    case assistant = "ai_user"
    case searchEngine = "search"
    public var id: String { rawValue }
}

public struct CrawlerReport: Decodable, Sendable {
    /// Requests of each kind.
    public struct Hits: Decodable, Sendable, Hashable {
        public let training: Int
        public let search: Int
        public let assistant: Int
        public let searchEngine: Int

        enum CodingKeys: String, CodingKey {
            case training = "ai_training"
            case search = "ai_search"
            case assistant = "ai_user"
            case searchEngine = "search"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            training = c.count(.training) ?? 0
            search = c.count(.search) ?? 0
            assistant = c.count(.assistant) ?? 0
            searchEngine = c.count(.searchEngine) ?? 0
        }

        public subscript(_ category: CrawlerCategory) -> Int {
            switch category {
            case .training: training
            case .search: search
            case .assistant: assistant
            case .searchEngine: searchEngine
            }
        }
    }

    public struct Summary: Decodable, Sendable, Hashable {
        public let hits: Int
        public let byCategory: Hits
        /// People who came from ChatGPT, Claude, Perplexity…
        public let visitorsFromAI: Int
        public let visitsFromAI: Int
        /// Nil for people who can't see revenue, on servers that say so.
        public let revenueFromAI: Double?

        enum CodingKeys: String, CodingKey {
            case hits
            case visitorsFromAI = "ai_visitors"
            case visitsFromAI = "ai_sessions"
            case revenueFromAI = "ai_revenue"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            hits = c.count(.hits) ?? 0
            byCategory = try Hits(from: decoder)
            visitorsFromAI = c.count(.visitorsFromAI) ?? 0
            visitsFromAI = c.count(.visitsFromAI) ?? 0
            revenueFromAI = c.number(.revenueFromAI)
        }
    }

    public struct Point: Decodable, Sendable, Hashable, Identifiable {
        public let label: String
        public let start: Date
        public let hits: Hits
        public var id: Date { start }

        enum CodingKeys: String, CodingKey {
            case start
            case label = "date"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            label = c.text(.label) ?? ""
            start = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .start) / 1000)
            hits = try Hits(from: decoder)
        }
    }

    public struct Crawler: Decodable, Sendable, Hashable, Identifiable {
        public let name: String
        public let company: String?
        /// Nil for a kind this app doesn't know yet.
        public let category: CrawlerCategory?
        public let hits: Int
        public let pages: Int
        /// A day: requests aren't counted by the hour.
        public let lastSeen: Date?
        public var id: String { name }

        enum CodingKeys: String, CodingKey {
            case name, category, hits, pages
            case company = "operator"
            case lastSeen = "last_seen"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name)
            company = c.text(.company)
            category = c.text(.category).flatMap(CrawlerCategory.init)
            hits = c.count(.hits) ?? 0
            pages = c.count(.pages) ?? 0
            lastSeen = c.date(.lastSeen)
        }
    }

    public struct Page: Decodable, Sendable, Hashable, Identifiable {
        public let path: String
        public let hits: Int
        public let crawlers: [String]
        public var id: String { path }

        enum CodingKeys: String, CodingKey { case path, hits, crawlers }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            path = c.text(.path) ?? "/"
            hits = c.count(.hits) ?? 0
            crawlers = c.list(.crawlers)
        }
    }

    /// One page: how often AI read it, and what the visits that assistants sent to it brought.
    public struct AIPage: Decodable, Sendable, Hashable, Identifiable {
        public let path: String
        /// Requests of AI crawlers and assistants. Search engines don't count.
        public let reads: Int
        public let visitors: Int
        public let customers: Int?
        public let revenue: Double?
        public var id: String { path }

        enum CodingKeys: String, CodingKey { case path, reads, visitors, customers, revenue }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            path = c.text(.path) ?? "/"
            reads = c.count(.reads) ?? 0
            visitors = c.count(.visitors) ?? 0
            customers = c.count(.customers)
            revenue = c.number(.revenue)
        }
    }

    public struct AIPages: Decodable, Sendable, Hashable {
        public let rows: [AIPage]
        /// How many there are, of which `rows` has the first.
        public let total: Int
        /// The day the numbers start on, when that's later than the period does.
        public let from: String?

        enum CodingKeys: String, CodingKey { case rows, total, from }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            rows = c.list(.rows)
            total = c.count(.total) ?? rows.count
            from = c.text(.from)
        }
    }

    public let summary: Summary
    public let timeseries: [Point]
    public let crawlers: [Crawler]
    public let pages: [Page]
    /// Nil on servers that don't compare reads and visits.
    public let aiPages: AIPages?

    enum CodingKeys: String, CodingKey {
        case summary, timeseries, crawlers, pages
        case aiPages = "ai_pages"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        summary = try c.decode(Summary.self, forKey: .summary)
        timeseries = c.list(.timeseries)
        crawlers = c.list(.crawlers)
        pages = c.list(.pages)
        aiPages = c.part(.aiPages)
    }
}

// MARK: - Posts

/// A post that mentions or links to the website, or a profile that links to it, with the visits it gets credit for.
public struct SocialPost: Decodable, Sendable, Hashable, Identifiable {
    public enum Platform: String, Sendable, Hashable, CaseIterable, Identifiable {
        case x
        case hackerNews = "hn"
        public var id: String { rawValue }
    }

    public let platform: Platform
    public let postID: String
    public let url: URL?
    public let author: String?
    public let authorName: String?
    public let text: String?
    public let date: Date
    public let likes: Int
    public let reposts: Int
    public let replies: Int
    public let views: Int?
    /// The website's pages it links to.
    public let links: [String]
    public let visits: Int
    public let visitors: Int
    public let revenue: Double?
    public let customers: Int?
    public var id: String { "\(platform.rawValue):\(postID)" }

    enum CodingKeys: String, CodingKey {
        case platform, id, url, author, text, likes, reposts, replies, views, links, visitors, revenue, customers
        case authorName = "author_name"
        case date = "created_at"
        case visits = "sessions"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let platform = Platform(rawValue: try c.decode(String.self, forKey: .platform)) else {
            throw DecodingError.dataCorruptedError(forKey: .platform, in: c, debugDescription: "A platform this app doesn't know")
        }
        self.platform = platform
        postID = c.text(.id) ?? ""
        url = c.link(.url)
        author = c.text(.author)
        authorName = c.text(.authorName)
        text = c.text(.text)
        date = c.date(.date) ?? .distantPast
        likes = c.count(.likes) ?? 0
        reposts = c.count(.reposts) ?? 0
        replies = c.count(.replies) ?? 0
        views = c.count(.views)
        links = c.list(.links)
        visits = c.count(.visits) ?? 0
        visitors = c.count(.visitors) ?? 0
        revenue = c.number(.revenue)
        customers = c.count(.customers)
    }
}

public struct SocialReport: Decodable, Sendable {
    /// What came from a platform, and how much of it could be matched to a post or profile.
    public struct Totals: Decodable, Sendable, Hashable {
        public let mentions: Int
        public let visits: Int
        public let creditedVisits: Int
        public let revenue: Double?
        public let creditedRevenue: Double?

        enum CodingKeys: String, CodingKey {
            case mentions, visits, revenue
            case creditedVisits = "credited_visits"
            case creditedRevenue = "credited_revenue"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            mentions = c.count(.mentions) ?? 0
            visits = c.count(.visits) ?? 0
            creditedVisits = c.count(.creditedVisits) ?? 0
            revenue = c.number(.revenue)
            creditedRevenue = c.number(.creditedRevenue)
        }
    }

    public struct Summary: Decodable, Sendable, Hashable {
        public let mentions: Int
        public let x: Totals?
        public let hackerNews: Totals?

        enum CodingKeys: String, CodingKey {
            case mentions, x
            case hackerNews = "hn"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            mentions = c.count(.mentions) ?? 0
            x = try? c.decodeIfPresent(Totals.self, forKey: .x)
            hackerNews = try? c.decodeIfPresent(Totals.self, forKey: .hackerNews)
        }

        public subscript(_ platform: SocialPost.Platform) -> Totals? { platform == .x ? x : hackerNews }

        /// What the posts and profiles brought. Nil for people who can't see revenue.
        public var creditedRevenue: Double? {
            let known = [x, hackerNews].compactMap { $0?.creditedRevenue }
            return known.isEmpty ? nil : known.reduce(0, +)
        }
    }

    public let summary: Summary
    public let posts: [SocialPost]
    /// Accounts whose profile links to the website.
    public let profiles: [SocialPost]

    enum CodingKeys: String, CodingKey { case summary, posts, profiles }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        summary = try c.decode(Summary.self, forKey: .summary)
        posts = c.list(.posts)
        profiles = c.list(.profiles)
    }

    public var isEmpty: Bool { posts.isEmpty && profiles.isEmpty }
}
