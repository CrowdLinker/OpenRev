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
    /// Asks for the running A/B tests and flags, and calls `done` once, on any thread. The request names nobody.
    func tests(_ query: String, done: @escaping @Sendable (Data?) -> Void)
}

final class HTTPTransport: Transport {
    private let endpoint: URL
    private let websiteId: String
    private let userAgent: String
    private let session: URLSession

    init(endpoint: URL, websiteId: String, userAgent: String) {
        self.endpoint = endpoint
        self.websiteId = websiteId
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

    func tests(_ query: String, done: @escaping @Sendable (Data?) -> Void) {
        let address = endpoint.deletingLastPathComponent().appendingPathComponent("tests").appendingPathComponent(websiteId)
        guard let url = URL(string: address.absoluteString + query) else { return done(nil) }
        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        session.dataTask(with: request) { data, response, _ in
            done((response as? HTTPURLResponse)?.statusCode == 200 ? data : nil)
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
