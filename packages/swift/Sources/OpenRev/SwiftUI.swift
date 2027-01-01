#if canImport(SwiftUI)
import SwiftUI

extension View {
    /// Records a screen each time this view appears, and when `name` changes while it's visible.
    ///
    ///     SettingsView().openRevScreen("Settings")
    public func openRevScreen(_ name: String) -> some View {
        modifier(ScreenModifier(name: name))
    }

    /// Counts whoever sees this view for an A/B test. Put it on the part that differs, in both versions.
    ///
    ///     Text(OpenRev.version(of: "paywall-headline") == "new" ? "Read as much as you like" : "Subscribe")
    ///         .openRevSeen("paywall-headline")
    public func openRevSeen(_ key: String) -> some View {
        onAppear { OpenRev.seen(key) }
    }
}

/// Whether a flag is on. The view is drawn again when that changes.
///
///     @OpenRevFlag("new-search") private var newSearch
@MainActor
@propertyWrapper
public struct OpenRevFlag: DynamicProperty {
    @StateObject private var changes = TestChanges()
    private let key: String

    public init(_ key: String) { self.key = key }

    public var wrappedValue: Bool { OpenRev.isOn(key) }
}

private final class TestChanges: ObservableObject, @unchecked Sendable {
    private var observer: (any NSObjectProtocol)?

    init() {
        observer = NotificationCenter.default.addObserver(forName: OpenRev.testsChanged, object: nil, queue: nil) { [weak self] _ in
            self?.objectWillChange.send()
        }
    }

    deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }
}

private struct ScreenModifier: ViewModifier {
    let name: String

    func body(content: Content) -> some View {
        content
            .onAppear { OpenRev.screen(name) }
            .onChange(of: name) { OpenRev.screen($0) }
    }
}
#endif
