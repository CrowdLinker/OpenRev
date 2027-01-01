import Foundation
#if canImport(Security)
import Security
#endif

/// A key to an OpenRev, and the websites it opens. The key itself is in the Keychain.
public struct Account: Codable, Hashable, Identifiable, Sendable {
    public enum Kind: String, Codable, Sendable {
        /// An account token: every website the person can see.
        case person
        /// A website's own key.
        case website
        case demo
    }

    public let id: String
    public let address: ServerAddress
    public let kind: Kind
    /// The app got this token by pairing, so nothing else uses it and it goes away with the account.
    public let isPaired: Bool
    /// Another key is another person, perhaps: what was saved with the one before must not show up.
    public let keyID: String
    public var websites: [Website]

    public init(id: String = UUID().uuidString, address: ServerAddress, kind: Kind, isPaired: Bool = false, keyID: String = UUID().uuidString, websites: [Website]) {
        self.id = id
        self.address = address
        self.kind = kind
        self.isPaired = isPaired
        self.keyID = keyID
        self.websites = websites
    }

    public static let demoID = "demo"
}

public protocol SecretStore: Sendable {
    func read(_ id: String) -> String?
    func write(_ secret: String, for id: String) throws
    func remove(_ id: String)
    func removeAll()
}

/// The accounts on this device, shared by the app and its widgets.
public struct AccountStore: Sendable {
    private let file: URL
    private let goodbyesFile: URL
    private let lastSiteFile: URL
    private static let goodbyesLock = NSLock()
    private let secrets: any SecretStore
    private let cache: ResponseCache
    /// Where the app and its widgets both can read, unlike the app's own caches.
    private let glances: ResponseCache
    private let transport: any Transport

    public init(folder: URL, cacheFolder: URL, glanceFolder: URL? = nil, secrets: any SecretStore, transport: any Transport = NetworkTransport()) {
        file = folder.appending(path: "accounts.json")
        goodbyesFile = folder.appending(path: "goodbyes.json")
        lastSiteFile = folder.appending(path: "last-site.txt")
        self.secrets = secrets
        cache = ResponseCache(folder: cacheFolder)
        glances = ResponseCache(folder: glanceFolder ?? folder.appending(path: "Glances"))
        self.transport = transport
    }

    public func load() -> [Account] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([Account].self, from: data)) ?? []
    }

    /// The Keychain outlives the app: keys from before it was deleted would stay on the device without anyone knowing.
    public func forgetKeysOfAnEarlierInstallation() {
        guard !FileManager.default.fileExists(atPath: file.path), !FileManager.default.fileExists(atPath: goodbyesFile.path) else { return }
        secrets.removeAll()
        save([])
    }

    public func save(_ accounts: [Account]) {
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(accounts).write(to: file, options: .atomic)
    }

    public func keep(_ token: String, for account: Account) throws { try secrets.write(token, for: account.id) }

    public func forget(_ account: Account) async {
        secrets.remove(account.id)
        await forgetAnswers(of: account, forGood: true)
    }

    /// `forGood` when the key isn't used any more, so that an answer still on its way isn't saved either.
    public func forgetAnswers(of account: Account, forGood: Bool = false) async {
        await cache.removeAll(of: account.keyID, forGood: forGood)
        await glances.removeAll(of: account.keyID, forGood: forGood)
    }

    /// For websites that are gone from the server, or that this person no longer sees: their answers hold names and emails.
    public func forgetAnswers(of websites: [Website], in account: Account) async {
        for website in websites {
            await cache.removeAll(of: Self.owner(account, website))
            await forgetGlance(at: website, of: account)
        }
    }

    private static func owner(_ account: Account, _ website: Website?) -> String { website.map { "\(account.keyID)/\($0.id)" } ?? account.keyID }

    /// The figures last seen for a website: what a widget shows when the server doesn't answer.
    public func glance(at website: Website, of account: Account) async -> Glance? {
        guard let entry = await glances.read(.init(owner: account.keyID, request: website.id)) else { return nil }
        return try? JSONDecoder().decode(Glance.self, from: entry.data)
    }

    /// The website that was open last: what a widget or Siri shows until someone chooses.
    public var lastSite: String? {
        get { try? String(contentsOf: lastSiteFile, encoding: .utf8) }
        nonmutating set {
            if let newValue { try? newValue.write(to: lastSiteFile, atomically: true, encoding: .utf8) } else { try? FileManager.default.removeItem(at: lastSiteFile) }
        }
    }

    public func forgetGlance(at website: Website, of account: Account) async { await glances.remove(.init(owner: account.keyID, request: website.id)) }

    public func save(_ glance: Glance, of website: Website, in account: Account) async {
        // A widget can finish reading after the app was told to forget the website.
        guard load().contains(where: { $0.keyID == account.keyID && $0.websites.contains { $0.id == website.id } }), let data = try? JSONEncoder().encode(glance) else { return }
        await glances.write(data, for: .init(owner: account.keyID, request: website.id))
    }

    // MARK: Signing out

    /// A paired token this device no longer uses, but which still works on its server.
    private struct Goodbye: Codable {
        let id: String
        let address: ServerAddress
        let since: Date
    }

    private func changeGoodbyes(_ change: (inout [Goodbye]) -> Void) {
        Self.goodbyesLock.withLock {
            var all = goodbyes
            change(&all)
            try? FileManager.default.createDirectory(at: goodbyesFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? JSONEncoder().encode(all).write(to: goodbyesFile, options: .atomic)
        }
    }

    private var goodbyes: [Goodbye] {
        (try? Data(contentsOf: goodbyesFile)).flatMap { try? JSONDecoder().decode([Goodbye].self, from: $0) } ?? []
    }

    /// Remembers to delete a paired token on its server, which may not be reachable now.
    public func signOutLater(_ token: String, at address: ServerAddress, now: Date = .now) {
        let goodbye = Goodbye(id: "goodbye-" + UUID().uuidString, address: address, since: now)
        guard (try? secrets.write(token, for: goodbye.id)) != nil else { return }
        changeGoodbyes { $0.append(goodbye) }
    }

    /// Deletes what `signOutLater` remembered. What can't be reached stays for the next time, for 30 days: a server that's
    /// gone for good never answers, and its token must not stay on the device forever.
    public func finishSigningOut(now: Date = .now) async {
        for goodbye in goodbyes {
            if let token = secrets.read(goodbye.id) {
                do {
                    try await Client(address: goodbye.address, token: token, transport: transport).signOut()
                } catch {
                    // A server that no longer knows the token has nothing left to delete.
                    let isGivenUp = now.timeIntervalSince(goodbye.since) > 30 * 86_400
                    guard isGivenUp || (error as? LoadProblem)?.isTemporary == false else { continue }
                }
            }
            secrets.remove(goodbye.id)
            changeGoodbyes { $0.removeAll { $0.id == goodbye.id } }
        }
    }

    public func token(of account: Account) -> String? { secrets.read(account.id) }

    /// Reads one of the account's websites, or what belongs to the account itself.
    public func client(for account: Account, website: Website? = nil) -> Client {
        let owner = Self.owner(account, website)
        if account.kind == .demo {
            return Client(address: DemoTransport.address, token: DemoTransport.token, cacheID: owner, transport: DemoTransport.shared)
        }
        // Without a key the server says it's signed out, which the app knows how to show.
        return Client(address: account.address, token: token(of: account) ?? "", cacheID: owner, transport: transport, cache: cache, turns: .shared)
    }
}

#if canImport(Security)
/// Keys stay on this device: they aren't in backups or iCloud Keychain. Widgets can read them after the first unlock.
public struct Keychain: SecretStore {
    private let service = "OpenRev"
    private let group: String?

    /// `group` is an App Group: iOS lets apps use one as a Keychain group, without knowing the team's id.
    public init(group: String?) { self.group = group }

    public struct Failure: Error { public let status: OSStatus }

    private func query(_ id: String, inGroup: Bool = true) -> [CFString: Any] {
        var query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: id, kSecUseDataProtectionKeychain: true]
        if inGroup, let group { query[kSecAttrAccessGroup] = group }
        return query
    }

    public func read(_ id: String) -> String? {
        for inGroup in [true, false] {
            var query = query(id, inGroup: inGroup)
            query[kSecReturnData] = true
            var item: CFTypeRef?
            if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data { return String(decoding: data, as: UTF8.self) }
        }
        return nil
    }

    public func write(_ secret: String, for id: String) throws {
        remove(id)
        var status = errSecSuccess
        // A build without the App Group (someone's own, without a paid account) still works, only its widgets can't sign in.
        for inGroup in [true, false] {
            var query = query(id, inGroup: inGroup)
            query[kSecValueData] = Data(secret.utf8)
            query[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(query as CFDictionary, nil)
            if status == errSecSuccess { return }
        }
        throw Failure(status: status)
    }

    public func remove(_ id: String) {
        for inGroup in [true, false] { SecItemDelete(query(id, inGroup: inGroup) as CFDictionary) }
    }

    public func removeAll() {
        for inGroup in [true, false] {
            var query = query("", inGroup: inGroup)
            query[kSecAttrAccount] = nil
            SecItemDelete(query as CFDictionary)
        }
    }
}
#endif

/// Keeps keys in memory, for tests.
public final class MemorySecrets: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]
    public init() {}
    public func read(_ id: String) -> String? { lock.withLock { values[id] } }
    public func write(_ secret: String, for id: String) { lock.withLock { values[id] = secret } }
    public func remove(_ id: String) { lock.withLock { values[id] = nil } }
    public func removeAll() { lock.withLock { values = [:] } }
    var isEmpty: Bool { lock.withLock { values.isEmpty } }
}
