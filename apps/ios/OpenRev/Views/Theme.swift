import OpenRevKit
import SwiftUI

extension Color {
    /// OpenRev's violet.
    static let brand = Color.accentColor
    static let card = Color(.secondarySystemGroupedBackground)
    static let page = Color(.systemGroupedBackground)

    static func channel(_ name: String) -> Color {
        switch name {
        case "Organic Search": .init(red: 0.23, green: 0.51, blue: 0.96)
        case "Paid Search": .init(red: 0.11, green: 0.31, blue: 0.85)
        case "Organic Social": .init(red: 0.93, green: 0.28, blue: 0.60)
        case "Paid Social": .init(red: 0.75, green: 0.09, blue: 0.36)
        case "AI": .init(red: 0.55, green: 0.36, blue: 0.96)
        case "Email": .init(red: 0.96, green: 0.62, blue: 0.04)
        case "Referral": .init(red: 0.06, green: 0.73, blue: 0.51)
        case "Affiliate": .init(red: 0.08, green: 0.72, blue: 0.65)
        case "Display": .init(red: 0.98, green: 0.45, blue: 0.09)
        case "Paid Other": .init(red: 0.94, green: 0.27, blue: 0.27)
        default: .gray
        }
    }
}

extension Metric {
    var color: Color { isMoney ? .money : .brand }
}

/// A titled block of a screen.
struct Card<Content: View, Accessory: View>: View {
    let title: LocalizedStringResource?
    var spacing: CGFloat = 12
    @ViewBuilder let content: Content
    @ViewBuilder let accessory: Accessory

    init(_ title: LocalizedStringResource? = nil, spacing: CGFloat = 12, @ViewBuilder content: () -> Content, @ViewBuilder accessory: () -> Accessory) {
        self.title = title
        self.spacing = spacing
        self.content = content()
        self.accessory = accessory()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            if let title {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline) {
                        heading(title)
                        Spacer(minLength: 12)
                        accessory
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        heading(title)
                        accessory
                    }
                }
            }
            content
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.card, in: .rect(cornerRadius: 18, style: .continuous))
    }

    private func heading(_ title: LocalizedStringResource) -> some View {
        Text(title).font(.headline).accessibilityAddTraits(.isHeader)
    }
}

extension Card where Accessory == EmptyView {
    init(_ title: LocalizedStringResource? = nil, spacing: CGFloat = 12, @ViewBuilder content: () -> Content) {
        self.init(title, spacing: spacing, content: content, accessory: { EmptyView() })
    }
}

/// How a figure changed: an arrow, a percentage and a color, so it never depends on color alone.
struct ChangeLabel: View {
    let trend: Trend
    var isBetterWhenLower = false
    @Environment(\.formats) private var formats

    private var color: Color {
        switch trend.direction {
        case .up: isBetterWhenLower ? .red : .money
        case .down: isBetterWhenLower ? .money : .red
        default: .secondary
        }
    }

    var body: some View {
        if let text = formats.change(trend.change) {
            HStack(spacing: 2) {
                switch trend.direction {
                case .up: Image(systemName: "arrow.up.right").imageScale(.small)
                case .down: Image(systemName: "arrow.down.right").imageScale(.small)
                default: EmptyView()
                }
                Text(text).monospacedDigit()
            }
            .foregroundStyle(color)
            .fontWeight(.medium)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("\(text) compared with before"))
        }
    }
}

/// The dot of people who are there right now. It pulses, unless the person asked for less motion.
struct LiveDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isLarge = false

    var body: some View {
        Circle().fill(Color.money).frame(width: 8, height: 8)
            .background {
                Circle().fill(Color.money.opacity(0.35)).scaleEffect(isLarge ? 2.2 : 1).opacity(isLarge ? 0 : 1)
            }
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeOut(duration: 1.6).repeatForever(autoreverses: false)) { isLarge = true }
            }
            .accessibilityHidden(true)
    }
}

extension View {
    /// Figures of the period chosen before fade until the new ones arrive.
    func outdated(_ isOutdated: Bool) -> some View {
        opacity(isOutdated ? 0.35 : 1).animation(.easeOut(duration: 0.2), value: isOutdated)
    }

    /// A gray shape of the content while it loads for the first time.
    @ViewBuilder func skeleton(_ isShown: Bool) -> some View {
        if isShown { redacted(reason: .placeholder).accessibilityHidden(true) } else { self }
    }

    /// Runs when this is on the screen or will be after a little more scrolling, so that what's far below isn't asked for in vain.
    func onNear(_ action: @escaping () -> Void) -> some View {
        onGeometryChange(for: Bool.self) { view in
            guard let screen = view.bounds(of: .scrollView) else { return true }
            return screen.maxY + screen.height / 2 > 0
        } action: { isNear in
            if isNear { action() }
        }
    }

    /// Screens with cards: the background, and a readable width on large windows.
    func pageLayout() -> some View {
        padding(.horizontal, 16).padding(.bottom, 24).frame(maxWidth: 1240).frame(maxWidth: .infinity)
    }
}

/// Side by side when there's room, below each other when not.
struct Columns<Content: View>: View {
    var minimum: CGFloat = 310
    @ViewBuilder let content: Content
    @Environment(\.horizontalSizeClass) private var width
    @ScaledMetric(relativeTo: .body) private var scale = 1.0

    /// Large text needs wider columns, and a phone has just one.
    private var columnWidth: CGFloat { width == .regular ? min(520, minimum * max(1, scale)) : minimum }

    var body: some View {
        AdaptiveGrid(minimum: columnWidth, spacing: 16, lineSpacing: 16, fillsWidth: true) { content }
    }
}

/// As many equal columns as fit, like an adaptive `LazyVGrid`, which guesses the heights of what isn't on screen: with cards as
/// different as these it can guess forever while someone scrolls, and the app hangs. The few things here can all be measured.
nonisolated struct AdaptiveGrid: Layout {
    var minimum: CGFloat
    var spacing: CGFloat
    var lineSpacing: CGFloat
    /// Fewer views than columns share the whole width.
    var fillsWidth = false

    private func columns(in width: CGFloat, for views: Int) -> (count: Int, width: CGFloat) {
        let fitting = max(1, Int((width + spacing) / (max(1, minimum) + spacing)))
        let count = fillsWidth ? min(fitting, max(1, views)) : fitting
        return (count, max(0, (width - spacing * CGFloat(count - 1)) / CGFloat(count)))
    }

    private func heights(_ subviews: Subviews, count: Int, width: CGFloat) -> [CGFloat] {
        stride(from: 0, to: subviews.count, by: count).map { start in
            subviews[start..<min(start + count, subviews.count)].map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }.max() ?? 0
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? minimum
        let columns = self.columns(in: width, for: subviews.count)
        let heights = self.heights(subviews, count: columns.count, width: columns.width)
        return CGSize(width: width, height: heights.reduce(0, +) + lineSpacing * CGFloat(max(0, heights.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let columns = self.columns(in: bounds.width, for: subviews.count)
        var y = bounds.minY
        for (line, height) in heights(subviews, count: columns.count, width: columns.width).enumerated() {
            for column in 0..<columns.count where line * columns.count + column < subviews.count {
                subviews[line * columns.count + column].place(
                    at: CGPoint(x: bounds.minX + CGFloat(column) * (columns.width + spacing), y: y), anchor: .topLeading,
                    proposal: ProposedViewSize(width: columns.width, height: nil))
            }
            y += height + lineSpacing
        }
    }
}
