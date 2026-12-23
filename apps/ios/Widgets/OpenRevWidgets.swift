import OpenRevKit
import SwiftUI
import WidgetKit

@main
struct OpenRevWidgets: WidgetBundle {
    var body: some Widget { TodayWidget() }
}

struct TodayWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "today", intent: ChooseWebsite.self, provider: GlanceProvider()) { entry in
            GlanceWidgetView(entry: entry)
        }
        .configurationDisplayName("Today")
        .description("How a website's day goes, next to yesterday.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

private struct GlanceWidgetView: View {
    let entry: GlanceEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        GlanceView(content: entry.content, figure: entry.figure, family: family, date: entry.date)
            .containerBackground(Color(.secondarySystemGroupedBackground), for: .widget)
            .widgetURL(entry.link)
    }
}

nonisolated struct GlanceEntry: TimelineEntry {
    let date: Date
    let content: GlanceContent
    let figure: GlanceFigure
    var link: URL?
}

nonisolated struct GlanceProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry { GlanceEntry(date: .now, content: .example, figure: .revenue) }

    func snapshot(for settings: ChooseWebsite, in context: Context) async -> GlanceEntry {
        let store = AccountStore.live()
        // The gallery must not wait for a server.
        guard let site = site(settings, store), let glance = await store.glance(at: site.website, of: site.account), glance.isToday(at: .now, in: site.timeZone) else {
            return GlanceEntry(date: .now, content: .example, figure: settings.figure)
        }
        return entry(glance, site, settings)
    }

    func timeline(for settings: ChooseWebsite, in context: Context) async -> Timeline<GlanceEntry> {
        // iOS stops widgets that take long, so this waits less than the app does.
        let store = AccountStore.live(transport: NetworkTransport(timeout: 15))
        let now = Date.now
        func message(_ text: String, _ symbol: String, _ site: Site? = nil, again minutes: Double) -> Timeline<GlanceEntry> {
            Timeline(
                entries: [GlanceEntry(date: now, content: .message(text, symbol: symbol), figure: settings.figure, link: site?.link)],
                policy: .after(now.addingTimeInterval(minutes * 60)))
        }
        guard let site = site(settings, store) else { return message(String(localized: "Open OpenRev to connect a website."), "chart.bar.xaxis", again: 360) }

        let saved = await store.glance(at: site.website, of: site.account)
        var glance: Glance?
        var isFresh = false
        if site.account.kind == .demo {
            // The demo's visits take more memory than a widget may use: the app saves their figures.
            glance = saved
        } else {
            do {
                let new = try await Glance.load(site.client, websiteID: site.websiteID)
                await store.save(new, of: site.website, in: site.account)
                glance = new
                isFresh = true
            } catch LoadProblem.signedOut {
                return message(String(localized: "Signed out. Open OpenRev to connect again."), "key.slash", site, again: 360)
            } catch LoadProblem.notAllowed, LoadProblem.notFound {
                return message(String(localized: "You no longer have access to this website."), "lock", site, again: 360)
            } catch {
                glance = saved
            }
        }
        guard let glance, glance.isToday(at: now, in: site.timeZone) else {
            return site.account.kind == .demo
                ? message(String(localized: "Open OpenRev for today's figures."), "sun.max", site, again: 360)
                : message(String(localized: "The server doesn't answer."), "exclamationmark.icloud", site, again: 15)
        }
        // Once the website's day is over, its figures aren't today's any more, even if iOS refreshes late.
        let midnight = CalendarDay(now, in: site.timeZone).adding(days: 1).date(in: site.timeZone)
        let entries = [
            entry(glance, site, settings),
            GlanceEntry(date: midnight, content: .message(String(localized: "A new day begins."), symbol: "sun.max"), figure: settings.figure, link: site.link),
        ]
        let next = now.addingTimeInterval(isFresh ? 20 * 60 : 15 * 60)
        return Timeline(entries: entries, policy: .after(min(next, midnight.addingTimeInterval(60))))
    }

    private func site(_ settings: ChooseWebsite, _ store: AccountStore) -> Site? {
        let sites = store.sites()
        guard let chosen = settings.website?.id else { return sites.first }
        return sites.first { $0.id == chosen } ?? sites.first
    }

    private func entry(_ glance: Glance, _ site: Site, _ settings: ChooseWebsite) -> GlanceEntry {
        GlanceEntry(date: .now, content: .figures(glance, name: site.website.name, currency: site.currency), figure: settings.figure, link: site.link)
    }
}
