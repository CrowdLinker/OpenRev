import OpenRevKit
import SwiftUI
import WebKit

/// Plays a recording or shows a heatmap, with the page of OpenRev's that does it on every phone (docs/api/player.md).
///
/// What's in a recording comes from a visitor's browser, and anyone could send a made-up one. So the page belongs to no
/// address, can go nowhere, keeps nothing and never gets the key: the app hands it each file it asks for.
struct PlayerView: View {
    let watched: Watched
    let currency: String
    @Environment(\.colorScheme) private var look
    @Environment(\.scenePhase) private var phase
    @State private var hasFailed = false
    @State private var attempt = 0

    var body: some View {
        Group {
            if hasFailed {
                ContentUnavailableView {
                    Label("This couldn't be shown", systemImage: "play.slash")
                } description: {
                    Text("Try again. If it happens every time, this device may need an update.")
                } actions: {
                    Button("Try again") {
                        attempt += 1
                        hasFailed = false
                    }
                    .buttonStyle(.bordered)
                }
            } else {
                PlayerPage(watched: watched, currency: currency, isDark: look == .dark, isActive: phase == .active) { hasFailed = true }
                    .id(attempt)
                    .ignoresSafeArea(edges: .bottom)
            }
        }
        // iOS saves a picture of the screen for its app switcher.
        .hiddenInSwitcher()
        .accessibilityIdentifier("player")
    }
}

extension View {
    /// For screens of which nothing may be kept on the device, not even the picture iOS makes of an app that's left.
    func hiddenInSwitcher() -> some View { modifier(HiddenInSwitcher()) }
}

private struct HiddenInSwitcher: ViewModifier {
    @Environment(\.scenePhase) private var phase
    func body(content: Content) -> some View {
        content.overlay { if phase != .active { Color.page.ignoresSafeArea() } }
    }
}

private struct PlayerPage: UIViewRepresentable {
    let watched: Watched
    let currency: String
    let isDark: Bool
    let isActive: Bool
    let failed: () -> Void

    func makeCoordinator() -> Player { Player(watched, currency: currency, isDark: isDark, failed: failed) }
    func makeUIView(context: Context) -> WKWebView { context.coordinator.view }
    func updateUIView(_ view: WKWebView, context: Context) { context.coordinator.update(isDark: isDark, isActive: isActive) }
    static func dismantleUIView(_ view: WKWebView, coordinator: Player) { coordinator.end() }
}

private final class Player: NSObject, WKNavigationDelegate, WKUIDelegate {
    /// The web view holds on to who gets its messages, so that isn't the player itself.
    private final class Messages: NSObject, WKScriptMessageHandler {
        weak var player: Player?
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            // Only the page itself: what it shows is in a frame.
            guard message.frameInfo.isMainFrame, let text = message.body as? String else { return }
            player?.said(text)
        }
    }

    private struct Said: Decodable {
        let type: String
        let name: String?
    }

    let view: WKWebView
    private let watched: Watched
    private let currency: String
    private var isDark: Bool
    private let failed: () -> Void
    private var hasLoaded = false
    private var isOpen = false
    private var isActive = true
    private var patience: Task<Void, Never>?
    private var files: [Task<Void, Never>] = []

    init(_ watched: Watched, currency: String, isDark: Bool, failed: @escaping () -> Void) {
        (self.watched, self.currency, self.isDark, self.failed) = (watched, currency, isDark, failed)
        let messages = Messages()
        let configuration = WKWebViewConfiguration()
        // In memory, and gone with the screen: no cookies, no storage, no cache.
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(messages, name: "openrev")
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.allowsInlineMediaPlayback = true
        configuration.dataDetectorTypes = []
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        messages.player = self
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsLinkPreview = false
        view.allowsBackForwardNavigationGestures = false
        view.isOpaque = false
        view.backgroundColor = .systemGroupedBackground
        view.scrollView.backgroundColor = .systemGroupedBackground
        view.scrollView.contentInsetAdjustmentBehavior = .never
        // The page scrolls inside itself: around it there's nothing to move.
        view.scrollView.isScrollEnabled = false
        load()
    }

    private func load() {
        guard let page = Bundle.main.url(forResource: "openrev-player", withExtension: "html"), let html = try? String(contentsOf: page, encoding: .utf8) else { return giveUp() }
        view.loadHTMLString(html, baseURL: nil)
        patience = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(12)) } catch { return }
            self?.giveUp()
        }
    }

    private func giveUp() {
        patience?.cancel()
        // Not while the view is being made.
        Task { [failed] in failed() }
    }

    func update(isDark: Bool, isActive: Bool) {
        if isDark != self.isDark {
            self.isDark = isDark
            if isOpen { view.evaluateJavaScript("openrevPlayer.theme(\(Self.literal(isDark ? "dark" : "light")))", completionHandler: nil) }
        }
        self.isActive = isActive
        if !isActive, isOpen { view.evaluateJavaScript("openrevPlayer.pause()", completionHandler: nil) }
    }

    func end() {
        patience?.cancel()
        for file in files { file.cancel() }
        view.configuration.userContentController.removeAllScriptMessageHandlers()
        view.stopLoading()
    }

    private func said(_ text: String) {
        guard let message = try? JSONDecoder().decode(Said.self, from: Data(text.utf8)) else { return }
        switch message.type {
        case "ready":
            guard !isOpen else { return }
            guard let input = try? watched.opening(isDark: isDark, currency: currency) else { return giveUp() }
            isOpen = true
            patience?.cancel()
            view.evaluateJavaScript("openrevPlayer.open(JSON.parse(\(Self.literal(input))))", completionHandler: nil)
            // Somebody left while the page was loading: nothing plays while nobody looks.
            if !isActive { view.evaluateJavaScript("openrevPlayer.pause()", completionHandler: nil) }
        case "file":
            guard isOpen, let name = message.name else { return }
            files.append(
                Task { [weak self, watched] in
                    let data = await watched.file(name)
                    guard !Task.isCancelled else { return }
                    self?.view.evaluateJavaScript("openrevPlayer.file(\(Self.literal(name)), \(data.map { Self.literal($0.base64EncodedString()) } ?? "null"))", completionHandler: nil)
                })
        default: break
        }
    }

    /// Text as JavaScript reads it: JSON's strings are its own.
    private static func literal(_ text: String) -> String { (try? JSONEncoder().encode(text)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\"" }

    // MARK: Where it may go: nowhere

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let target = navigationAction.targetFrame, navigationAction.request.url?.scheme == "about" else { return .cancel }
        // The frames that recorded pages are drawn in.
        guard target.isMainFrame else { return .allow }
        defer { hasLoaded = true }
        return hasLoaded ? .cancel : .allow
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision { .deny }

    /// iOS takes the memory of a page that needs too much.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { giveUp() }
}
