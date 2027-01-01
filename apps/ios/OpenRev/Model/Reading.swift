import OpenRevKit
import SwiftUI

/// Reads while a view is on screen. The reading itself is in OpenRevKit, where Linux can test it.
private struct ReadingModifier<Value: Decodable & Sendable>: ViewModifier {
    let reading: Reading<Value>
    let endpoint: Endpoint<Value>?
    let interval: Duration?

    @Environment(\.site) private var site
    @Environment(\.scenePhase) private var scenePhase
    @Environment(WindowModel.self) private var window

    private struct Trigger: Hashable {
        let endpoint: Endpoint<Value>?
        let site: String
        let key: String
        let refreshes: Int
        let isActive: Bool
    }

    func body(content: Content) -> some View {
        content.task(id: Trigger(endpoint: endpoint, site: site.id, key: site.client.cacheID, refreshes: window.refreshes, isActive: scenePhase != .background)) {
            guard scenePhase != .background, let endpoint else { return }
            await reading.read(endpoint, from: site.client, in: site.timeZone)
            guard let interval else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: interval) } catch { return }
                await reading.read(endpoint, from: site.client, in: site.timeZone)
            }
        }
    }
}

extension View {
    /// Reads `endpoint` while this view is on screen: when it appears, changes or is refreshed, and every `interval`.
    func reading<Value>(_ reading: Reading<Value>, _ endpoint: Endpoint<Value>?, every interval: Duration? = nil) -> some View {
        modifier(ReadingModifier(reading: reading, endpoint: endpoint, interval: interval))
    }
}
