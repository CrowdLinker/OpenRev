import Foundation

/// Why a server couldn't be added.
public enum ConnectionProblem: Error, Hashable, Sendable {
    case emptyAddress
    case badAddress
    /// Something answered, but it isn't OpenRev.
    case notOpenRev(host: String)
    /// A sign-in page of something in front of OpenRev answered.
    case behindSignIn(host: String)
    case tooOld(version: String, needed: String)
    case unreachable(host: String)
    case offline
    case badCertificate(host: String)
    case notAToken
    case tokenRefused
    case pairingFailed(message: String)
    /// An OpenRev from before codes existed.
    case pairingUnknown
    /// The key works, but there's nothing to show yet.
    case noWebsites
}

/// Why a report couldn't be loaded.
public enum LoadProblem: Error, Hashable, Sendable {
    case offline
    /// No answer, or none in time.
    case unreachable
    case timedOut
    /// The token was deleted, or its owner's account.
    case signedOut
    /// The person can no longer see this website, or not its revenue.
    case notAllowed(message: String)
    case notFound(message: String)
    case busy
    case server(message: String)
    /// The answer isn't what this version of the app understands.
    case unreadable
}

extension LoadProblem {
    /// Whether trying again could help without the person doing something first.
    public var isTemporary: Bool {
        switch self {
        case .offline, .unreachable, .timedOut, .busy, .server: true
        case .signedOut, .notAllowed, .notFound, .unreadable: false
        }
    }
}
