import Foundation

/// Where a visit came from, and on what.
public struct Origin: Decodable, Sendable, Hashable {
    public let source: String?
    public let sourceDomain: String?
    public let channel: String?
    public let campaign: String?
    public let country: String?
    public let region: String?
    public let city: String?
    public let device: String?
    public let browser: String?
    public let os: String?

    enum CodingKeys: String, CodingKey {
        case source, channel, country, region, city, device, browser, os
        case sourceDomain = "referrer_domain"
        case campaign = "utm_campaign"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        source = c.text(.source)
        sourceDomain = c.text(.sourceDomain)
        channel = c.text(.channel)
        campaign = c.text(.campaign)
        country = c.text(.country)
        region = c.text(.region)
        city = c.text(.city)
        device = c.text(.device)
        browser = c.text(.browser)
        os = c.text(.os)
    }

    public var isAd: Bool { Channels.isAd(channel) }
}

public enum Channels {
    /// The channels whose visits were paid for. The same as in the dashboard.
    public static func isAd(_ channel: String?) -> Bool { ["Paid Search", "Paid Social", "Paid Other", "Display"].contains(channel ?? "") }
}

public struct Visitor: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String?
    public let email: String?
    public let image: String?
    public let userID: String?
    public let firstSeen: Date?
    public let lastSeen: Date?
    public let sessions: Int
    public let revenue: Double?
    public let payments: Int?
    /// The first visit.
    public let origin: Origin
    public let entryPage: String?
    /// Custom properties from `identify` (on a visitor's own page only).
    public let properties: [String: String]

    enum CodingKeys: String, CodingKey {
        case id, name, email, image, sessions, revenue, payments, props
        case userID = "user_id"
        case firstSeen = "first_seen"
        case lastSeen = "last_seen"
        case entryPage = "entry_page"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.text(.name)
        email = c.text(.email)
        image = c.text(.image)
        userID = c.text(.userID)
        firstSeen = c.date(.firstSeen)
        lastSeen = c.date(.lastSeen)
        sessions = c.count(.sessions) ?? 0
        revenue = c.number(.revenue)
        payments = c.count(.payments)
        origin = try Origin(from: decoder)
        entryPage = c.text(.entryPage)
        properties = (try? c.decodeIfPresent(Properties.self, forKey: .props))??.values ?? [:]
    }

    public var displayName: String { VisitorName.of(id: id, name: name, email: email) }
}

/// Anonymous visitors get a friendly name, the same one as in the web dashboard.
public enum VisitorName {
    private static let adjectives = [
        "Swift", "Calm", "Brave", "Clever", "Happy", "Lucky", "Bright", "Gentle", "Bold", "Witty", "Sunny", "Quiet", "Eager", "Jolly",
        "Mellow", "Noble",
    ]
    private static let animals = [
        "Otter", "Falcon", "Panda", "Fox", "Koala", "Lynx", "Heron", "Badger", "Dolphin", "Owl", "Tiger", "Whale", "Rabbit", "Bison",
        "Gecko", "Moose",
    ]

    public static func of(id: String, name: String?, email: String?) -> String {
        if let name, !name.isEmpty { return name }
        if let email, !email.isEmpty { return email }
        // JavaScript's `h * 33 + charCode` runs in doubles before `>>> 0`, which stays exact for these sizes.
        var hash: UInt32 = 0
        for unit in id.utf16 { hash = hash &* 33 &+ UInt32(unit) }
        return "\(adjectives[Int(hash % 16)]) \(animals[Int((hash >> 4) % 16)])"
    }
}

public struct Session: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let startedAt: Date
    public let duration: TimeInterval
    public let pageviews: Int
    public let origin: Origin

    enum CodingKeys: String, CodingKey {
        case id, duration, pageviews
        case startedAt = "started_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        startedAt = c.date(.startedAt) ?? .distantPast
        duration = (c.number(.duration) ?? 0) / 1000
        pageviews = c.count(.pageviews) ?? 0
        origin = try Origin(from: decoder)
    }
}

public struct VisitorEvent: Decodable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Sendable { case pageview, goal, outbound, other }

    public let id: String
    public let sessionID: String?
    public let visitorID: String?
    public let date: Date
    public let kind: Kind
    /// The goal's name, or where an outbound link goes.
    public let name: String?
    public let path: String?
    public let properties: [String: String]
    public let origin: Origin

    enum CodingKeys: String, CodingKey {
        case id, ts, type, name, path, props
        case sessionID = "session_id"
        case visitorID = "visitor_id"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        sessionID = c.text(.sessionID)
        visitorID = c.text(.visitorID)
        date = c.date(.ts) ?? .distantPast
        kind = c.text(.type).flatMap(Kind.init) ?? .other
        name = c.text(.name)
        path = c.text(.path)
        properties = (try? c.decodeIfPresent(Properties.self, forKey: .props))??.values ?? [:]
        origin = try Origin(from: decoder)
    }
}

public struct Payment: Decodable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Sendable { case new, renewal, refund }

    public let id: String
    public let date: Date
    public let kind: Kind
    /// In the website's currency, negative for refunds.
    public let revenue: Double
    public let revenueCurrency: String?
    /// What was charged, in the currency it was charged in. Never negative.
    public let amount: Double
    public let currency: String?
    public let provider: String?
    public let transactionID: String?
    public let summary: String?
    public let visitorID: String?
    public let visitorName: String?
    public let visitorImage: String?
    public let name: String?
    public let email: String?
    /// The visit that gets the credit.
    public let origin: Origin

    enum CodingKeys: String, CodingKey {
        case id, ts, type, revenue, amount, currency, provider, name, email, description
        case revenueCurrency = "revenue_currency"
        case transactionID = "transaction_id"
        case visitorID = "visitor_id"
        case visitorName = "visitor_name"
        case visitorImage = "visitor_image"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        date = c.date(.ts) ?? .distantPast
        revenue = c.number(.revenue) ?? 0
        // A kind from a newer server: money that came in, or went back.
        kind = c.text(.type).flatMap(Kind.init) ?? (revenue < 0 ? .refund : .new)
        revenueCurrency = c.text(.revenueCurrency)
        amount = c.number(.amount) ?? abs(revenue)
        currency = c.text(.currency)
        provider = c.text(.provider)
        transactionID = c.text(.transactionID)
        summary = c.text(.description)
        visitorID = c.text(.visitorID)
        visitorName = c.text(.visitorName)
        visitorImage = c.text(.visitorImage)
        name = c.text(.name)
        email = c.text(.email)
        origin = try Origin(from: decoder)
    }

    /// Who paid, or nil when nothing says.
    public var customer: String? {
        if let name = visitorName ?? name ?? email { return name }
        return visitorID.map { VisitorName.of(id: $0, name: nil, email: nil) }
    }
}

public struct VisitorProfile: Decodable, Sendable {
    public let visitor: Visitor
    public let sessions: [Session]
    public let events: [VisitorEvent]
    public let payments: [Payment]
    /// Lifetime revenue. Nil for people who can't see revenue.
    public let revenue: Double?

    /// The day from which on their visits are there, if the server no longer has older ones.
    public let limitedFrom: String?

    enum CodingKeys: String, CodingKey { case visitor, sessions, events, payments, revenue, limitedFrom }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        visitor = try c.decode(Visitor.self, forKey: .visitor)
        sessions = c.list(.sessions)
        events = c.list(.events)
        payments = c.list(.payments)
        revenue = c.number(.revenue)
        limitedFrom = c.text(.limitedFrom)
    }

    /// Whole days between the first visit and the first payment. Nil for people who haven't paid.
    public var daysToPay: Int? {
        guard let paid = payments.filter({ $0.kind != .refund }).map(\.date).min(), let first = sessions.map(\.startedAt).min(), paid >= first else { return nil }
        return Int(paid.timeIntervalSince(first) / 86400)
    }
}

// MARK: - Right now

public struct Realtime: Decodable, Sendable {
    public let visitors: Int
    public let sessions: [LiveSession]
    public let events: [VisitorEvent]
    /// The last 24 hours. Nil for people who can't see revenue.
    public let payments: [Payment]?

    enum CodingKeys: String, CodingKey {
        case visitors, sessions
        case events = "recent_events"
        case payments = "recent_payments"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        visitors = c.count(.visitors) ?? 0
        sessions = c.list(.sessions)
        events = c.list(.events)
        payments = c.contains(.payments) ? c.list(.payments) : nil
    }
}

public struct LiveSession: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let visitorID: String
    public let name: String?
    public let email: String?
    public let image: String?
    public let page: String?
    public let startedAt: Date
    public let lastSeen: Date
    public let isNew: Bool
    public let latitude: Double?
    public let longitude: Double?
    /// 0 to 1: how likely this visitor is to buy, from what similar visitors did.
    public let buyerScore: Double
    public let origin: Origin

    public var displayName: String { VisitorName.of(id: visitorID, name: name, email: email) }

    enum CodingKeys: String, CodingKey {
        case id, name, email, image, page, latitude, longitude
        case visitorID = "visitor_id"
        case startedAt = "started_at"
        case lastSeen = "last_seen_at"
        case isNew = "is_new"
        case buyerScore = "buyer_score"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        visitorID = try c.decode(String.self, forKey: .visitorID)
        name = c.text(.name)
        email = c.text(.email)
        image = c.text(.image)
        page = c.text(.page)
        startedAt = c.date(.startedAt) ?? .distantPast
        lastSeen = c.date(.lastSeen) ?? .distantPast
        isNew = c.number(.isNew) == 1
        latitude = c.number(.latitude)
        longitude = c.number(.longitude)
        buyerScore = min(1, max(0, c.number(.buyerScore) ?? 0))
        origin = try Origin(from: decoder)
    }
}
