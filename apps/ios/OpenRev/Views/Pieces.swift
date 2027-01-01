import OpenRevKit
import SwiftUI

// Small things the reports share.

/// An explanation under a card's content.
struct Hint: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A word in a colored capsule.
struct Badge: View {
    private let text: Text
    private let color: Color

    init(text: LocalizedStringResource, color: Color) { (self.text, self.color) = (Text(text), color) }
    init(verbatim text: String, color: Color) { (self.text, self.color) = (Text(verbatim: text), color) }

    var body: some View {
        text.font(.caption.weight(.semibold)).foregroundStyle(color).lineLimit(1)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(color.opacity(0.14), in: .capsule)
    }
}

/// A screen's or card's words when there's nothing to show, and what it needs.
struct EmptyReport: View {
    let title: LocalizedStringResource
    var symbol: String?
    let text: String

    var body: some View {
        VStack(spacing: 6) {
            if let symbol { Image(systemName: symbol).font(.title2).foregroundStyle(.secondary).padding(.bottom, 2).accessibilityHidden(true) }
            Text(title).font(.subheadline.weight(.semibold))
            if !text.isEmpty { Text(text).font(.subheadline).foregroundStyle(.secondary) }
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
    }
}

/// A row that leads somewhere.
struct LinkRow<Content: View>: View {
    let route: Route
    @ViewBuilder let content: Content

    var body: some View {
        NavigationLink(value: route) {
            HStack(spacing: 10) {
                content
                Spacer(minLength: 8)
                Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .hoverEffect()
    }
}

/// A share as a bar.
struct ShareBar: View {
    /// From 0 to 1.
    let share: Double
    var color: Color = .brand
    var height: CGFloat = 8

    var body: some View {
        GeometryReader { box in
            Capsule().fill(color.opacity(0.14))
                .overlay(alignment: .leading) { Capsule().fill(color).frame(width: share > 0 ? max(height, box.size.width * min(1, share)) : 0) }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

/// A list's rows with a line between them.
struct Lined<Item: Identifiable, Content: View>: View {
    let items: [Item]
    @ViewBuilder let content: (Item) -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(items) { item in
                if item.id != items.first?.id { Divider() }
                content(item)
            }
        }
    }
}

/// A report's screen: cards below each other, as wide as they're good to read.
struct ReportPage<Value: Decodable & Sendable, Content: View>: View {
    let reading: Reading<Value>
    let title: LocalizedStringResource
    var explanation: String?
    @ViewBuilder let content: Content
    @Environment(WindowModel.self) private var window

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if let explanation { Hint(explanation).padding(.horizontal, 4) }
                StatusBanner(reading: reading, saysEstimated: false)
                content
            }
            .padding(.top, 4)
            .pageLayout()
        }
        .background(Color.page)
        .navigationTitle(Text(title))
        .refreshable { await window.pulled() }
    }
}

/// Split by what: channels, sources, campaigns…
struct GroupPicker: View {
    let groups: [MoneyGroup]
    @Binding var chosen: MoneyGroup

    var body: some View {
        Picker("By", selection: $chosen) { ForEach(groups) { Text($0.title).tag($0) } }
            .pickerStyle(.segmented).labelsHidden()
    }
}

/// The name of a row split by a `MoneyGroup`, with its picture.
struct GroupName: View {
    let group: MoneyGroup
    let value: String
    var channel: String?
    var meta: String?
    var isUnattributed = false
    @Environment(\.formats) private var formats

    private var name: String {
        if let dimension = group.dimension { return group == .channel ? dimension.display(value, formats) : SourceName.of(dimension.display(value, formats), channel: channel) }
        return value.isEmpty ? String(localized: "None") : value
    }

    var body: some View {
        HStack(spacing: 10) {
            switch group {
            case .channel: Circle().fill(Color.channel(value)).frame(width: 10, height: 10).accessibilityHidden(true)
            case .source:
                if isUnattributed || value.isEmpty {
                    Image(systemName: isUnattributed ? "questionmark" : "arrow.turn.down.right").foregroundStyle(.secondary).frame(width: 22).accessibilityHidden(true)
                } else {
                    SiteIcon(domain: meta, name: value)
                }
            default: EmptyView()
            }
            Text(name).font(.subheadline.weight(.medium)).lineLimit(2)
        }
    }
}

extension MoneyGroup {
    var title: LocalizedStringResource {
        switch self {
        case .channel: "Channels"
        case .source: "Sources"
        case .campaign: "Campaigns"
        case .adGroup: "Ad groups"
        case .ad: "Ads"
        }
    }
}
