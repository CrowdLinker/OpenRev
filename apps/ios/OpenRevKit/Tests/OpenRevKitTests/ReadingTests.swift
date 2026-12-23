import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// Answers at once, or only when it's told to.
private actor Desk: Transport {
    private var body: String?
    private var waiting: [CheckedContinuation<String?, Never>] = []
    private var isHolding = false
    private(set) var count = 0
    init(_ body: String?) { self.body = body }

    func answer(_ body: String?) { self.body = body }
    func hold() { isHolding = true }
    func release() {
        isHolding = false
        for one in waiting { one.resume(returning: body) }
        waiting = []
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        count += 1
        let body = isHolding ? await withCheckedContinuation { waiting.append($0) } : body
        guard let body else { throw URLError(.notConnectedToInternet) }
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

/// What screens show while they read.
@MainActor @Suite struct ReadingTests {
    private let zone = TimeZone.gmt
    private let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    private func client(_ desk: Desk, _ id: String = "one") -> Client {
        Client(address: ServerAddress(scheme: "https", host: "example.com", port: nil, path: "")!, token: "x", cacheID: id, transport: desk, cache: ResponseCache(folder: folder))
    }
    private func people(_ ids: Range<Int>) -> String {
        #"{"data":[\#(ids.map { #"{"id":"v\#($0)"}"# }.joined(separator: ","))],"currency":"CHF"}"#
    }

    /// Today, left open overnight: yesterday's total goes away before the server answers, not after.
    @Test(arguments: [Period.today, .monthToDate]) func anotherDayEmptiesTheScreen(period: Period) async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let desk = Desk(#"{"data":{"visitors":5}}"#), reading = Reading<Metrics>(), client = client(desk)
        let endpoint = Endpoint<Metrics>.overview(Scope(websiteID: "a", period: period))
        await reading.read(endpoint, from: client, in: zone)
        #expect(reading.value?.visitors == 5)

        await desk.hold()
        // A minute later the figure stays while the next one is on its way.
        var next = Task { await reading.read(endpoint, from: client, in: zone) }
        while await desk.count < 2 { await Task.yield() }
        #expect(reading.value?.visitors == 5)
        await desk.release()
        await next.value

        await desk.hold()
        reading.clock = { .now.addingTimeInterval(32 * 86_400) }
        next = Task { await reading.read(endpoint, from: client, in: zone) }
        while await desk.count < 3 { await Task.yield() }
        #expect(reading.value == nil)
        await desk.release()
        await next.value
        #expect(reading.value?.visitors == 5)
    }

    @Test func comingBackKeepsAList() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let desk = Desk(people(0..<50)), list = PagedList<Visitor>(), client = client(desk)
        func page(_ offset: Int) -> Endpoint<Rows<Visitor>> { .visitors(Scope(websiteID: "a", period: .last30Days), offset: offset) }
        await list.start(client, in: zone, page)
        await desk.answer(people(50..<80))
        await list.more(client, page)
        #expect(list.items.count == 80 && !list.hasMore && list.currency == "CHF")

        await list.start(client, in: zone, page)
        #expect(list.items.count == 80, "Back from a visitor's page")
        #expect(await desk.count == 2)

        await list.start(client, in: zone, refresh: 1, page)
        #expect(list.items.count == 30, "Someone asked for new ones")
        list.clock = { .now.addingTimeInterval(3600) }
        await list.start(client, in: zone, refresh: 1, page)
        #expect(await desk.count == 4, "An hour later it's read again")
    }

    @Test func yesterdaysPeopleArentTodays() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let desk = Desk(people(0..<3)), client = client(desk)
        func page(_ offset: Int) -> Endpoint<Rows<Visitor>> { .visitors(Scope(websiteID: "a", period: .today), offset: offset) }
        let list = PagedList<Visitor>()
        await list.start(client, in: zone, page)
        await desk.answer(nil)

        let sameDay = PagedList<Visitor>()
        await sameDay.start(client, in: zone, page)
        #expect(sameDay.items.count == 3 && sameDay.problem == .offline, "Saved today")
        for old in [list, PagedList<Visitor>()] {
            old.clock = { .now.addingTimeInterval(86_400) }
            await old.start(client, in: zone, page)
            #expect(old.items.isEmpty && old.problem == .offline)
        }
    }
}
