import Foundation
import Observation

/// One request of a screen: shows what was saved at once, then what the server says now.
@MainActor @Observable public final class Reading<Value: Decodable & Sendable> {
    public private(set) var loaded: Loaded<Value>?
    public private(set) var problem: LoadProblem?
    public private(set) var isLoading = false
    /// The server is taking its time.
    public private(set) var isSlow = false
    /// What's shown belongs to the period or filters chosen before.
    public private(set) var isOutdated = false
    /// What's shown was saved earlier, and the server hasn't confirmed it.
    public private(set) var isSaved = false

    private var endpoint: Endpoint<Value>?
    private var owner: String?
    private var turn = 0

    /// The time, which tests can change.
    @ObservationIgnored var clock: () -> Date = { .now }

    public init() {}

    // Written out because the compiler of Xcode 26 crashes on the implicit one of a generic class when it optimizes.
    nonisolated deinit {}

    public var value: Value? { loaded?.value }
    public var isFirstLoad: Bool { loaded == nil && problem == nil }

    public func read(_ endpoint: Endpoint<Value>, from client: Client, in timeZone: TimeZone) async {
        turn += 1
        let turn = turn
        func isCurrent() -> Bool { self.turn == turn && !Task.isCancelled }

        // Never show one key's figures to another.
        if owner != client.cacheID {
            owner = client.cacheID
            self.endpoint = nil
            loaded = nil
        }
        // A screen left open overnight: yesterday's total must not wait for the server under "today".
        if let loaded, let shown = self.endpoint, !shown.isCurrent(loaded.date, at: clock(), in: timeZone) { self.loaded = nil }
        if self.endpoint != endpoint {
            self.endpoint = endpoint
            isOutdated = loaded != nil
            problem = nil
            let saved = await client.saved(endpoint)
            guard isCurrent() else { return }
            if let saved, endpoint.isCurrent(saved.date, at: clock(), in: timeZone) {
                loaded = saved
                isOutdated = false
                isSaved = true
            }
        }
        isLoading = true
        let hint = Task {
            try await Task.sleep(for: .seconds(5))
            if self.turn == turn { isSlow = true }
        }
        defer {
            hint.cancel()
            if self.turn == turn {
                isLoading = false
                isSlow = false
            }
        }
        do {
            let answer = try await client.load(endpoint)
            guard isCurrent() else { return }
            loaded = answer
            isOutdated = false
            isSaved = false
            problem = nil
        } catch let found as LoadProblem {
            guard isCurrent() else { return }
            problem = found
            // Figures of another period or day, or that this person may no longer see, must not stay under the new title.
            if isOutdated || !found.isTemporary || loaded.map({ !endpoint.isCurrent($0.date, at: clock(), in: timeZone) }) == true { loaded = nil }
            isOutdated = false
        } catch {}
    }
}

/// A long list, read page by page.
@MainActor @Observable public final class PagedList<Item: Decodable & Sendable & Identifiable> where Item.ID: Sendable {
    public private(set) var items: [Item] = []
    public private(set) var problem: LoadProblem?
    public private(set) var isLoading = false
    public private(set) var hasMore = false
    public private(set) var hasLoaded = false
    /// What's shown belongs to the period, filters or search chosen before.
    public private(set) var isOutdated = false
    /// The amounts' currency.
    public private(set) var currency: String?
    /// What the list covers.
    public private(set) var range: RangeInfo?
    /// See `Report`.
    public private(set) var isOn: Bool?
    private var turn = 0
    private var owner: String?
    private var first: Endpoint<Rows<Item>>?
    /// When the server gave the first page, or gave it when it was saved.
    private var date: Date?
    /// The server's own answer to the first page, not a saved one.
    private var isConfirmed = false
    private var refresh = 0
    public static var pageSize: Int { 50 }
    /// See `Reading`.
    @ObservationIgnored var clock: () -> Date = { .now }

    public init() {}

    /// See `Reading`.
    nonisolated deinit {}

    /// Reads the first page. Coming back to a list within ten minutes leaves it as it was, however far someone had read;
    /// another `refresh` reads it anew.
    public func start(_ client: Client, in timeZone: TimeZone, refresh: Int = 0, _ page: (Int) -> Endpoint<Rows<Item>>) async {
        let endpoint = page(0)
        let isSame = owner == client.cacheID && first == endpoint
        // Yesterday's people aren't today's.
        let isCurrent = date.map { endpoint.isCurrent($0, at: clock(), in: timeZone) } ?? true
        if isSame, isCurrent, isConfirmed, problem == nil, self.refresh == refresh, let date, clock().timeIntervalSince(date) < 600 { return }
        self.refresh = refresh
        turn += 1
        let turn = turn
        problem = nil
        isConfirmed = false
        if owner != client.cacheID || (isSame && !isCurrent) {
            owner = client.cacheID
            items = []
            hasLoaded = false
            hasMore = false
            first = nil
        }
        if first != endpoint {
            first = endpoint
            isOutdated = !items.isEmpty
            hasMore = false
        }
        if items.isEmpty || isOutdated, let saved = await client.saved(endpoint), self.turn == turn, !Task.isCancelled,
            endpoint.isCurrent(saved.date, at: clock(), in: timeZone) {
            items = saved.value.items
            currency = saved.report.currency
            range = saved.report.range
            date = saved.date
            hasLoaded = true
            isOutdated = false
        }
        await load(client, endpoint, turn, replacing: true)
    }

    public func more(_ client: Client, _ page: (Int) -> Endpoint<Rows<Item>>) async {
        guard hasMore, !isLoading else { return }
        await load(client, page(items.count), turn, replacing: false)
    }

    private func load(_ client: Client, _ endpoint: Endpoint<Rows<Item>>, _ turn: Int, replacing: Bool) async {
        isLoading = true
        defer { if self.turn == turn { isLoading = false } }
        do {
            let answer = try await client.load(endpoint)
            let page = answer.value.items
            guard self.turn == turn, !Task.isCancelled else { return }
            if replacing {
                items = page
                currency = answer.report.currency
                range = answer.report.range
                isOn = answer.report.isOn
                date = answer.date
                isConfirmed = true
            } else {
                // New rows on the server push others onto the next page.
                let known = Set(items.map(\.id))
                items += page.filter { !known.contains($0.id) }
            }
            hasMore = answer.report.hasMore ?? (page.count == Self.pageSize)
            hasLoaded = true
            isOutdated = false
            problem = nil
        } catch let found as LoadProblem {
            guard self.turn == turn, !Task.isCancelled else { return }
            problem = found
            if isOutdated || !found.isTemporary {
                items = []
                hasMore = false
            }
            isOutdated = false
        } catch {}
    }
}
