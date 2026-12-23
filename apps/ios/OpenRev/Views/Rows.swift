import OpenRevKit
import SwiftUI

/// Icons of websites, kept in memory only: a list of who links to someone must not stay on the device after them.
final class Icons {
    static let shared = Icons()
    private let transport = NetworkTransport(timeout: 20)
    private let images = NSCache<NSURL, UIImage>()
    private var loading: [URL: Task<UIImage?, Never>] = [:]

    func known(_ url: URL) -> UIImage? { images.object(forKey: url as NSURL) }

    func load(_ url: URL) async -> UIImage? {
        if let image = known(url) { return image }
        if let task = loading[url] { return await task.value }
        let task = Task { [transport] () -> UIImage? in
            guard let (data, response) = try? await transport.send(URLRequest(url: url)), response.statusCode == 200 else { return nil }
            return UIImage(data: data)
        }
        loading[url] = task
        let image = await task.value
        loading[url] = nil
        if let image { images.setObject(image, forKey: url as NSURL) }
        return image
    }
}

/// A site's icon, through the person's own OpenRev, or its first letter.
struct SiteIcon: View {
    let domain: String?
    let name: String
    var size: CGFloat = 22
    @Environment(\.site) private var site
    @State private var image: UIImage?

    var body: some View {
        // The demo's websites don't exist, and the demo never touches the network.
        let url = site.account.kind == .demo ? nil : domain.flatMap { site.account.address.favicon(for: $0) }
        Group {
            if let image = image ?? url.flatMap(Icons.shared.known) { Image(uiImage: image).resizable().scaledToFit() } else { SiteLetter(name: name) }
        }
        .task(id: url) {
            image = nil
            if let url { image = await Icons.shared.load(url) }
        }
        .frame(width: size, height: size)
        .clipShape(.rect(cornerRadius: size * 0.24, style: .continuous))
        .accessibilityHidden(true)
    }
}

struct Avatar: View {
    let name: String
    var size: CGFloat = 36

    var body: some View {
        Text(name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased())
            .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Color.named(name).gradient, in: .circle)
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
    /// A second line with everything else that's known.
    var showsDetails = false
    @Environment(\.formats) private var formats
    @Environment(\.site) private var site
    @Environment(\.currency) private var currency
    @Environment(\.dynamicTypeSize) private var typeSize

    private var details: [String] {
        guard showsDetails else { return [] }
        var parts: [String] = []
        if dimension == .goal, let completions = row.completions { parts.append(completions == 1 ? String(localized: "Once") : String(localized: "\(formats.count(completions)) times")) }
        if dimension != .goal, dimension != .outbound, !row.isUnattributed {
            if let rate = row.bounceRate { parts.append(String(localized: "\(formats.percent(rate, decimals: 0)) bounce")) }
            if let duration = row.sessionDuration, duration > 0 { parts.append(formats.duration(duration)) }
        }
        if showsMoney {
            if let customers = row.customers, customers > 0 { parts.append(Phrase.customers(customers, formats)) }
            if let value = row.revenuePerVisitor, value > 0, !row.isUnattributed {
                parts.append(String(localized: "\(formats.money(value, currency ?? site.currency)) per visitor"))
            }
        }
        return parts
    }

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
                Text(formats.money(revenue, currency ?? site.currency)).foregroundStyle(Color.money).fontWeight(.medium)
            }
            Text(formats.count(row.visitors)).fontWeight(.medium).frame(minWidth: 44, alignment: .trailing)
        }
        .monospacedDigit()
        .lineLimit(1)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 4) { name; figures }.frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: 12) {
                    name
                    Spacer(minLength: 8)
                    figures.layoutPriority(1)
                }
            }
            if !details.isEmpty {
                Text(details.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
                    .lineLimit(typeSize.isAccessibilitySize ? 4 : 1).minimumScaleFactor(0.8)
                    .padding(.leading, RowIcon.exists(for: dimension) && !typeSize.isAccessibilitySize ? 34 : 0)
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
        if sort == .conversionRate, let rate = row.conversionRate { parts.insert(String(localized: "\(formats.percent(rate)) conversion"), at: 0) }
        if showsMoney, let revenue = row.revenue { parts.append(formats.money(revenue, currency ?? site.currency)) }
        return (parts + details).formatted(.list(type: .and, width: .narrow))
    }
}

/// Rows that open the same reports for one of them.
struct BreakdownRows: View {
    let dimension: ReportDimension
    let rows: [BreakdownRow]
    let filters: [Filter]
    var sort: BreakdownSort = .visitors
    let showsMoney: Bool
    var showsDetails = false
    @Environment(ReportSettings.self) private var settings

    var body: some View {
        let largest = rows.map { sort == .visitors ? Double($0.visitors) : sort == .revenue ? $0.revenue ?? 0 : $0.conversionRate ?? 0 }.max() ?? 0
        VStack(spacing: 2) {
            ForEach(rows) { row in
                let view = BreakdownRowView(dimension: dimension, row: row, largest: largest, sort: sort, showsMoney: showsMoney, showsDetails: showsDetails)
                let filter = Filter(dimension, [row.value])
                // The server takes ten filters: a row that would be the eleventh leads nowhere.
                if row.isUnattributed || settings.filters(with: filters + [filter]).count > Scope.maximumFilters {
                    view
                } else {
                    NavigationLink(value: Route.segment(filters + [filter])) { view }
                        .buttonStyle(.plain)
                        .hoverEffect()
                        .contextMenu { FilterActions(filter: filter, route: filters) }
                }
            }
        }
        .padding(.horizontal, -8)
    }
}

/// What else can be done with a row.
struct FilterActions: View {
    let filter: Filter
    /// What led to this screen counts too.
    let route: [Filter]
    @Environment(ReportSettings.self) private var settings

    private func add(_ match: Filter.Match) {
        let filter = Filter(filter.dimension, match, filter.values)
        if !settings.filters.contains(filter), settings.filters(with: route + [filter]).count <= Scope.maximumFilters { settings.filters.append(filter) }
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
    @Environment(\.currency) private var currency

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
                Text(formats.money(payment.revenue, payment.revenueCurrency ?? currency ?? site.currency, .regular))
                    .font(.subheadline.weight(.semibold)).monospacedDigit()
                    .foregroundStyle(payment.kind == .refund ? Color.red : payment.kind == .new ? .money : .primary)
                Group {
                    if showsDate { Text(formats.shortDay(payment.date, in: site.timeZone)) } else { Text(formats.time(payment.date, in: site.timeZone)) }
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
