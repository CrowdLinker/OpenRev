import OpenRevKit
import SwiftUI

/// On a phone: what has no tab of its own.
struct MoreScreen: View {
    @Environment(Watch.self) private var watch
    @Environment(WindowModel.self) private var window

    var body: some View {
        List {
            if !watch.serverSections.isEmpty {
                Section {
                    ForEach(watch.serverSections) { section in
                        NavigationLink(value: section.route) {
                            Label { Text(verbatim: section.title) } icon: { Image(systemName: section.symbol) }.padding(.vertical, 2)
                        }
                        .badge(section.badge)
                        .accessibilityIdentifier("place-server-\(section.id)")
                    }
                } header: {
                    Text(AppSection.server.title)
                }
            }
            ForEach(PlaceGroup.allCases) { group in
                Section {
                    ForEach(watch.places(in: group)) { place in
                        NavigationLink(value: Route.place(place)) { row(place) }.accessibilityIdentifier("place-\(place.rawValue)")
                    }
                } header: {
                    Text(group.title)
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { await window.pulled() }
        .accessibilityIdentifier("more-list")
    }

    private func row(_ place: AppSection) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(place.title)
                if let status = watch.status(place), !status.isEmpty {
                    Text(status).font(.footnote).foregroundStyle(watch.badge(place) > 0 ? Color.red : .secondary)
                }
            }
        } icon: {
            Image(systemName: place.symbol)
        }
        .padding(.vertical, 2)
    }
}

/// A screen behind "More", in the sidebar, or that a card leads to.
struct PlaceScreen: View {
    let place: AppSection

    var body: some View {
        switch place {
        case .health: HealthScreen()
        case .speed: SpeedScreen().modifier(PeriodControls(hasFilters: false))
        case .recordings: RecordingsScreen().modifier(PeriodControls(hasFilters: false))
        case .heatmaps: HeatmapsScreen().modifier(PeriodControls(hasFilters: false))
        case .tests: TestsScreen()
        case .funnels: FunnelsScreen()
        case .forms: FormsScreen()
        case .searches: KeywordsScreen().modifier(PeriodControls(hasFilters: false))
        case .social: SocialScreen().modifier(PeriodControls(hasFilters: false))
        case .crawlers: CrawlersScreen().modifier(PeriodControls(hasFilters: false))
        case .today, .reports, .revenue, .visitors, .more, .server: EmptyView()
        }
    }
}

// MARK: - What needs somebody

/// On Today, and only when there is something. Never more than one: the worst, and how many others.
struct AttentionCard: View {
    @Environment(\.site) private var site
    @Environment(Watch.self) private var watch
    @Environment(AppModel.self) private var app

    var body: some View {
        let all = watch.attention { app.hasOpened($0, in: site) }
        if let worst = all.first {
            VStack(alignment: .leading, spacing: 10) {
                LinkRow(route: worst.route) { AttentionLabel(item: worst) }.accessibilityIdentifier("attention")
                if all.count > 1 {
                    Divider()
                    NavigationLink(value: Route.attention) { Text("\(all.count - 1) more").font(.subheadline.weight(.medium)) }
                        .accessibilityIdentifier("attention-more")
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.card, in: .rect(cornerRadius: 18, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder((worst.isProblem ? Color.red : .brand).opacity(0.5), lineWidth: 1) }
        }
    }
}

private struct AttentionLabel: View {
    let item: Attention

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: item.symbol).font(.title3).foregroundStyle(item.isProblem ? Color.red : .brand).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title).font(.subheadline.weight(.semibold))
                Text(item.text).font(.footnote).foregroundStyle(.secondary).lineLimit(3)
            }
            .multilineTextAlignment(.leading)
        }
        .accessibilityElement(children: .combine)
    }
}

struct AttentionScreen: View {
    @Environment(\.site) private var site
    @Environment(Watch.self) private var watch
    @Environment(AppModel.self) private var app

    var body: some View {
        ReportPage(reading: watch.health, title: "Needs attention") {
            let all = watch.attention { app.hasOpened($0, in: site) }
            Card {
                if all.isEmpty {
                    EmptyNote("Nothing needs you right now.")
                } else {
                    Lined(items: all) { item in LinkRow(route: item.route) { AttentionLabel(item: item) } }
                }
            }
        }
    }
}

// MARK: - Funnels

struct FunnelsScreen: View {
    @Environment(\.site) private var site
    @State private var funnels = Reading<Rows<Funnel>>()

    var body: some View {
        ReportPage(reading: funnels, title: "Funnels", explanation: String(localized: "How many people get from one step to the next.")) {
            Card {
                CardContent(reading: funnels, height: 200) { rows in
                    if rows.items.isEmpty {
                        EmptyReport(title: "No funnels yet", symbol: AppSection.funnels.symbol, text: String(localized: "Funnels you make in the dashboard show up here."))
                    } else {
                        Lined(items: rows.items) { funnel in
                            LinkRow(route: .funnel(funnel, [])) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(funnel.name).font(.subheadline.weight(.medium))
                                    Text(funnel.steps.count == 1 ? "1 step" : "\(funnel.steps.count) steps").font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            }
        }
        .reading(funnels, .funnels(websiteID: site.websiteID))
        .accessibilityIdentifier("funnels")
    }
}
