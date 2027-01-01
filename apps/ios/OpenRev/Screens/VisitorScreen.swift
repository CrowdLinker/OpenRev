import OpenRevKit
import SwiftUI

/// One person's journey: every visit, what they did in it, and when they paid.
struct VisitorScreen: View {
    let id: String
    let name: String

    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(WindowModel.self) private var window
    @State private var reading = Reading<VisitorProfile>()
    @State private var recordings = Reading<Rows<Recording>>()
    /// How many lines of the journey are shown.
    @State private var length = 80

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: reading)
                if let profile = reading.value {
                    RangeNote(limitedFrom: profile.limitedFrom)
                    if width == .regular {
                        HStack(alignment: .top, spacing: 16) {
                            VStack(spacing: 16) {
                                header(profile)
                                watch
                                about(profile)
                            }
                            .frame(width: 330)
                            journey(profile)
                        }
                    } else {
                        header(profile)
                        watch
                        journey(profile)
                        about(profile)
                    }
                } else if let problem = reading.problem {
                    ProblemView(problem: problem).containerRelativeFrame(.vertical) { height, _ in height * 0.7 }
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 300)
                }
            }
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle(reading.value?.visitor.displayName ?? name)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await window.pulled() }
        .reading(reading, .visitor(id, websiteID: site.websiteID))
        .reading(recordings, .recordings(site.scope(.allTime), visitor: id, limit: 4))
        .accessibilityIdentifier("visitor")
    }

    /// The newest recordings of this person. Nothing when there are none, or not for whoever looks.
    @ViewBuilder private var watch: some View {
        if let all = recordings.value?.items, !all.isEmpty {
            Card("Recordings") {
                Lined(items: Array(all.prefix(3))) { recording in
                    LinkRow(route: .recording(id: recording.id, name: recording.displayName)) { RecordingRow(recording: recording, showsName: false) }.accessibilityIdentifier("recording")
                }
            } accessory: {
                if all.count > 3 { NavigationLink("See all", value: Route.recordings(visitor: id, name: reading.value?.visitor.displayName ?? name)).font(.subheadline) }
            }
            .environment(\.currency, recordings.currency)
        }
    }

    private func header(_ profile: VisitorProfile) -> some View {
        let visitor = profile.visitor
        let last = profile.sessions.first?.origin
        return Card {
            HStack(spacing: 14) {
                Avatar(name: visitor.displayName, size: 54)
                VStack(alignment: .leading, spacing: 3) {
                    Text(visitor.displayName).font(.title3.weight(.semibold)).lineLimit(2)
                    if let email = visitor.email, email != visitor.displayName { Text(email).font(.subheadline).foregroundStyle(.secondary).lineLimit(1).textSelection(.enabled) }
                    if let place = formats.place(city: last?.city, country: last?.country) {
                        Text("\(Formats.flag(last?.country)) \(place)").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
            .accessibilityElement(children: .combine)
            Facts(facts(profile))
        }
    }

    private func facts(_ profile: VisitorProfile) -> [Fact] {
        var facts: [Fact] = []
        if let revenue = profile.revenue { facts.append(Fact("Paid", formats.money(revenue, reading.currency ?? site.currency, .regular))) }
        if let days = profile.daysToPay {
            facts.append(Fact("Paid after", days == 0 ? String(localized: "Same day") : days == 1 ? String(localized: "1 day") : String(localized: "\(formats.count(days)) days")))
        }
        facts.append(Fact("Visits", formats.count(profile.sessions.count)))
        facts.append(Fact("Pages", formats.count(profile.sessions.reduce(0) { $0 + $1.pageviews })))
        return facts
    }

    private func about(_ profile: VisitorProfile) -> some View {
        let visitor = profile.visitor
        // The oldest visit that's left may not be their first.
        let first = profile.limitedFrom == nil ? profile.sessions.last?.origin : nil
        let last = profile.sessions.first?.origin
        var rows: [(String, String)] = []
        func add(_ title: LocalizedStringResource, _ value: String?) { if let value, !value.isEmpty { rows.append((String(localized: title), value)) } }
        add("First came from", first.map { $0.sourceName ?? $0.channel ?? String(localized: "Direct / None") })
        add("Campaign", first?.campaign)
        add("First visit", visitor.firstSeen.map { formats.dateAndTime($0, in: site.timeZone) })
        add("Last seen", visitor.lastSeen.map { formats.dateAndTime(Formats.past($0), in: site.timeZone) })
        add("Device", last.map { [$0.device.map(DeviceName.of), $0.os, $0.browser].compactMap { $0 }.joined(separator: ", ") })
        add("User id", visitor.userID)
        for (key, value) in visitor.properties.sorted(by: { $0.key < $1.key }) { rows.append((key, value)) }
        return Card("About") {
            VStack(spacing: 10) {
                ForEach(rows.indices, id: \.self) { index in
                    HStack(alignment: .firstTextBaseline, spacing: 16) {
                        Text(rows[index].0).foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                        Text(rows[index].1).multilineTextAlignment(.trailing).textSelection(.enabled)
                    }
                    .font(.subheadline)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    // MARK: The journey

    struct Moment: Identifiable {
        let id: String
        let date: Date
        let symbol: String
        let color: Color
        let title: String
        var detail: String?
        var isMain = false
    }

    struct Visit: Identifiable {
        let id: String
        let date: Date
        let origin: Origin?
        let duration: TimeInterval
        var moments: [Moment]
    }

    /// The newest visits, up to a number of lines. Not a lazy list: those guess their height until they were scrolled through,
    /// and each guess moves the scroll view, which makes them guess again. That could hang the app.
    static func newest(_ visits: [Visit], lines: Int) -> [Visit] {
        var left = lines, shown: [Visit] = []
        for var visit in visits where left > 0 {
            visit.moments = Array(visit.moments.prefix(left))
            left -= max(1, visit.moments.count)
            shown.append(visit)
        }
        return shown
    }

    private func visits(_ profile: VisitorProfile) -> [Visit] {
        var payments = profile.payments
        let events = Dictionary(grouping: profile.events, by: \.sessionID)
        var visits: [Visit] = profile.sessions.map { session in
            let end = session.startedAt.addingTimeInterval(session.duration + 30 * 60)
            let paid = payments.filter { $0.kind == .new && $0.date >= session.startedAt && $0.date <= end }
            payments.removeAll { payment in paid.contains { $0.id == payment.id } }
            let moments = (events[session.id] ?? []).compactMap(moment) + paid.map(moment)
            return Visit(id: session.id, date: session.startedAt, origin: session.origin, duration: session.duration, moments: moments.sorted { $0.date < $1.date })
        }
        // Renewals and refunds happen without a visit.
        visits += payments.map { Visit(id: $0.id, date: $0.date, origin: nil, duration: 0, moments: [moment($0)]) }
        return visits.sorted { $0.date > $1.date }
    }

    private func moment(_ event: VisitorEvent) -> Moment? {
        switch event.kind {
        case .goal:
            Moment(
                id: event.id, date: event.date, symbol: "flag.fill", color: .brand, title: event.name ?? String(localized: "Goal"),
                detail: event.properties.isEmpty ? event.path : event.properties.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value)" }.joined(separator: ", "), isMain: true)
        case .outbound:
            Moment(id: event.id, date: event.date, symbol: "arrow.up.right", color: .secondary, title: event.name ?? "", detail: String(localized: "Left through this link"))
        case .pageview: Moment(id: event.id, date: event.date, symbol: "doc.text", color: .secondary, title: event.path ?? "/")
        // From a newer server: better left out than shown as something else.
        case .other: nil
        }
    }

    private func moment(_ payment: Payment) -> Moment {
        Moment(
            id: payment.id, date: payment.date, symbol: payment.kind == .refund ? "arrow.uturn.backward" : "banknote.fill",
            color: payment.kind == .refund ? .red : .money, title: payment.title(formats, currency: reading.currency ?? site.currency),
            detail: [payment.summary, payment.provider.map(ProviderName.of)].compactMap { $0 }.joined(separator: " · "), isMain: true)
    }

    private func journey(_ profile: VisitorProfile) -> some View {
        let visits = visits(profile)
        return Card("Journey", spacing: 18) {
            VStack(alignment: .leading, spacing: 22) {
                ForEach(Self.newest(visits, lines: length)) { visit in
                    VStack(alignment: .leading, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(formats.dateAndTime(visit.date, in: site.timeZone)).font(.subheadline.weight(.semibold))
                            if let origin = visit.origin {
                                Text(
                                    [
                                        String(localized: "from \(origin.sourceName ?? origin.channel ?? String(localized: "Direct / None"))"), origin.device.map(DeviceName.of),
                                        visit.duration > 0 ? formats.duration(visit.duration) : nil,
                                    ].compactMap { $0 }.joined(separator: " · ")
                                )
                                .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(.isHeader)
                        ForEach(visit.moments) { row($0) }
                    }
                }
                if visits.isEmpty { EmptyNote("Nothing recorded.") }
                if visits.reduce(0, { $0 + max(1, $1.moments.count) }) > length { Button("Show more") { length += 80 }.font(.subheadline) }
            }
        }
    }

    private func row(_ moment: Moment) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: moment.symbol).font(.footnote).foregroundStyle(moment.color).frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(moment.title).font(.subheadline.weight(moment.isMain ? .semibold : .regular)).foregroundStyle(moment.isMain && moment.color != .secondary ? moment.color : .primary)
                    .lineLimit(2)
                if let detail = moment.detail, !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(.secondary).lineLimit(2) }
            }
            Spacer(minLength: 8)
            Text(formats.time(moment.date, in: site.timeZone)).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
        }
        .accessibilityElement(children: .combine)
    }
}
