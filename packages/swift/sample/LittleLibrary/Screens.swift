import OpenRev
import SwiftUI

private let books = ["Moby-Dick", "Middlemarch", "Dracula"]

private enum Route: Hashable {
    case book(String)
    case paywall
}

struct RootView: View {
    @AppStorage("host") private var host = ""
    @AppStorage("user") private var user = ""
    @State private var path: [Route] = []
    /// A form for the app, from OpenRev: run-demo.sh says which.
    private let form = ProcessInfo.processInfo.environment["OPENREV_DEMO_FORM"] ?? ""
    @State private var asking = false

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if host.isEmpty {
                    ConnectView()
                } else if user.isEmpty {
                    WelcomeView { signUp("usr-" + UUID().uuidString.prefix(8).lowercased()) }
                } else {
                    LibraryView { open($0) }
                }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .book(let title): BookView(title: title) { path.append(.paywall) }
                case .paywall: PaywallView()
                }
            }
        }
        .openRevForm(form, isPresented: $asking)
        .task {
            await demo()
            asking = !form.isEmpty
        }
    }

    private func signUp(_ id: String) {
        user = id
        OpenRev.identify(userId: id, email: "\(id)@example.com", properties: ["plan": "free"])
        OpenRev.track("signed_up")
    }

    private func open(_ title: String) {
        path.append(.book(title))
        OpenRev.track("book_opened", ["title": title])
    }

    /// Uses the app the way run-demo.sh expects, so the same events are made on every platform.
    private func demo() async {
        guard let id = ProcessInfo.processInfo.environment["OPENREV_DEMO_USER"], user.isEmpty else { return }
        func pause(_ seconds: UInt64) async { try? await Task.sleep(nanoseconds: seconds * 1_000_000_000) }
        // The link that opens the app comes in now: run-demo.sh sends it.
        if let link = ProcessInfo.processInfo.environment["OPENREV_DEMO_LINK"].flatMap(URL.init) { OpenRev.handleURL(link) }
        await pause(3)
        signUp(id)
        await pause(2)
        open(books[0])
        await pause(2)
        path.append(.paywall)
        await pause(2)
        OpenRev.track("subscribed", ["plan": "pro"])
        // Not a fixed pause: run-demo.sh cuts the network when it has seen "subscribed", however slow the machine is.
        while await testServer("demo")?.contains("\"down\"") != true { await pause(1) }
        OpenRev.track("read_offline")
        while await testServer("demo?done=\(id)") == nil { await pause(1) }
    }

    /// Asks scripts/sdk-e2e.mjs, which answers this also while it cuts the connections to OpenRev.
    private func testServer(_ path: String) async -> String? {
        guard let url = URL(string: "\(host)/e2e/\(path)"), let (data, _) = try? await URLSession.shared.data(from: url) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
}

private struct ConnectView: View {
    @State private var host = "http://localhost:3000"
    @State private var websiteId = ""

    var body: some View {
        Page(title: "Connect to OpenRev") {
            TextField("Address", text: $host)
            TextField("Website id", text: $websiteId)
            Text("Add the app id com.example.openrev.sample in Settings → Tracking code first.").font(.footnote)
            Button("Connect") {
                UserDefaults.standard.set(websiteId, forKey: "websiteId")
                UserDefaults.standard.set(host, forKey: "host")
                LittleLibraryApp.startOpenRev()
            }
            .disabled(websiteId.isEmpty || !(host.hasPrefix("http://") || host.hasPrefix("https://")))
        }
        .textFieldStyle(.roundedBorder)
    }
}

private struct WelcomeView: View {
    let signUp: () -> Void

    var body: some View {
        Page(title: "Little Library") {
            Text("Three books, and nothing else.")
            Button("Create an account", action: signUp)
        }
        .openRevScreen("Welcome")
    }
}

private struct LibraryView: View {
    let open: (String) -> Void

    var body: some View {
        Page(title: "Library") {
            ForEach(books, id: \.self) { title in Button(title) { open(title) } }
            Button("Don't track me") { OpenRev.optOut() }.padding(.top)
        }
        .openRevScreen("Library")
    }
}

private struct BookView: View {
    let title: String
    let buy: () -> Void

    var body: some View {
        Page(title: title) {
            Text("The first chapter is free.")
            Button("Read the rest", action: buy)
        }
        // The kind of screen, not the book: the title goes in the goal.
        .openRevScreen("Library/Book")
    }
}

private struct PaywallView: View {
    @State private var bought = false

    var body: some View {
        Page(title: "Pro") {
            Text(bought ? "Thank you. Enjoy the books." : "Every book, for $29.")
            // A real app buys with StoreKit, and its backend sends the payment to OpenRev: see the guide.
            Button("Subscribe") {
                bought = true
                OpenRev.track("subscribed", ["plan": "pro"])
            }
            .disabled(bought)
        }
        .openRevScreen("Paywall")
    }
}

private struct Page<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(.largeTitle.bold())
            content
            Spacer()
        }
        .buttonStyle(.bordered)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(24)
    }
}
