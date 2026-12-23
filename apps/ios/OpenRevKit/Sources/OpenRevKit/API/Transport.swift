import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Sends requests: over the network, or to the demo.
public protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct NetworkTransport: Transport {
    private let owner: SessionOwner
    private var session: URLSession { owner.session }

    /// A session lives until it's told to end, so this ends it with the last copy of the transport.
    private final class SessionOwner: Sendable {
        let session: URLSession
        init(_ session: URLSession) { self.session = session }
        deinit { session.finishTasksAndInvalidate() }
    }

    /// OpenRev lets one database query run for 30 seconds, and a report can need a few: giving up earlier would throw
    /// away answers that are about to come.
    public init(timeout: TimeInterval = 60) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout * 2
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpMaximumConnectionsPerHost = 6
        // Redirects come back as answers. Following one could hand the key to another server.
        owner = SessionOwner(URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil))
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, response)
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
