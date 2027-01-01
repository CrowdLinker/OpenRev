import OpenRevKit
import SwiftUI

/// How today is going, next to yesterday at the same time, and what just happened.
struct TodayScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.openSection) private var openSection
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window

    @State private var overview = Reading<Metrics>()
    @State private var today = Reading<Rows<OpenRevKit.Point>>()
    @State private var yesterday = Reading<Rows<OpenRevKit.Point>>()
    @State private var live = Reading<Realtime>()
    @State private var sources = Reading<Rows<BreakdownRow>>()
    @State private var pages = Reading<Rows<BreakdownRow>>()
    @State private var payments = Reading<Rows<Payment>>()

    @State private var hasRoom = true

    private var showsMoney: Bool { app.seesRevenue(site) }
    private var currency: String { overview.currency ?? site.currency }
    /// Large, and larger for people who read large text.
    @ScaledMetric(relativeTo: .largeTitle) private var headlineSize = 52.0

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: overview)
                if let problem = overview.problem, overview.value == nil {
                    ProblemView(problem: problem).containerRelativeFrame(.vertical) { height, _ in height * 0.7 }
                } else {
                    AttentionCard()
                    hero
                    Columns {
                        if showsMoney { sales }
                        breakdown(.source, sources, title: "Where people come from")
                        breakdown(.page, pages, title: "What they look at")
                    }
                }
            }
            .pageLayout()
        }
        .background(Color.page)
        .refreshable { await window.pulled() }
        .reading(overview, .overview(site.scope(.today)), every: .seconds(60))
        .reading(today, .timeseries(site.scope(.today), by: .hour), every: .seconds(60))
        .reading(yesterday, .timeseries(site.scope(.yesterday), by: .hour), every: .seconds(600))
        .reading(live, .realtime(websiteID: site.websiteID), every: .seconds(15))
        .reading(sources, .breakdown(.source, site.scope(.today), limit: 6), every: .seconds(60))
        .reading(pages, .breakdown(.page, site.scope(.today), limit: 6), every: .seconds(60))
        .reading(payments, showsMoney ? .payments(site.scope(.last7Days), limit: 6) : nil, every: .seconds(60))
        .onChange(of: overview.value) { _, metrics in 
            guard let metrics else { return }
            app.learned(metrics, about: site)
            if currency != site.currency { Task { await app.refreshWebsites() } }
        }
        .accessibilityIdentifier("today")
    }

    // MARK: The first five seconds

    private var hero: some View {
        Card {
            if width == .regular, hasRoom {
                HStack(alignment: .top, spacing: 32) {
                    VStack(alignment: .leading, spacing: 20) {
                        headline
                        figures
                    }
                    .frame(maxWidth: 380, alignment: .leading)
                    race.frame(minHeight: 260)
                }
            } else {
                headline
                race.frame(height: 150)
                figures
            }
        }
        // Next to another app's window, a wide layout can still be a narrow one.
        .onGeometryChange(for: Bool.self) { $0.size.width >= 500 } action: { hasRoom = $0 }
    }

    private var main: Metric { showsMoney ? .revenue : .visitors }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(showsMoney ? "Revenue today" : "Visitors today").font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                Spacer()
                Button { openSection(.visitors) } label: { online }.buttonStyle(.plain).accessibilityIdentifier("online")
            }
            Text(overview.isFirstLoad ? "$0,000" : main.text(overview.value.flatMap(main.value), currency: currency, formats))
                .font(.system(size: headlineSize, weight: .bold, design: .rounded))
                .monospacedDigit()
                .lineLimit(1).minimumScaleFactor(0.4)
                .contentTransition(.numericText())
                .animation(.snappy, value: overview.value)
                .skeleton(overview.isFirstLoad)
                .accessibilityIdentifier("headline")
            comparison(main).font(.subheadline)
        }
    }

    private func comparison(_ metric: Metric) -> some View {
        let before = overview.loaded?.report.previous
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { comparisonParts(metric, before) }
            VStack(alignment: .leading, spacing: 2) { comparisonParts(metric, before) }
        }
        .lineLimit(1).minimumScaleFactor(0.7)
    }

    @ViewBuilder private func comparisonParts(_ metric: Metric, _ before: Metrics?) -> some View {
        ChangeLabel(trend: Trend(overview.value.flatMap(metric.value), overview.loaded?.report.comparable().flatMap(metric.value)), isBetterWhenLower: metric.isBetterWhenLower)
        if let before, let value = metric.value(before) {
            // Servers before `compare=elapsed` compare with all of yesterday, and the words must say so.
            let text = metric.text(value, currency: currency, formats)
            Text(overview.loaded?.report.previousRange != nil ? "\(text) yesterday by now" : "\(text) yesterday")
                .foregroundStyle(.secondary)
        }
    }

    private var online: some View {
        HStack(spacing: 7) {
            LiveDot()
            Text("\(formats.count(live.value?.visitors ?? 0)) online").monospacedDigit().contentTransition(.numericText()).lineLimit(1).fixedSize()
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(Color.money.opacity(0.13), in: .capsule)
        // Who was online when the figures were saved says nothing.
        .opacity(live.value == nil || live.problem != nil ? 0 : 1)
    }

    @ViewBuilder private var race: some View {
        if let points = today.value?.items {
            let now = Date.now
            let before = yesterday.value?.items ?? []
            DayRaceChart(
                today: Glance.samples(points, until: now, main.value), yesterday: Glance.samples(before, until: .distantFuture, main.value), color: main.color,
                axis: { main.text($0, currency: currency, formats) }
            )
            .accessibilityLabel(Text("Today compared with yesterday, hour by hour"))
        } else {
            Color.clear
        }
    }

    /// Three fit on the smallest iPhone, and fewer as the text grows.
    @ScaledMetric(relativeTo: .footnote) private var figureWidth = 88.0

    private var figures: some View {
        // The goal its owner follows is worth more than what can be worked out from the other two.
        let hasGoal = overview.value?.kpi != nil
        let metrics: [Metric] = showsMoney ? [.visitors, .conversionRate, hasGoal ? .goal : .revenuePerVisitor] : [.visits, .pageviews, hasGoal ? .goal : .bounceRate]
        return AdaptiveGrid(minimum: figureWidth, spacing: 12, lineSpacing: 14) {
            ForEach(metrics) { metric in
                VStack(alignment: .leading, spacing: 3) {
                    Text(metric == .revenuePerVisitor ? String(localized: "Per visitor") : metric.name(overview.value)).font(.footnote).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                    Text(overview.isFirstLoad ? "0,000" : metric.text(overview.value.flatMap(metric.value), currency: currency, formats))
                        .font(.title3.weight(.semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
                        .skeleton(overview.isFirstLoad)
                    ChangeLabel(
                        trend: Trend(overview.value.flatMap(metric.value), overview.loaded?.report.comparable().flatMap(metric.value)),
                        isBetterWhenLower: metric.isBetterWhenLower
                    ).font(.caption)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    // MARK: What happened

    private var sales: some View {
        Card("Latest sales") {
            CardContent(reading: payments, height: 220) { rows in
                if rows.items.isEmpty {
                    EmptyNote("No sales in the last 7 days.")
                } else {
                    VStack(spacing: 14) { ForEach(rows.items) { PaymentLink(payment: $0, showsDate: !isToday($0.date)) } }
                }
            }
        } accessory: {
            NavigationLink("See all", value: Route.payments([])).font(.subheadline)
        }
    }

    private func isToday(_ date: Date) -> Bool { CalendarDay(date, in: site.timeZone) == CalendarDay(.now, in: site.timeZone) }

    private func breakdown(_ dimension: ReportDimension, _ reading: Reading<Rows<BreakdownRow>>, title: LocalizedStringResource) -> some View {
        Card(title) {
            CardContent(reading: reading, height: 220) { rows in
                if rows.items.isEmpty {
                    EmptyNote("Nobody yet today.")
                } else {
                    BreakdownRows(dimension: dimension, rows: rows.items, filters: [], showsMoney: showsMoney)
                }
            }
        } accessory: {
            NavigationLink("See all", value: Route.breakdown(dimension, [])).font(.subheadline)
        }
    }
}
