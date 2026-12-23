#if canImport(SwiftUI)
import SwiftUI

extension View {
    /// Records a screen each time this view appears, and when `name` changes while it's visible.
    ///
    ///     SettingsView().openRevScreen("Settings")
    public func openRevScreen(_ name: String) -> some View {
        modifier(ScreenModifier(name: name))
    }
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
