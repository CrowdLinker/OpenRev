import Foundation
import Observation
import OpenRevKit
import WidgetKit

/// Everything all windows share: the accounts and what the app learned about them.
@Observable final class AppModel {
    let store: AccountStore
    private(set) var accounts: [Account] = []
    private(set) var sites: [Site] = []
    /// Websites whose revenue this person can't see. Learned from answers, and kept so screens don't jump at the next start.
    private(set) var withoutRevenue: Set<String>

    /// Decided tests whose result someone has looked at here. Today tells of the others.
    private(set) var openedTests: Set<String>

    private let defaults: UserDefaults
    private static let openedTestsKey = "openedTests"
    private static let withoutRevenueKey = "withoutRevenue"

    /// The website a new window starts with. iOS restores the windows it knows, but not always.
    var lastSite: String? {
        get { store.lastSite }
        set { store.lastSite = newValue }
    }

    init(store: AccountStore, defaults: UserDefaults) {
        self.store = store
        self.defaults = defaults
        withoutRevenue = Set(defaults.stringArray(forKey: Self.withoutRevenueKey) ?? [])
        // Earlier test builds didn't write down which OpenRev a test is from.
        openedTests = Set((defaults.stringArray(forKey: Self.openedTestsKey) ?? []).filter { $0.contains("/") })
        store.forgetKeysOfAnEarlierInstallation()
        accounts = store.load()
        listSites()
    }

    static func live() -> AppModel { AppModel(store: .live(), defaults: .standard) }

    private func listSites() { sites = store.sites(of: accounts) }

    /// Shows widgets what the app knows, so they have something when the server is slow.
    func refreshWidgets() async {
        for site in sites {
            // The demo's visits need more memory than a widget has.
            let glance = site.account.kind == .demo
                ? try? await Glance.load(site.client, websiteID: site.websiteID) : await Glance.saved(site.client, websiteID: site.websiteID)
            guard let glance else { continue }
            if let known = await store.glance(at: site.website, of: site.account), known.date >= glance.date { continue }
            await store.save(glance, of: site.website, in: site.account)
        }
        WidgetCenter.shared.reloadAllTimelines()
    }

    private func changed() {
        store.save(accounts)
        listSites()
        Task { await refreshWidgets() }
    }

    func site(_ id: String?) -> Site? { sites.first { $0.id == id } }

    // MARK: Accounts

    /// Adds an account, in the place of an older one if there is, and returns its first website.
    @discardableResult
    func add(_ account: Account, token: String, replacing same: Account? = nil) throws -> Site? {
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
                await store.forgetAnswers(of: same, forGood: true)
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
        openedTests = openedTests.filter { !$0.hasPrefix(account.id + "/") }
        defaults.set(Array(openedTests), forKey: Self.openedTestsKey)
        Task { [store] in
            await store.forget(account)
            await store.finishSigningOut()
        }
    }

    private func forgetRevenue(of account: Account) {
        withoutRevenue = withoutRevenue.filter { !$0.hasPrefix(account.id + "/") }
        defaults.set(Array(withoutRevenue), forKey: Self.withoutRevenueKey)
    }

    /// Someone opened the app again, perhaps after days.
    func becameActive() async {
        await store.finishSigningOut()
        await refreshWebsites()
    }

    /// Websites come and go on the server, and change their name, currency or time zone.
    func refreshWebsites() async {
        for account in accounts where account.kind != .demo {
            guard let answer = try? await store.client(for: account).load(.websites()).value,
                let index = accounts.firstIndex(where: { $0.id == account.id }), accounts[index].keyID == account.keyID
            else { continue }
            let known = accounts[index].websites
            let missing = known.filter { website in !answer.items.contains { $0.id == website.id } }
            // One this version of the app can't read is still there.
            let websites = answer.isComplete ? answer.items : answer.items + missing
            guard known != websites else { continue }
            accounts[index].websites = websites
            changed()
            if answer.isComplete { await store.forgetAnswers(of: missing, in: account) }
        }
    }

    private func name(_ test: SiteTest, in site: Site) -> String { site.id + "/" + test.id }
    func hasOpened(_ test: SiteTest, in site: Site) -> Bool { openedTests.contains(name(test, in: site)) }

    func opened(_ test: SiteTest, in site: Site) {
        guard test.isNews(), !hasOpened(test, in: site) else { return }
        openedTests.insert(name(test, in: site))
        defaults.set(Array(openedTests), forKey: Self.openedTestsKey)
    }

    // MARK: Revenue

    func seesRevenue(_ site: Site) -> Bool { !withoutRevenue.contains(site.id) }

    func learned(_ metrics: Metrics, about site: Site) {
        let hidden = metrics.revenue == nil
        guard hidden != withoutRevenue.contains(site.id) else { return }
        if hidden {
            withoutRevenue.insert(site.id)
            // Amounts someone may no longer see must not stay on their device.
            Task { [store] in
                await store.forgetAnswers(of: site.account)
                WidgetCenter.shared.reloadAllTimelines()
            }
        } else {
            withoutRevenue.remove(site.id)
        }
        defaults.set(Array(withoutRevenue), forKey: Self.withoutRevenueKey)
    }
}
