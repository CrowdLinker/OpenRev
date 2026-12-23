import OpenRevKit
import SwiftUI

/// Who's here now, and who was here in the period.
struct VisitorsScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @Environment(\.scenePhase) private var scenePhase

    @State private var live = Reading<Realtime>()
    @State private var list = PagedList<Visitor>()
    @State private var search = ""
    @State private var customersOnly = false
    @State private var showsEveryone = false

    private struct Trigger: Hashable {
        let scope: Scope
        let key: String
        let search: String
        let customersOnly: Bool
        let refreshes: Int
        let isActive: Bool
    }

    private var scope: Scope { site.scope(settings.period, settings.filters) }

    private func page(_ offset: Int) -> Endpoint<Rows<Visitor>> {
        .visitors(scope, search: search, customersOnly: customersOnly, limit: PagedList<Visitor>.pageSize, offset: offset)
    }

    var body: some View {
        @Bindable var window = window
        List {
            if search.isEmpty { now }
            everyone
        }
        .searchable(text: $search, isPresented: $window.isSearching, prompt: Text("Name, email or user id"))
        .refreshable { await window.pulled() }
        .reading(live, .realtime(websiteID: site.websiteID), every: .seconds(10))
        .task(id: Trigger(scope: scope, key: site.client.cacheID, search: search, customersOnly: customersOnly, refreshes: window.refreshes, isActive: scenePhase != .background)) {
            guard scenePhase != .background else { return }
            // Wait for a pause in typing.
            if !search.isEmpty { do { try await Task.sleep(for: .milliseconds(350)) } catch { return } }
            await list.start(site.client, in: site.timeZone, refresh: window.refreshes, page)
        }
        .environment(\.currency, list.currency)
        .accessibilityIdentifier("visitors")
    }

    private var everyone: some View {
        Section {
            ForEach(list.items) { visitor in
                NavigationLink(value: Route.visitor(id: visitor.id, name: visitor.displayName)) { VisitorRow(visitor: visitor) }.outdated(list.isOutdated)
            }
            if let problem = list.problem, !list.items.isEmpty {
                ListProblem(problem: problem) { if list.hasMore { Task { await list.more(site.client, page) } } else { window.refresh() } }
            } else if list.hasMore {
                ProgressView().frame(maxWidth: .infinity).onAppear { Task { await list.more(site.client, page) } }
            } else if list.items.isEmpty {
                if let problem = list.problem {
                    ProblemView(problem: problem)
                } else if list.hasLoaded, !list.isLoading {
                    EmptyNote(search.isEmpty ? "Nobody in this period." : "Nobody matches. Search looks for names, emails and user ids.")
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 120)
                }
            }
        } header: {
            HStack {
                Text(settings.period.title)
                Spacer()
                if app.seesRevenue(site) {
                    Toggle("Customers only", isOn: $customersOnly).toggleStyle(.button).controlSize(.small).textCase(nil)
                }
            }
        }
    }

    @ViewBuilder private var now: some View {
        if let now = live.value {
            Section {
                if now.sessions.isEmpty {
                    EmptyNote("Nobody is here right now.")
                } else {
                    LiveMap(sessions: now.sessions)
                        .frame(maxWidth: .infinity, maxHeight: 340)
                        .listRowInsets(EdgeInsets(top: 14, leading: 12, bottom: 14, trailing: 12))
                    ForEach(now.sessions.prefix(showsEveryone ? 200 : 4)) { session in
                        NavigationLink(value: Route.visitor(id: session.visitorID, name: session.displayName)) { LiveRow(session: session) }
                    }
                    if now.sessions.count > 4 {
                        Button(showsEveryone ? "Show fewer" : "Show all \(now.sessions.count)") { withAnimation { showsEveryone.toggle() } }
                    }
                }
            } header: {
                HStack(spacing: 8) {
                    LiveDot()
                    Text("\(now.visitors) online now")
                }
            }
        }
    }
}

/// Where people are, on the same map as the dashboard's. It's drawn here: nobody else gets to know that it's looked at.
struct LiveMap: View {
    let sessions: [LiveSession]

    /// Rings of x, y, x, y… in thousandths of the projection's units.
    private static let land: [[Double]] = {
        guard let url = Bundle.main.url(forResource: "World", withExtension: "json"), let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([[Double]].self, from: data)) ?? []
    }()

    private struct Spot {
        let x: Double
        let y: Double
        var count = 0
    }

    /// One dot per place, larger where more people are.
    private var spots: [Spot] {
        var spots: [String: Spot] = [:]
        for session in sessions {
            guard let latitude = session.latitude, let longitude = session.longitude, let point = WorldMap.point(latitude: latitude, longitude: longitude) else { continue }
            spots["\((point.x * 200).rounded())/\((point.y * 100).rounded())", default: Spot(x: point.x, y: point.y)].count += 1
        }
        return spots.values.sorted { $0.count > $1.count }
    }

    nonisolated private struct Land: Shape {
        let rings: [[Double]]
        func path(in rect: CGRect) -> Path {
            var path = Path()
            for ring in rings where ring.count >= 6 {
                path.addLines(stride(from: 0, to: ring.count - 1, by: 2).map { index in
                    let point = WorldMap.unit(x: ring[index] / 1000, y: ring[index + 1] / 1000)
                    return CGPoint(x: rect.minX + point.x * rect.width, y: rect.minY + point.y * rect.height)
                })
                path.closeSubpath()
            }
            return path
        }
    }

    var body: some View {
        Land(rings: Self.land).fill(Color.secondary.opacity(0.22), style: FillStyle(eoFill: true))
            .overlay {
                GeometryReader { space in
                    ForEach(Array(spots.enumerated()), id: \.offset) { _, spot in
                        let size = 10 + min(14, Double(spot.count) * 2)
                        Circle().fill(Color.brand.opacity(0.85)).overlay(Circle().strokeBorder(Color.card, lineWidth: 1.5)).frame(width: size, height: size)
                            .position(x: spot.x * space.size.width, y: spot.y * space.size.height)
                    }
                }
            }
            .aspectRatio(WorldMap.aspectRatio, contentMode: .fit)
            .accessibilityElement()
            .accessibilityLabel(Text("Map of where people are"))
            .accessibilityIdentifier("map")
    }
}

struct LiveRow: View {
    let session: LiveSession
    @Environment(\.formats) private var formats

    var body: some View {
        HStack(spacing: 12) {
            Avatar(name: session.displayName)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(session.displayName).font(.subheadline.weight(.medium)).lineLimit(1)
                    // The same mark as in the dashboard, for people who behave like past buyers.
                    if session.buyerScore >= 0.15 {
                        Image(systemName: "flame.fill").font(.caption).foregroundStyle(.orange).accessibilityLabel(Text("Likely to buy"))
                    }
                }
                Text([session.page, session.origin.source].compactMap { $0 }.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            Text(Formats.flag(session.origin.country)).accessibilityLabel(Text(formats.country(session.origin.country) ?? ""))
        }
        .accessibilityElement(children: .combine)
    }
}

struct VisitorRow: View {
    let visitor: Visitor
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @Environment(\.currency) private var currency

    private var details: String {
        [visitor.origin.source ?? String(localized: "Direct / None"), formats.place(city: visitor.origin.city, country: visitor.origin.country)]
            .compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: 12) {
            Avatar(name: visitor.displayName)
            VStack(alignment: .leading, spacing: 2) {
                Text(visitor.displayName).font(.subheadline.weight(.medium)).lineLimit(1)
                Text(details).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                if let revenue = visitor.revenue, revenue != 0 {
                    Text(formats.money(revenue, currency ?? site.currency)).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(Color.money)
                }
                if let date = visitor.lastSeen { Text(date, format: .relative(presentation: .named, unitsStyle: .abbreviated)).font(.footnote).foregroundStyle(.secondary) }
            }
            .layoutPriority(1)
        }
        .accessibilityElement(children: .combine)
    }
}
