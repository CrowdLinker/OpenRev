import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// Answers when the test says so.
private actor Desk: Transport {
    private(set) var paths: [String] = []
    private var open: [CheckedContinuation<(String?, Bool), Never>] = []

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        paths.append(request.url!.host()! + " " + request.url!.lastPathComponent)
        let (timing, works) = await withCheckedContinuation { open.append($0) }
        guard works else { throw URLError(.timedOut) }
        return (Data(#"{"data":{"visitors":5}}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: timing.map { ["Server-Timing": $0] })!)
    }
    func answer(_ timing: String? = nil, works: Bool = true) { open.removeFirst().resume(returning: (timing, works)) }
}

/// A clock that only moves when the test moves it.
private actor Clock {
    private(set) var rests: [Double] = []
    private var sleeping: [CheckedContinuation<Void, Never>] = []
    nonisolated let time = Time()

    /// Only the test writes it, and never while something else reads it.
    final class Time: @unchecked Sendable {
        private let lock = NSLock()
        private var value = 0.0
        var now: Double { lock.withLock { value } }
        func pass(_ seconds: Double) { lock.withLock { value += seconds } }
    }
    func sleep(_ seconds: Double) async {
        rests.append(seconds)
        await withCheckedContinuation { sleeping.append($0) }
    }
    func wake() {
        time.pass(rests.last ?? 0)
        sleeping.removeFirst().resume()
    }
}

@Suite struct TurnsTests {
    private let desk = Desk(), clock = Clock()
    private let turns: Turns
    init() {
        let clock = clock
        turns = Turns(now: { clock.time.now }, sleep: { await clock.sleep($0) })
    }

    private func load(_ host: String = "example.com") -> Task<Void, any Error> {
        let client = Client(address: ServerAddress(scheme: "https", host: host, port: nil, path: "")!, token: "x", transport: desk, turns: turns)
        return Task { _ = try await client.load(.overview(Scope(websiteID: "a", period: .today))) }
    }
    /// Waits for something that other tasks are about to do.
    private func until(_ condition: () async -> Bool) async throws {
        for _ in 0..<500 where await !condition() { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await condition())
    }
    private func asked(_ count: Int) async throws {
        try await until { await desk.paths.count >= count }
        try await Task.sleep(for: .milliseconds(30))
        #expect(await desk.paths.count == count)
    }

    @Test func twoAtATimeForEachServer() async throws {
        let reports = (0..<4).map { _ in load() }
        try await asked(2)
        let other = load("other.example")
        try await asked(3)
        await desk.answer()
        try await asked(4)
        // One that fails gives its turn back too.
        await desk.answer(works: false)
        try await asked(5)
        for _ in 0..<3 { await desk.answer() }
        let failed = await reports.map { $0 }.asyncCount { await (try? $0.value) == nil }
        #expect(failed == 1)
        try await other.value
        #expect(await clock.rests.isEmpty, "A server that says nothing about its database is never waited for")
    }

    @Test func restsWhenTheDatabaseWorkedALot() async throws {
        let first = load()
        try await asked(1)
        clock.time.pass(3)
        await desk.answer("cache;dur=1, db;dur=3000")
        try await first.value
        // 3 seconds of work, of which 2 are free: twice the other.
        let second = load()
        try await until { await clock.rests == [2] }
        #expect(await desk.paths.count == 1)
        await clock.wake()
        try await asked(2)
        await desk.answer("db;dur=0")
        try await second.value
        #expect(await clock.rests.count == 1)
    }

    @Test func someoneWhoLeavesNeverAsks() async throws {
        let running = [load(), load()]
        try await asked(2)
        let gone = load(), stays = load()
        try await Task.sleep(for: .milliseconds(30))
        gone.cancel()
        await #expect(throws: CancellationError.self) { try await gone.value }
        await desk.answer()
        try await asked(3)
        await desk.answer()
        await desk.answer()
        for report in running + [stays] { try await report.value }
        #expect(await desk.paths.count == 3)
    }

    @Test func readsTheHeader() {
        #expect(Turns.databaseTime(nil) == nil)
        #expect(Turns.databaseTime("cdn;dur=9") == nil)
        #expect(Turns.databaseTime("db;dur=1840") == 1.84)
        #expect(Turns.databaseTime("cdn;dur=9, db;dur=20") == 0.02)
    }

    @Test func neverRestsLongerThanAMinute() throws {
        var pace = Pace()
        // Two long answers that come together.
        pace.worked(30, at: 100)
        pace.worked(30, at: 100)
        #expect(pace.rest(at: 100) == 60)
        #expect(pace.rest(at: 130) == 30)
        // Or a server that says anything at all.
        let endless = try #require(Turns.databaseTime("db;dur=" + String(repeating: "9", count: 400)))
        #expect(endless == .infinity)
        pace.worked(endless, at: 200)
        #expect(pace.rest(at: 200) == 60)
        #expect(pace.rest(at: 260) == 0)
        // Also as its very first answer, and it goes on normally after that.
        var fresh = Pace()
        fresh.worked(endless, at: 5)
        #expect(fresh.rest(at: 5) == 60)
        fresh.worked(3, at: 200)
        #expect(fresh.rest(at: 200) == 2)
    }

    /// Time that has passed, not the time of day, which people can set.
    @Test func measuresRestsWithAStopwatch() async throws {
        let now = Turns.stopwatch()
        let first = now()
        #expect(first >= 0 && first < 60)
        try await Task.sleep(for: .milliseconds(20))
        #expect(now() - first >= 0.02)
    }
}

private extension Array where Element: Sendable {
    func asyncCount(_ matches: (Element) async -> Bool) async -> Int {
        var count = 0
        for element in self where await matches(element) { count += 1 }
        return count
    }
}
