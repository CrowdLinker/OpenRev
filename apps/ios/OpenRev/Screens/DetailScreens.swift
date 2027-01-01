import OpenRevKit
import SwiftUI

/// All rows of a breakdown, with search and other orders.
struct BreakdownScreen: View {
    let first: ReportDimension
    let filters: [Filter]

    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @State private var chosen: ReportDimension?
    @State private var sort: BreakdownSort = .visitors
    @State private var search = ""
    @State private var reading = Reading<Rows<BreakdownRow>>()

    private var dimension: ReportDimension { chosen ?? first }
    private var showsMoney: Bool { app.seesRevenue(site) }

    /// The reports that belong together.
    private var related: [ReportDimension] {
        let groups: [[ReportDimension]] = [
            [.channel, .source, .referrer, .campaign, .utmSource, .utmMedium, .utmTerm, .utmContent, .ref], [.page, .entryPage, .exitPage, .outbound, .hostname],
            [.country, .region, .city], [.device, .browser, .os], [.goal],
        ]
        return groups.first { $0.contains(first) } ?? [first]
    }

    private func matches(_ row: BreakdownRow) -> Bool {
        search.isEmpty || dimension.display(row.value, formats).localizedStandardContains(search)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if !filters.isEmpty { FilterTitle(filters: filters) }
                StatusBanner(reading: reading)
                if dimension == .country, search.isEmpty, let rows = reading.value?.items, !rows.isEmpty {
                    Card { CountryMap(rows: rows).outdated(reading.isOutdated) }
                }
                list
            }
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle(Text(dimension.title))
        .searchable(text: $search, prompt: Text("Find in this list"))
        .refreshable { await window.pulled() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                orderMenu
            }
        }
        .reading(reading, .breakdown(dimension, site.scope(settings.period, settings.filters(with: filters)), sort: sort, limit: 500))
    }

    private var list: some View {
        Card {
            CardContent(reading: reading, height: 480) { rows in
                let shown = rows.items.filter(matches)
                if shown.isEmpty {
                    EmptyNote(search.isEmpty ? "Nothing in this period." : "Nothing matches.")
                } else {
                    BreakdownRows(dimension: dimension, rows: shown, filters: filters, sort: sort, showsMoney: showsMoney, showsDetails: true)
                }
            }
        }
    }

    private var orderMenu: some View {
        Menu {
            if related.count > 1 {
                Picker("Show", selection: Binding { dimension } set: { chosen = $0 }) {
                    ForEach(related) { item in Label { Text(item.title) } icon: { Image(systemName: item.symbol) }.tag(item) }
                }
            }
            if showsMoney {
                Picker("Order", selection: $sort) {
                    Text("Most visitors").tag(BreakdownSort.visitors)
                    Text("Most revenue").tag(BreakdownSort.revenue)
                    Text("Best conversion").tag(BreakdownSort.conversionRate)
                }
            }
        } label: {
            Label("Show and order", systemImage: "arrow.up.arrow.down")
        }
        .accessibilityIdentifier("order")
    }
}

struct FunnelScreen: View {
    let funnel: Funnel
    let filters: [Filter]

    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<Rows<FunnelResult>>()

    private func title(_ step: FunnelStep) -> String {
        step.label ?? step.value ?? (step.kind == .payment ? String(localized: "Payment") : String(localized: "Any page"))
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if !filters.isEmpty { FilterTitle(filters: filters) }
                StatusBanner(reading: reading)
                steps.frame(maxWidth: 720)
            }
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle(funnel.name)
        .refreshable { await window.pulled() }
        .reading(reading, .funnel(funnel.id, site.scope(settings.period, settings.filters(with: filters))))
        .accessibilityIdentifier("funnel")
    }

    private var steps: some View {
        Card {
            CardContent(reading: reading, height: 420) { rows in
                if let last = rows.items.last {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(formats.percent(last.conversionRate)).font(.system(.largeTitle, design: .rounded, weight: .bold)).monospacedDigit()
                        Text("get from the first step to the last").font(.subheadline).foregroundStyle(.secondary)
                    }
                    .padding(.bottom, 12)
                    .accessibilityElement(children: .combine)
                }
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(rows.items.enumerated()), id: \.offset) { index, item in
                        if index > 0 { drop(item) }
                        step(index, item)
                    }
                }
            }
        }
    }

    private func step(_ index: Int, _ item: FunnelResult) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(formats.count(index + 1)).font(.footnote.weight(.bold)).foregroundStyle(.secondary)
                Text(title(item.step)).font(.subheadline.weight(.medium)).lineLimit(2)
                Spacer()
                VStack(alignment: .trailing, spacing: 1) {
                    Text(formats.count(item.visitors)).font(.headline)
                    if app.seesRevenue(site), let revenue = item.revenue, revenue != 0 {
                        Text(formats.money(revenue, reading.currency ?? site.currency)).font(.footnote.weight(.medium)).foregroundStyle(Color.money)
                    }
                }
                .monospacedDigit().lineLimit(1)
            }
            GeometryReader { box in
                RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color.brand.opacity(0.12))
                    .overlay(alignment: .leading) {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill((item.step.kind == .payment ? Color.money : .brand).gradient)
                            .frame(width: item.visitors == 0 ? 0 : max(6, box.size.width * item.conversionRate))
                    }
            }
            .frame(height: 28)
        }
        .accessibilityElement(children: .combine)
    }

    private func drop(_ item: FunnelResult) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.down").imageScale(.small)
            Text("\(formats.percent(item.stepConversionRate)) go on, \(formats.count(item.dropoff)) leave")
        }
        .font(.footnote).foregroundStyle(.secondary)
        .padding(.vertical, 12).padding(.leading, 2)
    }
}

struct PaymentsScreen: View {
    let filters: [Filter]
    /// Opened from Today, which has no period or filters to choose. A day has few sales on most websites, and people who
    /// tap "See all" there want to see some: it lists the last 30 days.
    var isFromToday = false
    @Environment(\.site) private var site
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @Environment(\.formats) private var formats
    @Environment(\.scenePhase) private var scenePhase
    @State private var list = PagedList<Payment>()

    private struct Trigger: Hashable { let scope: Scope; let key: String; let refreshes: Int; let isActive: Bool }
    private struct Day: Identifiable {
        let id: CalendarDay
        let title: String
        var payments: [Payment]
    }

    private var period: Period { isFromToday ? .last30Days : settings.period }
    private var scope: Scope { site.scope(period, isFromToday ? filters : settings.filters(with: filters)) }

    private func page(_ offset: Int) -> Endpoint<Rows<Payment>> { .payments(scope, limit: PagedList<Payment>.pageSize, offset: offset) }

    private var days: [Day] {
        var days: [Day] = []
        for payment in list.items {
            let day = CalendarDay(payment.date, in: site.timeZone)
            if days.last?.id == day { days[days.count - 1].payments.append(payment) } else {
                days.append(Day(id: day, title: formats.day(payment.date, in: site.timeZone), payments: [payment]))
            }
        }
        return days
    }

    var body: some View {
        List {
            ForEach(days) { day in
                Section {
                    ForEach(day.payments) { payment in
                        if let id = payment.visitorID {
                            NavigationLink(value: Route.visitor(id: id, name: payment.customer ?? "")) { PaymentRow(payment: payment) }
                        } else {
                            PaymentRow(payment: payment)
                        }
                    }
                } header: {
                    VStack(alignment: .leading, spacing: 14) {
                        // Above the first day, so it scrolls away with it.
                        if day.id == days.first?.id {
                            Text(period.title).font(.headline).foregroundStyle(.primary).textCase(nil).accessibilityAddTraits(.isHeader)
                                .accessibilityIdentifier("payments-period")
                        }
                        Text(day.title)
                    }
                }
            }
            if let problem = list.problem, !list.items.isEmpty {
                ListProblem(problem: problem) { if list.hasMore { Task { await list.more(site.client, page) } } else { window.refresh() } }
            } else if list.hasMore {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear).onAppear { Task { await list.more(site.client, page) } }
            }
        }
        .environment(\.currency, list.currency)
        .overlay { ListState(list: list, empty: isFromToday ? "No payments in the last 30 days." : "No payments in this period.", symbol: "banknote") }
        .navigationTitle("Payments")
        .refreshable { await window.pulled() }
        .task(id: Trigger(scope: scope, key: site.client.cacheID, refreshes: window.refreshes, isActive: scenePhase != .background)) {
            guard scenePhase != .background else { return }
            await list.start(site.client, in: site.timeZone, refresh: window.refreshes, page)
        }
        .accessibilityIdentifier("payments")
    }
}

/// Loading, empty and failed lists.
struct ListState<Item: Decodable & Sendable & Identifiable>: View where Item.ID: Sendable {
    let list: PagedList<Item>
    let empty: LocalizedStringResource
    let symbol: String

    var body: some View {
        if list.items.isEmpty {
            if let problem = list.problem {
                ProblemView(problem: problem)
            } else if list.hasLoaded, !list.isLoading {
                ContentUnavailableView { Label { Text(empty) } icon: { Image(systemName: symbol) } }
            } else {
                ProgressView()
            }
        }
    }
}
