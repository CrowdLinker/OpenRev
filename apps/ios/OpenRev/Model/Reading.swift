import Foundation
import Observation
import OpenRevKit
import SwiftUI

/// One request of a screen: shows what was saved at once, then what the server says now.
@Observable final class Reading<Value: Decodable & Sendable> {
    private(set) var loaded: Loaded<Value>?
    private(set) var problem: LoadProblem?
    private(set) var isLoading = false
    /// The server is taking its time.
    private(set) var isSlow = false
    /// What's shown belongs to the period or filters chosen before.
    private(set) var isOutdated = false
    /// What's shown was saved earlier, and the server hasn't confirmed it.
    private(set) var isSaved = false

    private var endpoint: Endpoint<Value>?
    private var owner: String?
    private var turn = 0

    // Written out because the compiler of Xcode 26 crashes on the implicit one of a generic class when it optimizes.
    nonisolated deinit {}

    var value: Value? { loaded?.value }
    var isFirstLoad: Bool { loaded == nil && problem == nil }

    func read(_ endpoint: Endpoint<Value>, from client: Client, in timeZone: TimeZone) async {
        turn += 1
        let turn = turn
        func isCurrent() -> Bool { self.turn == turn && !Task.isCancelled }

        // Never show one key's figures to another.
        if owner != client.cacheID {
            owner = client.cacheID
            self.endpoint = nil
            loaded = nil
        }
        if self.endpoint != endpoint {
            self.endpoint = endpoint
            isOutdated = loaded != nil
            problem = nil
            let saved = await client.saved(endpoint)
            guard isCurrent() else { return }
            if let saved, endpoint.isCurrent(saved.date, in: timeZone) {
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
            if isOutdated || !found.isTemporary || loaded.map({ !endpoint.isCurrent($0.date, in: timeZone) }) == true { loaded = nil }
            isOutdated = false
        } catch {}
    }
}

private struct ReadingModifier<Value: Decodable & Sendable>: ViewModifier {
    let reading: Reading<Value>
    let endpoint: Endpoint<Value>?
    let interval: Duration?

    @Environment(\.site) private var site
    @Environment(\.scenePhase) private var scenePhase
    @Environment(WindowModel.self) private var window

    private struct Trigger: Hashable {
        let endpoint: Endpoint<Value>?
        let site: String
        let key: String
        let refreshes: Int
        let isActive: Bool
    }

    func body(content: Content) -> some View {
        content.task(id: Trigger(endpoint: endpoint, site: site.id, key: site.client.cacheID, refreshes: window.refreshes, isActive: scenePhase != .background)) {
            guard scenePhase != .background, let endpoint else { return }
            await reading.read(endpoint, from: site.client, in: site.timeZone)
            guard let interval else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: interval) } catch { return }
                await reading.read(endpoint, from: site.client, in: site.timeZone)
            }
        }
    }
}

extension View {
    /// Reads `endpoint` while this view is on screen: when it appears, changes or is refreshed, and every `interval`.
    func reading<Value>(_ reading: Reading<Value>, _ endpoint: Endpoint<Value>?, every interval: Duration? = nil) -> some View {
        modifier(ReadingModifier(reading: reading, endpoint: endpoint, interval: interval))
    }
}

/// A long list, read page by page.
@Observable final class PagedList<Item: Decodable & Sendable & Identifiable> where Item.ID: Sendable {
    private(set) var items: [Item] = []
    private(set) var problem: LoadProblem?
    private(set) var isLoading = false
    private(set) var hasMore = false
    private(set) var hasLoaded = false
    /// What's shown belongs to the period, filters or search chosen before.
    private(set) var isOutdated = false
    private var turn = 0
    private var owner: String?
    private var first: Endpoint<Rows<Item>>?
    static var pageSize: Int { 50 }

    /// See `Reading`.
    nonisolated deinit {}

    func start(_ client: Client, _ page: (Int) -> Endpoint<Rows<Item>>) async {
        turn += 1
        let turn = turn
        problem = nil
        if owner != client.cacheID {
            owner = client.cacheID
            items = []
            hasLoaded = false
            hasMore = false
            first = nil
        }
        if first != page(0) {
            first = page(0)
            isOutdated = !items.isEmpty
            hasMore = false
        }
        if let saved = await client.saved(page(0)), self.turn == turn, !Task.isCancelled {
            items = saved.value.items
            hasLoaded = true
            isOutdated = false
        }
        await load(client, page(0), turn, replacing: true)
    }

    func more(_ client: Client, _ page: (Int) -> Endpoint<Rows<Item>>) async {
        guard hasMore, !isLoading else { return }
        await load(client, page(items.count), turn, replacing: false)
    }

    private func load(_ client: Client, _ endpoint: Endpoint<Rows<Item>>, _ turn: Int, replacing: Bool) async {
        isLoading = true
        defer { if self.turn == turn { isLoading = false } }
        do {
            let page = try await client.load(endpoint).value.items
            guard self.turn == turn, !Task.isCancelled else { return }
            if replacing {
                items = page
            } else {
                // New rows on the server push others onto the next page.
                let known = Set(items.map(\.id))
                items += page.filter { !known.contains($0.id) }
            }
            hasMore = page.count == Self.pageSize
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
