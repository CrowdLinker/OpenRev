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
    @State private var showsAllActivity = false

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
            if search.isEmpty {
                now
                activity
            }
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

    @ViewBuilder private var activity: some View {
        if let now = live.value {
            let all = Activity.recent(now, since: .now.addingTimeInterval(-30 * 60), formats, currency: live.currency ?? site.currency)
            if !all.isEmpty {
                Section("Last 30 minutes") {
                    ForEach(all.prefix(showsAllActivity ? 80 : 4)) { item in
                        if let id = item.visitorID {
                            NavigationLink(value: Route.visitor(id: id, name: item.who)) { ActivityRow(activity: item) }.accessibilityIdentifier("activity")
                        } else {
                            ActivityRow(activity: item)
                        }
                    }
                    if all.count > 4 {
                        Button(showsAllActivity ? "Show fewer" : "Show all") { withAnimation { showsAllActivity.toggle() } }.accessibilityIdentifier("all-activity")
                    }
                }
            }
        }
    }

    private var everyone: some View {
        Section {
            if let first = list.range?.limitedFrom { RangeNote(limitedFrom: first) }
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

/// Something that just happened: a page, a goal, a link out, or a payment.
struct Activity: Identifiable {
    let id: String
    let date: Date
    let visitorID: String?
    let who: String
    let symbol: String
    let color: Color
    let what: String
    let origin: Origin

    /// The newest first. Events only know who did them by number: names are those of the people who are online.
    static func recent(_ now: Realtime, since: Date, _ formats: Formats, currency: String) -> [Activity] {
        let names = Dictionary(now.sessions.map { ($0.visitorID, $0.displayName) }) { a, _ in a }
        let events = now.events.compactMap { event -> Activity? in
            let id = event.visitorID ?? event.id
            let (symbol, color, what): (String, Color, String)
            switch event.kind {
            case .goal: (symbol, color, what) = ("flag.fill", .brand, String(localized: "Completed \(event.name ?? String(localized: "a goal"))"))
            case .outbound: (symbol, color, what) = ("arrow.up.right", .secondary, String(localized: "Left for \(event.name ?? String(localized: "another site"))"))
            case .pageview: (symbol, color, what) = ("doc.text", .secondary, String(localized: "Viewed \(event.path ?? "/")"))
            case .other: return nil
            }
            return Activity(
                id: event.id, date: event.date, visitorID: event.visitorID, who: names[id] ?? VisitorName.of(id: id, name: nil, email: nil), symbol: symbol, color: color, what: what,
                origin: event.origin)
        }
        let payments = (now.payments ?? []).map { payment in
            Activity(
                id: payment.id, date: payment.date, visitorID: payment.visitorID, who: payment.customer ?? String(localized: "Someone"),
                symbol: payment.kind == .refund ? "arrow.uturn.backward" : "banknote.fill", color: payment.kind == .refund ? .red : .money, what: payment.title(formats, currency: currency),
                origin: payment.origin)
        }
        return (events + payments).filter { $0.date > since }.sorted { $0.date > $1.date }
    }
}

struct ActivityRow: View {
    let activity: Activity
    @Environment(\.formats) private var formats

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: activity.symbol).font(.subheadline).foregroundStyle(activity.color).frame(width: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(activity.what).font(.subheadline.weight(activity.color == .secondary ? .regular : .semibold))
                    .foregroundStyle(activity.color == .secondary ? .primary : activity.color).lineLimit(1).truncationMode(.middle)
                Text([activity.who, activity.origin.sourceName].compactMap { $0 }.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            Text(Formats.past(activity.date), format: .relative(presentation: .numeric, unitsStyle: .narrow)).font(.footnote).foregroundStyle(.secondary).monospacedDigit().layoutPriority(1)
        }
        .accessibilityElement(children: .combine)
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
                        let share = formats.percent(session.buyerScore, decimals: 0)
                        HStack(spacing: 2) {
                            Image(systemName: "flame.fill")
                            Text(share).monospacedDigit()
                        }
                        .font(.caption.weight(.medium)).foregroundStyle(.orange).fixedSize()
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(Text("Likely to buy: \(share)"))
                    }
                }
                Text([session.page, session.origin.sourceName].compactMap { $0 }.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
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
        [visitor.origin.sourceName ?? String(localized: "Direct / None"), formats.place(city: visitor.origin.city, country: visitor.origin.country)]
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
                if let date = visitor.lastSeen { Text(Formats.past(date), format: .relative(presentation: .named, unitsStyle: .abbreviated)).font(.footnote).foregroundStyle(.secondary) }
            }
            .layoutPriority(1)
        }
        .accessibilityElement(children: .combine)
    }
}
