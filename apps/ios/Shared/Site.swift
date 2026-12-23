import Foundation
import OpenRevKit
import SwiftUI

/// A website, and how to read it.
nonisolated struct Site: Identifiable, Hashable, Sendable {
    let account: Account
    let website: Website
    let client: Client

    var id: String { "\(account.id)/\(website.id)" }
    /// A website key only knows its own website, and the server doesn't need to be told.
    var websiteID: String? { account.kind == .website ? nil : website.id }
    var timeZone: TimeZone { website.timeZone }
    var currency: String { website.currency }
    /// Opens the app at this website.
    var link: URL? { URL(string: "openrev://site/")?.appending(path: id) }

    static func == (a: Site, b: Site) -> Bool { a.account == b.account && a.website == b.website }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }

    func scope(_ period: Period, _ filters: [Filter] = []) -> Scope { Scope(websiteID: websiteID, period: period, filters: filters) }

    /// What views see before a website is chosen: never on screen.
    static let placeholder = Site(
        account: Account(id: "none", address: DemoTransport.address, kind: .demo, websites: []),
        website: Website(id: "none", domain: "", name: "", timeZone: .gmt, currency: "USD"),
        client: Client(address: DemoTransport.address, token: "", transport: DemoTransport.shared))
}

nonisolated extension AccountStore {
    /// Set in Config/App.xcconfig. The app and its widgets share the accounts through it.
    static let group = Bundle.main.object(forInfoDictionaryKey: "AppGroup") as? String ?? ""

    static func live(transport: any Transport = NetworkTransport()) -> AccountStore {
        let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) ?? URL.applicationSupportDirectory
        return AccountStore(
            folder: shared.appending(path: "Accounts"), cacheFolder: .cachesDirectory.appending(path: "Answers"),
            // Caches aren't backed up, and neither is this one.
            glanceFolder: shared.appending(path: "Library/Caches/Glances"), secrets: Keychain(group: group), transport: transport)
    }

    func sites(of accounts: [Account]) -> [Site] {
        accounts.flatMap { account in account.websites.map { Site(account: account, website: $0, client: client(for: account, website: $0)) } }
    }

    func sites() -> [Site] { sites(of: load()) }

    /// Until someone chooses one: the website they looked at last.
    func usual(of sites: [Site]) -> Site? { sites.first { $0.id == lastSite } ?? sites.first }
}

nonisolated enum Phrase {
    /// `1 visitor`, `2 visitors`, `12.4K visitors`.
    static func visitors(_ count: Int, _ formats: Formats, compact: Bool = true) -> String {
        count == 1 ? String(localized: "1 visitor") : String(localized: "\(formats.count(count, compact: compact)) visitors")
    }

    static func customers(_ count: Int, _ formats: Formats) -> String {
        count == 1 ? String(localized: "1 customer") : String(localized: "\(formats.count(count)) customers")
    }

    static func visits(_ count: Int, _ formats: Formats) -> String {
        count == 1 ? String(localized: "1 visit") : String(localized: "\(formats.count(count)) visits")
    }
}

nonisolated extension Color {
    /// Money is always this green, and nothing else is.
    static let money = Color("Money")

    /// The color of someone or something without a picture, always the same for a name.
    static func named(_ name: String) -> Color {
        let hash = name.unicodeScalars.reduce(UInt32(7)) { $0 &* 31 &+ $1.value }
        return Color(hue: Double(hash % 360) / 360, saturation: 0.55, brightness: 0.72)
    }
}

/// A website's first letter, where its icon would be.
struct SiteLetter: View {
    let name: String
    var body: some View {
        GeometryReader { box in
            Text(name.first.map { String($0).uppercased() } ?? "•")
                .font(.system(size: box.size.height * 0.56, weight: .bold, design: .rounded))
                .foregroundStyle(.white)
                .frame(width: box.size.width, height: box.size.height)
                .background(Color.named(name).gradient)
        }
    }
}
