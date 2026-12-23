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
            return (Data((status == 200 ? "{}" : #"{"error":{"message":"No"}}"#).utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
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
