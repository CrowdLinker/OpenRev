#if DEBUG
import Foundation
import OpenRevKit
import SwiftUI

/// How UI tests start the app: with nothing saved, and already connected when they aren't about connecting.
enum Testing {
    static var look: ColorScheme? { ProcessInfo.processInfo.environment["LOOK"].map { $0 == "dark" ? .dark : .light } }

    static func model() -> AppModel? {
        let environment = ProcessInfo.processInfo.environment
        guard ProcessInfo.processInfo.arguments.contains("-ui-testing") else { return nil }
        let folder = URL.temporaryDirectory.appending(path: "ui-testing")
        if environment["KEEP"] == nil { try? FileManager.default.removeItem(at: folder) }
        let defaults = UserDefaults(suiteName: "ui-testing")!
        if environment["KEEP"] == nil { defaults.removePersistentDomain(forName: "ui-testing") }
        let store = AccountStore(folder: folder, cacheFolder: folder.appending(path: "answers"), secrets: Keychain(group: AppModel.group),
            transport: environment["BROKEN"] == nil ? NetworkTransport() : Broken())
        let app = AppModel(store: store, defaults: defaults)
        if environment["DEMO"] != nil { app.addDemo() }
        if let url = environment["SERVER_URL"], let token = environment["SERVER_TOKEN"], let sites = environment["SERVER_SITES"],
            let address = try? ServerAddress.candidates(for: url).first, let websites = try? JSONDecoder().decode([Website].self, from: Data(sites.utf8)) {
            _ = try? app.add(Account(address: address, kind: token.hasPrefix("ort_") ? .person : .website, websites: websites), token: token)
        }
        return app
    }

    /// A network without a connection.
    nonisolated private struct Broken: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) { throw URLError(.notConnectedToInternet) }
    }
}
#endif
