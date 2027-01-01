import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// Answers with what the test says, in order.
private actor Script: Transport {
    enum Step: Sendable {
        case answer(Int, String, [String: String] = [:])
        case failure(URLError.Code)
    }
    private var steps: [Step]
    private(set) var requests: [URLRequest] = []
    init(_ steps: [Step]) { self.steps = steps }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        switch steps.isEmpty ? .failure(.cannotConnectToHost) : steps.removeFirst() {
        case .answer(let status, let body, let headers):
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!)
        case .failure(let code): throw URLError(code)
        }
    }
}

@Suite struct ClientTests {
    private let address = ServerAddress(scheme: "https", host: "example.com", port: nil, path: "/w")!
    private let websites = #"{"status":"success","data":[{"id":"a","domain":"a.example","name":"A","timezone":"Europe/Paris","currency":"EUR"},{"odd":1}]}"#
    private let refused = #"{"status":"error","error":{"code":401,"message":"No"}}"#

    private func client(_ script: Script, cache: ResponseCache? = nil) -> Client {
        Client(address: address, token: "secret", cacheID: "one", transport: script, cache: cache, retryDelay: { _ in })
    }

    @Test func sendsTheKeyOnlyInAHeader() async throws {
        let script = Script([.answer(200, websites)])
        let items = try await client(script).load(.websites()).value.items
        #expect(items.map(\.id) == ["a"], "An unreadable website is skipped")
        let request = try #require(await script.requests.first)
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer secret")
        #expect(request.url?.absoluteString == "https://example.com/w/api/v1/websites")
    }

    @Test func waitsWhenTheServerIsBusy() async throws {
        let script = Script([.answer(503, "", ["Retry-After": "1"]), .answer(429, ""), .answer(200, websites)])
        #expect(try await client(script).load(.websites()).value.items.count == 1)
        #expect(await script.requests.count == 3)
        await #expect(throws: LoadProblem.busy) { try await client(Script([.answer(503, "", ["Retry-After": "600"])])).load(.websites()) }
        await #expect(throws: LoadProblem.busy) { try await client(Script([.answer(503, ""), .answer(503, ""), .answer(503, "")])).load(.websites()) }
    }

    @Test func problems() async {
        for (step, problem) in [
            (Script.Step.answer(401, refused), LoadProblem.signedOut), (.answer(401, "<html>"), .unreachable), (.answer(403, refused), .notAllowed(message: "No")),
            (.answer(404, refused), .notFound(message: "No")), (.answer(403, "<html>"), .unreachable), (.answer(404, "Not found"), .unreachable),
            (.answer(404, #"{"error":"Not found"}"#), .notFound(message: "")), (.answer(500, refused), .server(message: "No")), (.answer(200, "<html>"), .unreadable),
            (.answer(302, ""), .server(message: "HTTP 302")), (.failure(.notConnectedToInternet), .offline), (.failure(.timedOut), .timedOut),
        ] {
            await #expect(throws: problem) { try await client(Script([step])).load(.websites()) }
        }
        // Signing out is tried again: that answer could be a proxy's.
        await #expect(throws: LoadProblem.unreachable) { try await client(Script([.answer(404, #"{"error":"Not found"}"#)])).signOut() }
        await #expect(throws: CancellationError.self) { try await client(Script([.failure(.cancelled)])).load(.websites()) }
    }

    @Test func forgetsWhatSomeoneMayNoLongerSee() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = ResponseCache(folder: folder)
        let totals = #"{"data":{"visitors":5,"revenue":100}}"#
        let today = Endpoint<Metrics>.overview(Scope(websiteID: "a", period: .today)), week = Endpoint<Metrics>.overview(Scope(websiteID: "a", period: .last7Days))
        let forbidden = #"{"status":"error","error":{"code":403,"message":"No"}}"#
        let script = Script([.answer(200, totals), .answer(200, totals), .failure(.timedOut), .answer(404, "Not found"), .answer(404, #"{"error":"Not found"}"#), .answer(403, forbidden), .answer(401, refused)])
        let client = client(script, cache: cache)
        _ = try await client.load(today)
        _ = try await client.load(week)
        // A server that's away takes nothing away, and neither does a proxy's error page.
        await #expect(throws: LoadProblem.timedOut) { try await client.load(today) }
        await #expect(throws: LoadProblem.unreachable) { try await client.load(today) }
        await #expect(throws: LoadProblem.notFound(message: "")) { try await client.load(today) }
        #expect(await client.saved(today) != nil)
        await #expect(throws: LoadProblem.self) { try await client.load(today) }
        #expect(await client.saved(today) == nil)
        #expect(await client.saved(week) != nil)
        await #expect(throws: LoadProblem.signedOut) { try await client.load(today) }
        #expect(await client.saved(week) == nil)
    }

    @Test func savesAnswersPerOwner() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = ResponseCache(folder: folder, limit: 3)
        _ = try await client(Script([.answer(200, websites)]), cache: cache).load(.websites())
        #expect(await client(Script([]), cache: cache).saved(.websites())?.value.items.count == 1)
        let other = Client(address: address, token: "x", cacheID: "two", transport: Script([]), cache: cache)
        #expect(await other.saved(.websites()) == nil)
        await cache.removeAll(of: "one")
        // An answer that was asked for before that comes too late.
        await cache.write(Data("{}".utf8), for: .init(owner: "one", request: "late"), date: .now.addingTimeInterval(-2))
        #expect(await cache.read(.init(owner: "one", request: "late")) == nil)
        #expect(await client(Script([]), cache: cache).saved(.websites()) == nil)

        for i in 0..<6 { await cache.write(Data(), for: .init(owner: "three", request: "\(i)"), date: Date(timeIntervalSince1970: Double(i + 1) * 1000)) }
        await cache.prune("three")
        #expect(await cache.read(.init(owner: "three", request: "2")) == nil)
        #expect(await cache.read(.init(owner: "three", request: "3")) != nil)
    }

    // MARK: Finding a server

    private let healthy = #"{"ok":true,"version":"0.2.3","platform":"node"}"#

    @Test func looksUpThePath() async throws {
        let script = Script([.answer(404, ""), .answer(200, healthy)])
        #expect(try await Connector(transport: script).find("https://example.com/w/overview").address == address)
    }

    @Test func explainsWhatItFound() async {
        for (steps, problem) in [
            ([Script.Step.answer(200, "<html>")], ConnectionProblem.notOpenRev(host: "example.com")), ([.answer(403, "")], .behindSignIn(host: "example.com")),
            ([.answer(302, "", ["Location": "https://login.example.com/?to=x"])], .behindSignIn(host: "example.com")),
            ([.answer(302, "", ["Location": "http://example.com/api/health"])], .behindSignIn(host: "example.com")),
            ([.answer(200, #"{"ok":true,"version":"0.1.4"}"#)], .tooOld(version: "0.1.4", needed: "0.2.0")), ([.failure(.notConnectedToInternet)], .offline),
            ([.failure(.serverCertificateUntrusted)], .badCertificate(host: "example.com")), ([], .unreachable(host: "example.com")),
        ] {
            await #expect(throws: problem) { try await Connector(transport: Script(steps)).find("example.com") }
        }
    }

    @Test func saysWhenAnOpenRevIsOlderThanCodes() async {
        let old = #"{"status":"error","error":{"code":401,"message":"Missing or invalid API key (Authorization: Bearer <key>)"}}"#
        let used = #"{"status":"error","error":{"code":400,"message":"This code has expired."}}"#
        for (step, problem) in [
            (Script.Step.answer(401, old), ConnectionProblem.pairingUnknown), (.answer(404, ""), .pairingUnknown),
            (.answer(400, used), .pairingFailed(message: "This code has expired.")), (.answer(500, ""), .pairingFailed(message: "")),
        ] {
            await #expect(throws: problem) { try await Connector(transport: Script([step])).pair(at: address, code: "abc", device: "Phone") }
        }
    }

    @Test func followsAMove() async throws {
        let script = Script([.answer(301, "", ["Location": "https://www.example.com/w/api/health"]), .answer(200, healthy)])
        #expect(try await Connector(transport: script).find("https://example.com/w").address.url.absoluteString == "https://www.example.com/w")
    }
}
