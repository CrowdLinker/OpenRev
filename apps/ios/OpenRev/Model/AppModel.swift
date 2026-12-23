import Foundation
import Observation
import OpenRevKit

/// A website, and how to read it.
struct Site: Identifiable, Hashable {
    let account: Account
    let website: Website
    let client: Client

    var id: String { "\(account.id)/\(website.id)" }
    /// A website key only knows its own website, and the server doesn't need to be told.
    var websiteID: String? { account.kind == .website ? nil : website.id }
    var timeZone: TimeZone { website.timeZone }
    var currency: String { website.currency }

    static func == (a: Site, b: Site) -> Bool { a.account == b.account && a.website == b.website }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }

    func scope(_ period: Period, _ filters: [Filter] = []) -> Scope { Scope(websiteID: websiteID, period: period, filters: filters) }

    /// What views see before a website is chosen: never on screen.
    static let placeholder = Site(
        account: Account(id: "none", address: DemoTransport.address, kind: .demo, websites: []),
        website: Website(id: "none", domain: "", name: "", timeZone: .gmt, currency: "USD"),
        client: Client(address: DemoTransport.address, token: "", transport: DemoTransport.shared))
}

/// Everything all windows share: the accounts and what the app learned about them.
@Observable final class AppModel {
    /// Set in Config/App.xcconfig.
    static let group = Bundle.main.object(forInfoDictionaryKey: "AppGroup") as? String ?? ""

    let store: AccountStore
    private(set) var accounts: [Account] = []
    private(set) var sites: [Site] = []
    /// Websites whose revenue this person can't see. Learned from answers, and kept so screens don't jump at the next start.
    private(set) var withoutRevenue: Set<String>

    private let defaults: UserDefaults
    private static let withoutRevenueKey = "withoutRevenue"
    private static let lastSiteKey = "lastSite"

    /// The website a new window starts with. iOS restores the windows it knows, but not always.
    var lastSite: String? {
        get { defaults.string(forKey: Self.lastSiteKey) }
        set { defaults.set(newValue, forKey: Self.lastSiteKey) }
    }

    init(store: AccountStore, defaults: UserDefaults) {
        self.store = store
        self.defaults = defaults
        withoutRevenue = Set(defaults.stringArray(forKey: Self.withoutRevenueKey) ?? [])
        accounts = store.load()
        listSites()
        Task { [store] in await store.finishSigningOut() }
    }

    static func live() -> AppModel {
        let files = FileManager.default
        let shared = files.containerURL(forSecurityApplicationGroupIdentifier: group) ?? URL.applicationSupportDirectory
        let store = AccountStore(folder: shared.appending(path: "Accounts"), cacheFolder: .cachesDirectory.appending(path: "Answers"), secrets: Keychain(group: group))
        return AppModel(store: store, defaults: .standard)
    }

    private func listSites() {
        sites = accounts.flatMap { account in
            let client = store.client(for: account)
            return account.websites.map { Site(account: account, website: $0, client: client) }
        }
    }

    private func changed() {
        store.save(accounts)
        listSites()
    }

    func site(_ id: String?) -> Site? { sites.first { $0.id == id } }

    // MARK: Accounts

    /// Adds an account, and returns its first website. Connecting the same server again replaces its key.
    @discardableResult
    func add(_ account: Account, token: String) throws -> Site? {
        let same = accounts.first { $0.address == account.address && $0.kind == account.kind && $0.kind == .person }
        let oldToken = same.flatMap(store.token)
        let isSameKey = oldToken == token
        let account = Account(
            id: same?.id ?? account.id, address: account.address, kind: account.kind, isPaired: account.isPaired || (isSameKey && same?.isPaired == true),
            keyID: isSameKey ? same?.keyID ?? account.keyID : account.keyID, websites: account.websites)
        try store.keep(token, for: account)
        if let same, !isSameKey {
            forgetRevenue(of: same)
            if same.isPaired, let oldToken { store.signOutLater(oldToken, at: same.address) }
            Task { [store] in
                await store.forgetAnswers(of: same)
                await store.finishSigningOut()
            }
        }
        if let index = accounts.firstIndex(where: { $0.id == account.id }) { accounts[index] = account } else { accounts.append(account) }
        changed()
        return sites.first { $0.account.id == account.id }
    }

    @discardableResult
    func addDemo() -> Site? {
        if !accounts.contains(where: { $0.kind == .demo }) {
            accounts.append(Account(id: Account.demoID, address: DemoTransport.address, kind: .demo, websites: DemoTransport.websites))
            changed()
        }
        return sites.first { $0.account.kind == .demo }
    }

    func remove(_ account: Account) {
        // The server may be out of reach now: the token is deleted there as soon as it isn't.
        if account.isPaired, let token = store.token(of: account) { store.signOutLater(token, at: account.address) }
        accounts.removeAll { $0.id == account.id }
        changed()
        forgetRevenue(of: account)
        Task { [store] in
            await store.forget(account)
            await store.finishSigningOut()
        }
    }

    private func forgetRevenue(of account: Account) {
        withoutRevenue = withoutRevenue.filter { !$0.hasPrefix(account.id + "/") }
        defaults.set(Array(withoutRevenue), forKey: Self.withoutRevenueKey)
    }

    /// Websites come and go on the server.
    func refreshWebsites() async {
        for account in accounts where account.kind != .demo {
            guard let websites = try? await store.client(for: account).load(.websites()).value.items, !websites.isEmpty,
                let index = accounts.firstIndex(where: { $0.id == account.id }), accounts[index].websites != websites
            else { continue }
            accounts[index].websites = websites
            changed()
        }
    }

    // MARK: Revenue

    func seesRevenue(_ site: Site) -> Bool { !withoutRevenue.contains(site.id) }

    func learned(_ metrics: Metrics, about site: Site) {
        let hidden = metrics.revenue == nil
        guard hidden != withoutRevenue.contains(site.id) else { return }
        if hidden { withoutRevenue.insert(site.id) } else { withoutRevenue.remove(site.id) }
        defaults.set(Array(withoutRevenue), forKey: Self.withoutRevenueKey)
    }
}
