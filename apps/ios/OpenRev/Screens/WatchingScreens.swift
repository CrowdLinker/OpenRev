import OpenRevKit
import SwiftUI

// Recordings of visits, and heatmaps. Nothing of them is kept on the device.

extension VisitDevice {
    var title: LocalizedStringResource {
        switch self {
        case .mobile: "Phones"
        case .tablet: "Tablets"
        case .desktop: "Computers"
        }
    }
    var symbol: String { DeviceName.symbol(rawValue) }
}

extension RecordingShow {
    var title: LocalizedStringResource {
        switch self {
        case .all: "All recordings"
        case .paid: "Paid"
        case .left: "Reached checkout and left"
        case .checkout: "Reached checkout"
        case .goal: "Reached a goal"
        case .trouble: "Had trouble"
        }
    }
}

/// Ways on from a screen where a device has nothing.
private struct OtherDevices: View {
    let devices: [VisitDevice]
    @Binding var chosen: VisitDevice

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { buttons }
            VStack(spacing: 10) { buttons }
        }
    }

    private var buttons: some View {
        ForEach(devices) { device in
            Button { chosen = device } label: { Label { Text(device.title) } icon: { Image(systemName: device.symbol) } }
                .buttonStyle(.bordered).accessibilityIdentifier("device-\(device.rawValue)")
        }
    }
}

// MARK: - Recordings

struct RecordingsScreen: View {
    /// Only this person's, whenever they were.
    var visitor: String?
    var name: String?
    @Environment(\.site) private var site
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @Environment(\.scenePhase) private var scenePhase
    @State private var list = PagedList<Recording>()
    @State private var device: VisitDevice = .mobile
    @State private var show: RecordingShow = .all

    private struct Trigger: Hashable {
        let scope: Scope
        let key: String
        let device: VisitDevice
        let show: RecordingShow
        let refreshes: Int
        let isActive: Bool
    }

    private var scope: Scope { site.scope(visitor == nil ? settings.period : .allTime) }
    private var shows: [RecordingShow] { RecordingShow.allCases.filter { !$0.needsRevenue || app.seesRevenue(site) } }

    private func page(_ offset: Int) -> Endpoint<Rows<Recording>> {
        if let visitor { return .recordings(scope, visitor: visitor, limit: PagedList<Recording>.pageSize, offset: offset) }
        return .recordings(scope, show: show, device: device, limit: PagedList<Recording>.pageSize, offset: offset)
    }

    var body: some View {
        List {
            if visitor == nil {
                Section {
                    Picker("Device", selection: $device) { ForEach(VisitDevice.allCases) { Text($0.title).tag($0) } }
                        .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 420)
                        .accessibilityIdentifier("recordings-device")
                    Picker("Show", selection: $show) { ForEach(shows) { Text($0.title).tag($0) } }
                        .accessibilityIdentifier("recordings-show")
                } footer: {
                    Text("What people did on your website, as if you looked over their shoulder. What they typed is hidden.")
                }
            }
            if list.isOn == false, !list.items.isEmpty {
                Hint(String(localized: "Recordings are off now, so there are no new ones. An owner or admin can turn them on in OpenRev under Settings → Session replay."))
            }
            Section {
                if list.items.isEmpty { empty.listRowBackground(Color.clear) }
                ForEach(list.items) { recording in
                    NavigationLink(value: Route.recording(id: recording.id, name: recording.displayName)) { RecordingRow(recording: recording, showsName: visitor == nil) }
                        .accessibilityIdentifier("recording")
                }
                if let problem = list.problem, !list.items.isEmpty {
                    ListProblem(problem: problem) { if list.hasMore { Task { await list.more(site.client, page) } } else { window.refresh() } }
                } else if list.hasMore {
                    ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear).onAppear { Task { await list.more(site.client, page) } }
                }
            }
            .opacity(list.isOutdated ? 0.35 : 1)
        }
        .environment(\.currency, list.currency)
        .navigationTitle(name.map { Text("Recordings of \($0)") } ?? Text("Recordings"))
        .refreshable { await window.pulled() }
        .task(id: Trigger(scope: scope, key: site.client.cacheID, device: device, show: show, refreshes: window.refreshes, isActive: scenePhase != .background)) {
            guard scenePhase != .background else { return }
            await list.start(site.client, in: site.timeZone, refresh: window.refreshes, page)
        }
        .hiddenInSwitcher()
        .accessibilityIdentifier("recordings")
    }

    @ViewBuilder private var empty: some View {
        if let problem = list.problem {
            ProblemView(problem: problem)
        } else if !list.hasLoaded || list.isLoading {
            ProgressView().frame(maxWidth: .infinity, minHeight: 200)
        } else if list.isOn == false {
            EmptyReport(title: "Recordings are off", symbol: AppSection.recordings.symbol, text: String(localized: "An owner or admin can turn them on in OpenRev under Settings → Session replay."))
        } else if visitor != nil {
            EmptyReport(title: "No recordings", symbol: AppSection.recordings.symbol, text: String(localized: "This person's visits weren't recorded, or the recordings are deleted by now."))
        } else {
            VStack(spacing: 8) {
                if show != .all {
                    EmptyReport(title: "No such recordings", symbol: AppSection.recordings.symbol, text: String(localized: "Look at another device or period, or at all recordings."))
                    Button("Show all") { show = .all }.buttonStyle(.bordered)
                } else {
                    EmptyReport(
                        title: device == .mobile ? "No recordings from phones" : device == .tablet ? "No recordings from tablets" : "No recordings from computers", symbol: device.symbol,
                        text: String(localized: "Look at another device or period."))
                }
                OtherDevices(devices: VisitDevice.allCases.filter { $0 != device }, chosen: $device)
            }
            .frame(maxWidth: .infinity)
        }
    }
}

struct RecordingRow: View {
    let recording: Recording
    var showsName = true
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.currency) private var currency

    private var facts: [String] {
        var facts = [formats.duration(recording.duration), recording.pages == 1 ? String(localized: "1 page") : String(localized: "\(formats.count(recording.pages)) pages")]
        if let source = recording.source { facts.append(SourceName.of(source, channel: recording.channel)) }
        if let place = formats.place(city: recording.city, country: recording.country) { facts.append(place) }
        return facts
    }

    private var badges: [(String, Color)] {
        var badges: [(String, Color)] = []
        if recording.paid == true {
            badges.append((recording.revenue.map { String(localized: "Paid \(formats.money($0, currency ?? site.currency, .regular))") } ?? String(localized: "Paid"), .money))
        } else if recording.reachedCheckout {
            badges.append((String(localized: "Reached checkout"), .brand))
        } else if recording.goals > 0 {
            badges.append((recording.goals == 1 ? String(localized: "1 goal") : String(localized: "\(recording.goals) goals"), .brand))
        }
        if recording.errors > 0 { badges.append((recording.errors == 1 ? String(localized: "1 error") : String(localized: "\(recording.errors) errors"), .red)) }
        if recording.rageClicks > 0 { badges.append((String(localized: "Rage clicks"), .orange)) } else if recording.deadClicks > 0 { badges.append((String(localized: "Dead clicks"), .orange)) }
        return badges
    }

    private var name: some View {
        Text(showsName ? recording.displayName : formats.dateAndTime(recording.started, in: site.timeZone)).font(.subheadline.weight(.medium)).lineLimit(1)
    }

    @ViewBuilder private var time: some View {
        if showsName { Text(formats.dateAndTime(recording.started, in: site.timeZone)).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "play.circle.fill").font(.title).foregroundStyle(.tint).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                // The name is what tells them apart: the time goes below it where both don't fit.
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        name
                        Spacer(minLength: 0)
                        time
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        name
                        time
                    }
                }
                FactsLine(facts: facts).font(.footnote).foregroundStyle(.secondary)
                if let page = recording.entryPage { Text("Started on \(page)").font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
                if !badges.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) { labels }
                        VStack(alignment: .leading, spacing: 4) { labels }
                    }
                    .padding(.top, 2)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var labels: some View { ForEach(badges, id: \.0) { Badge(verbatim: $0.0, color: $0.1) } }
}

/// One recording, as large as the screen lets it be.
struct RecordingScreen: View {
    let id: String
    let name: String
    @Environment(\.site) private var site
    @Environment(WindowModel.self) private var window
    @State private var watched: Watched?
    @State private var problem: LoadProblem?

    var body: some View {
        WatchedView(watched: watched, problem: problem)
            .navigationTitle(Text(verbatim: name))
            .toolbar {
                if let visitor = watched?.recording?.visitorID {
                    ToolbarItem(placement: .primaryAction) {
                        NavigationLink(value: Route.visitor(id: visitor, name: name)) { Label("Visitor", systemImage: "person.crop.circle") }.accessibilityIdentifier("recording-visitor")
                    }
                }
            }
            .task(id: window.refreshes) {
                // Somebody who comes back to it goes on where they were.
                guard watched == nil else { return }
                problem = nil
                do { watched = try await site.client.watch(recording: id, websiteID: site.websiteID) } catch { if let found = error as? LoadProblem { problem = found } }
            }
            .accessibilityIdentifier("recording-screen")
    }
}

private struct WatchedView: View {
    let watched: Watched?
    let problem: LoadProblem?
    @Environment(\.site) private var site

    var body: some View {
        Group {
            if let watched {
                PlayerView(watched: watched, currency: site.currency)
            } else if let problem {
                ProblemView(problem: problem)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.page)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
    }
}

// MARK: - Heatmaps

struct HeatmapsScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(ReportSettings.self) private var settings
    @Environment(Watch.self) private var watch
    @State private var reading = Reading<HeatmapPages>()

    var body: some View {
        ReportPage(reading: reading, title: "Heatmaps", explanation: String(localized: "Where people click on a page, and how far down they get.")) {
            if let refusal {
                ProblemView(problem: refusal)
            } else {
                Card { pages }
            }
        }
        .reading(reading, .heatmapPages(site.scope(settings.period)))
        .hiddenInSwitcher()
        .accessibilityIdentifier("heatmaps")
    }

    /// The server lists the pages for every key, and shows a heatmap only to devices that may watch recordings too.
    private var refusal: LoadProblem? {
        guard let problem = watch.recordings.problem, case .notAllowed = problem else { return nil }
        return problem
    }

    private var pages: some View {
        CardContent(reading: reading, height: 300) { all in
            if all.pages.isEmpty {
                if all.isOn {
                    EmptyReport(title: "Nothing measured in this period", symbol: AppSection.heatmaps.symbol, text: String(localized: "A page shows up here when people have looked at it."))
                } else {
                    EmptyReport(title: "Heatmaps are off", symbol: AppSection.heatmaps.symbol, text: String(localized: "An owner or admin can turn them on in OpenRev under Settings → Session replay."))
                }
            } else {
                if !all.isOn { Hint(String(localized: "Heatmaps are off now, so nothing new is measured. An owner or admin can turn them on in OpenRev under Settings → Session replay.")) }
                Lined(items: all.pages) { page in
                    LinkRow(route: .heatmap(path: page.path)) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: page.path).font(.subheadline.weight(.medium)).lineLimit(1).truncationMode(.middle)
                            Text(page.isFew ? "\(formats.count(page.views)) page views. Too few to rely on." : "\(formats.count(page.views)) page views").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("heatmap")
                }
            }
        }
    }
}

/// One page's heatmap. Phones first, as that's what this is: pages look different on a computer.
struct HeatmapScreen: View {
    let path: String
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @State private var device: VisitDevice = .mobile
    @State private var watched: Watched?
    @State private var shown: Trigger?
    @State private var problem: LoadProblem?

    private struct Trigger: Hashable {
        let device: VisitDevice
        let scope: Scope
        let refreshes: Int
    }

    private var trigger: Trigger { Trigger(device: device, scope: site.scope(settings.period), refreshes: window.refreshes) }
    private func count(_ device: VisitDevice) -> Int { watched?.views[device] ?? 0 }

    var body: some View {
        Group {
            if let watched, shown == trigger, count(device) == 0 {
                VStack(spacing: 12) {
                    EmptyReport(
                        title: device == .mobile ? "Nobody looked at it on a phone" : device == .tablet ? "Nobody looked at it on a tablet" : "Nobody looked at it on a computer", symbol: device.symbol,
                        text: watched.views.values.contains { $0 > 0 } ? String(localized: "Other devices have a heatmap.") : String(localized: "Look at another period."))
                    OtherDevices(devices: VisitDevice.allCases.filter { count($0) > 0 }, chosen: $device)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.page)
            } else {
                // The player shows one thing: another one is another player.
                WatchedView(watched: shown == trigger ? watched : nil, problem: problem).id(trigger)
            }
        }
        .navigationTitle(Text(verbatim: path))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Picker("Device", selection: $device) {
                        ForEach(VisitDevice.allCases) { device in
                            Label {
                                Text(device.title)
                                if watched != nil { Text("\(formats.count(count(device))) page views") }
                            } icon: {
                                Image(systemName: device.symbol)
                            }
                            .tag(device)
                        }
                    }
                } label: {
                    Label { Text(device.title) } icon: { Image(systemName: device.symbol) }
                }
                .accessibilityIdentifier("heatmap-device")
            }
        }
        .task(id: trigger) {
            let asked = trigger
            guard shown != asked else { return }
            problem = nil
            do {
                let found = try await site.client.watch(heatmap: path, device: asked.device, asked.scope)
                guard !Task.isCancelled else { return }
                (watched, shown) = (found, asked)
            } catch { if let found = error as? LoadProblem, !Task.isCancelled { problem = found } }
        }
        .accessibilityIdentifier("heatmap-screen")
    }
}
