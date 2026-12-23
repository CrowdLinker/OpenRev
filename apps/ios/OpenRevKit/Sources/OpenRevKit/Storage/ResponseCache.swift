import Foundation

/// Answers from servers, saved so the app opens with numbers instead of spinners and works offline.
///
/// They hold visitors' names and emails, so the files are protected by the device's passcode, stay out of backups (the
/// caches folder isn't backed up) and go away when their server is removed.
public actor ResponseCache {
    public struct Key: Hashable, Sendable {
        public let owner: String
        public let request: String
        public init(owner: String, request: String) {
            self.owner = owner
            self.request = request
        }
    }

    public struct Entry: Sendable {
        public let data: Data
        public let date: Date
    }

    private let folder: URL
    private let limit: Int
    private var writes = 0

    /// Keeps about `limit` answers per owner, the latest ones.
    public init(folder: URL, limit: Int = 300) {
        self.folder = folder
        self.limit = limit
    }

    private func folder(of owner: String) -> URL { folder.appending(path: Self.fileName(owner), directoryHint: .isDirectory) }
    private func file(_ key: Key) -> URL { folder(of: key.owner).appending(path: Self.fileName(key.request) + ".json") }

    /// A stable name: FNV-1a over two seeds. Swift's own hashes change with every launch.
    static func fileName(_ text: String) -> String {
        func hash(_ seed: UInt64) -> UInt64 {
            text.utf8.reduce(seed) { ($0 ^ UInt64($1)) &* 0x100_0000_01b3 }
        }
        return String(hash(0xcbf2_9ce4_8422_2325), radix: 36) + String(hash(0x9e37_79b9_7f4a_7c15), radix: 36)
    }

    public func read(_ key: Key) -> Entry? {
        let file = file(key)
        guard let data = try? Data(contentsOf: file),
            let date = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date
        else { return nil }
        return Entry(data: data, date: date)
    }

    public func write(_ data: Data, for key: Key, date: Date = .now) {
        let file = file(key)
        do {
            try FileManager.default.createDirectory(at: folder(of: key.owner), withIntermediateDirectories: true)
            #if os(iOS)
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: file, options: .atomic)
            #endif
            try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: file.path)
        } catch {
            return  // Saved data is a convenience: a full disk shouldn't break the app.
        }
        writes += 1
        if writes % 50 == 0 { prune(key.owner) }
    }

    public func remove(_ key: Key) { try? FileManager.default.removeItem(at: file(key)) }

    public func removeAll(of owner: String) {
        try? FileManager.default.removeItem(at: folder(of: owner))
    }

    func prune(_ owner: String) {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder(of: owner), includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        guard files.count > limit else { return }
        let dated = files.map { ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast) }
        for (file, _) in dated.sorted(by: { $0.1 > $1.1 }).dropFirst(limit) { try? FileManager.default.removeItem(at: file) }
    }
}
