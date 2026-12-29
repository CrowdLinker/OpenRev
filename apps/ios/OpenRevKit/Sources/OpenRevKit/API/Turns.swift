import Foundation

/// Lets an app's reports take turns: two at a time for each OpenRev, with rests when it says that its database had a lot of
/// work (docs/api, "Busy websites"). Asking for more at once doesn't get them sooner, and could cost the website visits.
public actor Turns {
    /// For the whole process: the app and its intents ask the same servers.
    public static let shared = Turns()

    static let atOnce = 2

    private struct Line {
        var running = 0
        var pace = Pace()
        var waiting: [(id: UUID, turn: CheckedContinuation<Void, any Error>)] = []
        var isResting = false
    }
    private var lines: [ServerAddress: Line] = [:]
    private let now: @Sendable () -> Date
    private let sleep: @Sendable (Double) async -> Void

    init(now: @escaping @Sendable () -> Date = { .now }, sleep: @escaping @Sendable (Double) async -> Void = { try? await Task.sleep(for: .seconds($0)) }) {
        self.now = now
        self.sleep = sleep
    }

    /// Returns when it's this request's turn. Throws when the task is cancelled before that.
    func take(at server: ServerAddress) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (turn: CheckedContinuation<Void, any Error>) in
                guard !Task.isCancelled else {
                    turn.resume(throwing: CancellationError())
                    return
                }
                lines[server, default: Line()].waiting.append((id, turn))
                next(at: server)
            }
        } onCancel: {
            Task { await self.leave(id, at: server) }
        }
    }

    /// Ends a turn. `timing` is the answer's Server-Timing header: only a busy website's reports have one.
    func end(at server: ServerAddress, timing: String?) {
        lines[server]?.running -= 1
        if let seconds = Self.databaseTime(timing) { lines[server]?.pace.worked(seconds, at: now()) }
        next(at: server)
    }

    private func leave(_ id: UUID, at server: ServerAddress) {
        guard let place = lines[server]?.waiting.firstIndex(where: { $0.id == id }) else { return }
        lines[server]?.waiting.remove(at: place).turn.resume(throwing: CancellationError())
    }

    private func next(at server: ServerAddress) {
        guard var line = lines[server] else { return }
        while !line.waiting.isEmpty, line.running < Self.atOnce, !line.isResting {
            let rest = line.pace.rest(at: now())
            if rest > 0 {
                line.isResting = true
                Task {
                    await sleep(rest)
                    rested(at: server)
                }
            } else {
                line.running += 1
                line.waiting.removeFirst().turn.resume()
            }
        }
        lines[server] = line
    }

    private func rested(at server: ServerAddress) {
        lines[server]?.isResting = false
        next(at: server)
    }

    /// `db;dur=1840`: how long the server's database worked for an answer, in seconds.
    static func databaseTime(_ timing: String?) -> Double? {
        guard let match = timing?.firstMatch(of: /(?:^|,)\s*db;dur=(\d+)/), let milliseconds = Double(match.1) else { return nil }
        // Whatever a server says, nobody waits longer than a minute.
        return min(milliseconds, 30_000) / 1000
    }
}

/// How long to leave a database alone: twice as long as it worked, once that's more than 2 seconds. The same rule as in
/// src/shared/pace.ts.
struct Pace: Sendable {
    static let free = 2.0, rest = 2.0
    /// When the database has had its rest for everything so far, and when the last work was done.
    private var rested = Date.distantPast, last = Date.distantPast

    /// Adds work that was done just now. Only the time in between was a rest.
    mutating func worked(_ seconds: Double, at now: Date) {
        rested = max(rested, now - seconds) + min(seconds, max(0, now.timeIntervalSince(last))) + seconds * Self.rest
        last = now
    }

    func rest(at now: Date) -> Double { max(0, rested.timeIntervalSince(now) - Self.free * Self.rest) }
}
