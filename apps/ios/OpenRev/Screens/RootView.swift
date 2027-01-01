import OpenRevKit
import SwiftUI

/// One window: tabs on a phone or in a narrow window, a sidebar where there's room.
struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var phase
    @State private var window = WindowModel()
    @SceneStorage("site") private var savedSite: String?
    @SceneStorage("section") private var savedSection: String?

    private var site: Site? { app.site(window.siteID) ?? app.sites.first }

    var body: some View {
        @Bindable var window = window
        Group {
            if let site {
                SiteLayout()
                    // Nothing of one website may stay on screen under another's name.
                    .environment(\.site, site)
                    .id(site.id)
            } else {
                WelcomeScreen()
            }
        }
        .environment(window)
        .environment(\.formats, Formats(locale: locale))
        #if DEBUG
        .preferredColorScheme(UITesting.look)
        #endif
        .focusedSceneValue(\.window, window)
        .sheet(item: $window.sheet) { sheet in
            Group {
                switch sheet {
                case .websites: WebsitesScreen()
                case .settings: SettingsScreen()
                case .connect: ConnectScreen()
                case .scan: ScannerScreen { window.sheet = .pair($0) }
                case .pair(let link): PairScreen(link: link)
                }
            }
            .environment(window)
            .environment(app)
            .environment(\.formats, Formats(locale: locale))
        }
        .onOpenURL { url in
            if let link = PairingLink(url) { window.sheet = .pair(link) } else if url.host() == "site", let site = app.site(String(url.path().dropFirst())) { window.open(site) }
        }
        .onAppear {
            #if DEBUG
            UITesting.prepare(window)
            if UITesting.startsFresh { (savedSite, savedSection) = (nil, nil) }
            #endif
            if window.siteID == nil { window.siteID = (app.site(savedSite) ?? app.site(app.lastSite) ?? app.sites.first)?.id }
            if let section = savedSection.flatMap(AppSection.init), section != .server { window.section = section }
        }
        .onChange(of: window.siteID) { _, id in
            savedSite = id
            if let id { app.lastSite = id }
        }
        // Siri, Shortcuts and Spotlight ask for a website before or after there's a window.
        .onChange(of: Destination.shared.site) { goToDestination() }
        .onChange(of: phase, initial: true) { _, phase in
            switch phase {
            case .active:
                goToDestination()
                Task { await app.becameActive() }
            case .background: Task { await app.refreshWidgets() }
            default: break
            }
        }
        // Another website, or a changed permission, can take away the section that's open.
        .onChange(of: site.map(app.seesRevenue), initial: true) { leaveMissingSection() }
        .onChange(of: window.section) { leaveMissingSection() }
        .onChange(of: window.section) { _, section in savedSection = section.rawValue }
        .onChange(of: app.sites) { _, sites in
            if !sites.contains(where: { $0.id == window.siteID }) { if let first = sites.first { window.open(first) } else { window.siteID = nil } }
        }
    }
}

extension RootView {
    /// The window in front goes there, and only that one.
    private func goToDestination() {
        guard phase == .active, let id = Destination.shared.site else { return }
        Destination.shared.site = nil
        if let site = app.site(id) { window.open(site) }
    }

    private func leaveMissingSection() {
        if let site, window.section == .revenue, !app.seesRevenue(site) { window.section = .today }
    }
}

private func sections(_ app: AppModel, _ site: Site) -> [AppSection] { AppSection.tabs.filter { $0 != .revenue || app.seesRevenue(site) } }

/// One website's screens, and what all of them know about it.
struct SiteLayout: View {
    @Environment(WindowModel.self) private var window
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.site) private var site
    @State private var watch = Watch()

    var body: some View {
        layout
            // An older server doesn't have every screen.
            .onChange(of: watch.missing) { _, missing in if missing.contains(window.section) { window.section = .today } }
            .onChange(of: watch.serverSections, leaveMissingSection)
    }

    /// In two steps: as one it's too much for the compiler.
    private var layout: some View {
        Group { if width == .compact { PhoneLayout() } else { PadLayout() } }
            .environment(watch)
            .reading(watch.health, .health(websiteID: site.websiteID), every: .seconds(300))
            .reading(watch.tests, .tests(websiteID: site.websiteID), every: .seconds(300))
            .reading(watch.forms, .forms(websiteID: site.websiteID))
            .reading(watch.recordings, .recordings(site.scope(.today), limit: 1))
            .reading(watch.sections, .sections(websiteID: site.websiteID), every: .seconds(300))
    }

    /// A section of the server's that's no longer there, or not for this person.
    private func leaveMissingSection() {
        guard window.section == .server, watch.sections.value != nil else { return }
        if !watch.serverSections.contains(where: { $0.id == window.server?.id }) { window.section = .today }
    }
}

struct PhoneLayout: View {
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(Watch.self) private var watch
    @Environment(\.site) private var site

    var body: some View {
        TabView(selection: Binding { window.section.isPlace ? .more : window.section } set: { window.section = $0 }) {
            ForEach(sections(app, site)) { section in
                SectionStack(section: section)
                    .tabItem { Label { Text(section.title) } icon: { Image(systemName: section.symbol) } }
                    .tag(section)
            }
        }
        .onAppear(perform: moveBehindMore)
        .onChange(of: window.section, moveBehindMore)
    }

    /// A window that got narrow shows the sidebar's screen in the tab it's behind.
    private func moveBehindMore() {
        let place = window.section
        guard place.isPlace else { return }
        let first: Route? = place == .server ? window.server?.route : .place(place)
        window.paths[.more] = (first.map { [$0] } ?? []) + (window.paths[place] ?? [])
        window.paths[place] = []
        window.section = .more
    }
}

/// A row of the sidebar.
private enum SidebarItem: Hashable {
    case section(AppSection)
    case server(ServerSection.ID)
}

// The list takes a row's identity for what it chooses, so that has to be the same as its tag.
private extension AppSection { var item: SidebarItem { .section(self) } }
private extension ServerSection { var item: SidebarItem { .server(id) } }

struct PadLayout: View {
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(Watch.self) private var watch
    @Environment(\.site) private var site

    /// The tag comes last: around it, a badge hides it from the list, and the row can't be chosen.
    private func row(_ section: AppSection) -> some View {
        Label { Text(section.title) } icon: { Image(systemName: section.symbol) }
            .badge(watch.badge(section))
            .accessibilityIdentifier("section-\(section.rawValue)")
            .tag(section.item)
    }

    private var chosen: Binding<SidebarItem?> {
        Binding {
            window.section == .server ? window.server.map { SidebarItem.server($0.id) } : SidebarItem.section(window.section)
        } set: { new in
            switch new {
            case .section(let section): window.section = section
            case .server(let id): if let section = watch.serverSections.first(where: { $0.id == id }) { window.open(section) }
            case nil: break
            }
        }
    }

    var body: some View {
        NavigationSplitView {
            List(selection: chosen) {
                Section { ForEach(sections(app, site).filter { $0 != .more }, id: \.item) { row($0) } }
                if !watch.serverSections.isEmpty {
                    Section {
                        ForEach(watch.serverSections, id: \.item) { section in
                            Label { Text(verbatim: section.title) } icon: { Image(systemName: section.symbol) }
                                .badge(section.badge)
                                .accessibilityIdentifier("section-server-\(section.id)")
                                .tag(section.item)
                        }
                    } header: {
                        Text(AppSection.server.title)
                    }
                }
                ForEach(PlaceGroup.allCases) { group in
                    Section { ForEach(watch.places(in: group), id: \.item) { row($0) } } header: { Text(group.title) }
                }
                Section("Websites") {
                    ForEach(app.sites) { item in
                        Button { window.open(item) } label: { WebsiteRow(isSelected: item.id == site.id, isCompact: true).environment(\.site, item) }
                            .buttonStyle(.plain)
                            .hoverEffect()
                            .accessibilityIdentifier("website-\(item.website.id)")
                    }
                }
            }
            .listStyle(.sidebar)
            .navigationTitle("OpenRev")
            .refreshable { await app.refreshWebsites(); await window.pulled() }
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Menu("More", systemImage: "ellipsis.circle") {
                        Button("Connect another OpenRev", systemImage: "plus") { window.sheet = .connect }
                        Button("Settings", systemImage: "gearshape") { window.sheet = .settings }
                    }
                    .accessibilityIdentifier("more")
                }
            }
            .navigationSplitViewColumnWidth(min: 250, ideal: 290, max: 360)
        } detail: {
            // One branch each, so every section keeps its own screens.
            switch window.section {
            case .today, .more: SectionStack(section: .today)
            case .reports: SectionStack(section: .reports)
            case .revenue: SectionStack(section: .revenue)
            case .visitors: SectionStack(section: .visitors)
            case .server: SectionStack(section: .server).id(window.server?.id)
            default: SectionStack(section: window.section).id(window.section)
            }
        }
        .navigationSplitViewStyle(.balanced)
        .onAppear(perform: moveToSidebar)
        .onChange(of: window.section, moveToSidebar)
    }

    /// A window that got wide has the screens behind "More" in its sidebar.
    private func moveToSidebar() {
        guard window.section == .more else { return }
        var path = window.paths[.more] ?? []
        window.paths[.more] = []
        let first = path.first
        if first != nil { path.removeFirst() }
        if let section = watch.serverSections.first(where: { $0.route == first }) { return window.open(section, path: path) }
        guard case .place(let place)? = first else { return window.section = watch.places(in: .website).first ?? .today }
        window.paths[place] = path
        window.section = place
    }
}

/// A section and the screens it leads to.
struct SectionStack: View {
    let section: AppSection
    @Environment(WindowModel.self) private var window
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.site) private var site
    /// The stack follows its own state: in a split view it misses changes to the window's.
    @State private var path: [Route] = []
    /// What both had last, which tells which of the two has moved since. The stack can appear again right after going
    /// back, before the window knows: taking the window's then would bring back the screen that was just left.
    @State private var agreed: [Route] = []

    var body: some View {
        NavigationStack(path: $path) {
            root
                .navigationTitle(width == .compact ? site.website.name : title)
                .navigationBarTitleDisplayMode(width == .compact ? .inline : .automatic)
                .toolbar { if width == .compact { siteMenu } }
                .modifier(PeriodControls(isShown: [.reports, .revenue, .visitors].contains(section), hasChart: section == .reports || section == .revenue))
                .navigationDestination(for: Route.self) { route in
                    // A split view shows these outside the stack, without what the stack was given.
                    destination(route)
                        .environment(window.settings(for: section))
                        .environment(\.openSection, { window.section = $0 })
                }
        }
        .onAppear(perform: agree)
        .onChange(of: path, agree)
        .onChange(of: window.paths[section] ?? [], agree)
        .environment(window.settings(for: section))
        // The number of people online leads to who they are.
        .environment(\.openSection, { window.section = $0 })
    }

    private var title: String { section == .server ? window.server?.title ?? "" : String(localized: section.title) }

    private func agree() {
        let saved = window.paths[section] ?? []
        if saved != agreed {
            path = saved
        } else if saved != path {
            window.paths[section] = path
        }
        agreed = window.paths[section] ?? []
    }

    @ViewBuilder private var root: some View {
        switch section {
        case .today: TodayScreen()
        case .reports: ReportsScreen()
        case .revenue: RevenueScreen()
        case .visitors: VisitorsScreen()
        case .more: MoreScreen()
        case .server: if let server = window.server { SectionScreen(path: server.to, title: server.title) }
        default: PlaceScreen(place: section)
        }
    }

    @ViewBuilder private func destination(_ route: Route) -> some View {
        switch route {
        case .segment(let filters):
            ReportsScreen(filters: filters).modifier(PeriodControls(hasChart: true, route: filters)).navigationBarTitleDisplayMode(.inline)
                .navigationTitle(filters.last.map { $0.dimension.display($0.values.first ?? "", Formats()) } ?? "")
        case .breakdown(let dimension, let filters): BreakdownScreen(first: dimension, filters: filters).modifier(PeriodControls(route: filters)).navigationBarTitleDisplayMode(.inline)
        case .funnel(let funnel, let filters): FunnelScreen(funnel: funnel, filters: filters).modifier(PeriodControls(route: filters)).navigationBarTitleDisplayMode(.inline)
        case .payments(let filters): PaymentsScreen(filters: filters, isFromToday: section == .today).modifier(PeriodControls(isShown: section != .today, route: filters)).navigationBarTitleDisplayMode(.inline)
        case .visitor(let id, let name): VisitorScreen(id: id, name: name)
        case .place(let place): PlaceScreen(place: place).navigationBarTitleDisplayMode(.inline)
        case .attention: AttentionScreen().navigationBarTitleDisplayMode(.inline)
        case .test(let key, let name): TestScreen(key: key, name: name).navigationBarTitleDisplayMode(.inline)
        case .form(let id, let name): FormScreen(id: id, name: name).navigationBarTitleDisplayMode(.inline)
        case .profit: ProfitScreen().modifier(PeriodControls()).navigationBarTitleDisplayMode(.inline)
        case .retention: RetentionScreen().navigationBarTitleDisplayMode(.inline)
        case .failedPayments: FailedPaymentsScreen().modifier(PeriodControls()).navigationBarTitleDisplayMode(.inline)
        case .traced: TracedScreen().modifier(PeriodControls(hasFilters: false)).navigationBarTitleDisplayMode(.inline)
        case .aiPages: AIPagesScreen().modifier(PeriodControls(hasFilters: false)).navigationBarTitleDisplayMode(.inline)
        case .noteEffect(let note): NoteEffectScreen(note: note).navigationBarTitleDisplayMode(.inline)
        case .recordings(let visitor, let name): RecordingsScreen(visitor: visitor, name: name).navigationBarTitleDisplayMode(.inline)
        case .recording(let id, let name): RecordingScreen(id: id, name: name)
        case .heatmap(let path): HeatmapScreen(path: path)
        // Each page its own, when one leads to the next.
        case .section(let path, let title): SectionScreen(path: path, title: title).id(path).navigationBarTitleDisplayMode(.inline)
        }
    }

    @ToolbarContentBuilder private var siteMenu: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            Button { window.sheet = .websites } label: {
                HStack(spacing: 7) {
                    SiteIcon(domain: site.website.domain, name: site.website.name)
                    Text(site.website.name).font(.headline).lineLimit(1)
                    Image(systemName: "chevron.down").font(.caption.weight(.bold)).foregroundStyle(.secondary)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Website: \(site.website.name)"))
            .accessibilityHint(Text("Shows all websites"))
            .accessibilityIdentifier("websites")
        }
    }
}

extension EnvironmentValues {
    @Entry var openSection: (AppSection) -> Void = { _ in }
}
