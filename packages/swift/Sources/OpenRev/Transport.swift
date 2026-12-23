import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// What came back for an event.
enum Answer: Sendable {
    case response(status: Int, body: Data, retryAfter: Double?)
    /// The request never reached a server.
    case offline
    /// The connection broke or timed out: the server may have the event.
    case lost

    var isLost: Bool { if case .lost = self { return true } else { return false } }
}

protocol Transport: Sendable {
    /// Sends one event, and calls `done` once, on any thread.
    func send(_ body: Data, done: @escaping @Sendable (Answer) -> Void)
}

final class HTTPTransport: Transport {
    private let endpoint: URL
    private let userAgent: String
    private let session: URLSession

    init(endpoint: URL, userAgent: String) {
        self.endpoint = endpoint
        self.userAgent = userAgent
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 30
        session = URLSession(configuration: configuration, delegate: Redirects(), delegateQueue: nil)
    }

    func send(_ body: Data, done: @escaping @Sendable (Answer) -> Void) {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("text/plain", forHTTPHeaderField: "Content-Type")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        session.dataTask(with: request) { data, response, error in
            if let response = response as? HTTPURLResponse, error == nil {
                let retryAfter = response.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init).flatMap { $0.isFinite ? $0 : nil }
                done(.response(status: response.statusCode, body: data ?? Data(), retryAfter: retryAfter))
            } else {
                done(Self.neverSent(error) ? .offline : .lost)
            }
        }.resume()
    }

    /// Most redirects turn the POST into a GET, which would lose the event: it's kept for later instead.
    private final class Redirects: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
        ) {
            completionHandler(request.httpMethod == "POST" ? request : nil)
        }
    }

    private static func neverSent(_ error: (any Error)?) -> Bool {
        switch (error as? URLError)?.code {
        case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed,
            .internationalRoamingOff, .callIsActive, .secureConnectionFailed, .serverCertificateUntrusted,
            .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot, .badURL,
            .unsupportedURL, .appTransportSecurityRequiresSecureConnection:
            return true
        default:
            return false
        }
    }
}
