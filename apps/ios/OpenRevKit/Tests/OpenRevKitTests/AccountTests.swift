import Foundation
import Testing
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
}
