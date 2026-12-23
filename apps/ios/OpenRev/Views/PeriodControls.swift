import OpenRevKit
import SwiftUI

/// The period and filters: at the bottom of a phone, where a thumb is, and in the toolbar where there's room.
struct PeriodControls: ViewModifier {
    var isShown = true
    /// Where there's a chart, its steps can be chosen.
    var hasChart = false
    /// Some reports can't be filtered.
    var hasFilters = true
    /// What led to the screen: the server counts these filters too.
    var route: [Filter] = []
    @Environment(\.horizontalSizeClass) private var width
    @Environment(ReportSettings.self) private var settings
    @Environment(\.site) private var site
    @State private var sheet: Sheet?

    enum Sheet: String, Identifiable {
        case period, filters
        var id: String { rawValue }
    }

    func body(content: Content) -> some View {
        if isShown {
            content
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if width == .compact {
                        HStack(spacing: 10) {
                            PeriodMenu(hasChart: hasChart) { sheet = .period }
                            if hasFilters { FilterButton { sheet = .filters } }
                        }
                        .padding(.horizontal, 16).padding(.vertical, 8)
                    }
                }
                .toolbar {
                    if width != .compact {
                        ToolbarItemGroup(placement: .primaryAction) {
                            if hasFilters { FilterButton { sheet = .filters } }
                            PeriodMenu(hasChart: hasChart) { sheet = .period }
                        }
                    }
                }
                .sheet(item: $sheet) { sheet in
                    Group {
                        switch sheet {
                        case .period: PeriodSheet(period: settings.period, today: CalendarDay(.now, in: site.timeZone))
                        case .filters: FiltersSheet(route: route)
                        }
                    }
                    .environment(settings)
                    // Half a phone is enough to begin with; an iPad has room for all of it.
                    .presentationDetents(width == .compact ? [.medium, .large] : [.large])
                }
        } else {
            content
        }
    }
}

private struct ControlShape: ViewModifier {
    @Environment(\.horizontalSizeClass) private var width
    func body(content: Content) -> some View {
        if width == .compact {
            content.padding(.horizontal, 16).frame(minHeight: 46)
                .background(.regularMaterial, in: .capsule)
                .overlay(Capsule().strokeBorder(.separator.opacity(0.6), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
        } else {
            content
        }
    }
}

private struct PeriodMenu: View {
    let hasChart: Bool
    let custom: () -> Void
    @Environment(ReportSettings.self) private var settings
    @Environment(\.site) private var site

    private var isCustom: Bool { if case .custom = settings.period { true } else { false } }

    var body: some View {
        let (granularities, shown) = settings.steps(in: site.timeZone)
        Menu {
            Picker("Period", selection: Binding { settings.period } set: { settings.choose($0) }) {
                ForEach(Period.presets, id: \.self) { Text($0.title).tag($0) }
                if isCustom { Text(settings.period.title).tag(settings.period) }
            }
            Button("Choose days…", systemImage: "calendar", action: custom)
            if hasChart, granularities.count > 1 {
                Picker("Detail", selection: Binding { shown } set: { settings.granularity = $0 }) {
                    ForEach(granularities) { Text($0.title).tag($0) }
                }
                .pickerStyle(.menu)
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "calendar")
                Text(settings.period.title).lineLimit(1).minimumScaleFactor(0.7)
                Image(systemName: "chevron.up.chevron.down").imageScale(.small).foregroundStyle(.secondary)
            }
            .font(.subheadline.weight(.medium))
            .modifier(ControlShape())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Period: \(settings.period.title)"))
        .accessibilityIdentifier("period")
    }
}

private struct FilterButton: View {
    let action: () -> Void
    @Environment(ReportSettings.self) private var settings

    var body: some View {
        let count = settings.filters.count
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: count > 0 ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                if count > 0 { Text(count, format: .number) }
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(count > 0 ? AnyShapeStyle(.tint) : AnyShapeStyle(.primary))
            .modifier(ControlShape())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? Text("Filters: \(count)") : Text("Filters"))
        .accessibilityIdentifier("filter")
    }
}

/// Any days, chosen on a calendar.
struct PeriodSheet: View {
    @Environment(ReportSettings.self) private var settings
    @Environment(\.site) private var site
    @Environment(\.dismiss) private var dismiss
    @State private var from: Date
    @State private var to: Date

    /// The website's day, as a date on this device: the pickers work with its calendar, and only their days are used.
    private let today: Date

    init(period: Period, today day: CalendarDay) {
        let today = day.date(in: .current)
        self.today = today
        if case .custom(let first, let last) = period {
            _from = State(initialValue: first.date(in: .current))
            _to = State(initialValue: last.date(in: .current))
        } else {
            _from = State(initialValue: Calendar.current.date(byAdding: .day, value: -6, to: today) ?? today)
            _to = State(initialValue: today)
        }
    }

    private var chosen: (CalendarDay, CalendarDay) { (CalendarDay(min(from, to), in: .current), CalendarDay(max(from, to), in: .current)) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    DatePicker("From", selection: $from, in: ...today, displayedComponents: .date)
                    DatePicker("To", selection: $to, in: ...today, displayedComponents: .date)
                } footer: {
                    Text("Days are those of the website: \(site.timeZone.localizedName(for: .generic, locale: .current) ?? site.timeZone.identifier).")
                }
            }
            .navigationTitle("Choose days")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Show") {
                        settings.choose(.custom(chosen.0, chosen.1))
                        dismiss()
                    }
                }
            }
        }
    }
}

/// Filters for all reports.
struct FiltersSheet: View {
    let route: [Filter]
    @Environment(ReportSettings.self) private var settings
    @Environment(\.formats) private var formats
    @Environment(\.dismiss) private var dismiss

    private static let offered: [ReportDimension] = [.channel, .source, .campaign, .page, .entryPage, .country, .city, .device, .browser, .os, .goal]

    var body: some View {
        NavigationStack {
            List {
                if !settings.filters.isEmpty {
                    Section("On") {
                        ForEach(settings.filters) { filter in
                            HStack(spacing: 10) {
                                Image(systemName: filter.dimension.symbol).foregroundStyle(.tint).frame(width: 24)
                                VStack(alignment: .leading) {
                                    Text("\(String(localized: filter.dimension.singular)) \(String(localized: filter.match.title))").font(.footnote).foregroundStyle(.secondary)
                                    Text(filter.values.map { filter.dimension.display($0, formats) }.joined(separator: ", ")).lineLimit(2)
                                }
                                Spacer()
                                Button("Remove", systemImage: "xmark.circle.fill") { settings.filters.removeAll { $0 == filter } }
                                    .labelStyle(.iconOnly).foregroundStyle(.secondary).buttonStyle(.borderless)
                            }
                        }
                    }
                }
                if settings.filters(with: route).count < Scope.maximumFilters {
                    Section("Show only…") {
                        ForEach(Self.offered) { dimension in
                            NavigationLink {
                                FilterValues(dimension: dimension) { dismiss() }
                            } label: {
                                Label { Text(dimension.singular) } icon: { Image(systemName: dimension.symbol) }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Filters")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if !settings.filters.isEmpty { ToolbarItem(placement: .cancellationAction) { Button("Clear") { settings.filters = [] } } }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .presentationDragIndicator(.visible)
    }
}

/// The values a filter can have: those of the period.
private struct FilterValues: View {
    let dimension: ReportDimension
    let done: () -> Void
    @Environment(ReportSettings.self) private var settings
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @State private var reading = Reading<Rows<BreakdownRow>>()
    @State private var chosen: Set<String> = []
    @State private var match: Filter.Match = .is
    @State private var text = ""
    @State private var search = ""

    /// Looks for a piece of the value instead of choosing whole ones.
    private var isPartial: Bool { match == .contains || match == .doesNotContain }
    private var part: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// Countries and devices come as codes, which nobody types.
    private var matches: [Filter.Match] { [.country, .device].contains(dimension) ? [.is, .isNot] : Filter.Match.allCases }

    private func isListed(_ row: BreakdownRow) -> Bool {
        if row.isUnattributed { return false }
        if isPartial { return !part.isEmpty && row.value.localizedCaseInsensitiveContains(part) }
        return search.isEmpty || dimension.display(row.value, formats).localizedStandardContains(search)
    }

    var body: some View {
        let rows = (reading.value?.items ?? []).filter(isListed)
        List {
            Section {
                Picker(selection: $match) {
                    ForEach(matches, id: \.self) { Text($0.title).tag($0) }
                } label: {
                    Text(dimension.singular)
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("match")
                if isPartial {
                    TextField("Part of it, like \(dimension == .page || dimension == .entryPage ? "/blog" : "news")", text: $text)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.done)
                        .accessibilityIdentifier("part")
                }
            }
            Section {
                ForEach(rows) { row in
                    let isFull = chosen.count >= Scope.maximumValues && !chosen.contains(row.value)
                    if isPartial {
                        HStack {
                            Text(dimension.display(row.value, formats)).lineLimit(1)
                            Spacer()
                            Text(formats.count(row.visitors)).foregroundStyle(.secondary).monospacedDigit()
                        }
                        .accessibilityElement(children: .combine)
                    } else {
                        Button {
                            if chosen.remove(row.value) == nil { chosen.insert(row.value) }
                        } label: {
                            HStack {
                                if RowIcon.exists(for: dimension) { RowIcon(dimension: dimension, row: row).frame(width: 24, height: 24) }
                                Text(dimension.display(row.value, formats)).lineLimit(1)
                                Spacer()
                                Text(formats.count(row.visitors)).foregroundStyle(.secondary).monospacedDigit()
                                Image(systemName: chosen.contains(row.value) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(chosen.contains(row.value) ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .disabled(isFull)
                        .opacity(isFull ? 0.4 : 1)
                        .accessibilityAddTraits(chosen.contains(row.value) ? .isSelected : [])
                        .accessibilityIdentifier("value")
                    }
                }
            } header: {
                if isPartial, !rows.isEmpty { match == .contains ? Text("Shows only") : Text("Leaves out") }
            } footer: {
                if !isPartial, chosen.count >= Scope.maximumValues { Text("A filter can have \(Scope.maximumValues) values.") }
            }
        }
        .overlay {
            if rows.isEmpty, !isPartial {
                if let problem = reading.problem { ProblemView(problem: problem) } else if reading.isFirstLoad { ProgressView() } else { ContentUnavailableView.search }
            }
        }
        .modifier(SearchField(text: $search, isShown: !isPartial))
        .navigationTitle(Text(dimension.title))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Use") {
                    settings.filters.append(Filter(dimension, match, isPartial ? [part] : chosen.sorted()))
                    done()
                }
                .disabled(isPartial ? part.isEmpty : chosen.isEmpty)
            }
        }
        .reading(reading, .breakdown(dimension, site.scope(settings.period, settings.filters), limit: 300))
    }
}

private struct SearchField: ViewModifier {
    @Binding var text: String
    let isShown: Bool
    func body(content: Content) -> some View {
        if isShown { content.searchable(text: $text) } else { content }
    }
}
