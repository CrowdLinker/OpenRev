import OpenRevKit
import SwiftUI

/// A site's icon, through the person's own OpenRev, or its first letter.
struct SiteIcon: View {
    let domain: String?
    let name: String
    var size: CGFloat = 22
    @Environment(\.site) private var site

    var body: some View {
        // The demo's websites don't exist, and the demo never touches the network.
        let url = site.account.kind == .demo ? nil : domain.flatMap { site.account.address.favicon(for: $0) }
        AsyncImage(url: url) { image in
            image.resizable().scaledToFit()
        } placeholder: {
            Letter(name: name)
        }
        .frame(width: size, height: size)
        .clipShape(.rect(cornerRadius: size * 0.24, style: .continuous))
        .accessibilityHidden(true)
    }

    struct Letter: View {
        let name: String
        var body: some View {
            GeometryReader { box in
                Text(name.first.map { String($0).uppercased() } ?? "•")
                    .font(.system(size: box.size.height * 0.56, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                    .frame(width: box.size.width, height: box.size.height)
                    .background(Avatar.color(name).gradient)
            }
        }
    }
}

struct Avatar: View {
    let name: String
    var size: CGFloat = 36

    static func color(_ name: String) -> Color {
        let hash = name.unicodeScalars.reduce(UInt32(7)) { $0 &* 31 &+ $1.value }
        return Color(hue: Double(hash % 360) / 360, saturation: 0.55, brightness: 0.72)
    }

    var body: some View {
        Text(name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased())
            .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Self.color(name).gradient, in: .circle)
            .accessibilityHidden(true)
    }
}

/// The picture of a breakdown's row.
struct RowIcon: View {
    let dimension: ReportDimension
    let row: BreakdownRow

    var body: some View {
        Group {
            switch dimension {
            case .channel: Circle().fill(Color.channel(row.value)).frame(width: 10, height: 10)
            case .source, .referrer:
                if row.isUnattributed || row.value.isEmpty {
                    Image(systemName: row.isUnattributed ? "questionmark" : "arrow.turn.down.right").foregroundStyle(.secondary)
                } else {
                    SiteIcon(domain: dimension == .referrer ? row.value : row.meta, name: row.value)
                }
            case .country: Text(Formats.flag(row.value))
            case .region, .city: Text(Formats.flag(row.meta))
            case .device: Image(systemName: DeviceName.symbol(row.value)).foregroundStyle(.secondary)
            default: EmptyView()
            }
        }
        .accessibilityHidden(true)
    }

    static func exists(for dimension: ReportDimension) -> Bool {
        switch dimension {
        case .channel, .source, .referrer, .country, .region, .city, .device: true
        default: false
        }
    }
}

/// A breakdown's row: its share as a bar behind the name, visitors, and revenue when there is any.
struct BreakdownRowView: View {
    let dimension: ReportDimension
    let row: BreakdownRow
    /// The largest row's visitors or revenue.
    let largest: Double
    var sort: BreakdownSort = .visitors
    let showsMoney: Bool
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @Environment(\.dynamicTypeSize) private var typeSize

    private var amount: Double {
        switch sort {
        case .visitors: Double(row.visitors)
        case .revenue: max(0, row.revenue ?? 0)
        case .conversionRate: row.conversionRate ?? 0
        }
    }

    private var name: some View {
        HStack(spacing: 10) {
            if RowIcon.exists(for: dimension) { RowIcon(dimension: dimension, row: row).frame(width: 24, height: 24) }
            Text(dimension.display(row.value, formats))
                .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                .truncationMode(dimension == .page || dimension == .entryPage || dimension == .exitPage || dimension == .outbound ? .middle : .tail)
        }
    }

    private var figures: some View {
        HStack(spacing: 14) {
            if sort == .conversionRate, let rate = row.conversionRate { Text(formats.percent(rate)).foregroundStyle(.secondary) }
            if showsMoney, let revenue = row.revenue, revenue != 0 || sort == .revenue {
                Text(formats.money(revenue, site.currency)).foregroundStyle(Color.money).fontWeight(.medium)
            }
            Text(formats.count(row.visitors)).fontWeight(.medium).frame(minWidth: 44, alignment: .trailing)
        }
        .monospacedDigit()
        .lineLimit(1)
    }

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 4) { name; figures }.frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: 12) {
                    name
                    Spacer(minLength: 8)
                    figures.layoutPriority(1)
                }
            }
        }
        .font(.subheadline)
        .padding(.vertical, 8)
        .padding(.horizontal, 8)
        .background(alignment: .leading) {
            GeometryReader { box in
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill((sort == .visitors ? Color.brand : .money).opacity(0.11))
                    .frame(width: largest > 0 ? max(4, box.size.width * amount / largest) : 0)
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(dimension.display(row.value, formats)))
        .accessibilityValue(Text(spoken))
    }

    private var spoken: String {
        var parts = [String(localized: "\(row.visitors) visitors")]
        if showsMoney, let revenue = row.revenue { parts.append(formats.money(revenue, site.currency)) }
        return parts.formatted(.list(type: .and, width: .narrow))
    }
}

/// Rows that open the same reports for one of them.
struct BreakdownRows: View {
    let dimension: ReportDimension
    let rows: [BreakdownRow]
    let filters: [Filter]
    var sort: BreakdownSort = .visitors
    let showsMoney: Bool
    @Environment(ReportSettings.self) private var settings

    var body: some View {
        let largest = rows.map { sort == .visitors ? Double($0.visitors) : sort == .revenue ? $0.revenue ?? 0 : $0.conversionRate ?? 0 }.max() ?? 0
        VStack(spacing: 2) {
            ForEach(rows) { row in
                let view = BreakdownRowView(dimension: dimension, row: row, largest: largest, sort: sort, showsMoney: showsMoney)
                if row.isUnattributed {
                    view
                } else {
                    let filter = Filter(dimension, [row.value])
                    NavigationLink(value: Route.segment(filters + [filter])) { view }
                        .buttonStyle(.plain)
                        .hoverEffect()
                        .contextMenu { FilterActions(filter: filter) }
                }
            }
        }
        .padding(.horizontal, -8)
    }
}

/// What else can be done with a row.
struct FilterActions: View {
    let filter: Filter
    @Environment(ReportSettings.self) private var settings

    private func add(_ match: Filter.Match) {
        let filter = Filter(filter.dimension, match, filter.values)
        if !settings.filters.contains(filter), settings.filters.count < Scope.maximumFilters { settings.filters.append(filter) }
    }

    var body: some View {
        Button("Show only this everywhere", systemImage: "line.3.horizontal.decrease.circle") { add(.is) }
        Button("Leave this out everywhere", systemImage: "minus.circle") { add(.isNot) }
        if let value = filter.values.first, !value.isEmpty {
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = value }
        }
    }
}

/// A sale, a renewal or a refund.
struct PaymentRow: View {
    let payment: Payment
    var showsDate = false
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site

    private var title: String { payment.customer ?? String(localized: "Someone") }

    private var origin: String {
        var parts: [String] = []
        switch payment.kind {
        case .renewal: parts.append(String(localized: "Renewal"))
        case .refund: parts.append(String(localized: "Refund"))
        case .new: parts.append(payment.summary ?? String(localized: "New sale"))
        }
        if let source = payment.origin.source ?? payment.origin.channel { parts.append(String(localized: "from \(source)")) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: 12) {
            Avatar(name: title)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.medium)).lineLimit(1)
                Text(origin).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(formats.money(payment.revenue, payment.revenueCurrency ?? site.currency, .regular))
                    .font(.subheadline.weight(.semibold)).monospacedDigit()
                    .foregroundStyle(payment.kind == .refund ? Color.red : payment.kind == .new ? .money : .primary)
                Group {
                    if showsDate { Text(formats.dateAndTime(payment.date, in: site.timeZone)) } else { Text(formats.time(payment.date, in: site.timeZone)) }
                }
                .font(.footnote).foregroundStyle(.secondary)
            }
            .layoutPriority(1)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

/// A payment that opens its visitor, when one is known.
struct PaymentLink: View {
    let payment: Payment
    var showsDate = false

    var body: some View {
        if let id = payment.visitorID {
            NavigationLink(value: Route.visitor(id: id, name: payment.customer ?? "")) { PaymentRow(payment: payment, showsDate: showsDate) }
                .buttonStyle(.plain)
        } else {
            PaymentRow(payment: payment, showsDate: showsDate)
        }
    }
}
