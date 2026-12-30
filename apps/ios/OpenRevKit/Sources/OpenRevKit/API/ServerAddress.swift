import Foundation

/// The base address of an OpenRev, path included and without a trailing slash: `https://example.com/analytics`.
public struct ServerAddress: Hashable, Codable, Sendable {
    public let url: URL

    init?(scheme: String, host: String, port: Int?, path: String) {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.host = host
        parts.port = port
        parts.percentEncodedPath = path
        guard let url = parts.url, url.host()?.isEmpty == false else { return nil }
        self.url = url
    }

    public init(from decoder: Decoder) throws { url = try decoder.singleValueContainer().decode(URL.self) }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(url)
    }

    /// `example.com/analytics`: what people call it.
    public var displayName: String {
        let host = url.host(percentEncoded: false) ?? ""
        return (host.contains(":") ? "[\(host)]" : host) + (url.port.map { ":\($0)" } ?? "") + url.path(percentEncoded: false)
    }

    public var isLocal: Bool { Self.isLocal(host: url.host() ?? "") }

    /// `path` as it goes out: names in it are escaped already (`Endpoint.segment`), and escaping them again would change them.
    func appending(_ path: String, query: [URLQueryItem] = []) -> URL {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) ?? URLComponents()
        parts.percentEncodedPath += "/" + path
        if !query.isEmpty {
            parts.queryItems = query
            // `+` means a space to servers, and URLComponents leaves it as it is.
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        return parts.url ?? url
    }

    /// The icon of a referrer, through OpenRev, so the phone doesn't tell anyone else which sites link to you.
    public func favicon(for domain: String) -> URL? {
        guard domain.contains("."), domain.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }) else { return nil }
        return appending("api/favicon/\(domain.lowercased())")
    }

    // MARK: Reading what people type

    /// Where OpenRev could be, given what someone typed or pasted: a bare domain, an address with a path, or the address
    /// of any page of the dashboard. The most specific address comes first.
    public static func candidates(for input: String) throws -> [ServerAddress] {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw ConnectionProblem.emptyAddress }
        guard !text.contains(where: \.isWhitespace) else { throw ConnectionProblem.badAddress }

        var typedScheme: String?
        if let separator = text.range(of: "://") {
            typedScheme = text[..<separator.lowerBound].lowercased()
            guard typedScheme == "https" || typedScheme == "http" else { throw ConnectionProblem.badAddress }
        } else {
            text = "https://" + text
        }
        // Reads international names (bücher.example) too: Foundation turns them into their ASCII form.
        guard let url = URL(string: text), let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
            let host = parts.host?.lowercased(), !host.isEmpty, parts.user == nil, parts.password == nil
        else { throw ConnectionProblem.badAddress }
        let local = isLocal(host: host)
        guard local || host.contains(".") else { throw ConnectionProblem.badAddress }

        // A key must never cross the internet unencrypted, so plain http is only for people's own networks.
        let schemes: [String] =
            switch typedScheme {
            case "http": local ? ["http"] : ["https"]
            case "https": ["https"]
            default: local ? ["http", "https"] : ["https"]
            }
        let segments = parts.percentEncodedPath.split(separator: "/").prefix(6)
        return schemes.flatMap { scheme in
            stride(from: segments.count, through: 0, by: -1).compactMap { count in
                ServerAddress(scheme: scheme, host: host, port: parts.port, path: segments.prefix(count).map { "/" + $0 }.joined())
            }
        }
    }

    /// Addresses that stay on the network the phone is on. iOS allows plain http for these.
    static func isLocal(host: String) -> Bool {
        let host = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") || host == "::1" { return true }
        if host.hasPrefix("fe80:") || (host.contains(":") && (host.hasPrefix("fc") || host.hasPrefix("fd"))) { return true }
        if !host.contains("."), !host.contains(":") { return true }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
        guard octets.count == 4, host.split(separator: ".").count == 4 else { return false }
        switch (octets[0], octets[1]) {
        case (127, _), (10, _), (192, 168), (172, 16...31), (169, 254), (100, 64...127): return true
        default: return false
        }
    }
}

/// `openrev://connect?url=…&code=…`: what the dashboard's QR code says.
public struct PairingLink: Hashable, Sendable, Identifiable {
    public static let scheme = "openrev"
    public let address: String
    public let code: String
    public var id: String { address + code }

    public init?(_ url: URL) {
        guard url.scheme?.lowercased() == Self.scheme, url.host()?.lowercased() == "connect",
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
            let address = items.first(where: { $0.name == "url" })?.value, !address.isEmpty,
            let code = items.first(where: { $0.name == "code" })?.value,
            code.count == 40, code.allSatisfy({ $0.isASCII && $0.isHexDigit })
        else { return nil }
        self.address = address
        self.code = code.lowercased()
    }

    public init?(text: String) {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        self.init(url)
    }
}
