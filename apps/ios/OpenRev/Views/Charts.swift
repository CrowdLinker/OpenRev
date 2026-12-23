import Charts
import OpenRevKit
import SwiftUI

/// One bucket of a chart.
struct ChartValue: Identifiable, Hashable {
    let index: Int
    let label: String
    let value: Double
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
    let axis: (Double) -> String
    @Binding var selection: Int?
    @Environment(\.formats) private var formats
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var touched: Double?

    private var domain: ClosedRange<Double> { -0.5...(Double(max(1, values.count)) - 0.5) }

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
                if isTotal && values.count <= 62 {
                    RectangleMark(
                        xStart: .value("When", Double(item.index) - half), xEnd: .value("When", Double(item.index) + half), yStart: .value("Value", 0.0),
                        yEnd: .value("Value", item.value)
                    )
                        .foregroundStyle(color.opacity(selection == nil || selection == item.index ? (item.index == unfinished ? 0.45 : 1) : 0.3))
                        .cornerRadius(values.count > 31 ? 1.5 : 3)
                } else {
                    if isTotal {
                        AreaMark(x: .value("When", Double(item.index)), y: .value("Value", item.value))
                            .foregroundStyle(.linearGradient(colors: [color.opacity(0.28), color.opacity(0.02)], startPoint: .top, endPoint: .bottom))
                            .interpolationMethod(.monotone)
                    }
                    LineMark(x: .value("When", Double(item.index)), y: .value("Value", item.value))
                        .foregroundStyle(color)
                        .interpolationMethod(.monotone)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                }
            }
            if let selection, values.indices.contains(selection) {
                RuleMark(x: .value("When", Double(selection))).foregroundStyle(Color.secondary.opacity(0.4)).lineStyle(StrokeStyle(lineWidth: 1))
                if !isTotal || values.count > 62 {
                    PointMark(x: .value("When", Double(selection)), y: .value("Value", values[selection].value)).foregroundStyle(color)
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
    struct Sample: Identifiable {
        let hour: Double
        let value: Double
        var id: Double { hour }
    }

    let today: [Sample]
    let yesterday: [Sample]
    let color: Color
    let axis: (Double) -> String
    @Environment(\.formats) private var formats
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Adds up hourly points. The last one ends now, not at the full hour.
    static func samples(_ points: [OpenRevKit.Point], _ metric: Metric, until now: Date) -> [Sample] {
        guard let start = points.first?.start else { return [] }
        var sum = 0.0
        var samples = [Sample(hour: 0, value: 0)]
        for (index, point) in points.enumerated() where point.start <= now {
            sum += metric.value(point) ?? 0
            let end = index + 1 < points.count ? points[index + 1].start : point.start.addingTimeInterval(3600)
            samples.append(Sample(hour: min(end, now).timeIntervalSince(start) / 3600, value: sum))
        }
        return samples
    }

    private func hour(_ hour: Double) -> String { formats.bucket("2026-01-01T\(hour < 10 ? "0" : "")\(Int(hour))", .hour) }

    var body: some View {
        Chart {
            ForEach(yesterday) { sample in
                LineMark(x: .value("Hour", sample.hour), y: .value("Yesterday", sample.value), series: .value("Day", "Yesterday"))
                    .foregroundStyle(Color.secondary.opacity(0.5))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [3, 4]))
            }
            ForEach(today) { sample in
                AreaMark(x: .value("Hour", sample.hour), y: .value("Today", sample.value))
                    .foregroundStyle(.linearGradient(colors: [color.opacity(0.3), color.opacity(0.02)], startPoint: .top, endPoint: .bottom))
                LineMark(x: .value("Hour", sample.hour), y: .value("Today", sample.value), series: .value("Day", "Today"))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
            }
            if let last = today.last, today.count > 1 {
                PointMark(x: .value("Hour", last.hour), y: .value("Today", last.value)).foregroundStyle(color).symbolSize(60)
            }
        }
        .chartXScale(domain: 0...24)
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
