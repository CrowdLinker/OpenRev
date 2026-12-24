import OpenRevKit
import SwiftUI

/// Says when figures are old, late or missing. Nothing is shown while everything is as it should be.
struct StatusBanner<Value: Decodable & Sendable>: View {
    let reading: Reading<Value>
    /// Not where visitors are beside the point.
    var saysEstimated = true
    @Environment(WindowModel.self) private var window

    var body: some View {
        if reading.loaded != nil, let problem = reading.problem {
            HStack(spacing: 10) {
                Image(systemName: problem.symbol)
                VStack(alignment: .leading, spacing: 1) {
                    Text(problem.title).fontWeight(.medium)
                    if let date = reading.loaded?.date { Text("Saved \(Formats.past(date), format: .relative(presentation: .named))").foregroundStyle(.secondary) }
                }
                Spacer(minLength: 8)
                Button("Try again") { window.refresh() }.buttonStyle(.bordered).controlSize(.small)
            }
            .font(.footnote)
            .padding(12)
            .background(Color.card, in: .rect(cornerRadius: 14, style: .continuous))
            .accessibilityIdentifier("status")
        } else if reading.isSlow {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Still waiting for the server…")
                    if reading.isSaved, let date = reading.loaded?.date { Text("Saved \(Formats.past(date), format: .relative(presentation: .named))") }
                }
                .foregroundStyle(.secondary)
                Spacer()
            }
            .font(.footnote)
            .padding(12)
            .background(Color.card, in: .rect(cornerRadius: 14, style: .continuous))
        }
        if let range = reading.loaded?.report.range { RangeNote(limitedFrom: range.limitedFrom, isEstimated: saysEstimated && range.isEstimated) }
    }
}

/// Says that figures cover less than what was asked for, or that visitors are an estimate. A server that keeps only daily
/// totals of older days answers like that.
struct RangeNote: View {
    let limitedFrom: String?
    var isEstimated = false
    @Environment(\.formats) private var formats

    var body: some View {
        if let limitedFrom {
            note("Only visits from \(formats.bucket(limitedFrom, .day, long: true)) on. Your OpenRev keeps daily totals of the days before.")
        } else if isEstimated {
            note("Visitors are an estimate: your OpenRev keeps older days as daily totals. Visits, page views, goals and revenue are exact.")
        }
    }

    private func note(_ text: LocalizedStringKey) -> some View {
        Label { Text(text) } icon: { Image(systemName: "calendar").accessibilityHidden(true) }
            .font(.footnote).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("range-note")
    }
}

/// A whole screen or card without anything to show, and what to do about it.
struct ProblemView: View {
    let problem: LoadProblem
    @Environment(WindowModel.self) private var window

    var body: some View {
        ContentUnavailableView {
            Label(problem.title, systemImage: problem.symbol)
        } description: {
            Text(problem.advice)
        } actions: {
            if problem == .signedOut {
                Button("Connect again") { window.sheet = .connect }.buttonStyle(.borderedProminent)
            } else if problem.isTemporary {
                Button("Try again") { window.refresh() }.buttonStyle(.bordered)
            }
        }
        .accessibilityIdentifier("problem")
    }
}

/// Under a list that couldn't be brought up to date, or read further.
struct ListProblem: View {
    let problem: LoadProblem
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: problem.symbol).accessibilityHidden(true)
            Text(problem.title)
            Spacer(minLength: 8)
            Button("Try again", action: retry).buttonStyle(.bordered).controlSize(.small)
        }
        .font(.footnote)
    }
}

extension Reading {
    var currency: String? { loaded?.report.currency }
}

/// Facts on one line, as many as fit: a whole one less is better than half of one.
struct FactsLine: View {
    let facts: [String]
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if typeSize.isAccessibilitySize || facts.count < 2 {
            line(facts.count).lineLimit(typeSize.isAccessibilitySize ? 4 : 1)
        } else {
            ViewThatFits(in: .horizontal) { ForEach((1...facts.count).reversed(), id: \.self) { line($0).lineLimit(1) } }
        }
    }

    private func line(_ count: Int) -> Text { Text(facts.prefix(count).joined(separator: " · ")) }
}

/// A quiet line inside a card with nothing in it.
struct EmptyNote: View {
    let text: LocalizedStringResource
    init(_ text: LocalizedStringResource) { self.text = text }
    var body: some View {
        Text(text).font(.subheadline).foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 72).multilineTextAlignment(.center)
    }
}

/// A card's content: what loaded, a placeholder before, or what went wrong.
struct CardContent<Value: Decodable & Sendable, Content: View>: View {
    let reading: Reading<Value>
    var height: CGFloat = 160
    @ViewBuilder let content: (Value) -> Content
    @Environment(WindowModel.self) private var window

    var body: some View {
        if let value = reading.value {
            content(value).outdated(reading.isOutdated).environment(\.currency, reading.currency)
        } else if let problem = reading.problem {
            VStack(spacing: 4) {
                Label(problem.title, systemImage: problem.symbol).font(.subheadline.weight(.medium))
                Text(problem.advice).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                if problem.isTemporary {
                    Button("Try again") { window.refresh() }.buttonStyle(.bordered).controlSize(.small).padding(.top, 6).disabled(reading.isLoading)
                }
            }
            .frame(maxWidth: .infinity, minHeight: height)
        } else {
            VStack(spacing: 14) {
                ForEach(0..<max(1, Int(height / 40)), id: \.self) { row in
                    HStack {
                        RoundedRectangle(cornerRadius: 5).frame(width: [150, 110, 130, 90, 120][row % 5], height: 12)
                        Spacer()
                        RoundedRectangle(cornerRadius: 5).frame(width: 40, height: 12)
                    }
                }
            }
            .foregroundStyle(.quaternary)
            .frame(maxWidth: .infinity, minHeight: height)
            .accessibilityLabel(Text("Loading"))
        }
    }
}
