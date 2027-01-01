import Foundation

/// OpenRev runs on SQLite, D1 and PostgreSQL, whose drivers don't agree on how a big number or a flag looks in JSON
/// (`12`, `12.0`, `"12"`, `true`). These read any of them.
extension KeyedDecodingContainer {
    func number(_ key: Key) -> Double? {
        if let value = try? decodeIfPresent(Double.self, forKey: key) { return value.isFinite ? value : nil }
        if let value = try? decodeIfPresent(Bool.self, forKey: key) { return value ? 1 : 0 }
        if let text = try? decodeIfPresent(String.self, forKey: key), let value = Double(text), value.isFinite { return value }
        return nil
    }

    func count(_ key: Key) -> Int? {
        guard let value = number(key) else { return nil }
        return Int(exactly: value.rounded()) ?? (value > 0 ? .max : .min)
    }

    /// Text, or nil when it's missing, null or empty.
    func text(_ key: Key) -> String? {
        if let value = try? decodeIfPresent(String.self, forKey: key) { return value.isEmpty ? nil : value }
        if let value = try? decodeIfPresent(Double.self, forKey: key) {
            return value == value.rounded() && abs(value) < 1e15 ? String(Int(value)) : String(value)
        }
        return nil
    }

    /// A web address that a browser can open. Anything else, such as another app's, isn't one.
    func link(_ key: Key) -> URL? {
        guard let url = text(key).flatMap(URL.init(string:)), let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme), url.host() != nil else { return nil }
        return url
    }

    /// Epoch milliseconds.
    func date(_ key: Key) -> Date? {
        number(key).map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    /// A list whose unreadable items are skipped, so one odd row doesn't hide a whole report.
    func list<T: Decodable>(_ key: Key, of type: T.Type = T.self) -> [T] {
        ((try? decodeIfPresent([Lossy<T>].self, forKey: key)) ?? nil)?.compactMap(\.value) ?? []
    }
}

struct Lossy<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}

/// Custom properties: any JSON object, read as text.
struct Properties: Decodable {
    let values: [String: String]

    private struct AnyKey: CodingKey {
        let stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: AnyKey.self)
        var values: [String: String] = [:]
        for key in container.allKeys {
            if let flag = try? container.decode(Bool.self, forKey: key) {
                values[key.stringValue] = flag ? "true" : "false"
            } else if let text = container.text(key) {
                values[key.stringValue] = text
            }
        }
        self.values = values
    }
}

extension KeyedDecodingContainer {
    /// True only when the server says so.
    func flag(_ key: Key) -> Bool { number(key).map { $0 != 0 } ?? false }

    /// An object, or nil when it's missing or isn't what it should be.
    func part<T: Decodable>(_ key: Key, _ type: T.Type = T.self) -> T? { (try? decodeIfPresent(type, forKey: key)) ?? nil }
}
