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
    @State private var recurringBy = Reading<Rows<MRRGroupRow>>()
    @State private var profit = Reading<ProfitReport>()
    @State private var retention = Reading<RetentionReport>()
    @State private var traced = Reading<TracedReport>()
    @State private var failed = Reading<FailedPaymentsReport>()
    @State private var isAtEnd = false
    @State private var group: AcquisitionGroup = .channel
    @State private var recurringGroup: AcquisitionGroup = .channel
    @State private var selection: Int?
    @State private var mrrSelection: Int?

    private var scope: Scope { site.scope(settings.period, settings.filters) }

    // In parts, because the compiler gives up on all of it at once.
    var body: some View {
        sales
            .reading(recurringBy, hasSubscriptions ? .mrrBreakdown(scope, by: recurringGroup) : nil)
            .reading(profit, .profit(scope, by: .channel, limit: 1))
            .reading(retention, hasSubscriptions ? .retention(site.scope(.allTime, settings.filters), by: .channel) : nil)
            .reading(traced, isAtEnd ? .traced(site.scope(settings.period)) : nil)
            .reading(failed, isAtEnd ? .failedPayments(scope, by: .channel) : nil)
            .reading(lifetime, settings.filters.isEmpty ? .lifetimeValue(scope, by: group) : nil)
            .accessibilityIdentifier("revenue")
    }

    private var sales: some View {
        page
            .reading(overview, .overview(scope))
            .reading(series, .timeseries(scope, by: settings.granularity))
            .reading(mrr, .mrr(scope))
            .reading(payments, .payments(scope, limit: 6))
            .onChange(of: overview.value) { _, value in if let value { app.learned(value, about: site) } }
            .onChange(of: series.value?.items) { selection = nil }
            .onChange(of: series.loaded?.date, initial: true) { settings.shown = series.loaded?.report.range?.interval }
            .onChange(of: mrr.value?.timeseries) { mrrSelection = nil }
    }

    private var page: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: overview, saysEstimated: false)
                if let problem = overview.problem, overview.value == nil {
                    ProblemView(problem: problem).containerRelativeFrame(.vertical) { height, _ in height * 0.6 }
                } else {
                    Columns(minimum: 440.0.clamped(to: width == .regular ? 440 : 280)) {
                        revenue
                        if !profit.isUnknown { ProfitCard(reading: profit) }
                        recurring
                        if hasSubscriptions { subscribers }
                        sources
                        latest
                    }
                }
            }
            .pageLayout()
        }
        .background(Color.page)
        .refreshable { await window.pulled() }
    }

    @ViewBuilder private var subscribers: some View {
        recurringSources
        if !retention.isUnknown { RetentionCard(reading: retention) }
    }

    @ViewBuilder private var sources: some View {
        BreakdownCard(title: "Revenue by source", dimensions: [.source, .channel, .campaign], filters: [], sort: .revenue).onNear { isAtEnd = true }
        // The server doesn't filter this one, and it would look as if it did.
        if settings.filters.isEmpty { value }
        if !traced.isUnknown { TracedCard(reading: traced) }
        if !failed.isUnknown { FailedPaymentsCard(reading: failed) }
    }

    private var hasSubscriptions: Bool { mrr.value.map { $0.summary.mrr > 0 || $0.summary.mrrStart > 0 } ?? false }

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
                let before = overview.loaded?.report.comparable()
                Facts([
                    Fact("New sales", money(now.newRevenue, overview), trend: Trend(now.newRevenue, before?.newRevenue)),
                    Fact("Renewals", money(now.renewalRevenue, overview), trend: Trend(now.renewalRevenue, before?.renewalRevenue)),
                    Fact("Refunds", money(now.refunds, overview), trend: Trend(now.refunds, before?.refunds), isBetterWhenLower: true),
                    Fact("Payments", formats.count(now.payments ?? 0), trend: Trend(now.payments.map(Double.init), before?.payments.map(Double.init))),
                    Fact("Average payment", money(now.averageOrder, overview, .regular), trend: Trend(now.averageOrder, before?.averageOrder)),
                    Fact("Customers", formats.count(now.customers ?? 0), trend: Trend(now.customers.map(Double.init), before?.customers.map(Double.init))),
                    Fact("Conversion", now.conversionRate.map { formats.percent($0) } ?? "–", trend: Trend(now.conversionRate, before?.conversionRate)),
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
                        Fact("Subscribers", formats.count(summary.subscribers), trend: Trend(Double(summary.subscribers), Double(summary.subscribersStart))),
                        Fact("New", formats.count(summary.newSubscribers)), Fact("Lost", formats.count(summary.churnedSubscribers)),
                        Fact("Per subscriber", money(summary.revenuePerSubscriber, mrr, .regular)), Fact("Yearly", money(summary.arr, mrr)),
                        Fact("Churn", summary.churnRate.map { formats.percent($0) } ?? "–"), Fact("Revenue churn", summary.revenueChurnRate.map { formats.percent($0) } ?? "–"),
                        Fact("Retention", summary.netRevenueRetention.map { formats.percent($0) } ?? "–"),
                    ])
                }
            }
        }
    }

    /// Where the subscribers came from.
    private var recurringSources: some View {
        Card("MRR by acquisition") {
            Picker("By", selection: $recurringGroup) { ForEach(AcquisitionGroup.allCases) { Text($0.title).tag($0) } }
                .pickerStyle(.segmented).labelsHidden()
            CardContent(reading: recurringBy, height: 260) { rows in
                if rows.items.isEmpty {
                    EmptyNote("No subscribers in this period.")
                } else {
                    VStack(spacing: 12) {
                        ForEach(rows.items.prefix(8)) { row in
                            HStack {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(recurringGroup.dimension.display(row.value, formats)).font(.subheadline).lineLimit(1)
                                    // Never what's new without what's lost.
                                    Text(movement(row)).font(.footnote).foregroundStyle(.secondary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 8)
                                Text(money(row.mrr, recurringBy)).font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(Color.money).layoutPriority(1)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("recurring-by")
    }

    private func movement(_ row: MRRGroupRow) -> String {
        var parts = [row.subscribers == 1 ? String(localized: "1 subscriber") : String(localized: "\(formats.count(row.subscribers)) subscribers")]
        if row.newMRR != 0 { parts.append(String(localized: "\(money(abs(row.newMRR), recurringBy)) new")) }
        if row.churnedMRR != 0 { parts.append(String(localized: "\(money(abs(row.churnedMRR), recurringBy)) lost")) }
        return parts.joined(separator: " · ")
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
        Card("Customer lifetime value") {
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

/// A small figure with its name.
struct Fact {
    let title: LocalizedStringResource
    let value: String
    let trend: Trend
    let isBetterWhenLower: Bool

    init(_ title: LocalizedStringResource, _ value: String, trend: Trend = Trend(nil, nil), isBetterWhenLower: Bool = false) {
        self.title = title
        self.value = value
        self.trend = trend
        self.isBetterWhenLower = isBetterWhenLower
    }
}

struct Facts: View {
    let items: [Fact]
    @ScaledMetric private var width: Double
    init(_ items: [Fact], width: Double = 88) {
        self.items = items
        _width = ScaledMetric(wrappedValue: width, relativeTo: .footnote)
    }

    var body: some View {
        AdaptiveGrid(minimum: width, spacing: 12, lineSpacing: 12) {
            ForEach(items.indices, id: \.self) { index in
                VStack(alignment: .leading, spacing: 2) {
                    Text(items[index].title).font(.footnote).foregroundStyle(.secondary)
                    Text(items[index].value).font(.subheadline.weight(.semibold)).monospacedDigit()
                    ChangeLabel(trend: items[index].trend, isBetterWhenLower: items[index].isBetterWhenLower).font(.caption)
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
