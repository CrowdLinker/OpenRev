import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// An answer, and when the server gave it.
public struct Loaded<Value: Decodable & Sendable>: Sendable {
    public let report: Report<Value>
    public let date: Date
    public var value: Value { report.data }
}

/// Reads one OpenRev with one key. Answers are saved, so they show at once next time, and offline.
public struct Client: Sendable {
    public let address: ServerAddress
    /// Which saved answers are this client's: a key's, or `key/website`.
    public let cacheID: String
    let token: String
    let transport: any Transport
    let cache: ResponseCache?
    let turns: Turns?
    let retryDelay: @Sendable (Double) async throws -> Void

    public init(
        address: ServerAddress, token: String, cacheID: String = "", transport: any Transport = NetworkTransport(), cache: ResponseCache? = nil, turns: Turns? = nil,
        retryDelay: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    ) {
        self.address = address
        self.token = token
        self.cacheID = cacheID
        self.transport = transport
        self.cache = cache
        self.turns = turns
        self.retryDelay = retryDelay
    }

    /// The last answer to this read, however old.
    public func saved<Value>(_ endpoint: Endpoint<Value>) async -> Loaded<Value>? {
        guard endpoint.isKept, let entry = await cache?.read(key(endpoint)), let report = try? Self.decode(Report<Value>.self, entry.data) else { return nil }
        return Loaded(report: report, date: entry.date)
    }

    public func load<Value>(_ endpoint: Endpoint<Value>) async throws -> Loaded<Value> {
        let (data, asked) = try await answer(to: endpoint)
        guard let report = try? Self.decode(Report<Value>.self, data) else { throw LoadProblem.unreadable }
        if endpoint.isKept { await cache?.write(data, for: key(endpoint), date: asked) }
        return Loaded(report: report, date: asked)
    }

    /// The server's answer as it came, and when it was asked for.
    func answer<Value>(to endpoint: Endpoint<Value>) async throws -> (data: Data, asked: Date) {
        // What this answer says can't be newer than the question: that decides which day it belongs to, and whether it was
        // asked before something was forgotten.
        let asked = Date.now
        do {
            return (try await send("GET", "api/v1/" + endpoint.path, query: endpoint.query), asked)
        } catch let problem as LoadProblem {
            // What someone may no longer see must not come back from the cache, now or offline.
            switch problem {
            // The key is dead for every website it opened.
            case .signedOut: await cache?.removeAll(of: String(cacheID.prefix { $0 != "/" }))
            // Without words it's an address that the server doesn't have. Something in front of it could say that too, so
            // what was saved stays.
            case .notFound(message: ""): break
            case .notAllowed, .notFound: await cache?.remove(key(endpoint))
            default: break
            }
            throw problem
        }
    }

    /// A picture or a part of a recording. Never kept on the device.
    func file(_ path: String, websiteID: String?) async throws -> Data {
        try await send("GET", "api/v1/" + path, query: websiteID.map { [URLQueryItem(name: "websiteId", value: $0)] } ?? [], accept: "*/*")
    }

    /// Deletes this client's token on the server. Only for tokens the app got by pairing, which nothing else uses.
    public func signOut() async throws {
        _ = try await send("DELETE", "api/v1/pair")
    }

    /// Changes something, and answers how it is now. What was saved about tests is forgotten, so an old state can't come back.
    public func make(_ change: Change, forgetting endpoints: [Endpoint<Rows<SiteTest>>] = []) async throws -> SiteTest {
        let data = try await send(change)
        for endpoint in endpoints { await cache?.remove(key(endpoint)) }
        guard let report = try? Self.decode(Report<SiteTest>.self, data) else { throw LoadProblem.unreadable }
        return report.data
    }

    /// Presses a button on a page that the server brings along, and answers what it says to that.
    public func press(_ action: SectionAction, filledIn: [String: String] = [:], websiteID: String?) async throws -> String? {
        struct Said: Decodable, Sendable { let message: String? }
        let data = try await send(.press(action, filledIn: filledIn, websiteID: websiteID))
        return (try? Self.decode(Report<Said>.self, data))?.data.message
    }

    private func send(_ change: Change) async throws -> Data {
        try await send(change.method, "api/v1/" + change.path, query: change.query, body: change.body.map { try JSONEncoder().encode($0) })
    }

    private func key<Value>(_ endpoint: Endpoint<Value>) -> ResponseCache.Key {
        ResponseCache.Key(owner: cacheID, request: endpoint.path + "?" + endpoint.query.map { "\($0.name)=\($0.value ?? "")" }.joined(separator: "&"))
    }

    static func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T { try JSONDecoder().decode(type, from: data) }

    private struct ErrorBody: Decodable {
        struct Detail: Decodable { let message: String? }
        let error: Detail?
    }

    /// How every OpenRev answers an address that it doesn't have, such as one that only newer ones have.
    /// A proxy could say the same, so this only hides places that nothing was ever read from: it deletes nothing.
    private static func isUnknownPlace(_ data: Data) -> Bool { (try? JSONDecoder().decode([String: String].self, from: data)) == ["error": "Not found"] }

    private func send(_ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil, accept: String = "application/json") async throws -> Data {
        var request = URLRequest(url: address.appending(path, query: query))
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        var attempt = 0
        while true {
            let (data, response): (Data, HTTPURLResponse)
            do {
                (data, response) = try await answer(to: request)
            } catch {
                throw Self.problem(for: error)
            }
            let message = (try? Self.decode(ErrorBody.self, data))?.error?.message
            switch response.statusCode {
            case 200..<300: return data
            // Without OpenRev's own words, something in front of it answered: a proxy, a firewall, a container that restarts.
            // That says nothing about the key or what it may see.
            case 401, 403, 404:
                if response.statusCode == 404, method == "GET", Self.isUnknownPlace(data) { throw LoadProblem.notFound(message: "") }
                guard let message else { throw LoadProblem.unreachable }
                throw response.statusCode == 401 ? .signedOut : response.statusCode == 403 ? LoadProblem.notAllowed(message: message) : .notFound(message: message)
            case 429, 503:
                // The server says when to come back. It's usually seconds: a busy database, not an outage.
                let wait = response.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init) ?? 2
                guard attempt < 2, wait <= 10 else { throw LoadProblem.busy }
                attempt += 1
                try await retryDelay(max(0.5, wait))
            case 502, 504, 520...530: throw LoadProblem.unreachable
            default: throw LoadProblem.server(message: message ?? "HTTP \(response.statusCode)")
            }
        }
    }

    /// Reports wait for their turn. The wait after a 503 isn't part of it, so others go on meanwhile.
    private func answer(to request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let turns, request.httpMethod == "GET" else { return try await transport.send(request) }
        try await turns.take(at: address)
        do {
            let answer = try await transport.send(request)
            await turns.end(at: address, timing: answer.1.value(forHTTPHeaderField: "Server-Timing"))
            return answer
        } catch {
            await turns.end(at: address, timing: nil)
            throw error
        }
    }

    static func problem(for error: any Error) -> any Error {
        if error is CancellationError { return error }
        guard let error = error as? URLError else { return LoadProblem.unreachable }
        switch error.code {
        case .cancelled: return CancellationError()
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff: return LoadProblem.offline
        case .timedOut: return LoadProblem.timedOut
        default: return LoadProblem.unreachable
        }
    }
}
