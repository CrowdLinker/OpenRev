import OpenRevKit
import SwiftUI

// How people behave over time: new and returning visitors, when they come and buy, app installs, and what changed after a note.

struct NewAndReturningCard: View {
    let reading: Reading<TimingReport>
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app

    private var currency: String { reading.currency ?? site.currency }

    var body: some View {
        Card("New and returning visitors") {
            CardContent(reading: reading, height: 200) { report in
                if let new = report.new, let returning = report.returning {
                    let total = new.visitors + returning.visitors
                    if total == 0 {
                        EmptyNote("No visitors in this period.")
                    } else {
                        group("New", "Their first visit was in this period", new, of: total, color: .brand)
                        group("Returning", "They had been here before", returning, of: total, color: .money)
                        if app.seesRevenue(site), let left = leftOut(report) { Hint(left) }
                    }
                } else {
                    EmptyReport(
                        title: "Not known in cookieless mode", text: String(localized: "Without cookies, everyone gets a new id each day. So OpenRev can't tell who had been here before."))
                }
            }
        }
        .accessibilityIdentifier("new-and-returning")
    }

    private func leftOut(_ report: TimingReport) -> String? {
        var parts: [String] = []
        if report.renewals > 0 { parts.append(String(localized: "\(formats.money(report.renewals, currency)) from renewals")) }
        if report.unknownRevenue > 0 { parts.append(String(localized: "\(formats.money(report.unknownRevenue, currency)) from sales without a known visitor")) }
        var sentences = parts.isEmpty ? [] : [String(localized: "Not in here: \(parts.formatted(.list(type: .and))).")]
        if report.refunds > 0 { sentences.append(String(localized: "Refunds of \(formats.money(report.refunds, currency)) aren't taken off.")) }
        return sentences.isEmpty ? nil : sentences.joined(separator: " ")
    }

    private func group(_ title: LocalizedStringResource, _ explanation: LocalizedStringResource, _ group: TimingReport.Group, of total: Int, color: Color) -> some View {
        var money: [String] = []
        if app.seesRevenue(site) {
            if let revenue = group.revenue { money.append(formats.money(revenue, currency)) }
            if let rate = group.conversionRate { money.append(String(localized: "\(formats.percent(rate)) bought")) }
            if let each = group.revenuePerVisitor { money.append(String(localized: "\(formats.money(each, currency, .regular)) per visitor")) }
        }
        let share = Double(group.visitors) / Double(max(1, total))
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.subheadline.weight(.medium))
                Spacer(minLength: 8)
                Text(Phrase.visitors(group.visitors, formats)).font(.subheadline)
                Text(formats.percent(share, decimals: 0)).font(.subheadline.weight(.semibold))
            }
            .monospacedDigit()
            ShareBar(share: share, color: color)
            Text(explanation).font(.footnote).foregroundStyle(.secondary)
            if !money.isEmpty { FactsLine(facts: money).font(.footnote).foregroundStyle(.secondary) }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - When people come

/// Every hour of a week, as a picture.
struct HoursCard: View {
    private enum Kind: Hashable { case visitors, revenue }
    private struct Cell: Hashable {
        let day: Int
        let hour: Int
    }

    let reading: Reading<TimingReport>
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @State private var kind: Kind = .visitors
    @State private var picked: Cell?

    private var currency: String { reading.currency ?? site.currency }
    private var sells: Bool { app.seesRevenue(site) && reading.value?.purchases?.isEmpty == false }
    private var isMoney: Bool { kind == .revenue && sells }

    var body: some View {
        Card(sells ? "When people come and buy" : "When people come") {
            if sells {
                Picker("Show", selection: $kind) {
                    Text("Visitors").tag(Kind.visitors)
                    Text("Revenue").tag(Kind.revenue)
                }
                .pickerStyle(.segmented).labelsHidden()
            }
            CardContent(reading: reading, height: 260) { report in
                if let hours = isMoney ? report.purchases : report.visits, !hours.isEmpty {
                    Text(headline(hours)).font(.subheadline).foregroundStyle(hours.missing == nil ? .primary : .secondary)
                    WeekGrid(hours: hours, color: isMoney ? .money : .brand, picked: picked.map { ($0.day, $0.hour) }, hourName: hour, dayName: { day($0, short: true) }) {
                        picked = $0 == picked?.day && $1 == picked?.hour ? nil : Cell(day: $0, hour: $1)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text("Each hour of the week"))
                    .accessibilityValue(headline(hours))
                    Text(picked.map { detail(hours, $0) } ?? String(localized: "Tap an hour to read it."))
                        .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Hint(isMoney
                        ? String(localized: "Average per hour, in \(site.timeZone.identifier) time. Without renewals, which are charged automatically.")
                        : String(localized: "Average per hour, in \(site.timeZone.identifier) time."))
                } else {
                    EmptyNote(isMoney ? "No sales in this period." : "No visitors in this period.")
                }
            }
        }
        .onChange(of: kind) { picked = nil }
        .onChange(of: reading.loaded?.date) { picked = nil }
        .accessibilityIdentifier("hours")
    }

    /// Monday is 0.
    private func day(_ day: Int, short: Bool = false) -> String {
        var calendar = Calendar.current
        calendar.locale = .current
        let names = short ? calendar.veryShortStandaloneWeekdaySymbols : calendar.standaloneWeekdaySymbols
        return names[(day + 1) % 7]
    }

    private func hour(_ hour: Int) -> String {
        let hour = hour % 24
        return formats.bucket("2026-01-01T\(hour < 10 ? "0" : "")\(hour)", .hour)
    }

    private func headline(_ hours: TimingReport.Hours) -> String {
        switch hours.missing {
        case .days: return String(localized: "Too early to read a pattern: every weekday should be in here at least twice. Pick 2 weeks or more.")
        case .amount:
            return isMoney
                ? String(localized: "Too early to read a pattern: \(hours.count) sales so far. Wait for about 100, or pick a longer period.")
                : String(localized: "Too early to read a pattern: \(hours.count) visitors so far. Wait for about 500, or pick a longer period.")
        case nil:
            guard let busiest = hours.busiest else { return "" }
            let day = day(busiest.day), from = hour(busiest.hour), to = hour(busiest.hour + 1)
            return isMoney
                ? String(localized: "Most revenue comes on a \(day), and between \(from) and \(to).") : String(localized: "Most visitors come on a \(day), and between \(from) and \(to).")
        }
    }

    private func detail(_ hours: TimingReport.Hours, _ cell: Cell) -> String {
        let when = "\(day(cell.day)), \(hour(cell.hour)) – \(hour(cell.hour + 1))"
        let times = hours.times[cell.day, cell.hour], all = hours.amounts[cell.day, cell.hour], average = hours.average(cell.day, cell.hour)
        guard times > 0 else { return String(localized: "\(when): not in this period.") }
        let often = Int(times.rounded()) == 1 ? String(localized: "This hour was in here once.") : String(localized: "This hour was in here \(Int(times.rounded())) times.")
        if isMoney {
            let sales = Int((hours.sales?[cell.day, cell.hour] ?? 0).rounded())
            let from = sales == 1 ? String(localized: "1 sale") : String(localized: "\(formats.count(sales)) sales")
            return String(localized: "\(when): \(formats.money(average, currency)) on average, \(formats.money(all, currency)) in all from \(from).") + " " + often
        }
        let mean = average.formatted(.number.precision(.fractionLength(0...1)))
        return String(localized: "\(when): \(mean) visitors on average, \(formats.count(Int(all.rounded()))) in all.") + " " + often
    }
}

private struct WeekGrid: View {
    let hours: TimingReport.Hours
    let color: Color
    let picked: (day: Int, hour: Int)?
    let hourName: (Int) -> String
    let dayName: (Int) -> String
    let pick: (Int, Int) -> Void

    private let gap: CGFloat = 2
    private let label: CGFloat = 20
    private let height: CGFloat = 22

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { box in
                let width = (box.size.width - label - gap * 23) / 24
                let highest = max(hours.highest, .leastNonzeroMagnitude)
                Canvas { context, _ in
                    for day in 0..<7 {
                        let y = CGFloat(day) * (height + gap)
                        context.draw(Text(dayName(day)).font(.system(size: 11)).foregroundStyle(.secondary), at: CGPoint(x: 0, y: y + height / 2), anchor: .leading)
                        for hour in 0..<24 {
                            let cell = CGRect(x: label + CGFloat(hour) * (width + gap), y: y, width: max(1, width), height: height)
                            let amount = hours.average(day, hour)
                            let shape = Path(roundedRect: cell, cornerRadius: 3)
                            context.fill(shape, with: .color(amount > 0 ? color.opacity(0.15 + 0.85 * amount / highest) : Color.secondary.opacity(0.1)))
                            if let picked, picked.day == day, picked.hour == hour { context.stroke(shape, with: .color(.primary), lineWidth: 2) }
                        }
                    }
                }
                .contentShape(.rect)
                .onTapGesture { point in
                    let hour = Int((point.x - label) / (width + gap)), day = Int(point.y / (height + gap))
                    if point.x >= label, (0..<24).contains(hour), (0..<7).contains(day) { pick(day, hour) }
                }
            }
            .frame(height: height * 7 + gap * 6)
            HStack(spacing: 0) {
                Spacer().frame(width: label)
                ForEach([0, 6, 12, 18], id: \.self) { Text(hourName($0)).frame(maxWidth: .infinity, alignment: .leading) }
            }
            .font(.caption2).foregroundStyle(.secondary)
        }
        .environment(\.layoutDirection, .leftToRight)
    }
}

// MARK: - App installs

/// Only for websites that have an app, which most don't.
struct InstallsCard: View {
    let reading: Reading<InstallReport>
    @Binding var group: InstallGroup
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @State private var showsAll = false

    private var currency: String { reading.currency ?? site.currency }

    var body: some View {
        Card("App installs") {
            Picker("By", selection: $group) { ForEach(InstallGroup.allCases) { Text($0.title).tag($0) } }.pickerStyle(.segmented).labelsHidden()
            CardContent(reading: reading, height: 260) { report in
                Hint(String(localized: "\(formats.count(report.installs)) installs, \(formats.count(report.unknown)) of them from an unknown source. Counted when the app is first opened. Filters don't change it."))
                Lined(items: Array(report.rows.prefix(showsAll ? 100 : 7))) { row($0) }
                if report.rows.count > 7 { Button(showsAll ? "Show fewer" : "Show all \(report.rows.count)") { withAnimation { showsAll.toggle() } }.font(.footnote) }
                if !report.appleTotals.isEmpty { apple(report.appleTotals) }
            }
        }
        .accessibilityIdentifier("installs")
    }

    private func name(_ row: InstallReport.Row) -> String {
        func part(_ name: String?, _ id: String?, _ kind: (String) -> String) -> String? { name ?? id.map(kind) }
        let campaign = part(row.campaign, row.campaignID) { String(localized: "Campaign \($0)") }
        let adGroup = group == .campaign ? nil : part(row.adGroup, row.adGroupID) { String(localized: "Ad group \($0)") }
        let ad = group == .ad ? part(row.ad, row.adID) { String(localized: "Ad \($0)") } : nil
        return [campaign, adGroup, ad].compactMap { $0 }.joined(separator: " › ")
    }

    private func basis(_ row: InstallReport.Row) -> String {
        switch row.basis {
        case .play: String(localized: "From Google Play")
        case .meta: String(localized: "From Google Play, opened with Meta's key")
        case .metaSealed: String(localized: "From Google Play. The ad's name needs Meta's key")
        case .appleAds: String(localized: "From Apple")
        case .website: String(localized: "Came from your website")
        case .none: String(localized: "No store or ad network said where these came from")
        }
    }

    private func row(_ row: InstallReport.Row) -> some View {
        var facts: [String] = []
        if row.views > 0 { facts.append(String(localized: "\(formats.count(row.views)) after a view")) }
        if row.reinstalls > 0 { facts.append(row.reinstalls == 1 ? String(localized: "1 reinstall") : String(localized: "\(formats.count(row.reinstalls)) reinstalls")) }
        let name = name(row)
        return VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text(row.source ?? String(localized: "Unknown")).font(.subheadline.weight(.medium))
                Spacer(minLength: 8)
                Text(formats.count(row.installs)).font(.subheadline.weight(.semibold)).monospacedDigit()
            }
            if !name.isEmpty { Text(name).font(.footnote) }
            Text(([basis(row)] + facts).joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary)
            if app.seesRevenue(site), let revenue = row.revenue, revenue != 0 {
                let paid = row.customers.map { " " + String(localized: "(\(formats.count($0)) paid)") } ?? ""
                Text("\(formats.money(revenue, currency)) since\(paid)").font(.footnote.weight(.medium)).foregroundStyle(Color.money).monospacedDigit()
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func apple(_ totals: [InstallReport.AppleTotal]) -> some View {
        Divider()
        Text("Totals from Apple").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
        ForEach(totals) { total in
            HStack(alignment: .firstTextBaseline) {
                Text([total.network, total.code.map { String(localized: "code \($0)") }].compactMap { $0 }.joined(separator: " · "))
                Spacer(minLength: 8)
                Text(formats.count(total.installs)).monospacedDigit()
            }
            .font(.footnote)
            .accessibilityElement(children: .combine)
        }
        Hint(String(localized: "iPhones report these days later and without saying who installed the app. Some of these installs are in the list above too, so don't add them up."))
    }
}

extension InstallGroup {
    fileprivate var title: LocalizedStringResource {
        switch self {
        case .campaign: "Campaigns"
        case .adGroup: "Ad groups"
        case .ad: "Ads"
        }
    }
}

// MARK: - Before and after a note

struct NoteEffectScreen: View {
    let note: OpenRevKit.Note
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @State private var reading = Reading<NoteEffect>()

    private var currency: String { reading.currency ?? site.currency }
    private func day(_ label: String) -> String { formats.bucket(label, .day, long: false) }
    private func weeks(_ count: Int) -> String { count == 1 ? String(localized: "1 week") : String(localized: "\(count) weeks") }

    var body: some View {
        ReportPage(reading: reading, title: "Before and after") {
            Card {
                VStack(alignment: .leading, spacing: 4) {
                    Text(note.text).font(.headline)
                    Text(formats.shortDay(note.date, in: site.timeZone)).font(.footnote).foregroundStyle(.secondary)
                }
                if let url = note.url { Link(destination: url) { Label("Open its link", systemImage: "arrow.up.right") }.font(.footnote.weight(.medium)) }
            }
            if reading.isUnknown {
                Card { EmptyReport(title: "Your OpenRev is too old for this", text: String(localized: "After an update, this compares the weeks before the note with the weeks after it.")) }
            } else {
                Card { CardContent(reading: reading, height: 320) { effect($0) } }
                if let caveat = reading.value?.caveat { Hint(caveat).padding(.horizontal, 4) }
            }
        }
        .reading(reading, .noteEffect(note.id, websiteID: site.websiteID))
        .accessibilityIdentifier("note-effect")
    }

    @ViewBuilder private func effect(_ effect: NoteEffect) -> some View {
        switch effect.state {
        case .tooEarly:
            EmptyReport(
                title: "It's too early", symbol: "hourglass",
                text: effect.lookAgain.map { String(localized: "There has to be a whole week after the note. Look again on \(day($0)).") } ?? String(localized: "There has to be a whole week after the note."))
        case .noBefore:
            EmptyReport(title: "Nothing to compare with", symbol: "calendar", text: String(localized: "There's no whole week with visits before this note."))
        case .ready:
            if let before = effect.before, let after = effect.after {
                Hint(
                    String(localized: "\(weeks(effect.weeks)) before (\(day(before.from)) – \(day(before.to))) → \(weeks(effect.weeks)) after (\(day(after.from)) – \(day(after.to))).")
                        + (effect.weeks == 1 ? " " + String(localized: "One week says little, so look again later.") : ""))
            }
            if let change = effect.visitors { line(effect.isEstimated ? "Visitors (estimated)" : "Visitors", change, of: String(localized: "visits")) }
            if app.seesRevenue(site) {
                if let change = effect.newSales { line("New sales", change, of: String(localized: "sales")) }
                if let change = effect.customers, change.first == nil { line("Visitors who bought", change, of: String(localized: "sales")) }
            }
            if let change = effect.goal { line("Visitors who completed “\(change.name ?? "")”", change, of: String(localized: "this goal")) }
            if app.seesRevenue(site) {
                if effect.isConverting {
                    plain("Revenue", nil, String(localized: "Older payments are still being converted to your website's new currency. Look again later."))
                }
                if let revenue = effect.newRevenue { plain("Revenue from new sales", revenue, String(localized: "No verdict: a few large orders decide it.")) }
                if let refunds = effect.refunds, refunds.before > 0 || refunds.after > 0 { plain("Refunds", refunds, nil) }
            }
            if !effect.others.isEmpty { others(effect) }
        }
    }

    private func signed(_ value: Double) -> String { "\(value > 0.005 ? "+" : "")\(formats.percent((value * 100).rounded() / 100, decimals: 0))" }

    private func text(_ value: Double, people: Int?) -> String {
        people.map { "\(formats.percent(value)) (\(formats.count($0, compact: false)))" } ?? formats.count(Int(value.rounded()), compact: false)
    }

    private func line(_ title: LocalizedStringResource, _ change: NoteEffect.Change, of what: String) -> some View {
        var help: [String] = []
        if let first = change.first {
            help = [String(localized: "OpenRev only knows of \(what) from \(day(first)) on, so there's nothing before to compare with.")]
        } else {
            if let value = change.change, let low = change.low, let high = change.high { help.append(String(localized: "\(signed(value)), likely between \(signed(low)) and \(signed(high)).")) }
            if let usual = change.usual, change.verdict != .tooLittle { help.append(String(localized: "From one week to the next, it changes by about \(formats.percent(abs(usual), decimals: 0)) anyway.")) }
            if change.already { help.append(String(localized: "It was already going this way before the note.")) }
        }
        return VStack(alignment: .leading, spacing: 4) {
            Divider()
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.subheadline.weight(.medium))
                Spacer(minLength: 8)
                if change.first == nil { Badge(text: change.verdict.title, color: change.verdict.color) }
            }
            if change.first == nil { amounts(text(change.before, people: change.peopleBefore), text(change.after, people: change.peopleAfter)) }
            if !help.isEmpty { Hint(help.joined(separator: " ")) }
        }
        .accessibilityElement(children: .combine)
    }

    private func plain(_ title: LocalizedStringResource, _ values: NoteEffect.Amounts?, _ help: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Divider()
            Text(title).font(.subheadline.weight(.medium))
            if let values { amounts(formats.money(values.before, currency), formats.money(values.after, currency)) }
            if let help { Hint(help) }
        }
        .accessibilityElement(children: .combine)
    }

    private func amounts(_ before: String, _ after: String) -> some View {
        HStack(spacing: 6) {
            Text(before).foregroundStyle(.secondary)
            Image(systemName: "arrow.forward").imageScale(.small).foregroundStyle(.secondary).accessibilityLabel(Text("then"))
            Text(after).fontWeight(.semibold)
        }
        .font(.subheadline).monospacedDigit()
    }

    private func others(_ effect: NoteEffect) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Also in these weeks:").fontWeight(.medium)
            ForEach(effect.others) { Text("\(day($0.date)): \($0.text)") }
            if effect.othersLeftOut > 0 { Text("And \(effect.othersLeftOut) more.") }
        }
        .font(.footnote)
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.12), in: .rect(cornerRadius: 12, style: .continuous))
    }
}

extension NoteEffect.Change.Verdict {
    fileprivate var title: LocalizedStringResource {
        switch self {
        case .more: "more"
        case .less: "less"
        case .none: "could be chance"
        case .tooLittle: "too few to tell"
        }
    }

    fileprivate var color: Color {
        switch self {
        case .more: .money
        case .less: .red
        case .none, .tooLittle: .secondary
        }
    }
}
