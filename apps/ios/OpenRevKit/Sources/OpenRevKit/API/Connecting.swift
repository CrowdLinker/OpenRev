import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// `0.2.13`. Anything after the numbers (`-beta.1`) is ignored.
public struct ServerVersion: Comparable, Hashable, Sendable, CustomStringConvertible {
    let parts: [Int]
    public let description: String

    public init(_ text: String) {
        description = text
        let numbers = text.drop { $0 == "v" }.prefix { $0.isNumber || $0 == "." }.split(separator: ".").map { Int($0) ?? 0 }
        parts = Array((numbers + [0, 0, 0]).prefix(3))
    }

    public static func < (a: Self, b: Self) -> Bool { a.parts.lexicographicallyPrecedes(b.parts) }
    public static func == (a: Self, b: Self) -> Bool { a.parts == b.parts }
    public func hash(into hasher: inout Hasher) { hasher.combine(parts) }

    /// The first release whose API has everything the app reads.
    public static let oldestSupported = ServerVersion("0.2.0")
}

/// An OpenRev that answered.
public struct ServerInfo: Hashable, Sendable {
    public let address: ServerAddress
    public let version: ServerVersion
}

/// Finds an OpenRev and signs in to it.
public struct Connector: Sendable {
    let transport: any Transport

    public init(transport: any Transport = NetworkTransport(timeout: 12)) { self.transport = transport }

    private struct Health: Decodable {
        let ok: Bool
        let version: String
        let platform: String?
    }

    /// Looks for OpenRev at each address that what was typed could mean.
    public func find(_ input: String) async throws -> ServerInfo {
        var problem: ConnectionProblem?
        for candidate in try ServerAddress.candidates(for: input) {
            switch try await check(candidate) {
            case .success(let info):
                guard info.version >= .oldestSupported else {
                    throw ConnectionProblem.tooOld(version: info.version.description, needed: ServerVersion.oldestSupported.description)
                }
                return info
            case .failure(let found):
                // Something that answered says more than something that didn't, and the first answer more than later ones.
                switch (problem, found) {
                case (nil, _), (.unreachable, _): problem = found
                case (.notOpenRev, .behindSignIn): problem = found
                default: break
                }
                if found == .offline { throw found }
            }
        }
        throw problem ?? .badAddress
    }

    private func check(_ address: ServerAddress, redirects: Int = 0) async throws -> Result<ServerInfo, ConnectionProblem> {
        let host = address.displayName
        var request = URLRequest(url: address.appending("api/health"))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response): (Data, HTTPURLResponse)
        do {
            (data, response) = try await transport.send(request)
        } catch let error as URLError {
            switch error.code {
            case .cancelled: throw CancellationError()
            case .notConnectedToInternet, .dataNotAllowed: return .failure(.offline)
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid:
                return .failure(.badCertificate(host: host))
            default: return .failure(.unreachable(host: host))
            }
        }
        if (300..<400).contains(response.statusCode) {
            // http to https, or a domain that moved: use the new address if it still ends in /api/health.
            guard redirects < 3, let location = response.value(forHTTPHeaderField: "Location"),
                let target = URL(string: location, relativeTo: request.url)?.absoluteURL,
                let parts = URLComponents(url: target, resolvingAgainstBaseURL: true),
                parts.percentEncodedPath.hasSuffix("/api/health"), let targetHost = parts.host, let scheme = parts.scheme,
                scheme == "https" || (scheme == "http" && ServerAddress.isLocal(host: targetHost)),
                let moved = ServerAddress(
                    scheme: scheme, host: targetHost, port: parts.port, path: String(parts.percentEncodedPath.dropLast("/api/health".count)))
            else { return .failure(.behindSignIn(host: host)) }
            return try await check(moved, redirects: redirects + 1)
        }
        if response.statusCode == 200, let health = try? Client.decode(Health.self, data), health.ok {
            return .success(ServerInfo(address: address, version: ServerVersion(health.version)))
        }
        return .failure(response.statusCode == 401 || response.statusCode == 403 ? .behindSignIn(host: host) : .notOpenRev(host: host))
    }

    /// A key as someone pasted it: without the spaces, quotes or `Bearer` around it. Nil if it isn't one.
    public static func token(from input: String) -> String? {
        guard let match = input.firstMatch(of: /ort?_[a-f0-9]{48}(?![a-f0-9])/) else { return nil }
        return String(match.output)
    }

    /// The websites a key can see. Also how a key is checked.
    public func websites(at address: ServerAddress, token: String) async throws -> [Website] {
        do {
            return try await Client(address: address, token: token, transport: transport).load(.websites()).value.items
        } catch LoadProblem.signedOut {
            throw ConnectionProblem.tokenRefused
        } catch LoadProblem.offline {
            throw ConnectionProblem.offline
        } catch is LoadProblem {
            throw ConnectionProblem.unreachable(host: address.displayName)
        }
    }

    private struct Paired: Decodable, Sendable { let token: String }
    private struct PairingError: Decodable {
        struct Detail: Decodable { let message: String? }
        let error: Detail?
    }

    /// Exchanges a one-time code from the dashboard for this phone's own account token.
    public func pair(at address: ServerAddress, code: String, device: String) async throws -> String {
        var request = URLRequest(url: address.appending("api/v1/pair"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["code": code, "device": device])
        let (data, response): (Data, HTTPURLResponse)
        do {
            (data, response) = try await transport.send(request)
        } catch {
            let problem = Client.problem(for: error)
            if problem is CancellationError { throw problem }
            throw problem as? LoadProblem == .offline ? ConnectionProblem.offline : ConnectionProblem.unreachable(host: address.displayName)
        }
        if response.statusCode == 201, let paired = try? Client.decode(Report<Paired>.self, data), let token = Self.token(from: paired.data.token) {
            return token
        }
        // Exchanging a code needs no key: a server that asks for one, or doesn't know the address, is older than codes.
        if [401, 404].contains(response.statusCode) { throw ConnectionProblem.pairingUnknown }
        throw ConnectionProblem.pairingFailed(message: (try? Client.decode(PairingError.self, data))?.error?.message ?? "")
    }
}
