import OpenRevKit
import SwiftUI

/// All reports for a period, and with `filters` for one source, page, country…
struct ReportsScreen: View {
    /// What led here, on top of the filters that apply everywhere.
    var filters: [Filter] = []

    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings

    @State private var overview = Reading<Metrics>()
    @State private var series = Reading<Rows<OpenRevKit.Point>>()
    @State private var metric: Metric = .visitors
    @State private var selection: Int?
    @State private var notes = Reading<Rows<OpenRevKit.Note>>()
    @State private var keywords = Reading<Rows<Keyword>>()
    @State private var social = Reading<SocialReport>()
    @State private var crawlers = Reading<CrawlerReport>()
    /// Few websites have the reports at the end, and few people scroll there: they're only asked for then.
    @State private var isAtEnd = false

    private var showsMoney: Bool { app.seesRevenue(site) }
    private var scope: Scope { site.scope(settings.period, settings.filters(with: filters)) }
    private func currency<Value: Decodable & Sendable>(_ reading: Reading<Value>) -> String { reading.currency ?? site.currency }
    private var metrics: [Metric] { Metric.allCases.filter { (showsMoney || !$0.isMoney) && ($0 != .goal || overview.value?.kpi != nil) } }
    /// Searches, posts and crawlers can't be filtered, so they aren't there with a filter on.
    private var showsDiscovery: Bool { isAtEnd && scope.filters.isEmpty }
    private var keywordsEndpoint: Endpoint<Rows<Keyword>>? { showsDiscovery ? .searchKeywords(scope, limit: 5) : nil }
    private var socialEndpoint: Endpoint<SocialReport>? { showsDiscovery ? .social(scope) : nil }
    private var crawlersEndpoint: Endpoint<CrawlerReport>? { showsDiscovery ? .crawlers(scope) : nil }
    /// The goal these reports are about.
    private var goal: Filter? {
        let goals = scope.filters.filter { $0.dimension == .goal }
        return goals.count == 1 && goals[0].match == .is && goals[0].values.count == 1 ? goals[0] : nil
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if !filters.isEmpty { FilterTitle(filters: filters) }
                StatusBanner(reading: overview)
                if let problem = overview.problem, overview.value == nil {
                    ProblemView(problem: problem).containerRelativeFrame(.vertical) { height, _ in height * 0.6 }
                } else {
                    tiles
                    chart
                    if let goal { GoalCard(filter: goal, scope: scope).id(goal) }
                    Columns {
                        BreakdownCard(title: "Sources", dimensions: [.channel, .source, .campaign], filters: filters)
                        BreakdownCard(title: "Pages", dimensions: [.page, .entryPage, .exitPage], filters: filters)
                        BreakdownCard(title: "Places", dimensions: [.country, .region, .city], filters: filters)
                        BreakdownCard(title: "Devices", dimensions: [.device, .browser, .os], filters: filters)
                        BreakdownCard(title: "Goals", dimensions: [.goal], filters: filters)
                        FunnelsCard(filters: filters).onNear { isAtEnd = true }
                        discovery
                    }
                }
            }
            .pageLayout()
            .padding(.top, 4)
        }
        .background(Color.page)
        .refreshable { await window.pulled() }
        .reading(overview, .overview(scope))
        .reading(series, .timeseries(scope, by: settings.granularity))
        .reading(notes, .notes(scope))
        .reading(keywords, keywordsEndpoint)
        .reading(social, socialEndpoint)
        .reading(crawlers, crawlersEndpoint)
        .onChange(of: overview.value) { _, value in if let value { app.learned(value, about: site) } }
        .onChange(of: overview.value?.kpi == nil) { _, isMissing in if isMissing, overview.value != nil, metric == .goal { metric = .visitors } }
        .onChange(of: series.value?.items) { selection = nil }
        .onChange(of: series.loaded?.date, initial: true) { settings.shown = series.loaded?.report.range?.interval }
        .onChange(of: showsMoney) { _, shows in if !shows, metric.isMoney { metric = .visitors } }
        .accessibilityIdentifier("reports")
    }

    // MARK: Figures

    private var tiles: some View {
        let minimum: CGFloat = typeSize.isAccessibilitySize ? 240 : width == .regular ? 200 : 150
        return AdaptiveGrid(minimum: minimum, spacing: 10, lineSpacing: 10) {
            ForEach(metrics) { item in
                Button { metric = item } label: { tile(item) }
                    .buttonStyle(.plain)
                    .hoverEffect()
                    .accessibilityAddTraits(metric == item ? .isSelected : [])
                    .accessibilityIdentifier("metric-\(item.rawValue)")
            }
        }
    }

    private func tile(_ item: Metric) -> some View {
        let isSelected = metric == item
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                if item == .goal { Image(systemName: "star.fill").imageScale(.small).foregroundStyle(.orange).accessibilityLabel(Text("Main goal")) }
                Text(item.name(overview.value)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .font(.footnote).foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(overview.isFirstLoad ? "00,000" : item.text(overview.value.flatMap(item.value), currency: currency(overview), formats))
                    .font(.title2.weight(.semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.5)
                    .skeleton(overview.isFirstLoad)
                Spacer(minLength: 0)
                ChangeLabel(
                    trend: Trend(overview.value.flatMap(item.value), overview.loaded?.report.comparable().flatMap(item.value)), isBetterWhenLower: item.isBetterWhenLower
                ).font(.caption).lineLimit(1).layoutPriority(1)
            }
            .outdated(overview.isOutdated)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.card, in: .rect(cornerRadius: 14, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(item.color, lineWidth: isSelected ? 2 : 0) }
        .contentShape(.rect(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    // MARK: Over time

    private var granularity: Granularity {
        // The answer's own comes first: the server chooses larger steps than asked for when a period is long.
        series.loaded?.report.range?.interval ?? settings.granularity ?? settings.period.granularities(timeZone: site.timeZone).first ?? .day
    }

    private var chart: some View {
        Card {
            CardContent(reading: series, height: 240) { rows in
                let points = rows.items
                let selected = selection.flatMap { points.indices.contains($0) ? points[$0] : nil }
                VStack(alignment: .leading, spacing: 10) {
                    // While a finger is on the chart, its header tells that bucket's figures.
                    HStack(alignment: .firstTextBaseline) {
                        Text(selected.map { formats.bucket($0.label, granularity, long: true) } ?? metric.name(overview.value)).font(.headline)
                        Spacer()
                        Text(selected.map { metric.text(metric.value($0), currency: currency(series), formats) } ?? " ")
                            .font(.headline).monospacedDigit().foregroundStyle(metric.color)
                    }
                    .lineLimit(1).minimumScaleFactor(0.7)
                    TimelineChart(
                        values: points.enumerated().map { ChartValue(index: $0, label: $1.label, value: metric.value($1) ?? 0) }, granularity: granularity,
                        isTotal: metric.isTotal, color: metric.color, unfinished: unfinished(points), notes: marked(points), axis: { metric.text($0, currency: currency(series), formats) },
                        selection: $selection
                    )
                    .frame(height: width == .regular ? 300 : 210)
                    .accessibilityLabel(Text(metric.name(overview.value)))
                    .accessibilityIdentifier("chart")
                    if let notes = notes.value?.items, !notes.isEmpty { NotesList(notes: notes).outdated(self.notes.isOutdated) }
                }
            }
        }
    }

    private func marked(_ points: [OpenRevKit.Point]) -> Set<Int> {
        Set((notes.value?.items ?? []).compactMap { points.index(of: $0.date, until: series.loaded?.report.range?.to) })
    }

    // MARK: How it's found

    /// The server also answers websites that have none of this, with nothing in it. They don't get to see empty cards.
    @ViewBuilder private var discovery: some View {
        if scope.filters.isEmpty {
            if let rows = keywords.value?.items, !rows.isEmpty {
                Card("Google searches") {
                    VStack(spacing: 14) { ForEach(rows.prefix(5)) { KeywordRow(keyword: $0, showsMoney: showsMoney) } }
                        .environment(\.currency, keywords.currency).outdated(keywords.isOutdated)
                } accessory: {
                    NavigationLink("See all", value: Route.keywords).font(.subheadline).accessibilityIdentifier("all-keywords")
                }
            }
            if let report = social.value, !report.isEmpty {
                Card("Posts") {
                    VStack(spacing: 14) {
                        ForEach((report.posts.isEmpty ? report.profiles : report.posts).prefix(2)) { SocialPostRow(post: $0, isProfile: report.posts.isEmpty, showsMoney: showsMoney) }
                    }
                    .environment(\.currency, social.currency).outdated(social.isOutdated)
                } accessory: {
                    NavigationLink("See all", value: Route.social).font(.subheadline).accessibilityIdentifier("all-social")
                }
            }
            if let report = crawlers.value, report.summary.hits > 0 {
                Card("AI and crawlers") {
                    Facts(facts(report.summary)).outdated(crawlers.isOutdated)
                } accessory: {
                    NavigationLink("See all", value: Route.crawlers).font(.subheadline).accessibilityIdentifier("all-crawlers")
                }
            }
        }
    }

    private func facts(_ summary: CrawlerReport.Summary) -> [Fact] {
        var facts = CrawlerCategory.allCases.map { Fact($0.title, formats.count(summary.byCategory[$0])) }
        facts.append(Fact("Visitors from AI", formats.count(summary.visitorsFromAI)))
        return facts
    }

    private func unfinished(_ points: [OpenRevKit.Point]) -> Int? {
        guard let range = series.loaded?.report.range, range.to > .now else { return nil }
        return points.lastIndex { $0.start <= .now }
    }
}

/// What the reports below are about.
struct FilterTitle: View {
    let filters: [Filter]
    @Environment(\.formats) private var formats

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(filters) { filter in
                HStack(spacing: 8) {
                    Image(systemName: filter.dimension.symbol).foregroundStyle(.secondary).imageScale(.small)
                    Text(filter.dimension.singular).foregroundStyle(.secondary)
                    Text(filter.summary(formats)).fontWeight(.semibold).lineLimit(2)
                    Spacer(minLength: 0)
                }
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("filters")
    }
}

/// The top of one or a few related breakdowns.
struct BreakdownCard: View {
    let title: LocalizedStringResource
    let dimensions: [ReportDimension]
    let filters: [Filter]

    @Environment(\.site) private var site
    @Environment(AppModel.self) private var app
    @Environment(ReportSettings.self) private var settings
    @State private var chosen: ReportDimension?
    @State private var reading = Reading<Rows<BreakdownRow>>()
    @State private var isNear = false

    private var dimension: ReportDimension { chosen ?? dimensions[0] }

    var body: some View {
        Card(title) {
            if dimensions.count > 1 {
                Picker("Show", selection: Binding { dimension } set: { chosen = $0 }) {
                    ForEach(dimensions) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
            CardContent(reading: reading, height: 260) { rows in
                if rows.items.isEmpty {
                    EmptyNote(dimension == .goal ? "No goals in this period." : "Nothing in this period.")
                } else {
                    if dimension == .country { CountryMap(rows: rows.items) }
                    BreakdownRows(dimension: dimension, rows: Array(rows.items.prefix(7)), filters: filters, showsMoney: app.seesRevenue(site))
                }
            }
        } accessory: {
            NavigationLink("See all", value: Route.breakdown(dimension, filters)).font(.subheadline)
                .accessibilityIdentifier("all-\(dimensions[0].rawValue)")
        }
        .onNear { isNear = true }
        .reading(reading, isNear ? .breakdown(dimension, site.scope(settings.period, settings.filters(with: filters)), limit: dimension == .country ? 300 : 8) : nil)
    }
}

struct FunnelsCard: View {
    let filters: [Filter]
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @State private var funnels = Reading<Rows<Funnel>>()
    @State private var isNear = false

    var body: some View {
        Card("Funnels") {
            CardContent(reading: funnels, height: 120) { rows in
                if rows.items.isEmpty {
                    EmptyNote("Funnels you make in the dashboard show up here.")
                } else {
                    VStack(spacing: 14) {
                        ForEach(rows.items) { funnel in
                            NavigationLink(value: Route.funnel(funnel, filters)) {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(funnel.name).font(.subheadline.weight(.medium))
                                        Text("\(funnel.steps.count) steps").font(.footnote).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .onNear { isNear = true }
        .reading(funnels, isNear ? .funnels(websiteID: site.websiteID) : nil)
    }
}
