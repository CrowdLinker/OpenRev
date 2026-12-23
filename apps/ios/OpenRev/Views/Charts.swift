import Charts
import OpenRevKit
import SwiftUI

/// One bucket of a chart.
struct ChartValue: Identifiable, Hashable {
    /// A bar can be made of parts in their own colors.
    struct Part: Hashable {
        let value: Double
        let color: Color
    }

    let index: Int
    let label: String
    let value: Double
    var parts: [Part] = []
    var id: Int { index }
}

/// A figure over time. Touching it reads a bucket; the caller shows which.
struct TimelineChart: View {
    let values: [ChartValue]
    let granularity: Granularity
    let isTotal: Bool
    let color: Color
    /// The bucket that isn't over yet.
    var unfinished: Int?
    /// Buckets that someone wrote a note about.
    var notes: Set<Int> = []
    let axis: (Double) -> String
    @Binding var selection: Int?
    @Environment(\.formats) private var formats
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var touched: Double?

    private var domain: ClosedRange<Double> { -0.5...(Double(max(1, values.count)) - 0.5) }

    private struct Slice: Identifiable {
        let id: Int
        let from: Double
        let to: Double
        let color: Color
        /// VoiceOver reads a bar once.
        let isLast: Bool
    }

    private func stack(_ item: ChartValue) -> [Slice] {
        var top = 0.0
        return item.parts.enumerated().map { index, part in
            defer { top += part.value }
            return Slice(id: index, from: top, to: top + part.value, color: part.color, isLast: index == item.parts.count - 1)
        }
    }

    @ChartContentBuilder private func stacked(_ item: ChartValue) -> some ChartContent {
        ForEach(stack(item)) { part in
            RectangleMark(
                xStart: .value("When", Double(item.index) - half), xEnd: .value("When", Double(item.index) + half), yStart: .value("Value", part.from),
                yEnd: .value("Value", part.to)
            )
            .foregroundStyle(part.color.opacity(selection == nil || selection == item.index ? 1 : 0.3))
            .accessibilityHidden(!part.isLast)
            .accessibilityLabel(formats.bucket(item.label, granularity, long: true))
            .accessibilityValue(axis(item.value))
        }
    }

    /// Half a bar's width, in buckets.
    private var half: Double { values.count > 31 ? 0.4 : 0.34 }

    /// A few buckets with room for their labels.
    private var marks: [Double] {
        let step = max(1, Int((Double(values.count) / (typeSize.isAccessibilitySize ? 2 : 5)).rounded(.up)))
        return stride(from: values.count < 4 ? 0 : step / 2, to: values.count, by: step).map(Double.init)
    }

    var body: some View {
        Chart {
            ForEach(values) { item in
                if !item.parts.isEmpty && values.count <= 62 {
                    stacked(item)
                } else if isTotal && values.count <= 62 {
                    RectangleMark(
                        xStart: .value("When", Double(item.index) - half), xEnd: .value("When", Double(item.index) + half), yStart: .value("Value", 0.0),
                        yEnd: .value("Value", item.value)
                    )
                        .foregroundStyle(color.opacity(selection == nil || selection == item.index ? (item.index == unfinished ? 0.45 : 1) : 0.3))
                        .cornerRadius(values.count > 31 ? 1.5 : 3)
                        .accessibilityLabel(formats.bucket(item.label, granularity, long: true))
                        .accessibilityValue(axis(item.value))
                } else {
                    if isTotal {
                        AreaMark(x: .value("When", Double(item.index)), y: .value("Value", item.value))
                            .foregroundStyle(.linearGradient(colors: [color.opacity(0.28), color.opacity(0.02)], startPoint: .top, endPoint: .bottom))
                            .interpolationMethod(.monotone)
                            .accessibilityHidden(true)
                    }
                    LineMark(x: .value("When", Double(item.index)), y: .value("Value", item.value))
                        .foregroundStyle(color)
                        .interpolationMethod(.monotone)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                        .accessibilityLabel(formats.bucket(item.label, granularity, long: true))
                        .accessibilityValue(axis(item.value))
                }
            }
            if let selection, values.indices.contains(selection) {
                RuleMark(x: .value("When", Double(selection))).foregroundStyle(Color.secondary.opacity(0.4)).lineStyle(StrokeStyle(lineWidth: 1)).accessibilityHidden(true)
                if !isTotal || values.count > 62 {
                    PointMark(x: .value("When", Double(selection)), y: .value("Value", values[selection].value)).foregroundStyle(color).accessibilityHidden(true)
                }
            }
        }
        .chartXScale(domain: domain)
        .modifier(FittedScale(values: values.map(\.value)))
        .chartXAxis {
            AxisMarks(values: marks) { mark in
                AxisValueLabel(anchor: .top) {
                    if let position = mark.as(Double.self), values.indices.contains(Int(position)) {
                        Text(formats.bucket(values[Int(position)].label, granularity)).fixedSize()
                    }
                }
            }
            if !notes.isEmpty {
                AxisMarks(position: .top, values: notes.sorted().map(Double.init)) { _ in
                    AxisGridLine(stroke: StrokeStyle(lineWidth: 1, dash: [2, 3])).foregroundStyle(Color.orange.opacity(0.7))
                    AxisValueLabel(anchor: .bottom) { Image(systemName: "flag.fill").font(.system(size: 9)).foregroundStyle(.orange).accessibilityHidden(true) }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { mark in
                AxisGridLine().foregroundStyle(Color.secondary.opacity(0.18))
                AxisValueLabel { if let value = mark.as(Double.self) { Text(axis(value)) } }
            }
        }
        .chartXSelection(value: $touched)
        .onChange(of: touched) { _, x in
            let index = x.map { min(values.count - 1, max(0, Int($0.rounded()))) }
            if index != selection { selection = index }
        }
        .sensoryFeedback(.selection, trigger: selection) { _, new in new != nil }
    }
}

/// Fits the data closely, where the automatic scale can leave half a chart empty. Zero is always there, at the bottom
/// when there is nothing else to draw.
private struct FittedScale: ViewModifier {
    let values: [Double]

    func body(content: Content) -> some View {
        let low = min(0, values.min() ?? 0), high = max(0, values.max() ?? 0)
        if low == high {
            content.chartYScale(domain: 0...1).chartYAxis(.hidden)
        } else {
            let room = (high - low) * 0.06
            content.chartYScale(domain: (low < 0 ? low - room : 0)...(high + room))
        }
    }
}

/// Today so far against the day before, both adding up hour by hour.
struct DayRaceChart: View {
    let today: [Glance.Sample]
    let yesterday: [Glance.Sample]
    let color: Color
    let axis: (Double) -> String
    @Environment(\.formats) private var formats
    @Environment(\.dynamicTypeSize) private var typeSize

    private func hour(_ hour: Double) -> String { formats.bucket("2026-01-01T\(hour < 10 ? "0" : "")\(Int(hour))", .hour) }

    var body: some View {
        Chart {
            ForEach(yesterday) { sample in
                LineMark(x: .value("Hour", sample.hour), y: .value("Yesterday", sample.value), series: .value("Day", "Yesterday"))
                    .foregroundStyle(Color.secondary.opacity(0.5))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [3, 4]))
                    .accessibilityLabel(Text("Yesterday until \(hour(sample.hour))"))
                    .accessibilityValue(axis(sample.value))
            }
            ForEach(today) { sample in
                AreaMark(x: .value("Hour", sample.hour), y: .value("Today", sample.value))
                    .foregroundStyle(.linearGradient(colors: [color.opacity(0.3), color.opacity(0.02)], startPoint: .top, endPoint: .bottom))
                    .accessibilityHidden(true)
                LineMark(x: .value("Hour", sample.hour), y: .value("Today", sample.value), series: .value("Day", "Today"))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
                    .accessibilityLabel(Text("Today until \(hour(sample.hour))"))
                    .accessibilityValue(axis(sample.value))
            }
            if let last = today.last, today.count > 1 {
                PointMark(x: .value("Hour", last.hour), y: .value("Today", last.value)).foregroundStyle(color).symbolSize(60).accessibilityHidden(true)
            }
        }
        .chartXScale(domain: 0...Glance.hours(today, yesterday))
        .modifier(FittedScale(values: (today + yesterday).map(\.value)))
        .chartXAxis {
            AxisMarks(values: typeSize.isAccessibilitySize ? [0.0, 12] : [0.0, 6, 12, 18]) { mark in
                AxisValueLabel { if let value = mark.as(Double.self) { Text(hour(value)).fixedSize() } }
            }
        }
        .chartYAxis {
            AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { mark in
                AxisGridLine().foregroundStyle(Color.secondary.opacity(0.18))
                AxisValueLabel { if let value = mark.as(Double.self) { Text(axis(value)) } }
            }
        }
        .chartLegend(.hidden)
    }
}
