import Foundation

// Recordings of visits, and heatmaps. They show people, so nothing of them is kept on the device: every request here says
// so (`Endpoint.isKept`), and the files only live as long as the screen that shows them.

public enum VisitDevice: String, Sendable, Hashable, CaseIterable, Identifiable {
    case mobile, tablet, desktop
    public var id: String { rawValue }
}

/// Which recordings to list.
public enum RecordingShow: String, Sendable, Hashable, CaseIterable, Identifiable {
    case all, paid, left, checkout, goal, trouble
    public var id: String { rawValue }
    /// Who paid is only for people who can see revenue.
    public var needsRevenue: Bool { self == .paid || self == .left }
}

public struct Recording: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let started: Date
    public let ended: Date
    public let entryPage: String?
    public let parts: Int
    public let pages: Int
    public let clicks: Int
    public let errors: Int
    public let rageClicks: Int
    public let deadClicks: Int
    public let goals: Int
    public let reachedCheckout: Bool
    /// Nil for people who can't see revenue.
    public let paid: Bool?
    public let revenue: Double?
    public let visitorID: String?
    public let source: String?
    public let channel: String?
    public let country: String?
    public let city: String?
    public let device: String?
    public let browser: String?
    public let os: String?

    public var duration: TimeInterval { max(1, ended.timeIntervalSince(started)) }
    /// The visitor's made-up name, the same as in the other reports. The server doesn't send the real one here.
    public var displayName: String { VisitorName.of(id: visitorID ?? id, name: nil, email: nil) }

    enum CodingKeys: String, CodingKey {
        case id, parts, pages, clicks, errors, goals, checkout, paid, revenue, source, channel, country, city, device, browser, os
        case started = "started_at"
        case ended = "ended_at"
        case entryPage = "entry_page"
        case rageClicks = "rage_clicks"
        case deadClicks = "dead_clicks"
        case visitorID = "visitor_id"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        guard let start = c.date(.started) else { throw DecodingError.dataCorruptedError(forKey: .started, in: c, debugDescription: "No time") }
        started = start
        ended = max(start, c.date(.ended) ?? start)
        entryPage = c.text(.entryPage)
        parts = c.count(.parts) ?? 0
        pages = c.count(.pages) ?? 0
        clicks = c.count(.clicks) ?? 0
        errors = c.count(.errors) ?? 0
        rageClicks = c.count(.rageClicks) ?? 0
        deadClicks = c.count(.deadClicks) ?? 0
        goals = c.count(.goals) ?? 0
        reachedCheckout = c.flag(.checkout)
        paid = c.number(.paid).map { $0 != 0 }
        revenue = c.number(.revenue)
        visitorID = c.text(.visitorID)
        source = c.text(.source)
        channel = c.text(.channel)
        country = c.text(.country)
        city = c.text(.city)
        device = c.text(.device)
        browser = c.text(.browser)
        os = c.text(.os)
    }
}

/// The pages that have a heatmap.
public struct HeatmapPages: Decodable, Sendable, Hashable {
    public struct Page: Decodable, Sendable, Hashable, Identifiable {
        /// What people read. An email address in it is `[email]`, so two pages can have the same.
        public let path: String
        /// What newer servers want to be asked with. Nil with OpenRev 0.6.0 and in the demo: then it's the path.
        let key: String?
        public let views: Int
        /// Too few page views to rely on.
        public let isFew: Bool
        public var id: String { key ?? path }

        enum CodingKeys: String, CodingKey {
            case path
            case key = "id"
            case views = "page_views"
            case isFew = "few"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            path = try c.decode(String.self, forKey: .path)
            key = c.text(.key).flatMap { $0.isEmpty ? nil : $0 }
            views = c.count(.views) ?? 0
            isFew = c.flag(.isFew)
        }
    }

    public let isOn: Bool
    public let pages: [Page]

    enum CodingKeys: String, CodingKey { case on, pages }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        isOn = c.number(.on).map { $0 != 0 } ?? true
        pages = c.list(.pages)
    }
}

struct WatchedRecording: Decodable, Sendable { let recording: Recording }

struct WatchedHeatmap: Decodable, Sendable {
    struct Picture: Decodable, Sendable { let id: String }
    let device: String?
    let devices: [String: Int]?
    let picture: Picture?
}

/// Something the player shows: a recorded visit, or a page's heatmap. The player is a page that has no key and asks no
/// server for anything. The app hands it what it needs, and this has all of it.
public struct Watched: Sendable {
    public enum Kind: String, Sendable { case recording, heatmap }

    public let kind: Kind
    public let currency: String?
    /// The answer's `data`, as the server sent it.
    private let data: Data
    /// The files the player may ask for, by name.
    private let files: [String: String]
    /// Nil for a heatmap.
    public let recording: Recording?
    /// What a heatmap is of: the one that was asked for, or what the server chose.
    public let device: VisitDevice?
    /// Page views of the heatmap's page on each device.
    public let views: [VisitDevice: Int]
    private let client: Client
    private let websiteID: String?

    fileprivate init(
        kind: Kind, answer: Data, currency: String?, files: [String: String], recording: Recording? = nil, device: VisitDevice? = nil, views: [VisitDevice: Int] = [:],
        client: Client, websiteID: String?
    ) throws {
        guard let whole = try? JSONSerialization.jsonObject(with: answer) as? [String: Any], let data = whole["data"] as? [String: Any],
            let text = try? JSONSerialization.data(withJSONObject: data)
        else { throw LoadProblem.unreadable }
        (self.kind, self.data, self.currency, self.files, self.recording) = (kind, text, currency, files, recording)
        (self.device, self.views, self.client, self.websiteID) = (device, views, client, websiteID)
    }

    /// JSON for the player's `open`.
    public func opening(isDark: Bool, currency: String) throws -> String {
        var input: [String: Any] = ["kind": kind.rawValue, "address": client.address.url.absoluteString]
        input["data"] = try JSONSerialization.jsonObject(with: data)
        input["currency"] = self.currency ?? currency
        input["theme"] = isDark ? "dark" : "light"
        return String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
    }

    /// A file the player asked for, or nil when it isn't one of this recording or page, or couldn't be loaded.
    public func file(_ name: String) async -> Data? {
        guard let path = files[name] else { return nil }
        return try? await client.file(path, websiteID: websiteID)
    }
}

extension Client {
    public func watch(recording id: String, websiteID: String?) async throws -> Watched {
        let (data, _) = try await answer(to: .recording(id, websiteID: websiteID))
        guard let report = try? Self.decode(Report<WatchedRecording>.self, data) else { throw LoadProblem.unreadable }
        let recording = report.data.recording
        let path = "recordings/\(Endpoint<WatchedRecording>.segment(id))/parts/"
        var files: [String: String] = [:]
        for part in 0..<max(0, min(recording.parts, 100_000)) { files[String(part + 1)] = path + String(part + 1) }
        return try Watched(kind: .recording, answer: data, currency: report.currency, files: files, recording: recording, client: self, websiteID: websiteID)
    }

    /// Without a device, the server takes phones, or where there are more page views.
    public func watch(heatmap page: HeatmapPages.Page, device: VisitDevice?, _ scope: Scope) async throws -> Watched {
        let (data, _) = try await answer(to: .heatmap(page, device: device, scope))
        guard let report = try? Self.decode(Report<WatchedHeatmap>.self, data) else { throw LoadProblem.unreadable }
        let map = report.data
        let views = Dictionary(uniqueKeysWithValues: VisitDevice.allCases.map { ($0, map.devices?[$0.rawValue] ?? 0) })
        return try Watched(
            kind: .heatmap, answer: data, currency: report.currency, files: map.picture.map { ["picture": "heatmaps/pictures/\(Endpoint<WatchedHeatmap>.segment($0.id))"] } ?? [:],
            device: map.device.flatMap(VisitDevice.init), views: views, client: self, websiteID: scope.websiteID)
    }
}
