import Foundation
import Testing
@testable import OpenRevKit

@Suite struct AddressTests {
    @Test(arguments: [
        ("stats.example.com", ["https://stats.example.com"]),
        ("  https://Stats.Example.com/  ", ["https://stats.example.com"]),
        ("http://stats.example.com", ["https://stats.example.com"]),
        ("https://example.com/workspace/", ["https://example.com/workspace", "https://example.com"]),
        ("https://example.com:8443/a/b?period=7d#x", ["https://example.com:8443/a/b", "https://example.com:8443/a", "https://example.com:8443"]),
        ("localhost:3000", ["http://localhost:3000", "https://localhost:3000"]),
        ("192.168.1.20:3000", ["http://192.168.1.20:3000", "https://192.168.1.20:3000"]),
        ("http://mac.local", ["http://mac.local"]),
    ])
    func readsWhatPeopleType(input: String, expected: [String]) throws {
        #expect(try ServerAddress.candidates(for: input).map(\.url.absoluteString) == expected)
    }

    @Test(arguments: ["ftp://example.com", "two words.com", "https://user:secret@example.com", "https://", "javascript://example.com"])
    func refusesOtherThings(input: String) {
        #expect(throws: ConnectionProblem.badAddress) { try ServerAddress.candidates(for: input) }
    }

    @Test func asksForAnAddress() {
        #expect(throws: ConnectionProblem.emptyAddress) { try ServerAddress.candidates(for: " \n") }
    }

    /// A key never crosses the internet in plain text.
    @Test(arguments: ["172.15.0.1", "8.8.8.8", "100.128.0.1", "local.example.com", "10.0.0.1.example.com", "192.168.1.1.nip.io"])
    func plainHTTPOnlyAtHome(host: String) throws {
        #expect(!ServerAddress.isLocal(host: host))
        #expect(try ServerAddress.candidates(for: "http://\(host)").allSatisfy { $0.url.scheme == "https" })
    }

    @Test func encodesQueries() throws {
        let address = try #require(try ServerAddress.candidates(for: "https://example.com/a").first)
        let url = address.appending("api/v1/visitors", query: [URLQueryItem(name: "search", value: "a+b&c=d é")])
        #expect(url.absoluteString == "https://example.com/a/api/v1/visitors?search=a%2Bb%26c%3Dd%20%C3%A9")
        // A name in a path is escaped once: the server reads it once.
        let scope = Scope(websiteID: "w", period: .today)
        #expect(address.appending("api/v1/" + Endpoint<Rows<GoalProperty>>.goalProperties("trial:pro/ä b", scope).path).absoluteString == "https://example.com/a/api/v1/goals/trial%3Apro%2F%C3%A4%20b/properties")
        #expect(address.favicon(for: "News.Example.com")?.absoluteString == "https://example.com/a/api/favicon/news.example.com")
        #expect(address.favicon(for: "../etc") == nil && address.favicon(for: "a.b/c") == nil)
    }

    @Test func pairingLinks() {
        let code = String(repeating: "0af", count: 13) + "1"
        let link = PairingLink(text: " openrev://connect?url=https%3A%2F%2Fexample.com%2Fworkspace&code=\(code) ")
        #expect(link?.address == "https://example.com/workspace" && link?.code == code)
        for bad in ["https://connect?url=a&code=\(code)", "openrev://connect?code=\(code)", "openrev://connect?url=a&code=short", "openrev://other?url=a&code=\(code)", "hello"] {
            #expect(PairingLink(text: bad) == nil, "\(bad)")
        }
    }

    @Test func tokens() {
        let hex = String(repeating: "0123456789abcdef", count: 3)
        #expect(Connector.token(from: "Bearer ort_\(hex)\n") == "ort_\(hex)")
        #expect(Connector.token(from: "\"or_\(hex)\"") == "or_\(hex)")
        #expect(Connector.token(from: "ort_\(hex)0") == nil)
        #expect(Connector.token(from: "sk_\(hex)") == nil)
    }

    @Test func versions() {
        #expect(ServerVersion("0.10.0") > ServerVersion("0.9.9"))
        #expect(ServerVersion("v1.2") == ServerVersion("1.2.0-beta.1"))
        #expect(ServerVersion("0.1.9") < .oldestSupported)
    }
}
