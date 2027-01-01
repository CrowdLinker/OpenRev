import OpenRevKit
import SwiftUI

/// What's wrong with the website, whether it's up, and what OpenRev looked at.
struct HealthScreen: View {
    @Environment(Watch.self) private var watch
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats

    var body: some View {
        ReportPage(reading: watch.health, title: "Health", explanation: String(localized: "What's wrong with your website, and what to do about it. The worst comes first.")) {
            if let report = watch.health.value {
                ForEach(report.problems) { ProblemCard(problem: $0) }
                if report.problems.isEmpty { Card { nothing(report) } }
                if let date = report.checked { Hint(String(localized: "Checked \(Formats.ago(date)), every 6 hours.")).padding(.horizontal, 4) }
                if let uptime = report.uptime { UptimeCard(uptime: uptime) }
                looks(report)
                list("Ignored", report.ignored)
                list("No longer there", report.ended)
            } else {
                Card { CardContent(reading: watch.health, height: 420) { _ in EmptyView() } }
            }
        }
        .environment(\.currency, watch.health.currency)
        .accessibilityIdentifier("health")
    }

    @ViewBuilder private func nothing(_ report: HealthReport) -> some View {
        if report.checked == nil {
            EmptyReport(title: "Not checked yet", symbol: "clock", text: String(localized: "OpenRev checks your website from its own visits, a few hours after the first ones come in."))
        } else if !report.hasEnough {
            EmptyReport(title: "Too few visits to tell", symbol: "person.2", text: few(report))
        } else {
            EmptyReport(
                title: "No problems found", symbol: "checkmark.circle",
                text: report.lastPageview.map { String(localized: "OpenRev found nothing wrong in your visits. The last page view came in \(Formats.ago($0)).") }
                    ?? String(localized: "OpenRev found nothing wrong in your visits."))
        }
    }

    private func few(_ report: HealthReport) -> String {
        let seen: String =
            if report.pageviews == 1 {
                String(localized: "Your website had 1 page view in the last 7 days.")
            } else if report.pageviews > 0 {
                String(localized: "Your website had \(formats.count(report.pageviews)) page views in the last 7 days.")
            } else if let last = report.lastPageview {
                String(localized: "The last page view came in on \(formats.shortDay(last, in: site.timeZone)).")
            } else {
                String(localized: "No page views of your website came in yet.")
            }
        return seen + " " + String(localized: "OpenRev needs more to tell what's normal.")
    }

    // MARK: What OpenRev looks at

    @ViewBuilder private func looks(_ report: HealthReport) -> some View {
        if report.siteCheck != nil || report.pageErrors != nil {
            Card("What OpenRev looks at") {
                if let check = report.siteCheck { look("Look at the website itself every day", isOn: check.isOn, sentence(check)) }
                if report.siteCheck != nil, report.pageErrors != nil { Divider() }
                if let errors = report.pageErrors {
                    look("Find errors on your pages", isOn: errors.isOn, errors.leftOut > 0
                        ? String(localized: "OpenRev only takes so many errors a day, and left out \(formats.count(errors.leftOut)). Problems can be missing here.")
                        : errors.hasAny ? nil : String(localized: "No errors came in within the last 7 days."))
                }
                Hint(String(localized: "These are turned on and off in the dashboard."))
            }
        }
    }

    private func look(_ title: LocalizedStringResource, isOn: Bool, _ text: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(title).font(.subheadline)
                Spacer(minLength: 8)
                Badge(text: isOn ? "On" : "Off", color: isOn ? .money : .secondary)
            }
            if isOn, let text { Hint(text) }
        }
        .accessibilityElement(children: .combine)
    }

    private func sentence(_ check: HealthReport.SiteCheck) -> String {
        let when = check.checked.map(Formats.ago) ?? ""
        switch check.outcome {
        case .ok: return check.pages == 1 ? String(localized: "Last looked \(when), at 1 page.") : String(localized: "Last looked \(when), at \(check.pages) pages.")
        case .refused: return String(localized: "Your website turned OpenRev away (\(when)), so this can't tell much. If you use a firewall or bot protection, allow “OpenRevBot”.")
        case .notAllowed: return String(localized: "Your robots.txt asks OpenRevBot to stay away (\(when)), so OpenRev doesn't look.")
        case .noVisits: return String(localized: "OpenRev starts once visits to your website came in, so that it only opens websites with your tracking code.")
        case .slow: return String(localized: "OpenRev ran out of time \(when): your website answers slowly, or this server's network has a problem. It tries again later.")
        case .noAnswer: return String(localized: "Your website didn't answer \(when). OpenRev tries again soon.")
        case nil: return String(localized: "The first look is usually within a day.")
        }
    }

    // MARK: Ignored and over

    @ViewBuilder private func list(_ title: LocalizedStringResource, _ problems: [HealthReport.Problem]) -> some View {
        if !problems.isEmpty {
            Card(title) {
                Lined(items: problems) { problem in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(problem.title).font(.subheadline)
                        if let start = problem.start {
                            let from = formats.shortDay(start, in: site.timeZone)
                            Text(problem.end.map { String(localized: "\(from) to \(formats.shortDay($0, in: site.timeZone))") } ?? String(localized: "since \(from)"))
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

extension HealthReport.Problem.Level {
    var title: LocalizedStringResource {
        switch self {
        case .high: "Fix now"
        case .medium: "Worth fixing"
        case .low: "Nice to have"
        }
    }

    var color: Color {
        switch self {
        case .high: .red
        case .medium: .orange
        case .low: .secondary
        }
    }
}

extension Formats {
    /// `5 minutes ago`.
    static func ago(_ date: Date) -> String { past(date).formatted(.relative(presentation: .numeric)) }
}

struct ProblemCard: View {
    let problem: HealthReport.Problem
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.currency) private var currency

    private func name(_ origin: HealthReport.Problem.Origin) -> String {
        if let page = origin.page { return String(localized: "from \(page), on your website") }
        if let other = origin.address ?? origin.source { return String(localized: "from \(other)") }
        return String(localized: "opened directly")
    }

    var body: some View {
        Card {
            HStack(spacing: 8) {
                Badge(text: problem.level.title, color: problem.level.color)
                if let start = problem.start { Text("since \(formats.shortDay(start, in: site.timeZone))").font(.footnote).foregroundStyle(.secondary) }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(problem.title).font(.headline).accessibilityAddTraits(.isHeader)
                Text(problem.text).font(.subheadline).foregroundStyle(.secondary)
            }
            if !problem.fix.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("What to do").font(.footnote.weight(.semibold))
                    Text(problem.fix).font(.subheadline)
                }
            }
            if let revenue = problem.revenue, revenue > 0 {
                let amount = formats.money(revenue, currency ?? site.currency)
                Text(problem.isAboutSales ? "\(Text(amount).fontWeight(.semibold)) without a source" : "\(Text(amount).fontWeight(.semibold)) from visitors who saw it, in 30 days").font(.footnote).foregroundStyle(.secondary)
            }
            if !problem.origins.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Where they came from").font(.footnote.weight(.semibold))
                    ForEach(Array(problem.origins.enumerated()), id: \.offset) { _, origin in
                        HStack(alignment: .firstTextBaseline) {
                            Text(name(origin)).lineLimit(2)
                            Spacer(minLength: 8)
                            Text(Phrase.visits(origin.visits, formats)).monospacedDigit().layoutPriority(1)
                        }
                        .font(.footnote).foregroundStyle(.secondary)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            if problem.kind == "slow_page" { NavigationLink("See its speed", value: Route.place(.speed)).font(.subheadline) }
        }
        .accessibilityIdentifier("health-problem")
    }
}

struct UptimeCard: View {
    let uptime: HealthReport.Uptime
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats

    private var why: String {
        switch uptime.reason {
        case .refused: String(localized: "Your website turns OpenRev away, so there's no telling. If you use a firewall or bot protection, allow “OpenRevBot”.")
        case .visitors: String(localized: "OpenRev gets no answer, but visitors can load your pages, so it may be kept out.")
        case .notAllowed: String(localized: "Your robots.txt asks OpenRevBot to stay away from this page, so OpenRev doesn't ask for it.")
        case .noVisits: String(localized: "OpenRev starts once visits to your website came in, so that it only opens websites with your tracking code.")
        case .never: String(localized: "OpenRev couldn't reach your website yet. It says “down” only for a website that answered before.")
        case .late: String(localized: "The last look was \(uptime.checked.map(Formats.ago) ?? String(localized: "a while ago")). The scheduled jobs of this server don't run often enough.")
        case .server, nil: String(localized: "The server OpenRev runs on has a problem with its own network, or ran out of time.")
        }
    }

    private func reason(_ outage: HealthReport.Uptime.Outage) -> String {
        switch outage.reason {
        case "unreachable": String(localized: "no answer")
        case "certificate": String(localized: "its certificate wasn't valid")
        case "circles": String(localized: "it redirected in circles")
        default: Int(outage.reason) == nil ? outage.reason : String(localized: "error \(outage.reason)")
        }
    }

    /// `3 h 20 min`.
    private func length(_ seconds: TimeInterval) -> String {
        let minutes = max(1, Int((seconds / 60).rounded()))
        let (d, h, m) = (minutes / 1440, minutes % 1440 / 60, minutes % 60)
        return (d > 0 ? ["\(d) d", h > 0 ? "\(h) h" : nil] : [h > 0 ? "\(h) h" : nil, m > 0 ? "\(m) min" : nil]).compactMap { $0 }.joined(separator: " ")
    }

    private func lasted(_ outage: HealthReport.Uptime.Outage) -> String {
        guard let end = outage.end else { return String(localized: "still down") }
        let time = length(end.timeIntervalSince(outage.start))
        return outage.isSure ? String(localized: "about \(time)") : String(localized: "at least \(time)")
    }

    /// Rounded down: 99.999% isn't 100%.
    private func share(_ value: Double, decimals: Int) -> String {
        let parts = decimals == 2 ? 10_000.0 : 100
        return formats.percent((value * parts + 1e-6).rounded(.down) / parts, decimals: decimals)
    }

    var body: some View {
        Card("Uptime") {
            if uptime.isOn {
                now
                if uptime.periods.contains(where: { $0.up != nil }) {
                    AdaptiveGrid(minimum: 92, spacing: 12, lineSpacing: 12) {
                        ForEach(uptime.periods) { period in
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Last \(period.days) days").font(.footnote).foregroundStyle(.secondary)
                                Text(period.up.map { share($0, decimals: 2) } ?? "–").font(.title3.weight(.semibold)).monospacedDigit()
                                Text(period.measured >= 0.99 ? "up" : period.measured < 0.01 ? "up, in the less than 1% measured" : "up, in the \(share(period.measured, decimals: 0)) measured")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                }
                if !uptime.outages.isEmpty {
                    Divider()
                    Text("Last outages").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    ForEach(uptime.outages) { outage in
                        HStack(alignment: .firstTextBaseline) {
                            Text("\(formats.dateAndTime(outage.start, in: site.timeZone)): \(reason(outage))")
                            Spacer(minLength: 8)
                            Text(lasted(outage)).foregroundStyle(outage.end == nil ? Color.red : .secondary).layoutPriority(1)
                        }
                        .font(.footnote)
                        .accessibilityElement(children: .combine)
                    }
                }
                Hint(String(localized: "OpenRev looks every \(uptime.interval) minutes at best, from one place. It can miss shorter outages, and those only some visitors have. Times are off by a few minutes. What it couldn't measure isn't counted."))
            } else {
                Hint(String(localized: "OpenRev can watch whether your website is up, and tell you when it isn't. It's turned on in the dashboard, under Site Health."))
            }
        }
        .accessibilityIdentifier("uptime")
    }

    @ViewBuilder private var now: some View {
        switch uptime.state {
        case .up, .down:
            let isUp = uptime.state == .up
            HStack(spacing: 8) {
                Image(systemName: isUp ? "checkmark.circle.fill" : "bolt.horizontal.circle.fill").foregroundStyle(isUp ? Color.money : .red).accessibilityHidden(true)
                Text(isUp ? "Up" : "Down").font(.headline)
                if let date = uptime.checked { Text("seen \(Formats.ago(date))").font(.subheadline).foregroundStyle(.secondary) }
            }
            .accessibilityElement(children: .combine)
        case .waiting, nil: Hint(String(localized: "The first look is usually within 10 minutes."))
        case .unknown: Hint(String(localized: "Not measured right now.") + " " + why)
        }
    }
}
