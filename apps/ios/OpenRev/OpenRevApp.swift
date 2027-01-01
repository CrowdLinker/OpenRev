import OpenRevKit
import SwiftUI

@main
struct OpenRevApp: App {
    @State private var app: AppModel

    init() {
        #if DEBUG
        let app = UITesting.model() ?? .live()
        #else
        let app = AppModel.live()
        #endif
        _app = State(initialValue: app)
    }

    var body: some Scene {
        WindowGroup {
            #if DEBUG
            if UITesting.showsWidgets { WidgetGallery().environment(app) } else { RootView().environment(app) }
            #else
            RootView().environment(app)
            #endif
        }
        .commands { AppCommands() }
    }
}

/// The keyboard on iPad.
struct AppCommands: Commands {
    @FocusedValue(\.window) private var window

    var body: some Commands {
        CommandGroup(replacing: .appSettings) {
            Button("Settings…") { window?.sheet = .settings }.keyboardShortcut(",").disabled(window == nil)
        }
        CommandMenu("Show") {
            // "More" only exists on the iPhone. The digits are enough for the first nine.
            ForEach(Array(AppSection.allCases.filter { $0 != .more }.enumerated()), id: \.element) { index, section in
                Button { window?.section = section } label: { Text(section.title) }
                    .keyboardShortcut(index < 9 ? KeyboardShortcut(KeyEquivalent(Character(String(index + 1)))) : nil).disabled(window == nil)
            }
            Divider()
            Button("Refresh") { window?.refresh() }.keyboardShortcut("r").disabled(window == nil)
            Button("Websites") { window?.sheet = .websites }.keyboardShortcut("k").disabled(window == nil)
            Button("Find a visitor") {
                window?.section = .visitors
                window?.isSearching = true
            }
            .keyboardShortcut("f").disabled(window == nil)
        }
        CommandMenu("Period") {
            period(.today, "t")
            period(.last7Days, "7")
            period(.last30Days, "0")
            period(.last12Months, "y")
        }
    }

    private func period(_ period: Period, _ key: KeyEquivalent) -> some View {
        Button(period.title) { window.map { $0.settings(for: $0.section).choose(period) } }.keyboardShortcut(key, modifiers: [.command, .option]).disabled(window == nil)
    }
}
