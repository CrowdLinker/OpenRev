import Foundation

/// The parameters of a link, in order. A repeated one keeps its place and takes the last value.
struct Parameters: Sendable, Equatable {
    private(set) var pairs: [(name: String, value: String)] = []

    static func == (a: Parameters, b: Parameters) -> Bool {
        a.pairs.elementsEqual(b.pairs) { $0.name == $1.name && $0.value == $1.value }
    }

    subscript(name: String) -> String? { pairs.first { $0.name == name }?.value }

    mutating func set(_ name: String, _ value: String) {
        if let i = pairs.firstIndex(where: { $0.name == name }) {
            pairs[i].value = value
        } else {
            pairs.append((name, value))
        }
    }

    /// Reads the query of a URL, or of an install referrer ("utm_source=x&_or_vid=…"). Never fails: what can't be
    /// decoded stays as it is, as in a browser's URLSearchParams.
    init(query input: String) {
        let query: Substring
        if let mark = input.firstIndex(of: "?") {
            query = input[input.index(after: mark)...]
        } else if input.contains("=") {
            query = input[...]
        } else {
            return
        }
        let end = query.firstIndex(of: "#") ?? query.endIndex
        for part in query[..<end].split(separator: "&") {
            let pair = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            set(Self.decode(pair[0]), pair.count > 1 ? Self.decode(pair[1]) : "")
        }
    }

    init(pairs: [[String]]) {
        for pair in pairs where pair.count == 2 { set(pair[0], pair[1]) }
    }

    /// The campaign parameters OpenRev reads: utm_*, ref, via, source and the ad networks' click ids.
    var campaign: [[String]] {
        pairs.filter { Self.isCampaign($0.name) }.map { [$0.name, $0.value] }
    }

    private static let campaignNames: Set<String> = [
        "ref", "via", "source", "gclid", "gbraid", "wbraid", "msclkid", "fbclid", "ttclid", "li_fat_id", "twclid",
        "sccid", "epik", "rdt_cid",
    ]

    private static func isCampaign(_ name: String) -> Bool {
        if campaignNames.contains(name) { return true }
        guard name.hasPrefix("utm_") else { return false }
        let rest = name.utf8.dropFirst(4)
        return !rest.isEmpty && rest.allSatisfy { (UInt8(ascii: "a")...UInt8(ascii: "z")).contains($0) }
    }

    /// "?utm_source=a%26b", or nothing without parameters.
    var queryString: String {
        pairs.isEmpty ? "" : "?" + pairs.map { "\(Self.encode($0.name))=\(Self.encode($0.value))" }.joined(separator: "&")
    }

    private static func decode(_ text: Substring) -> String {
        let bytes = Array(text.utf8)
        var out: [UInt8] = []
        out.reserveCapacity(bytes.count)
        var i = 0
        while i < bytes.count {
            if bytes[i] == UInt8(ascii: "%"), i + 2 < bytes.count, let high = hex(bytes[i + 1]), let low = hex(bytes[i + 2]) {
                out.append(high << 4 | low)
                i += 3
            } else {
                out.append(bytes[i] == UInt8(ascii: "+") ? UInt8(ascii: " ") : bytes[i])
                i += 1
            }
        }
        return String(decoding: out, as: UTF8.self)
    }

    private static func hex(_ byte: UInt8) -> UInt8? {
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): return byte - UInt8(ascii: "0")
        case UInt8(ascii: "a")...UInt8(ascii: "f"): return byte - UInt8(ascii: "a") + 10
        case UInt8(ascii: "A")...UInt8(ascii: "F"): return byte - UInt8(ascii: "A") + 10
        default: return nil
        }
    }

    private static func encode(_ text: String) -> String {
        var out = ""
        for byte in text.utf8 {
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "-"), UInt8(ascii: "_"), UInt8(ascii: "."), UInt8(ascii: "*"):
                out.unicodeScalars.append(Unicode.Scalar(byte))
            case UInt8(ascii: " "):
                out += "+"
            default:
                out += "%" + (byte < 16 ? "0" : "") + String(byte, radix: 16, uppercase: true)
            }
        }
        return out
    }
}

/// An install referrer's parameters. Some installs get it encoded a second time, so there's no "=" in it.
func installReferrerParameters(_ referrer: String) -> Parameters {
    Parameters(query: referrer.contains("=") ? referrer : referrer.removingPercentEncoding ?? referrer)
}
