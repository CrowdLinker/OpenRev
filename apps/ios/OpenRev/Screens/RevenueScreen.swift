import Charts
import OpenRevKit
import SwiftUI

/// What came in, what comes in every month, and what customers are worth.
struct RevenueScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings

    @State private var overview = Reading<Metrics>()
    @State private var series = Reading<Rows<OpenRevKit.Point>>()
    @State private var mrr = Reading<MRRReport>()
    @State private var payments = Reading<Rows<Payment>>()
    @State private var lifetime = Reading<Rows<LifetimeValueRow>>()
    @State private var group: AcquisitionGroup = .channel
    @State private var selection: Int?
    @State private var mrrSelection: Int?

    private var scope: Scope { site.scope(settings.period, settings.filters) }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: overview)
                if let problem = overview.problem, overview.value == nil {
                    ProblemView(problem: problem).containerRelativeFrame(.vertical) { height, _ in height * 0.6 }
                } else {
                    Columns(minimum: 440.0.clamped(to: width == .regular ? 440 : 280)) {
                        revenue
                        recurring
                        latest
                        // The server doesn't filter this one, and it would look as if it did.
                        if settings.filters.isEmpty { value }
                    }
                }
            }
            .pageLayout()
        }
        .background(Color.page)
        .refreshable { await window.pulled() }
        .reading(overview, .overview(scope))
        .reading(series, .timeseries(scope, by: settings.granularity))
        .reading(mrr, .mrr(scope))
        .reading(payments, .payments(scope, limit: 6))
        .reading(lifetime, settings.filters.isEmpty ? .lifetimeValue(scope, by: group) : nil)
        .onChange(of: overview.value) { _, value in if let value { app.learned(value, about: site) } }
        .onChange(of: series.value?.items) { selection = nil }
        .onChange(of: series.loaded?.date, initial: true) { settings.shown = series.loaded?.report.range?.interval }
        .onChange(of: mrr.value?.timeseries) { mrrSelection = nil }
        .accessibilityIdentifier("revenue")
    }

    private func money<Value: Decodable & Sendable>(_ value: Double?, _ reading: Reading<Value>, _ style: Formats.MoneyStyle = .short) -> String {
        value.map { formats.money($0, reading.currency ?? site.currency, style) } ?? "–"
    }

    private func headline(_ title: String, _ value: String, trend: Trend) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.subheadline).foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(value).font(.system(.largeTitle, design: .rounded, weight: .bold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.5)
                ChangeLabel(trend: trend).font(.subheadline)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var revenue: some View {
        Card {
            CardContent(reading: overview, height: 330) { now in
                let points = series.value?.items ?? []
                let selected = selection.flatMap { points.indices.contains($0) ? points[$0] : nil }
                let interval = series.loaded?.report.range?.interval ?? settings.granularity ?? .day
                headline(
                    selected.map { formats.bucket($0.label, interval, long: true) } ?? String(localized: "Revenue"), money(selected?.revenue ?? now.revenue, overview),
                    trend: selected == nil ? Trend(now.revenue, overview.loaded?.report.comparable()?.revenue) : Trend(nil, nil))
                TimelineChart(
                    values: points.enumerated().map { ChartValue(index: $0, label: $1.label, value: $1.revenue ?? 0) }, granularity: interval, isTotal: true,
                    color: .money, axis: { money($0, series) }, selection: $selection
                )
                .frame(height: 190).outdated(series.isOutdated)
                .accessibilityLabel("Revenue over time")
                Facts([
                    ("New sales", money(now.newRevenue, overview)), ("Renewals", money(now.renewalRevenue, overview)), ("Refunds", money(now.refunds, overview)),
                    ("Payments", formats.count(now.payments ?? 0)), ("Average payment", money(now.averageOrder, overview, .regular)),
                    ("Conversion", now.conversionRate.map { formats.percent($0) } ?? "–"),
                ])
            }
        }
    }

    private var recurring: some View {
        Card {
            CardContent(reading: mrr, height: 330) { report in
                let summary = report.summary
                if summary.mrr == 0, summary.mrrStart == 0, summary.newSubscribers == 0 {
                    Text("Monthly recurring revenue").font(.headline)
                    EmptyNote("Subscriptions show up here with their first payment.")
                } else {
                    let points = report.timeseries
                    let selected = mrrSelection.flatMap { points.indices.contains($0) ? points[$0] : nil }
                    let interval = mrr.loaded?.report.range?.interval ?? .day
                    headline(
                        selected.map { formats.bucket($0.label, interval, long: true) } ?? String(localized: "Monthly recurring revenue"),
                        money(selected?.mrr ?? summary.mrr, mrr), trend: selected == nil ? Trend(summary.mrr, summary.mrrStart) : Trend(nil, nil))
                    TimelineChart(
                        values: points.enumerated().map { ChartValue(index: $0, label: $1.label, value: $1.mrr) }, granularity: interval, isTotal: false,
                        color: .money, axis: { money($0, mrr) }, selection: $mrrSelection
                    )
                    .frame(height: 190)
                    .accessibilityLabel("Monthly recurring revenue over time")
                    MovementsView(movements: summary.movements)
                    Facts([
                        ("Subscribers", formats.count(summary.subscribers)), ("Per subscriber", money(summary.revenuePerSubscriber, mrr, .regular)),
                        ("Yearly", money(summary.arr, mrr)), ("Churn", summary.churnRate.map { formats.percent($0) } ?? "–"),
                        ("Retention", summary.netRevenueRetention.map { formats.percent($0) } ?? "–"),
                    ])
                }
            }
        }
    }

    private var latest: some View {
        Card("Payments") {
            CardContent(reading: payments, height: 260) { rows in
                if rows.items.isEmpty {
                    EmptyNote("No payments in this period.")
                } else {
                    VStack(spacing: 14) { ForEach(rows.items) { PaymentLink(payment: $0, showsDate: true) } }
                }
            }
        } accessory: {
            NavigationLink("See all", value: Route.payments([])).font(.subheadline).accessibilityIdentifier("all-payments")
        }
    }

    private var value: some View {
        Card("Customer value") {
            Picker("By", selection: $group) { ForEach(AcquisitionGroup.allCases) { Text($0.title).tag($0) } }
                .pickerStyle(.segmented).labelsHidden()
            CardContent(reading: lifetime, height: 260) { rows in
                if rows.items.isEmpty {
                    EmptyNote("No new customers in this period.")
                } else {
                    VStack(spacing: 12) {
                        ForEach(rows.items.prefix(8)) { row in
                            HStack {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(group.dimension.display(row.value, formats)).font(.subheadline).lineLimit(1)
                                    Text("\(row.customers) customers, \(formats.percent(row.repeatRate, decimals: 0)) paid again")
                                        .font(.footnote).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                                }
                                Spacer(minLength: 8)
                                Text(money(row.averageValue, lifetime)).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(Color.money)
                            }
                            .accessibilityElement(children: .combine)
                        }
                        Text("What customers won in this period have paid on average since their first visit.").font(.footnote).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }
}

extension Double {
    fileprivate func clamped(to limit: Double) -> Double { min(self, limit) }
}

/// Small figures with their names.
struct Facts: View {
    let items: [(LocalizedStringResource, String)]
    @ScaledMetric(relativeTo: .footnote) private var width = 88.0
    init(_ items: [(LocalizedStringResource, String)]) { self.items = items }

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: width), spacing: 12, alignment: .topLeading)], alignment: .leading, spacing: 12) {
            ForEach(items.indices, id: \.self) { index in
                VStack(alignment: .leading, spacing: 2) {
                    Text(items[index].0).font(.footnote).foregroundStyle(.secondary)
                    Text(items[index].1).font(.subheadline.weight(.semibold)).monospacedDigit()
                }
                .lineLimit(1).minimumScaleFactor(0.7)
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.top, 4)
    }
}

/// What made MRR grow and shrink.
struct MovementsView: View {
    let movements: Movements
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @Environment(\.currency) private var currency

    var body: some View {
        let rows: [(LocalizedStringResource, Double)] = [
            ("New", movements.new), ("Upgrades", movements.expansion), ("Came back", movements.reactivation), ("Downgrades", movements.contraction),
            ("Cancelled", movements.churn),
        ].filter { $0.1 != 0 }
        let largest = rows.map { abs($0.1) }.max() ?? 1
        VStack(spacing: 6) {
            ForEach(rows.indices, id: \.self) { index in
                let (title, amount) = rows[index]
                HStack(spacing: 10) {
                    Text(title).frame(width: 92, alignment: .leading).lineLimit(1).minimumScaleFactor(0.7)
                    GeometryReader { box in
                        Capsule().fill((amount > 0 ? Color.money : .red).opacity(0.75)).frame(width: max(4, box.size.width * abs(amount) / largest))
                            .frame(maxHeight: .infinity)
                    }
                    .frame(height: 8)
                    Text((amount > 0 ? "+" : "") + formats.money(amount, currency ?? site.currency)).monospacedDigit().foregroundStyle(.secondary)
                        .frame(minWidth: 64, alignment: .trailing)
                }
                .font(.footnote)
                .accessibilityElement(children: .combine)
            }
        }
    }
}
