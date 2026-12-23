import OpenRev
import SwiftUI

@main
struct LittleLibraryApp: App {
    init() {
        let environment = ProcessInfo.processInfo.environment  // set by run-demo.sh
        if let host = environment["OPENREV_HOST"] { UserDefaults.standard.set(host, forKey: "host") }
        if let id = environment["OPENREV_WEBSITE_ID"] { UserDefaults.standard.set(id, forKey: "websiteId") }
        Self.startOpenRev()
    }

    /// In your app, write the address and the website id here. The sample asks for them on its first screen.
    static func startOpenRev() {
        guard let host = UserDefaults.standard.string(forKey: "host"), let id = UserDefaults.standard.string(forKey: "websiteId") else { return }
        OpenRev.start(host: host, websiteId: id, debug: true)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .onOpenURL { OpenRev.handleURL($0) }
        }
        #if os(macOS)
        .defaultSize(width: 480, height: 640)
        #endif
    }
}
