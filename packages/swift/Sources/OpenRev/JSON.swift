import Foundation

/// A JSON value: what an event carries. Built when the SDK is called, so no caller's object crosses threads.
enum JSON: Codable, Sendable, Equatable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    /// The largest whole number JavaScript reads exactly. Longer ones (order numbers) are sent as text.
    private static let maxSafeInteger = 9_007_199_254_740_991
    /// OpenRev keeps the first 255 characters of a value, so there's no point in storing and sending a novel.
    private static let maxLength = 1000

    init(from decoder: any Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            self = .null
        } else if let v = try? value.decode(Bool.self) {
            self = .bool(v)
        } else if let v = try? value.decode(Int.self) {
            self = .int(v)
        } else if let v = try? value.decode(Double.self) {
            self = .double(v)
        } else if let v = try? value.decode(String.self) {
            self = .string(v)
        } else if let v = try? value.decode([JSON].self) {
            self = .array(v)
        } else {
            self = .object(try value.decode([String: JSON].self))
        }
    }

    func encode(to encoder: any Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .null: try value.encodeNil()
        case .bool(let v): try value.encode(v)
        case .int(let v): try value.encode(v)
        case .double(let v): try value.encode(v)
        case .string(let v): try value.encode(v)
        case .array(let v): try value.encode(v)
        case .object(let v): try value.encode(v)
        }
    }

    static func text(_ value: String) -> JSON { .string(String(value.prefix(maxLength))) }

    /// A property's value. Anything that isn't text, a number or a boolean is sent as its description.
    static func property(_ value: Any) -> JSON {
        switch value {
        case let v as String: return text(v)
        case let v as Bool: return .bool(v)
        case let v as Int: return v.magnitude <= UInt(maxSafeInteger) ? .int(v) : text(String(v))
        case let v as Double: return v.isFinite ? .double(v) : text(String(v))
        case let v as Float: return v.isFinite ? .double(Double(String(v)) ?? Double(v)) : text(String(v))
        case let v as URL: return text(v.absoluteString)
        case let v as Date: return text(ISO8601DateFormatter().string(from: v))
        default:
            let mirror = Mirror(reflecting: value)
            guard mirror.displayStyle == .optional else { return text(String(describing: value)) }
            return mirror.children.first.map { property($0.value) } ?? .null
        }
    }

    static func properties(_ values: [String: any Sendable]) -> JSON? {
        values.isEmpty ? nil : .object(values.mapValues { property($0) })
    }
}
