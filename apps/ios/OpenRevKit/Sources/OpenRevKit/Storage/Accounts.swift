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
    public var websites: [Website]

    public init(id: String = UUID().uuidString, address: ServerAddress, kind: Kind, isPaired: Bool = false, websites: [Website]) {
        self.id = id
        self.address = address
        self.kind = kind
        self.isPaired = isPaired
        self.websites = websites
    }

    public static let demoID = "demo"
}

public protocol SecretStore: Sendable {
    func read(_ id: String) -> String?
    func write(_ secret: String, for id: String) throws
    func remove(_ id: String)
}

/// The accounts on this device, shared by the app and its widgets.
public struct AccountStore: Sendable {
    private let file: URL
    private let secrets: any SecretStore
    private let cache: ResponseCache
    private let transport: any Transport

    public init(folder: URL, cacheFolder: URL, secrets: any SecretStore, transport: any Transport = NetworkTransport()) {
        file = folder.appending(path: "accounts.json")
        self.secrets = secrets
        cache = ResponseCache(folder: cacheFolder)
        self.transport = transport
    }

    public func load() -> [Account] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([Account].self, from: data)) ?? []
    }

    public func save(_ accounts: [Account]) {
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(accounts).write(to: file, options: .atomic)
    }

    public func keep(_ token: String, for account: Account) throws { try secrets.write(token, for: account.id) }

    public func forget(_ account: Account) async {
        secrets.remove(account.id)
        await cache.removeAll(of: account.id)
    }

    public func token(of account: Account) -> String? { secrets.read(account.id) }

    public func client(for account: Account) -> Client {
        if account.kind == .demo {
            return Client(address: DemoTransport.address, token: DemoTransport.token, cacheID: account.id, transport: DemoTransport.shared)
        }
        // Without a key the server says it's signed out, which the app knows how to show.
        return Client(address: account.address, token: token(of: account) ?? "", cacheID: account.id, transport: transport, cache: cache)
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
}
