import Foundation

/// What the SDK remembers between launches.
///
/// A field added later must be optional: without its key, the file an older version saved can't be read, and the install
/// would become a new visitor.
struct SavedState: Codable, Sendable, Equatable {
    struct Visitor: Codable, Sendable, Equatable {
        var id: String
        var createdAt: Double
    }
    struct Session: Codable, Sendable, Equatable {
        var id: String
        var last: Double
    }
    /// What there is to say about this install, for the server. `due`: it has yet to be told.
    struct Install: Codable, Sendable, Equatable {
        var id: String
        /// Stays on the device: only what follows from it is sent.
        var installedAt: Date
        var facts: [String: JSON] = [:]
        var due = true
    }
    var visitor: Visitor
    var session: Session?
    var optedOut = false
    var referrerRead = false
    /// Campaign parameters of the last link, until an event carries them.
    var campaign: [[String]] = []
    /// Nil for an app that had an older version of the SDK when it was installed.
    var install: Install?
}

/// Keeps the state and the events that are still to be sent, one file per event, so writing or removing one never
/// touches the others and a kill halfway can't damage them.
///
/// The files are in Application Support and left out of backups: a visitor id belongs to one install, and restoring a
/// backup on a second device must not make two people the same visitor. iOS deletes them with the app; macOS leaves them.
///
/// Used on the client's queue only.
struct Store {
    enum Failure: Error { case unreadable }

    let folder: URL
    private var state: URL { folder.appendingPathComponent("state.json") }
    private var events: URL { folder.appendingPathComponent("events", isDirectory: true) }
    private var tests: URL { folder.appendingPathComponent("tests.json") }
    private var forms: URL { folder.appendingPathComponent("forms.json") }
    private func file(_ key: String) -> URL { events.appendingPathComponent(key + ".json") }

    /// `~/Library/Application Support/<app>/OpenRev`. A Mac app outside the sandbox shares the first part with others.
    static func defaultFolder(app: String) -> URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        return (support ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent(app, isDirectory: true)
            .appendingPathComponent("OpenRev", isDirectory: true)
    }

    /// Whether the app has been started with the SDK before. Quick enough for the main thread.
    var isNew: Bool { !FileManager.default.fileExists(atPath: state.path) }

    func prepare() {
        try? FileManager.default.createDirectory(at: events, withIntermediateDirectories: true)
        #if canImport(Darwin)
        var url = folder
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        #endif
    }

    /// The saved state, or nil on a new install. Throws while the file exists but can't be read, which happens before
    /// the device is unlocked for the first time after a restart.
    func loadState() throws -> SavedState? {
        guard FileManager.default.fileExists(atPath: state.path) else { return nil }
        guard let data = try? Data(contentsOf: state) else { throw Failure.unreadable }
        return try? JSONDecoder().decode(SavedState.self, from: data)
    }

    func save(_ value: SavedState) {
        try? JSONEncoder().encode(value).write(to: state, options: .atomic)
    }

    /// What OpenRev last said about its A/B tests and flags. Names nobody.
    func loadTests() -> JSON? {
        (try? Data(contentsOf: tests)).flatMap { try? JSONDecoder().decode(JSON.self, from: $0) }
    }
    func saveTests(_ value: JSON) {
        try? JSONEncoder().encode(value).write(to: tests, options: .atomic)
    }

    /// Which forms were answered.
    func loadForms() -> AnsweredForms {
        (try? Data(contentsOf: forms)).flatMap { try? JSONDecoder().decode(AnsweredForms.self, from: $0) } ?? AnsweredForms()
    }
    func saveForms(_ value: AnsweredForms) {
        try? JSONEncoder().encode(value).write(to: forms, options: .atomic)
    }
    func removeForms() {
        try? FileManager.default.removeItem(at: forms)
    }

    /// Sorts events in the order they were made. The id keeps two running copies of a Mac app out of each other's files.
    static func key(number: Int, id: String) -> String { String(format: "%012ld-", number) + id }
    static func number(of key: String) -> Int { Int(key.prefix(12)) ?? 0 }

    func loadEvents() -> [(key: String, payload: [String: JSON])] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: events.path)) ?? []
        return names.sorted().compactMap { name in
            guard name.hasSuffix(".json") else { return nil }
            let key = String(name.dropLast(5))
            guard let data = try? Data(contentsOf: file(key)) else { return nil }
            guard let payload = try? JSONDecoder().decode([String: JSON].self, from: data) else {
                removeEvent(key)
                return nil
            }
            return (key, payload)
        }
    }

    func saveEvent(_ key: String, _ payload: [String: JSON]) {
        try? JSONEncoder().encode(payload).write(to: file(key), options: .atomic)
    }

    func removeEvent(_ key: String) {
        try? FileManager.default.removeItem(at: file(key))
    }
}
