import Foundation

/// A made-up business: where its visitors come from, what they look at and what they buy. All of it is fictional: the
/// domains end in `.example`, which nobody can register, except for well-known sites that send traffic.
struct DemoCatalog: Sendable {
    struct Source: Sendable {
        var name = ""
        var domain = ""
        let channel: String
        var utmSource = ""
        var utmMedium = ""
        var campaign = ""
        var ref = ""
        let weight: Double
        /// How much likelier than average its visitors are to buy.
        let intent: Double
    }

    struct Place: Sendable {
        let country: String
        let region: String
        let city: String
        let latitude: Double
        let longitude: Double
        let weight: Double
    }

    struct Machine: Sendable {
        let device: String
        let browser: String
        let os: String
        let weight: Double
    }

    struct Page: Sendable {
        let path: String
        /// How often a visit starts here, and how often it goes on here.
        let entry: Double
        let next: Double
    }

    struct Plan: Sendable {
        let name: String
        /// Minor units.
        let price: Double
        /// Nil for something that's bought once.
        let interval: Interval?
        let weight: Double
        enum Interval: String, Sendable { case month, year }
    }

    struct Funnel: Sendable {
        struct Step: Sendable {
            let type: String
            var value: String?
            var match: String?
            let label: String
        }
        let id: String
        let name: String
        let steps: [Step]
    }

    let id: String
    let name: String
    let domain: String
    var timeZone: TimeZone
    let currency: String
    let kpiGoal: String
    /// Visits a day at the start and now.
    let visits: ClosedRange<Double>
    /// The share of visits that see the pricing page (or the cart) and sign up, and of those, that pay.
    let signupRate: Double
    let purchaseRate: Double
    let provider: String
    let sources: [Source]
    let places: [Place]
    let machines: [Machine]
    let pages: [Page]
    /// The page that visitors with intent look at.
    let pricingPage: Int
    /// First is signing up, second is starting to pay; the others happen along the way.
    let goals: [String]
    let links: [String]
    let plans: [Plan]
    let funnels: [Funnel]
    /// Days before today when something made visits jump, and the source it came from.
    let spikes: [(daysAgo: Int, size: Double, source: Int)]
    /// Another one makes up other days.
    var variant: UInt64 = 0

    static let all = [lumen, fable]

    private static let machines: [Machine] = [
        .init(device: "desktop", browser: "Chrome", os: "macOS", weight: 24), .init(device: "desktop", browser: "Chrome", os: "Windows", weight: 21),
        .init(device: "mobile", browser: "Safari", os: "iOS", weight: 20), .init(device: "mobile", browser: "Chrome", os: "Android", weight: 12),
        .init(device: "desktop", browser: "Safari", os: "macOS", weight: 9), .init(device: "desktop", browser: "Firefox", os: "Linux", weight: 4),
        .init(device: "desktop", browser: "Edge", os: "Windows", weight: 5), .init(device: "tablet", browser: "Safari", os: "iPadOS", weight: 4),
        .init(device: "desktop", browser: "Arc", os: "macOS", weight: 1),
    ]

    static let lumen: DemoCatalog = {
        #if DEBUG
        if ProcessInfo.processInfo.environment["DEMO_GOOD_DAY"] != nil { return best(of: made.lateDays(.now), .now) }
        #endif
        return made
    }()

    #if DEBUG
    /// The same business just before 18:41, which the status bar shows, with other made-up days: for the App Store's pictures,
    /// whenever they're made.
    func lateDays(_ now: Date) -> [DemoCatalog] {
        let minute = Int(now.timeIntervalSince1970 / 60) % 1440
        // Between UTC-12 and UTC+12.
        let offset = (18 * 60 + 38 - minute + 1440 + 720) % 1440 - 720
        return (0..<21).map { variant in
            var other = self
            other.timeZone = TimeZone(secondsFromGMT: offset * 60) ?? .gmt
            other.variant = UInt64(variant)
            return other
        }
    }

    static func best(of days: [DemoCatalog], _ now: Date) -> DemoCatalog {
        var progress = [Double](repeating: 0, count: days.count)
        progress.withUnsafeMutableBufferPointer { buffer in
            // Each writes only its own place.
            nonisolated(unsafe) let places = buffer
            DispatchQueue.concurrentPerform(iterations: days.count) { places[$0] = days[$0].progress(now) }
        }
        return zip(days, progress).max { $0.1 < $1.1 }?.0 ?? made
    }

    /// How close today comes to a good day that nobody doubts: each of the headline's figures a little better than yesterday
    /// by now. The highest is the closest, and figures behind yesterday's count four times.
    func progress(_ now: Date) -> Double {
        let world = DemoWorld(self, now: now)
        let until = DemoWorld.milliseconds(now), from = DemoWorld.milliseconds(Calendar.gregorian(timeZone).startOfDay(for: now))
        let goal: UInt8 = goals.firstIndex(of: kpiGoal ?? "").map { 1 << UInt8($0) } ?? 0
        func figures(_ days: Int64) -> [Double] {
            let time = (from - days * DemoWorld.dayLength)..<(until - days * DemoWorld.dayLength)
            let sales = world.sales.filter { time.contains($0.time) }
            let visits = world.visits.filter { time.contains($0.start) }
            let visitors = Double(Set(visits.map(\.visitor)).count)
            let reached = Double(Set(visits.filter { $0.goals & goal != 0 }.map(\.visitor)).count)
            return [sales.reduce(0) { $0 + $1.revenue }, visitors, Double(sales.filter { $0.kind == .new }.count) / max(1, visitors), reached / max(1, visitors)]
        }
        let good = [0.24, 0.08, 0.09, 0.05]
        return zip(zip(figures(0), figures(1)), good).reduce(0) { sum, each in
            let ((today, yesterday), wanted) = each
            let change = yesterday > 0 ? today / yesterday - 1 : 1
            return sum - abs(change - wanted) * (change < 0 ? 4 : 1)
        }
    }
    #endif

    private static let made = DemoCatalog(
        id: "demo-lumen", name: "Lumen", domain: "lumen.example", timeZone: TimeZone(identifier: "America/New_York") ?? .gmt, currency: "USD",
        kpiGoal: "signup", visits: 170...690, signupRate: 0.05, purchaseRate: 0.2, provider: "stripe",
        sources: [
            .init(channel: "Direct", weight: 21, intent: 0.9),
            .init(name: "Google", domain: "google.com", channel: "Organic Search", weight: 22, intent: 1.1),
            .init(name: "Google", domain: "google.com", channel: "Paid Search", utmSource: "google", utmMedium: "cpc", campaign: "brand-search", weight: 6, intent: 1.5),
            .init(name: "X", domain: "x.com", channel: "Organic Social", weight: 11, intent: 0.5),
            .init(name: "Reddit", domain: "reddit.com", channel: "Organic Social", weight: 6, intent: 0.6),
            .init(name: "Hacker News", domain: "news.ycombinator.com", channel: "Organic Social", weight: 5, intent: 0.35),
            .init(name: "ChatGPT", domain: "chatgpt.com", channel: "AI", weight: 7, intent: 2.4),
            .init(name: "Perplexity", domain: "perplexity.ai", channel: "AI", weight: 3, intent: 2.1),
            .init(name: "Claude", domain: "claude.ai", channel: "AI", weight: 2, intent: 2.3),
            .init(name: "Newsletter", channel: "Email", utmSource: "newsletter", utmMedium: "email", campaign: "december-digest", weight: 5, intent: 2.0),
            .init(name: "Product Hunt", domain: "producthunt.com", channel: "Referral", ref: "producthunt", weight: 3, intent: 0.7),
            .init(name: "GitHub", domain: "github.com", channel: "Referral", weight: 4, intent: 1.2),
            .init(name: "Bing", domain: "bing.com", channel: "Organic Search", weight: 3, intent: 1.0),
            .init(name: "LinkedIn", domain: "linkedin.com", channel: "Paid Social", utmSource: "linkedin", utmMedium: "paid", campaign: "founders-q4", weight: 2, intent: 0.8),
        ],
        places: [
            .init(country: "US", region: "California", city: "San Francisco", latitude: 37.77, longitude: -122.42, weight: 12),
            .init(country: "US", region: "New York", city: "New York", latitude: 40.71, longitude: -74.01, weight: 12),
            .init(country: "US", region: "Texas", city: "Austin", latitude: 30.27, longitude: -97.74, weight: 7),
            .init(country: "GB", region: "England", city: "London", latitude: 51.51, longitude: -0.13, weight: 9),
            .init(country: "DE", region: "Berlin", city: "Berlin", latitude: 52.52, longitude: 13.40, weight: 7),
            .init(country: "CA", region: "Ontario", city: "Toronto", latitude: 43.65, longitude: -79.38, weight: 6),
            .init(country: "IN", region: "Karnataka", city: "Bengaluru", latitude: 12.97, longitude: 77.59, weight: 7),
            .init(country: "FR", region: "Île-de-France", city: "Paris", latitude: 48.86, longitude: 2.35, weight: 5),
            .init(country: "BR", region: "São Paulo", city: "São Paulo", latitude: -23.55, longitude: -46.63, weight: 4),
            .init(country: "AU", region: "New South Wales", city: "Sydney", latitude: -33.87, longitude: 151.21, weight: 4),
            .init(country: "NL", region: "North Holland", city: "Amsterdam", latitude: 52.37, longitude: 4.90, weight: 4),
            .init(country: "JP", region: "Tokyo", city: "Tokyo", latitude: 35.68, longitude: 139.69, weight: 3),
            .init(country: "ES", region: "Catalonia", city: "Barcelona", latitude: 41.39, longitude: 2.17, weight: 3),
            .init(country: "SG", region: "", city: "Singapore", latitude: 1.35, longitude: 103.82, weight: 2),
            .init(country: "SE", region: "Stockholm", city: "Stockholm", latitude: 59.33, longitude: 18.07, weight: 2),
            .init(country: "US", region: "Illinois", city: "Chicago", latitude: 41.88, longitude: -87.63, weight: 2),
            .init(country: "US", region: "Washington", city: "Seattle", latitude: 47.61, longitude: -122.33, weight: 2),
            .init(country: "PL", region: "Mazovia", city: "Warsaw", latitude: 52.23, longitude: 21.01, weight: 1.5),
            .init(country: "PT", region: "Lisbon", city: "Lisbon", latitude: 38.72, longitude: -9.14, weight: 1.5),
            .init(country: "IE", region: "Leinster", city: "Dublin", latitude: 53.35, longitude: -6.26, weight: 1.5),
            .init(country: "MX", region: "Mexico City", city: "Mexico City", latitude: 19.43, longitude: -99.13, weight: 1.5),
            .init(country: "ZA", region: "Western Cape", city: "Cape Town", latitude: -33.92, longitude: 18.42, weight: 1),
            .init(country: "KE", region: "Nairobi", city: "Nairobi", latitude: -1.29, longitude: 36.82, weight: 1),
            .init(country: "NZ", region: "Auckland", city: "Auckland", latitude: -36.85, longitude: 174.76, weight: 1),
        ],
        machines: machines,
        pages: [
            .init(path: "/", entry: 40, next: 12), .init(path: "/pricing", entry: 9, next: 0), .init(path: "/features", entry: 7, next: 20),
            .init(path: "/blog/stripe-analytics", entry: 12, next: 5), .init(path: "/blog/why-we-self-host", entry: 11, next: 6),
            .init(path: "/docs/getting-started", entry: 8, next: 15), .init(path: "/changelog", entry: 4, next: 11),
            .init(path: "/compare/spreadsheets", entry: 6, next: 6), .init(path: "/signup", entry: 1, next: 0), .init(path: "/about", entry: 2, next: 7),
        ],
        pricingPage: 1, goals: ["signup", "subscribe", "watch_demo", "newsletter"], links: ["https://github.com/lumen-example/lumen", "https://status.lumen.example"],
        plans: [
            .init(name: "Solo", price: 1900, interval: .month, weight: 50), .init(name: "Team", price: 4900, interval: .month, weight: 28),
            .init(name: "Business", price: 14900, interval: .month, weight: 7), .init(name: "Solo yearly", price: 19000, interval: .year, weight: 11),
            .init(name: "Team yearly", price: 49000, interval: .year, weight: 4),
        ],
        funnels: [
            .init(id: "demo-funnel-paid", name: "Homepage to paid", steps: [
                .init(type: "page", value: "/", label: "Homepage"), .init(type: "page", value: "/pricing", label: "Pricing"),
                .init(type: "goal", value: "signup", label: "Signed up"), .init(type: "payment", label: "Paid"),
            ]),
            .init(id: "demo-funnel-blog", name: "Blog to signup", steps: [
                .init(type: "page", value: "/blog", match: "starts_with", label: "Read the blog"), .init(type: "page", value: "/pricing", label: "Pricing"),
                .init(type: "goal", value: "signup", label: "Signed up"),
            ]),
        ],
        spikes: [(daysAgo: 19, size: 2.1, source: 10), (daysAgo: 18, size: 0.9, source: 10), (daysAgo: 52, size: 2.6, source: 5), (daysAgo: 160, size: 1.8, source: 4)]
    )

    static let fable = DemoCatalog(
        id: "demo-fable", name: "Fable & Clay", domain: "fableandclay.example", timeZone: TimeZone(identifier: "Europe/Paris") ?? .gmt, currency: "EUR",
        kpiGoal: "add_to_cart", visits: 110...260, signupRate: 0.09, purchaseRate: 0.3, provider: "shopify",
        sources: [
            .init(channel: "Direct", weight: 18, intent: 1.0),
            .init(name: "Instagram", domain: "instagram.com", channel: "Organic Social", weight: 24, intent: 0.8),
            .init(name: "Instagram", domain: "instagram.com", channel: "Paid Social", utmSource: "instagram", utmMedium: "paid_social", campaign: "winter-glazes", weight: 10, intent: 1.1),
            .init(name: "Pinterest", domain: "pinterest.com", channel: "Organic Social", weight: 15, intent: 1.2),
            .init(name: "Google", domain: "google.com", channel: "Organic Search", weight: 20, intent: 1.3),
            .init(name: "Newsletter", channel: "Email", utmSource: "newsletter", utmMedium: "email", campaign: "new-collection", weight: 7, intent: 2.2),
            .init(name: "ChatGPT", domain: "chatgpt.com", channel: "AI", weight: 3, intent: 1.8),
        ],
        places: [
            .init(country: "FR", region: "Île-de-France", city: "Paris", latitude: 48.86, longitude: 2.35, weight: 26),
            .init(country: "FR", region: "Auvergne-Rhône-Alpes", city: "Lyon", latitude: 45.76, longitude: 4.84, weight: 12),
            .init(country: "BE", region: "Brussels", city: "Brussels", latitude: 50.85, longitude: 4.35, weight: 10),
            .init(country: "DE", region: "Hamburg", city: "Hamburg", latitude: 53.55, longitude: 9.99, weight: 11),
            .init(country: "IT", region: "Lombardy", city: "Milan", latitude: 45.46, longitude: 9.19, weight: 9),
            .init(country: "GB", region: "England", city: "Bristol", latitude: 51.45, longitude: -2.59, weight: 8),
            .init(country: "DK", region: "Capital Region", city: "Copenhagen", latitude: 55.68, longitude: 12.57, weight: 6),
        ],
        machines: machines,
        pages: [
            .init(path: "/", entry: 30, next: 10), .init(path: "/cart", entry: 1, next: 0), .init(path: "/collections/tableware", entry: 18, next: 22),
            .init(path: "/products/ember-mug", entry: 16, next: 20), .init(path: "/products/tide-bowl", entry: 13, next: 18),
            .init(path: "/products/moss-vase", entry: 9, next: 12), .init(path: "/journal/glazing-at-home", entry: 10, next: 6), .init(path: "/about", entry: 3, next: 6),
        ],
        pricingPage: 1, goals: ["add_to_cart", "checkout", "newsletter"], links: ["https://www.instagram.com/"],
        plans: [
            .init(name: "Ember mug", price: 3200, interval: nil, weight: 40), .init(name: "Tide bowl", price: 4800, interval: nil, weight: 28),
            .init(name: "Moss vase", price: 8900, interval: nil, weight: 16), .init(name: "Table for four", price: 24500, interval: nil, weight: 6),
        ],
        funnels: [
            .init(id: "demo-funnel-shop", name: "Collection to order", steps: [
                .init(type: "page", value: "/collections/tableware", label: "Collection"), .init(type: "goal", value: "add_to_cart", label: "Added to cart"),
                .init(type: "payment", label: "Ordered"),
            ])
        ],
        spikes: [(daysAgo: 25, size: 1.4, source: 5)]
    )

    static let firstNames = [
        "Amara", "Noah", "Priya", "Mateo", "Ines", "Kenji", "Sofia", "Liam", "Aisha", "Jonas", "Chloe", "Diego", "Hana", "Oscar", "Leila", "Tom",
        "Nadia", "Felix", "Maya", "Ravi", "Elena", "Samuel", "Yuki", "Clara", "Omar", "Freya", "Lucas", "Zoe", "Ivan", "Grace", "Theo", "Mina",
    ]
    static let lastNames = [
        "Okafor", "Larsen", "Shah", "Reyes", "Moreau", "Tanaka", "Rossi", "Murphy", "Khan", "Weber", "Martin", "Silva", "Sato", "Lind", "Haddad",
        "Baker", "Novak", "Braun", "Cohen", "Iyer", "Popescu", "Wright", "Mori", "Dubois", "Farah", "Nilsen", "Costa", "Adams", "Petrov", "Hughes",
        "Laurent", "Park",
    ]
}
