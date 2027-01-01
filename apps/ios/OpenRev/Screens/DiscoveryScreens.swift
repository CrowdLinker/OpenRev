import Charts
import OpenRevKit
import SwiftUI

// How the website is found: searches, posts and crawlers. The server has them for websites that have set them up, and
// doesn't filter them, so there's no filter button here.

// MARK: - Searches

struct KeywordRow: View {
    let keyword: Keyword
    let showsMoney: Bool
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @Environment(\.currency) private var currency

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(keyword.query).font(.subheadline).lineLimit(2)
                Text("Position \(keyword.position, format: .number.precision(.fractionLength(1))), \(formats.percent(keyword.clickRate)) click it")
                    .font(.footnote).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(keyword.clicks == 1 ? "1 click" : "\(formats.count(keyword.clicks)) clicks").font(.subheadline.weight(.medium))
                if showsMoney, let revenue = keyword.revenue, revenue > 0 {
                    Text(formats.money(revenue, currency ?? site.currency)).font(.footnote.weight(.medium)).foregroundStyle(Color.money)
                } else {
                    Text("\(formats.count(keyword.impressions)) views").font(.footnote).foregroundStyle(.secondary)
                }
            }
            .monospacedDigit().lineLimit(1).layoutPriority(1)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

struct KeywordsScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<Rows<Keyword>>()
    @State private var sort: KeywordSort = .clicks
    @State private var search = ""
    @State private var length = 80

    private var showsMoney: Bool { app.seesRevenue(site) }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: reading)
                Card {
                    CardContent(reading: reading, height: 480) { rows in
                        let shown = rows.items.filter { search.isEmpty || $0.query.localizedStandardContains(search) }
                        if shown.isEmpty {
                            if search.isEmpty {
                                EmptyReport(
                                    title: "No searches in this period", symbol: AppSection.searches.symbol,
                                    text: String(localized: "They come from Google Search Console, once it's connected to your website in the dashboard."))
                            } else {
                                EmptyNote("Nothing matches.")
                            }
                        } else {
                            // Not lazy: see the journey in VisitorScreen.
                            VStack(spacing: 14) { ForEach(shown.prefix(length)) { KeywordRow(keyword: $0, showsMoney: showsMoney) } }
                            if shown.count > length { Button("Show more") { length += 80 }.font(.subheadline).padding(.top, 14) }
                        }
                    }
                }
                Group {
                    if showsMoney {
                        Text("From Google Search Console, which is about two days behind. Revenue is an estimate, from the pages each search led to.")
                    } else {
                        Text("From Google Search Console, which is about two days behind.")
                    }
                }
                .font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle("Searches")
        .searchable(text: $search, prompt: Text("Find in this list"))
        .refreshable { await window.pulled() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Picker("Order", selection: $sort) {
                        Text("Most clicks").tag(KeywordSort.clicks)
                        Text("Most views").tag(KeywordSort.impressions)
                        if showsMoney { Text("Most revenue").tag(KeywordSort.revenue) }
                    }
                } label: {
                    Label("Order", systemImage: "arrow.up.arrow.down")
                }
                .accessibilityIdentifier("order")
            }
        }
        .reading(reading, .searchKeywords(site.scope(settings.period), sort: sort, limit: 500))
        .accessibilityIdentifier("keywords")
    }
}

// MARK: - Posts

struct SocialPostRow: View {
    let post: SocialPost
    var isProfile = false
    let showsMoney: Bool
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @Environment(\.currency) private var currency

    private var author: String { post.authorName ?? post.author ?? post.platform.title }

    private var byline: String {
        var parts: [String] = []
        if post.authorName != nil, let author = post.author { parts.append(post.platform == .x ? "@\(author)" : author) }
        parts.append(post.platform.title)
        if !isProfile { parts.append(formats.shortDay(post.date, in: site.timeZone)) }
        return parts.joined(separator: " · ")
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Avatar(name: author, size: 32)
                VStack(alignment: .leading, spacing: 1) {
                    Text(author).font(.subheadline.weight(.semibold))
                    Text(byline).font(.footnote).foregroundStyle(.secondary)
                }
                .lineLimit(1)
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 1) {
                    if showsMoney, let revenue = post.revenue, revenue > 0 {
                        Text(formats.money(revenue, currency ?? site.currency)).fontWeight(.semibold).foregroundStyle(Color.money)
                    }
                    Text(Phrase.visitors(post.visitors, formats)).foregroundStyle(.secondary)
                }
                .font(.footnote).monospacedDigit().lineLimit(1).layoutPriority(1)
            }
            if !isProfile, let text = post.text { Text(text).font(.subheadline).lineLimit(4).multilineTextAlignment(.leading) }
            if !isProfile { reactions }
            if !post.links.isEmpty {
                Label { Text(post.links.formatted(.list(type: .and, width: .narrow))).lineLimit(1).truncationMode(.middle) } icon: { Image(systemName: "link") }
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }

    private var reactions: some View {
        HStack(spacing: 14) {
            count(post.likes, post.platform == .x ? "heart" : "arrow.up", post.platform == .x ? "\(post.likes) likes" : "\(post.likes) points")
            if post.platform == .x { count(post.reposts, "arrow.2.squarepath", "\(post.reposts) reposts") }
            count(post.replies, "bubble.left", "\(post.replies) replies")
            if let views = post.views { count(views, "eye", "\(views) views") }
        }
        .font(.footnote).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
    }

    private func count(_ value: Int, _ symbol: String, _ spoken: LocalizedStringResource) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol).imageScale(.small)
            Text(formats.count(value))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(spoken))
    }

    var body: some View {
        if let url = post.url {
            Link(destination: url) { content }.buttonStyle(.plain).hoverEffect().accessibilityElement(children: .combine).accessibilityHint(Text("Opens the post"))
        } else {
            content.accessibilityElement(children: .combine)
        }
    }
}

struct SocialScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<SocialReport>()
    @State private var platform: SocialPost.Platform?

    private var showsMoney: Bool { app.seesRevenue(site) }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: reading)
                Picker("Show", selection: $platform) {
                    Text("All").tag(SocialPost.Platform?.none)
                    ForEach(SocialPost.Platform.allCases) { Text($0.title).tag(Optional($0)) }
                }
                .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 420)
                Card {
                    CardContent(reading: reading, height: 420) { report in
                        summary(report.summary)
                        let posts = report.posts.filter { platform == nil || $0.platform == platform }
                        if posts.isEmpty {
                            EmptyReport(title: "No posts in this period", symbol: AppSection.social.symbol, text: String(localized: "Posts on X and Hacker News that link to your website show up here."))
                        } else {
                            ForEach(posts) { post in
                                Divider()
                                SocialPostRow(post: post, showsMoney: showsMoney)
                            }
                        }
                    }
                }
                if let report = reading.value {
                    let profiles = report.profiles.filter { platform == nil || $0.platform == platform }
                    if !profiles.isEmpty {
                        Card("Link in their profile") {
                            ForEach(profiles) { SocialPostRow(post: $0, isProfile: true, showsMoney: showsMoney) }
                        }
                        .environment(\.currency, reading.currency)
                    }
                }
                Text("X and Hacker News don't say which post someone came from. A visit counts for the newest post that links to the page it began on, up to 7 days before, or else for a profile that does.")
                    .font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            .frame(maxWidth: 760)
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle("Social")
        .refreshable { await window.pulled() }
        .reading(reading, .social(site.scope(settings.period)))
        .accessibilityIdentifier("social")
    }

    private func summary(_ summary: SocialReport.Summary) -> some View {
        let platforms = SocialPost.Platform.allCases.filter { platform == nil || $0 == platform }
        let totals = platforms.compactMap { platform in summary[platform].map { (platform, $0) } }
        var facts: [Fact] = [Fact("Posts", formats.count(totals.reduce(0) { $0 + $1.1.mentions }))]
        for (platform, total) in totals { facts.append(Fact("Visits from \(platform.title)", formats.count(total.visits))) }
        let revenue = totals.compactMap(\.1.creditedRevenue)
        if showsMoney, !revenue.isEmpty { facts.append(Fact("Revenue", formats.money(revenue.reduce(0, +), reading.currency ?? site.currency))) }
        return Facts(facts, width: 135)
    }
}

// MARK: - Crawlers

struct CrawlersScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<CrawlerReport>()
    @State private var category: CrawlerCategory?
    @State private var selection: Int?

    private var shown: [CrawlerCategory] { category.map { [$0] } ?? CrawlerCategory.allCases }
    private func requests(_ count: Int) -> String { count == 1 ? String(localized: "1 request") : String(localized: "\(formats.count(count)) requests") }

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                StatusBanner(reading: reading)
                Card {
                    CardContent(reading: reading, height: 420) { report in
                        if report.summary.hits == 0 {
                            EmptyReport(
                                title: "No crawlers in this period", symbol: AppSection.crawlers.symbol,
                                text: String(localized: "Crawlers don't run the tracking script, so your server has to report them. The dashboard has the few lines it needs."))
                        } else {
                            chart(report)
                            kinds(report.summary)
                        }
                    }
                }
                if let report = reading.value {
                    Card("Visits from AI") {
                        Facts(fromAI(report.summary))
                        Text("People who came from an answer of ChatGPT, Claude, Perplexity and others.").font(.footnote).foregroundStyle(.secondary)
                    }
                    if let pages = report.aiPages, !pages.rows.isEmpty {
                        Card("What AI reads, and what it brings you") {
                            Lined(items: Array(pages.rows.prefix(5))) { AIPageRow(page: $0, showsReads: report.summary.hits > 0, currency: reading.currency ?? site.currency) }
                        } accessory: {
                            NavigationLink("See all", value: Route.aiPages).font(.subheadline).accessibilityIdentifier("all-ai-pages")
                        }
                    }
                    Columns {
                        if !report.crawlers.isEmpty {
                            Card("Crawlers") {
                                ForEach(report.crawlers) { crawler in
                                    HStack(spacing: 10) {
                                        Circle().fill(crawler.category?.color ?? .gray).frame(width: 10, height: 10).accessibilityHidden(true)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(crawler.name).font(.subheadline)
                                            Text([crawler.company, crawler.lastSeen.map { formats.shortDay($0, in: site.timeZone) }].compactMap { $0 }.joined(separator: " · "))
                                                .font(.footnote).foregroundStyle(.secondary)
                                        }
                                        .lineLimit(1)
                                        Spacer(minLength: 8)
                                        figures(requests(crawler.hits), crawler.pages == 1 ? String(localized: "1 page") : String(localized: "\(formats.count(crawler.pages)) pages"))
                                    }
                                    .accessibilityElement(children: .combine)
                                }
                            }
                        }
                        if !report.pages.isEmpty {
                            Card("Pages they read") {
                                ForEach(report.pages.prefix(20)) { page in
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(page.path).font(.subheadline).truncationMode(.middle)
                                            Text(page.crawlers.formatted(.list(type: .and, width: .narrow))).font(.footnote).foregroundStyle(.secondary)
                                        }
                                        .lineLimit(1)
                                        Spacer(minLength: 8)
                                        Text(formats.count(page.hits)).font(.subheadline.weight(.medium)).monospacedDigit().layoutPriority(1)
                                    }
                                    .accessibilityElement(children: .combine)
                                }
                            }
                        }
                    }
                }
                Text("Crawlers are told apart by the name they give, which anyone can copy.")
                    .font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle("Crawlers")
        .refreshable { await window.pulled() }
        .reading(reading, .crawlers(site.scope(settings.period), category: category))
        .onChange(of: reading.value?.timeseries) { selection = nil }
        .accessibilityIdentifier("crawlers")
    }

    private func figures(_ main: String, _ detail: String) -> some View {
        VStack(alignment: .trailing, spacing: 1) {
            Text(main).font(.subheadline.weight(.medium))
            Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
        .monospacedDigit().lineLimit(1).layoutPriority(1)
    }

    @ViewBuilder private func chart(_ report: CrawlerReport) -> some View {
        let points = report.timeseries
        let selected = selection.flatMap { points.indices.contains($0) ? points[$0] : nil }
        let interval = reading.loaded?.report.range.map { $0.interval == .hour ? Granularity.day : $0.interval } ?? .day
        let total = shown.reduce(0) { $0 + (selected?.hits ?? report.summary.byCategory)[$1] }
        VStack(alignment: .leading, spacing: 2) {
            Text(selected.map { formats.bucket($0.label, interval, long: true) } ?? String(localized: "Requests")).font(.subheadline).foregroundStyle(.secondary)
            Text(formats.count(total)).font(.system(.largeTitle, design: .rounded, weight: .bold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.5)
        }
        .accessibilityElement(children: .combine)
        TimelineChart(
            values: points.enumerated().map { index, point in
                let parts = shown.map { ChartValue.Part(value: Double(point.hits[$0]), color: $0.color) }
                return ChartValue(index: index, label: point.label, value: parts.reduce(0) { $0 + $1.value }, parts: parts)
            }, granularity: interval, isTotal: true, color: category?.color ?? .brand, axis: { formats.count(Int($0)) }, selection: $selection
        )
        .frame(height: width == .regular ? 280 : 200)
        .accessibilityLabel(Text("Requests over time"))
        .accessibilityIdentifier("crawler-chart")
    }

    /// The chart's colors, which also choose what it shows.
    private func kinds(_ summary: CrawlerReport.Summary) -> some View {
        VStack(spacing: 4) {
            ForEach(CrawlerCategory.allCases) { kind in
                Button {
                    category = category == kind ? nil : kind
                } label: {
                    HStack(spacing: 10) {
                        Circle().fill(kind.color).frame(width: 10, height: 10)
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(kind.title)
                                Text(kind.purpose).font(.footnote).foregroundStyle(.secondary)
                            }
                            Text(kind.title)
                        }
                        .lineLimit(1)
                        Spacer(minLength: 8)
                        Text(formats.count(summary.byCategory[kind])).fontWeight(.medium).monospacedDigit()
                    }
                    .font(.subheadline)
                    .padding(.vertical, 6).padding(.horizontal, 8)
                    .background(category == kind ? Color.brand.opacity(0.12) : .clear, in: .rect(cornerRadius: 8, style: .continuous))
                    .opacity(category == nil || category == kind ? 1 : 0.5)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(category == kind ? [.isButton, .isSelected] : .isButton)
                .accessibilityIdentifier("kind-\(kind.rawValue)")
            }
        }
        .padding(.horizontal, -8)
    }

    private func fromAI(_ summary: CrawlerReport.Summary) -> [Fact] {
        var facts = [Fact("Visitors", formats.count(summary.visitorsFromAI)), Fact("Visits", formats.count(summary.visitsFromAI))]
        if app.seesRevenue(site), let revenue = summary.revenueFromAI { facts.append(Fact("Revenue", formats.money(revenue, reading.currency ?? site.currency))) }
        return facts
    }
}

/// A page: how often AI read it, and who came from AI to it.
struct AIPageRow: View {
    let page: CrawlerReport.AIPage
    let showsReads: Bool
    let currency: String
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app

    private var details: [String] {
        var parts = [page.visitors == 1 ? String(localized: "1 visitor from AI") : String(localized: "\(formats.count(page.visitors)) visitors from AI")]
        if app.seesRevenue(site), let customers = page.customers, customers > 0 { parts.append(String(localized: "\(formats.count(customers)) bought")) }
        return parts
    }

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                Text(page.path).font(.subheadline).truncationMode(.middle).lineLimit(1)
                FactsLine(facts: details).font(.footnote).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 1) {
                if showsReads { Text(page.reads == 1 ? "Read once" : "Read \(formats.count(page.reads)) times").font(.subheadline.weight(.medium)) }
                if app.seesRevenue(site), let revenue = page.revenue, revenue > 0 { Text(formats.money(revenue, currency)).font(.footnote.weight(.medium)).foregroundStyle(Color.money) }
            }
            .monospacedDigit().lineLimit(1).layoutPriority(1)
        }
        .accessibilityElement(children: .combine)
    }
}

struct AIPagesScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<CrawlerReport>()
    @State private var sort: AIPageSort = .reads
    @State private var unvisited = false

    private var explanation: String {
        app.seesRevenue(site)
            ? String(localized: "Each row is a page: how often AI read it, how many visitors AI assistants sent to it, how many of them bought, and the revenue.")
            : String(localized: "Each row is a page: how often AI read it, and how many visitors AI assistants sent to it.")
    }

    var body: some View {
        ReportPage(reading: reading, title: "Read by AI", explanation: explanation) {
            Picker("Show", selection: $unvisited) {
                Text("All pages").tag(false)
                Text("Read, no visitors").tag(true)
            }
            .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 420)
            Card {
                CardContent(reading: reading, height: 480) { report in
                    let rows = report.aiPages?.rows ?? []
                    if rows.isEmpty {
                        EmptyReport(title: unvisited ? "AI sent visitors to every page it read" : "No pages in this period", text: "")
                    } else {
                        Lined(items: rows) { AIPageRow(page: $0, showsReads: report.summary.hits > 0, currency: reading.currency ?? site.currency) }
                        if let total = report.aiPages?.total, total > rows.count { Hint(String(localized: "The first \(rows.count) of \(formats.count(total, compact: false)) pages.")) }
                    }
                }
            }
            if let from = reading.value?.aiPages?.from {
                Hint(String(localized: "Counted from \(formats.bucket(from, .day, long: true)) on. Daily totals of the days before don't say which page a visitor from AI started on."))
                    .padding(.horizontal, 4)
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Picker("Order", selection: $sort) {
                        Text("Most read").tag(AIPageSort.reads)
                        Text("Most visitors").tag(AIPageSort.visitors)
                        if app.seesRevenue(site) { Text("Most revenue").tag(AIPageSort.revenue) }
                    }
                } label: {
                    Label("Order", systemImage: "arrow.up.arrow.down")
                }
                .accessibilityIdentifier("order")
            }
        }
        .reading(reading, .aiPages(site.scope(settings.period), sort: sort, unvisited: unvisited, limit: 100))
        .accessibilityIdentifier("ai-pages")
    }
}

// MARK: - A goal

/// What a goal brought, on top of the reports about the people who completed it.
struct GoalCard: View {
    let filter: Filter
    /// The reports' scope, with the filter.
    let scope: Scope
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @State private var goals = Reading<Rows<BreakdownRow>>()
    @State private var properties = Reading<Rows<GoalProperty>>()
    @State private var overview = Reading<Metrics>()

    private var name: String { filter.values.first ?? "" }

    var body: some View {
        Card {
            CardContent(reading: goals, height: 80) { rows in
                if let goal = rows.items.first(where: { $0.value == name }) { Facts(facts(goal)) } else { EmptyNote("Nobody completed this goal in this period.") }
            }
            // Servers that don't know this report yet have nothing to say here.
            ForEach(properties.value?.items ?? []) { property in
                Divider()
                Text(property.key).font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                let most = Double(property.values.map(\.visitors).max() ?? 1)
                ForEach(property.values.prefix(6)) { entry in
                    HStack(spacing: 12) {
                        Text(entry.value.isEmpty ? String(localized: "None") : entry.value).lineLimit(1)
                        Spacer(minLength: 8)
                        Text(Phrase.visitors(entry.visitors, formats)).monospacedDigit().foregroundStyle(.secondary).layoutPriority(1)
                    }
                    .font(.subheadline)
                    .padding(.vertical, 6).padding(.horizontal, 8)
                    .background(alignment: .leading) {
                        GeometryReader { box in
                            RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.brand.opacity(0.11))
                                .frame(width: max(4, box.size.width * Double(entry.visitors) / max(1, most)))
                        }
                    }
                    .padding(.horizontal, -8).padding(.vertical, -5)
                    .accessibilityElement(children: .combine)
                }
            }
            .outdated(properties.isOutdated)
        }
        .reading(goals, .breakdown(.goal, scope.without(filter), limit: 500))
        .reading(properties, .goalProperties(name, scope.without(filter)))
        .reading(overview, .overview(scope.without(filter)))
        .accessibilityIdentifier("goal")
    }

    private func facts(_ goal: BreakdownRow) -> [Fact] {
        var facts = [Fact("People", formats.count(goal.visitors)), Fact("Completed", formats.count(goal.completions ?? goal.visitors))]
        if let all = overview.value?.visitors, all > 0 { facts.append(Fact("Of all visitors", formats.percent(min(1, Double(goal.visitors) / Double(all))))) }
        if app.seesRevenue(site) {
            if let customers = goal.customers { facts.append(Fact("Customers", formats.count(customers))) }
            if let rate = goal.conversionRate { facts.append(Fact("Paid", formats.percent(rate))) }
            if let revenue = goal.revenue { facts.append(Fact("Revenue", formats.money(revenue, goals.currency ?? site.currency))) }
        }
        return facts
    }
}

// MARK: - Notes

/// What someone wrote on the chart in the dashboard.
struct NotesList: View {
    let notes: [OpenRevKit.Note]
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @State private var showsAll = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(notes.reversed().prefix(showsAll ? 200 : 3)) { note in
                NavigationLink(value: Route.noteEffect(note)) { row(note) }.buttonStyle(.plain).accessibilityHint(Text("Shows what changed after it")).accessibilityIdentifier("note")
            }
            if notes.count > 3 { Button(showsAll ? "Show fewer" : "Show all \(notes.count)") { withAnimation { showsAll.toggle() } }.font(.footnote) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("notes")
    }

    private func row(_ note: OpenRevKit.Note) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "flag.fill").imageScale(.small).foregroundStyle(.orange).accessibilityHidden(true)
            Text(formats.shortDay(note.date, in: site.timeZone)).foregroundStyle(.secondary).fixedSize()
            Text(note.text).lineLimit(3).multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            Image(systemName: "chevron.forward").imageScale(.small).foregroundStyle(.tertiary).accessibilityHidden(true)
        }
        .font(.footnote)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}
