import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// The OpenRev that scripts/test-server.mjs started.
struct TestServer: Decodable, Sendable {
    let url: String
    let ownerToken: String
    let viewerToken: String
    let websiteKey: String
    let ownerCookie: String
    /// When the demo data was written, in milliseconds.
    let writtenAt: Double
    var written: Date { Date(timeIntervalSince1970: writtenAt / 1000) }

    static let file = ProcessInfo.processInfo.environment["OPENREV_TEST_SERVER"]
    static var isRunning: Bool { file != nil }

    static func read() throws -> TestServer {
        try JSONDecoder().decode(TestServer.self, from: Data(contentsOf: URL(filePath: try #require(file))))
    }

    func address(_ path: String = "") throws -> ServerAddress { try #require(try ServerAddress.candidates(for: url + path).first) }

    func client(_ token: String? = nil, path: String = "", cache: ResponseCache? = nil) throws -> Client {
        Client(address: try address(path), token: token ?? ownerToken, transport: NetworkTransport(), cache: cache)
    }

    /// Calls the dashboard's own API as the owner.
    func dashboard(_ method: String, _ path: String, _ body: [String: String]? = nil, cookie: String? = nil) async throws -> [String: Any] {
        var request = URLRequest(url: try #require(URL(string: url + path)))
        request.httpMethod = method
        request.setValue(cookie ?? ownerCookie, forHTTPHeaderField: "Cookie")
        request.setValue(url, forHTTPHeaderField: "Origin")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let (data, response) = try await NetworkTransport().send(request)
        try #require((200..<300).contains(response.statusCode), "\(method) \(path): \(response.statusCode) \(String(decoding: data, as: UTF8.self))")
        return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }
}
