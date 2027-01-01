import Charts
import OpenRevKit
import SwiftUI
import WidgetKit

/// What a widget has to show.
nonisolated enum GlanceContent: Sendable {
    case figures(Glance, name: String, currency: String)
    case message(String, symbol: String)

    /// For the widget gallery, before anything is connected.
    static let example = figures(
        Glance(
            date: .now, visitors: 1284, visitorsBefore: 1140, revenue: 214_300, revenueBefore: 187_600, conversionRate: 0.021, revenuePerVisitor: 167, online: 12,
            visitorsToday: line(1284, until: 15), visitorsYesterday: line(1890, until: 24), revenueToday: line(214_300, until: 15), revenueYesterday: line(301_000, until: 24),
            sources: [.init(name: "Google", visitors: 512), .init(name: "", visitors: 288), .init(name: "ChatGPT", visitors: 131)]),
        name: "Lumen", currency: "USD")

    private static func line(_ total: Double, until end: Int) -> [Glance.Sample] {
        // A day that starts slowly, with a few jumps.
        let steps: [Double] = (0..<end).map { (hour: Int) -> Double in
            let angle = Double(hour - 5) / 19 * Double.pi
            let jump: Double = hour % 4 == 1 ? 1.9 : 0.8
            return max(0.15, sin(angle)) * jump
        }
        let sum: Double = steps.reduce(0, +)
        var value = 0.0
        var samples = [Glance.Sample(hour: 0, value: 0)]
        for (hour, step) in steps.enumerated() {
            value += step / sum * total
            samples.append(Glance.Sample(hour: Double(hour + 1), value: value))
        }
        return samples
    }
}

/// How a website's day goes, at every size of a widget.
struct GlanceView: View {
    let content: GlanceContent
    let figure: GlanceFigure
    let family: WidgetFamily
    /// When it's shown, which can be long after it was loaded.
    var date = Date.now
    @Environment(\.locale) private var locale

    var body: some View {
        switch content {
        case .figures(let glance, let name, let currency):
            let day = Day(glance: glance, name: name, currency: glance.currency ?? currency, figure: glance.revenue == nil ? .visitors : figure, formats: Formats(locale: locale), date: date)
            switch family {
            case .accessoryCircular: CircularGlance(day: day)
            case .accessoryRectangular: RectangularGlance(day: day)
            case .accessoryInline: InlineGlance(day: day)
            case .systemMedium: MediumGlance(day: day)
            case .systemLarge, .systemExtraLarge: LargeGlance(day: day)
            default: SmallGlance(day: day)
            }
        case .message(let text, let symbol): GlanceMessage(text: text, symbol: symbol, family: family)
        }
    }
}

/// The figures, written out.
private struct Day {
    let glance: Glance
    let name: String
    let currency: String
    let figure: GlanceFigure
    let formats: Formats
    let date: Date

    var isMoney: Bool { figure == .revenue }
    var color: Color { isMoney ? .money : .accentColor }
    var title: LocalizedStringResource { isMoney ? "Revenue today" : "Visitors today" }
    var visitors: String { formats.count(glance.visitors) }
    var revenue: String? { glance.revenue.map { formats.money($0, currency) } }
    var main: String { isMoney ? revenue ?? "–" : visitors }
    var trend: Trend { isMoney ? Trend(glance.revenue, glance.revenueBefore) : Trend(Double(glance.visitors), glance.visitorsBefore.map(Double.init)) }
    var today: [Glance.Sample] { isMoney ? glance.revenueToday : glance.visitorsToday }
    var yesterday: [Glance.Sample] { isMoney ? glance.revenueYesterday : glance.visitorsYesterday }
    /// Widgets are refreshed now and then. Figures older than an hour say from when they are.
    var age: String? { date.timeIntervalSince(glance.date) > 3600 ? formats.time(glance.date, in: .current) : nil }
}

private struct MainFigure: View {
    let day: Day
    let size: CGFloat

    var body: some View {
        Text(day.main)
            .font(.system(size: size, weight: .bold, design: .rounded)).monospacedDigit()
            .lineLimit(1).minimumScaleFactor(0.45)
            .contentTransition(.numericText())
            .widgetAccentable()
            .privacySensitive(day.isMoney)
    }
}

/// An arrow, a percentage and a color, so it never depends on color alone.
private struct Change: View {
    let day: Day

    var body: some View {
        if let text = day.formats.change(day.trend.change) {
            HStack(spacing: 2) {
                switch day.trend.direction {
                case .up: Image(systemName: "arrow.up.right").imageScale(.small)
                case .down: Image(systemName: "arrow.down.right").imageScale(.small)
                default: EmptyView()
                }
                Text(text).monospacedDigit()
            }
            .foregroundStyle(day.trend.direction == .up ? AnyShapeStyle(Color.money) : day.trend.direction == .down ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
            .fontWeight(.medium).lineLimit(1)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("\(text) compared with yesterday"))
            .privacySensitive(day.isMoney)
        }
    }
}

private struct SiteName: View {
    let name: String

    var body: some View {
        HStack(spacing: 6) {
            SiteLetter(name: name).frame(width: 18, height: 18).clipShape(.rect(cornerRadius: 4.5, style: .continuous)).accessibilityHidden(true)
            Text(name).font(.footnote.weight(.semibold)).lineLimit(1)
        }
    }
}

private struct Online: View {
    let day: Day

    var body: some View {
        if let age = day.age {
            Text(age).font(.caption2).foregroundStyle(.secondary).accessibilityLabel(Text("As of \(age)"))
        } else if let online = day.glance.online, online > 0 {
            HStack(spacing: 5) {
                Circle().fill(Color.money).frame(width: 6, height: 6)
                Text("\(day.formats.count(online)) online").monospacedDigit()
            }
            .font(.caption2.weight(.medium)).lineLimit(1).fixedSize()
        }
    }
}

/// Today's line next to yesterday's.
private struct Race: View {
    let day: Day

    var body: some View {
        let color = day.color
        Chart {
            ForEach(day.yesterday) { sample in
                LineMark(x: .value("Hour", sample.hour), y: .value("Yesterday", sample.value), series: .value("Day", "Yesterday"))
                    .foregroundStyle(Color.secondary.opacity(0.5))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [3, 4]))
            }
            ForEach(day.today) { sample in
                AreaMark(x: .value("Hour", sample.hour), y: .value("Today", sample.value))
                    .foregroundStyle(.linearGradient(colors: [color.opacity(0.3), color.opacity(0.02)], startPoint: .top, endPoint: .bottom))
                LineMark(x: .value("Hour", sample.hour), y: .value("Today", sample.value), series: .value("Day", "Today"))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
            }
            if let last = day.today.last, day.today.count > 1 {
                PointMark(x: .value("Hour", last.hour), y: .value("Today", last.value)).foregroundStyle(color).symbolSize(45)
            }
        }
        .chartXScale(domain: 0...Glance.hours(day.today, day.yesterday))
        .chartYScale(domain: 0...max(1, (day.today + day.yesterday).map(\.value).max() ?? 1))
        .chartXAxis(.hidden).chartYAxis(.hidden).chartLegend(.hidden)
        .widgetAccentable()
        .privacySensitive(day.isMoney)
        .accessibilityHidden(true)
    }
}

private struct SmallGlance: View {
    let day: Day

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SiteName(name: day.name)
            Spacer(minLength: 4)
            Text(day.title).font(.caption).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
            MainFigure(day: day, size: 34)
            Change(day: day).font(.caption)
            Spacer(minLength: 4)
            HStack {
                if day.isMoney {
                    Text(Phrase.visitors(day.glance.visitors, day.formats))
                } else if let revenue = day.revenue {
                    Text(revenue).foregroundStyle(Color.money).privacySensitive()
                }
                Spacer(minLength: 0)
                if let age = day.age { Text(age).foregroundStyle(.secondary).accessibilityLabel(Text("As of \(age)")) }
            }
            .font(.caption.weight(.medium)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct MediumGlance: View {
    let day: Day

    var body: some View {
        HStack(spacing: 14) {
            SmallGlance(day: day).frame(maxWidth: 140)
            VStack(alignment: .trailing, spacing: 6) {
                if day.age == nil { Online(day: day) }
                Race(day: day)
            }
        }
    }
}

private struct LargeGlance: View {
    let day: Day

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                SiteName(name: day.name)
                Spacer()
                Online(day: day)
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(day.title).font(.caption).foregroundStyle(.secondary)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    MainFigure(day: day, size: 40)
                    Change(day: day).font(.subheadline)
                }
            }
            Race(day: day)
            HStack(alignment: .top) {
                if day.isMoney { detail("Visitors", day.visitors) } else if let revenue = day.revenue { detail("Revenue", revenue).privacySensitive() }
                if let rate = day.glance.conversionRate { detail("Conversion", day.formats.percent(rate)).privacySensitive() }
                if let value = day.glance.revenuePerVisitor { detail("Per visitor", day.formats.money(value, day.currency, .regular)).privacySensitive() }
            }
            if !day.glance.sources.isEmpty {
                Divider()
                VStack(spacing: 5) {
                    ForEach(day.glance.sources) { source in
                        HStack {
                            if source.name.isEmpty { Text("Direct / None") } else { Text(source.name) }
                            Spacer()
                            Text(day.formats.count(source.visitors)).monospacedDigit().foregroundStyle(.secondary)
                        }
                        .lineLimit(1)
                        .accessibilityElement(children: .combine)
                    }
                }
                .font(.footnote)
            }
        }
    }

    private func detail(_ title: LocalizedStringResource, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text(value).font(.callout.weight(.semibold)).monospacedDigit()
        }
        .lineLimit(1).minimumScaleFactor(0.7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: The lock screen

private struct CircularGlance: View {
    let day: Day

    var body: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 0) {
                Image(systemName: day.isMoney ? "banknote" : "person.2.fill").font(.system(size: 11, weight: .semibold))
                Text(day.main).font(.system(size: 17, weight: .bold, design: .rounded)).lineLimit(1).minimumScaleFactor(0.5)
            }
            .padding(5)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(day.title))
        .accessibilityValue(Text(day.main))
        // On all of it, or VoiceOver would say what the screen hides.
        .privacySensitive(day.isMoney)
    }
}

private struct RectangularGlance: View {
    let day: Day

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(day.name).font(.headline).lineLimit(1).widgetAccentable()
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(day.main).font(.system(.title3, design: .rounded, weight: .bold)).privacySensitive(day.isMoney)
                Change(day: day).font(.caption)
            }
            .lineLimit(1).minimumScaleFactor(0.7)
            Group {
                if let age = day.age { Text("As of \(age)") } else if day.isMoney { Text("\(Phrase.visitors(day.glance.visitors, day.formats)) today") } else { Text("visitors today") }
            }
            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct InlineGlance: View {
    let day: Day

    var body: some View {
        ViewThatFits {
            Text("\(day.name): \(day.main) today")
            Text("\(day.main) today")
        }
        .privacySensitive(day.isMoney)
    }
}

private struct GlanceMessage: View {
    let text: String
    let symbol: String
    let family: WidgetFamily

    var body: some View {
        switch family {
        case .accessoryInline: Label(text, systemImage: symbol)
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: symbol).font(.title3)
            }
            .accessibilityLabel(Text(text))
        case .accessoryRectangular: Label(text, systemImage: symbol).font(.caption).frame(maxWidth: .infinity, alignment: .leading)
        default:
            VStack(spacing: 8) {
                Image(systemName: symbol).font(.title2).foregroundStyle(.secondary).accessibilityHidden(true)
                Text(text).font(.footnote).multilineTextAlignment(.center).minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}
