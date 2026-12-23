import MapKit
import OpenRevKit
import SwiftUI

/// Who's here now, and who was here in the period.
struct VisitorsScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings

    @State private var live = Reading<Realtime>()
    @State private var list = PagedList<Visitor>()
    @State private var search = ""
    @State private var customersOnly = false
    @State private var showsEveryone = false

    private struct Trigger: Hashable {
        let scope: Scope
        let search: String
        let customersOnly: Bool
        let refreshes: Int
    }

    private var scope: Scope { site.scope(settings.period, settings.filters) }

    private func page(_ offset: Int) -> Endpoint<Rows<Visitor>> {
        .visitors(scope, search: search, customersOnly: customersOnly, limit: PagedList<Visitor>.pageSize, offset: offset)
    }

    var body: some View {
        @Bindable var window = window
        List {
            if search.isEmpty { now }
            Section {
                ForEach(list.items) { visitor in
                    NavigationLink(value: Route.visitor(id: visitor.id, name: visitor.displayName)) { VisitorRow(visitor: visitor) }
                }
                if list.hasMore {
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
        .searchable(text: $search, isPresented: $window.isSearching, prompt: Text("Name, email or user id"))
        .refreshable { await window.pulled() }
        .reading(live, .realtime(websiteID: site.websiteID), every: .seconds(10))
        .task(id: Trigger(scope: scope, search: search, customersOnly: customersOnly, refreshes: window.refreshes)) {
            // Wait for a pause in typing.
            if !search.isEmpty { do { try await Task.sleep(for: .milliseconds(350)) } catch { return } }
            await list.start(site.client, page)
        }
        .accessibilityIdentifier("visitors")
    }

    @ViewBuilder private var now: some View {
        if let now = live.value {
            Section {
                if now.sessions.isEmpty {
                    EmptyNote("Nobody is here right now.")
                } else {
                    LiveMap(sessions: now.sessions)
                        .frame(height: width == .regular ? 320 : 190)
                        .listRowInsets(EdgeInsets())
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

struct LiveMap: View {
    let sessions: [LiveSession]

    private struct Spot: Identifiable {
        let id: String
        let place: CLLocationCoordinate2D
        var count: Int
    }

    /// One dot per place, larger where more people are.
    private var spots: [Spot] {
        var spots: [String: Spot] = [:]
        for session in sessions {
            guard let latitude = session.latitude, let longitude = session.longitude else { continue }
            let place = CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
            guard CLLocationCoordinate2DIsValid(place) else { continue }
            let id = "\((latitude * 2).rounded())/\((longitude * 2).rounded())"
            spots[id, default: Spot(id: id, place: place, count: 0)].count += 1
        }
        return spots.values.sorted { $0.id < $1.id }
    }

    var body: some View {
        Map(initialPosition: .region(MKCoordinateRegion(center: .init(latitude: 25, longitude: 5), span: .init(latitudeDelta: 110, longitudeDelta: 300))), interactionModes: [.pan, .zoom]) {
            ForEach(spots) { spot in
                Annotation("", coordinate: spot.place) {
                    let size = 12 + min(20, Double(spot.count) * 3)
                    Circle().fill(Color.brand.opacity(0.85)).overlay(Circle().strokeBorder(.white, lineWidth: 2)).frame(width: size, height: size).shadow(radius: 2)
                }
            }
        }
        .mapStyle(.standard(elevation: .flat, emphasis: .muted, pointsOfInterest: .excludingAll))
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
                    if session.buyerScore >= 0.1 {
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
                    Text(formats.money(revenue, site.currency)).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(Color.money)
                }
                if let date = visitor.lastSeen { Text(date, format: .relative(presentation: .named, unitsStyle: .abbreviated)).font(.footnote).foregroundStyle(.secondary) }
            }
            .layoutPriority(1)
        }
        .accessibilityElement(children: .combine)
    }
}
