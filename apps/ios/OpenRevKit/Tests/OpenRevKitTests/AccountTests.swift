import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

@Suite struct AccountTests {
    @Test func survivesARestart() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        func store() -> AccountStore { AccountStore(folder: folder, cacheFolder: folder.appending(path: "cache"), secrets: secrets) }
        #expect(store().load().isEmpty)

        let website = Website(id: "a", domain: "a.example", name: "A", timeZone: TimeZone(identifier: "Asia/Tokyo")!, currency: "JPY", createdAt: Date(timeIntervalSince1970: 1000))
        let account = Account(address: try #require(try ServerAddress.candidates(for: "https://example.com/w").first), kind: .person, isPaired: true, websites: [website])
        try store().keep("secret", for: account)
        store().save([account])
        #expect(store().load() == [account])
        #expect(store().client(for: account).token == "secret")
        let saved = try String(contentsOf: folder.appending(path: "accounts.json"), encoding: .utf8)
        #expect(!saved.contains("secret"), "Keys only go in the Keychain")

        await store().forget(account)
        #expect(store().token(of: account) == nil)
    }

    /// Answers sign-outs, or not, and remembers which tokens asked.
    private actor Server: Transport {
        var status: Int?
        private(set) var signedOut: [String] = []
        init(_ status: Int?) { self.status = status }
        func answer(_ status: Int?) { self.status = status }

        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            guard let status else { throw URLError(.notConnectedToInternet) }
            #expect(request.httpMethod == "DELETE")
            signedOut.append(request.value(forHTTPHeaderField: "Authorization") ?? "")
            return (Data((status == 200 ? "{}" : status == 404 ? "Not found" : #"{"error":{"message":"No"}}"#).utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }
    }

    @Test func signsOutOnceTheServerIsBack() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let server = Server(nil), secrets = MemorySecrets()
        func store() -> AccountStore { AccountStore(folder: folder, cacheFolder: folder.appending(path: "cache"), secrets: secrets, transport: server) }
        let address = try #require(try ServerAddress.candidates(for: "https://example.com").first)

        store().signOutLater("one", at: address)
        await store().finishSigningOut()
        #expect(await server.signedOut.isEmpty)
        let saved = try String(contentsOf: folder.appending(path: "goodbyes.json"), encoding: .utf8)
        #expect(!saved.contains("one"), "Keys only go in the Keychain")

        // The next start, with a connection. Someone may have deleted the other token in the dashboard.
        await server.answer(200)
        await store().finishSigningOut()
        await server.answer(401)
        store().signOutLater("two", at: address)
        await store().finishSigningOut()
        await store().finishSigningOut()
        #expect(await server.signedOut == ["Bearer one", "Bearer two"])
    }

    /// A server that's gone for good answers with someone else's error page, or never.
    @Test func givesUpSigningOutAfterAMonth() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let server = Server(404), secrets = MemorySecrets()
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "cache"), secrets: secrets, transport: server)
        let address = try #require(try ServerAddress.candidates(for: "https://example.com").first)
        store.signOutLater("one", at: address)
        await store.finishSigningOut()
        await store.finishSigningOut(now: .now.addingTimeInterval(29 * 86_400))
        #expect(await server.signedOut.count == 2)
        await store.finishSigningOut(now: .now.addingTimeInterval(31 * 86_400))
        await store.finishSigningOut()
        #expect(await server.signedOut.count == 3)
        #expect(secrets.isEmpty)
    }

    /// Answers hold names and emails: they go with their website, and an answer that comes late doesn't bring them back.
    @Test func forgetsOneWebsite() async throws {
        struct Answers: Transport {
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                (Data(#"{"data":{"visitors":5}}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "cache"), secrets: MemorySecrets(), transport: Answers())
        let address = try #require(try ServerAddress.candidates(for: "https://example.com").first)
        let sites = ["a", "b"].map { Website(id: $0, domain: "\($0).example", name: $0, timeZone: .gmt, currency: "USD") }
        var account = Account(address: address, kind: .person, websites: sites)
        store.save([account])
        let read = Endpoint<Metrics>.overview(Scope(websiteID: nil, period: .today))
        let (a, b) = (store.client(for: account, website: sites[0]), store.client(for: account, website: sites[1]))
        for client in [a, b] { _ = try await client.load(read) }
        for site in sites { await store.save(Glance(date: .now, visitors: 1), of: site, in: account) }

        account.websites = [sites[1]]
        store.save([account])
        await store.forgetAnswers(of: [sites[0]], in: account)
        #expect(await a.saved(read) == nil)
        #expect(await b.saved(read) != nil)
        await store.save(Glance(date: .now, visitors: 1), of: sites[0], in: account)
        #expect(await store.glance(at: sites[0], of: account) == nil)
        #expect(await store.glance(at: sites[1], of: account) != nil)

        await store.forget(account)
        _ = try await b.load(read)
        #expect(await b.saved(read) == nil, "Disconnected while it was loading")
        let left = FileManager.default.enumerator(at: folder.appending(path: "cache"), includingPropertiesForKeys: nil)?.allObjects ?? []
        #expect(left.isEmpty)
    }

    @Test func anotherKeyDoesNotSeeSavedAnswers() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = AccountStore(folder: folder, cacheFolder: folder, secrets: MemorySecrets())
        let address = try #require(try ServerAddress.candidates(for: "https://example.com").first)
        let before = Account(id: "same", address: address, kind: .person, websites: []), after = Account(id: "same", address: address, kind: .person, websites: [])
        #expect(store.client(for: before).cacheID != store.client(for: after).cacheID)
    }

    /// The Keychain survives deleting the app, the list of accounts doesn't.
    @Test func forgetsKeysOfAnEarlierInstallation() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "cache"), secrets: secrets)
        secrets.write("old", for: "gone")
        store.forgetKeysOfAnEarlierInstallation()
        #expect(secrets.read("gone") == nil)
        secrets.write("new", for: "here")
        store.forgetKeysOfAnEarlierInstallation()
        #expect(secrets.read("here") == "new", "Only at the very first start")
    }
}
