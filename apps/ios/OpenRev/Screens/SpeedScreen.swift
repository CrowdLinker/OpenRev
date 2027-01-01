import Charts
import OpenRevKit
import SwiftUI

/// How fast the pages are for visitors.
struct SpeedScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<SpeedReport>()
    @State private var device: SpeedReport.Device?
    @State private var metric: SpeedReport.Metric = .lcp
    @State private var table: Table = .pages
    @State private var selection: Int?

    private enum Table: String, CaseIterable, Identifiable {
        case pages, devices, countries, browsers
        var id: String { rawValue }
        var title: LocalizedStringResource {
            switch self {
            case .pages: "Pages"
            case .devices: "Devices"
            case .countries: "Countries"
            case .browsers: "Browsers"
            }
        }
    }

    private var currency: String { reading.currency ?? site.currency }

    var body: some View {
        ReportPage(reading: reading, title: "Speed", explanation: String(localized: "Measured in your visitors' browsers. Three out of four page loads were this fast or faster.")) {
            Picker("Device", selection: $device) {
                Text("All").tag(SpeedReport.Device?.none)
                ForEach(SpeedReport.Device.allCases) { Text(DeviceName.of($0.rawValue)).tag(Optional($0)) }
            }
            .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 480)
            if let report = reading.value {
                figures(report).outdated(reading.isOutdated)
            } else {
                Card { CardContent(reading: reading, height: 480) { _ in EmptyView() } }
            }
        }
        .reading(reading, .speed(site.scope(settings.period), device: device))
        .onChange(of: reading.value?.timeseries) { selection = nil }
        .accessibilityIdentifier("speed")
    }

    @ViewBuilder private func figures(_ report: SpeedReport) -> some View {
        if !report.isOn {
            Card {
                EmptyReport(
                    title: report.summary.isEmpty ? "See how fast your pages are for visitors" : "Page speed is off", symbol: AppSection.speed.symbol,
                    text: report.summary.isEmpty
                        ? String(localized: "OpenRev measures it with a second small file that loads after the page is done. It's turned on in the dashboard, under Speed.")
                        : String(localized: "New visits aren't measured. What was measured before is below."))
            }
        } else if report.summary.isEmpty {
            Card {
                EmptyReport(
                    title: "Nothing measured in this period", symbol: AppSection.speed.symbol,
                    text: String(localized: "Page speed is on. A visit is counted when the visitor leaves the page, so the first numbers come with your next visitors."))
            }
        }
        if !report.summary.isEmpty {
            tiles(report)
            chart(report)
            Columns(minimum: 340) {
                fixFirst(report)
                comparison(report)
            }
            rows(report)
            Hint(note(report)).padding(.horizontal, 4)
        }
    }

    private func note(_ report: SpeedReport) -> String {
        let few = String(localized: "Gray numbers rest on fewer than 50 page loads. Not every browser measures everything, and visitors who leave before the page has loaded aren't measured.")
        guard report.isOn, report.sampleRate < 1 else { return few }
        return String(localized: "This website is busy, so about \(formats.percent(report.sampleRate, decimals: report.sampleRate < 0.1 ? 1 : 0)) of visits are measured.") + " " + few
    }

    // MARK: Figures

    private func tiles(_ report: SpeedReport) -> some View {
        AdaptiveGrid(minimum: typeSize.isAccessibilitySize ? 240 : width == .regular ? 180 : 150, spacing: 10, lineSpacing: 10) {
            ForEach(SpeedReport.Metric.allCases) { item in
                let stat = report.summary[item], isSelected = metric == item
                Button { metric = item } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(item.title).font(.footnote).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
                        Text(stat.map { item.text($0.value) } ?? "–").font(.title2.weight(.semibold)).monospacedDigit().foregroundStyle(stat.color)
                        Text(stat.map { $0.isWeak ? String(localized: "Too few: \(loads($0.loads))") : String(localized: $0.rating.title) } ?? String(localized: "Not measured yet"))
                            .font(.footnote).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.7)
                        if let stat { RatingBar(stat: stat) }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.card, in: .rect(cornerRadius: 14, style: .continuous))
                    .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.brand, lineWidth: isSelected ? 2 : 0) }
                    .contentShape(.rect)
                    .accessibilityElement(children: .combine)
                }
                .buttonStyle(.plain)
                .hoverEffect()
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("speed-\(item.rawValue)")
            }
        }
    }

    private func loads(_ count: Int) -> String { count == 1 ? String(localized: "1 page load") : String(localized: "\(formats.count(count)) page loads") }

    private func chart(_ report: SpeedReport) -> some View {
        let points = report.timeseries
        let selected = selection.flatMap { points.indices.contains($0) ? points[$0] : nil }
        return Card {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline) {
                    Text(selected.map { formats.bucket($0.label, report.interval, long: true) } ?? String(localized: metric.title)).font(.headline)
                    Spacer(minLength: 8)
                    if let selected {
                        let stat = selected.stats[metric]
                        Text(stat.map { metric.text($0.value) } ?? "–").font(.headline).monospacedDigit().foregroundStyle(stat.color)
                    }
                }
                Text(selected.map { $0.stats[metric].map { loads($0.loads) } ?? String(localized: "Nothing measured") } ?? String(localized: metric.explanation))
                    .font(.footnote).foregroundStyle(.secondary)
            }
            SpeedChart(points: points, metric: metric, interval: report.interval, selection: $selection)
                .frame(height: width == .regular ? 260 : 200)
                .accessibilityLabel(Text(metric.title))
                .accessibilityIdentifier("speed-chart")
        }
    }

    // MARK: What to do

    private func fixFirst(_ report: SpeedReport) -> some View {
        Card("Fix these pages first") {
            if report.fixFirst.isEmpty {
                let isMeasured = report.pages.contains { page in [SpeedReport.Metric.lcp, .inp, .cls].contains { page.stats[$0]?.isWeak == false } }
                EmptyNote(isMeasured ? "Nothing to fix: every page with enough measurements is good." : "No page has enough measurements yet (50 loads).")
            } else {
                Lined(items: report.fixFirst) { fix in
                    HStack(alignment: .top, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(fix.page).font(.subheadline.weight(.medium)).lineLimit(1).truncationMode(.middle)
                            Text("\(Text(fix.metric.title)): \(Text(fix.metric.text(fix.value)).foregroundStyle(fix.rating.color)), not good in \(formats.percent(fix.share, decimals: 0)) of loads")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        VStack(alignment: .trailing, spacing: 2) {
                            if let revenue = fix.revenue { Text(formats.money(revenue, currency)).font(.subheadline.weight(.medium)).foregroundStyle(Color.money) }
                            Text(Phrase.visitors(fix.visitors, formats)).font(.footnote).foregroundStyle(.secondary)
                        }
                        .monospacedDigit().lineLimit(1).layoutPriority(1)
                    }
                    .accessibilityElement(children: .combine)
                }
                Hint(report.fixFirst.contains { $0.revenue != nil }
                    ? String(localized: "Ordered by the revenue of visitors who saw the page, times the share of loads that aren't good.")
                    : String(localized: "Ordered by visitors, times the share of loads that aren't good."))
            }
        }
    }

    private func comparison(_ report: SpeedReport) -> some View {
        Card("Do slow pages cost you conversions?") {
            if report.convertedBy == nil {
                Hint(String(localized: "There's no purchase or goal to compare yet."))
            } else if let visits = report.visits, visits.verdict != .tooLittle {
                Text(
                    visits.verdict == .fast ? "Visits with fast pages converted more often."
                        : visits.verdict == .slow ? "Visits with slow pages converted more often." : "No clear difference yet: this much can still be chance."
                ).font(.subheadline)
                let most = max(visits.fast.conversionRate, visits.slow.conversionRate)
                group("Fast visits", visits.fast, most: most, color: .money, report)
                group("Slow visits", visits.slow, most: most, color: .orange, report)
                if visits.verdict != .none {
                    Hint(visits.verdict == .fast
                        ? String(localized: "This is a link, not proof. People with a slow phone or connection may buy less for other reasons too.")
                        : String(localized: "This is a link, not proof. The pages people see just before they buy may simply be slower ones."))
                }
            } else {
                let (fast, slow) = (report.visits?.fast, report.visits?.slow)
                Hint(String(localized: "Too early to tell. This needs at least 100 visits of each kind, and enough conversions to compare. So far: \(formats.count(fast?.visits ?? 0)) fast, \(formats.count(slow?.visits ?? 0)) slow, \(formats.count((fast?.conversions ?? 0) + (slow?.conversions ?? 0))) converted."))
            }
            Hint(String(localized: "A visit is fast when its main content showed within 2.5 seconds, on average over its measured pages."))
        }
    }

    private func group(_ title: LocalizedStringResource, _ group: SpeedReport.Comparison.Group, most: Double, color: Color, _ report: SpeedReport) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.subheadline.weight(.medium))
                Spacer(minLength: 8)
                Text(formats.percent(group.conversionRate, decimals: 2)).font(.subheadline.weight(.semibold)).monospacedDigit()
                Text(report.goal.map { String(localized: "completed “\($0)”") } ?? String(localized: "bought")).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            ShareBar(share: most > 0 ? group.conversionRate / most : 0, color: color)
            Text([String(localized: "\(formats.count(group.conversions)) of \(Phrase.visits(group.visits, formats))"), group.revenue.map { formats.money($0, currency) }].compactMap { $0 }.joined(separator: " · "))
                .font(.footnote).foregroundStyle(.secondary).monospacedDigit()
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Pages and others

    private func rows(_ report: SpeedReport) -> some View {
        let rows = switch table {
        case .pages: report.pages
        case .devices: report.devices
        case .countries: report.countries
        case .browsers: report.browsers
        }
        return Card {
            Picker("Show", selection: $table) { ForEach(Table.allCases) { Text($0.title).tag($0) } }.pickerStyle(.segmented).labelsHidden()
            Text(metric.title).font(.footnote).foregroundStyle(.secondary)
            if rows.isEmpty {
                EmptyNote("Nothing measured in this period.")
            } else {
                Lined(items: Array(rows.prefix(50))) { row in
                    let stat = row.stats[metric]
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name(row.value)).font(.subheadline).lineLimit(1).truncationMode(.middle)
                            Text(
                                [row.visitors.map { Phrase.visitors($0, formats) } ?? loads(row.stats.loads), row.revenue.flatMap { $0 > 0 ? formats.money($0, currency) : nil }]
                                    .compactMap { $0 }.joined(separator: " · ")
                            ).font(.footnote).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        VStack(alignment: .trailing, spacing: 2) {
                            Text(stat.map { metric.text($0.value) } ?? "–").font(.subheadline.weight(.semibold)).monospacedDigit()
                            if let stat { Text(stat.isWeak ? "Too few to rely on" : stat.rating.title).font(.footnote) }
                        }
                        .foregroundStyle(stat.color).layoutPriority(1)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    private func name(_ value: String) -> String {
        if value.isEmpty { return String(localized: "Unknown") }
        switch table {
        case .countries: return "\(Formats.flag(value)) \(formats.country(value) ?? value)"
        case .devices: return DeviceName.of(value)
        default: return value
        }
    }
}

extension SpeedReport.Metric {
    var title: LocalizedStringResource {
        switch self {
        case .lcp: "Main content"
        case .inp: "Reacts to a click"
        case .cls: "Jumps around"
        case .fcp: "First thing shown"
        case .ttfb: "Server answers"
        }
    }

    var explanation: LocalizedStringResource {
        switch self {
        case .lcp: "When the biggest text or image is on screen (LCP)"
        case .inp: "How long the page takes to react to a click, tap or key (INP)"
        case .cls: "How much things move while the page loads and is used (CLS). 0 is best"
        case .fcp: "When the first text or image is on screen (FCP)"
        case .ttfb: "How long until your server's answer starts to arrive (TTFB)"
        }
    }

    func text(_ value: Double) -> String {
        if self == .cls { return value.formatted(.number.precision(.fractionLength(2))) }
        return value < 1000 ? String(localized: "\(Int(value.rounded())) ms") : String(localized: "\((value / 1000).formatted(.number.precision(.fractionLength(value < 9950 ? 1 : 0)))) s")
    }
}

extension SpeedReport.Rating {
    var title: LocalizedStringResource {
        switch self {
        case .good: "Good"
        case .needsWork: "Needs work"
        case .poor: "Poor"
        }
    }

    var color: Color {
        switch self {
        case .good: .money
        case .needsWork: .orange
        case .poor: .red
        }
    }
}

extension SpeedReport.Stat? {
    /// Gray when it rests on few loads.
    var color: Color {
        guard let stat = self, !stat.isWeak else { return .secondary }
        return stat.rating.color
    }
}

/// How many of the loads were good, so-so and poor.
private struct RatingBar: View {
    let stat: SpeedReport.Stat

    var body: some View {
        GeometryReader { box in
            HStack(spacing: 1) {
                Rectangle().fill(SpeedReport.Rating.good.color).frame(width: box.size.width * stat.good)
                Rectangle().fill(SpeedReport.Rating.needsWork.color).frame(width: box.size.width * stat.needsWork)
                Rectangle().fill(SpeedReport.Rating.poor.color)
            }
        }
        .frame(height: 6).clipShape(.capsule)
        .accessibilityHidden(true)
    }
}

/// A dot per bucket in the color of its rating, between Google's two limits.
private struct SpeedChart: View {
    let points: [SpeedReport.Point]
    let metric: SpeedReport.Metric
    let interval: Granularity
    @Binding var selection: Int?
    @Environment(\.formats) private var formats
    @State private var touched: Double?

    private struct Dot: Identifiable {
        let id: Int
        let label: String
        let stat: SpeedReport.Stat
    }

    var body: some View {
        let dots = points.enumerated().compactMap { index, point in point.stats[metric].map { Dot(id: index, label: point.label, stat: $0) } }
        let limits = metric.limits
        let highest = max(limits.poor * 1.1, (dots.map(\.stat.value).max() ?? 0) * 1.08)
        let step = max(1, Int((Double(points.count) / 5).rounded(.up)))
        Chart {
            RuleMark(y: .value("Good", limits.good)).foregroundStyle(SpeedReport.Rating.good.color.opacity(0.6)).lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 4]))
                .annotation(position: .bottom, alignment: .leading, spacing: 1) { Text("good below").font(.caption2).foregroundStyle(.secondary) }
                .accessibilityHidden(true)
            RuleMark(y: .value("Poor", limits.poor)).foregroundStyle(SpeedReport.Rating.poor.color.opacity(0.6)).lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 4]))
                .annotation(position: .top, alignment: .leading, spacing: 1) { Text("poor above").font(.caption2).foregroundStyle(.secondary) }
                .accessibilityHidden(true)
            ForEach(dots) { dot in
                LineMark(x: .value("When", Double(dot.id)), y: .value("Value", dot.stat.value)).foregroundStyle(Color.secondary.opacity(0.4)).accessibilityHidden(true)
                PointMark(x: .value("When", Double(dot.id)), y: .value("Value", dot.stat.value))
                    .foregroundStyle(SpeedReport.Stat?.some(dot.stat).color).symbolSize(selection == dot.id ? 90 : 36)
                    .accessibilityLabel(formats.bucket(dot.label, interval, long: true))
                    .accessibilityValue(metric.text(dot.stat.value))
            }
        }
        .chartXScale(domain: -0.5...(Double(max(1, points.count)) - 0.5))
        .chartYScale(domain: 0...highest)
        .chartXAxis {
            AxisMarks(values: stride(from: step / 2, to: points.count, by: step).map(Double.init)) { mark in
                AxisValueLabel(anchor: .top) {
                    if let position = mark.as(Double.self), points.indices.contains(Int(position)) { Text(formats.bucket(points[Int(position)].label, interval)).fixedSize() }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .trailing, values: [0, limits.good, limits.poor]) { mark in
                AxisValueLabel { if let value = mark.as(Double.self) { Text(value == 0 ? "0" : metric.text(value)) } }
            }
        }
        .chartXSelection(value: $touched)
        .onChange(of: touched) { _, x in
            let index = x.map { min(points.count - 1, max(0, Int($0.rounded()))) }
            if index != selection { selection = index }
        }
        .sensoryFeedback(.selection, trigger: selection) { _, new in new != nil }
    }
}
