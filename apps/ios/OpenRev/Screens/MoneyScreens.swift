import OpenRevKit
import SwiftUI

// What belongs to revenue but is more than a number: costs and profit, who stays, what failed, and what has no source.

extension Formats {
    /// `4.56×`, with fewer decimals for larger ones.
    func times(_ value: Double?) -> String {
        guard let value else { return "–" }
        let decimals = abs(value) >= 100 ? 0 : abs(value) >= 10 ? 1 : 2
        return value.formatted(.number.precision(.fractionLength(decimals))) + "×"
    }
}

/// When the new customers had paid their costs back.
private func payback(days: Int?, share: Double?, customers: Int, _ formats: Formats) -> String {
    if let days { return days == 0 ? String(localized: "First day") : days == 1 ? String(localized: "1 day") : String(localized: "\(formats.count(days)) days") }
    if customers == 0 { return String(localized: "No customers yet") }
    return share.map { String(localized: "Not yet, \(formats.percent(min($0, 0.999), decimals: 0)) back") } ?? "–"
}

private func subscribers(_ count: Int, _ formats: Formats) -> String { count == 1 ? String(localized: "1 subscriber") : String(localized: "\(formats.count(count)) subscribers") }

// MARK: - Profit

private func profitFacts(_ numbers: ProfitReport.Numbers, _ formats: Formats, _ currency: String) -> [Fact] {
    [
        Fact("Costs", formats.money(numbers.cost, currency)),
        Fact("Return", formats.times(numbers.multiple)),
        Fact("Cost per new customer", numbers.costPerCustomer.map { formats.money($0, currency) } ?? "–"),
        Fact("Paid back", payback(days: numbers.paybackDays, share: numbers.paidBack, customers: numbers.newCustomers, formats)),
    ]
}

/// Under the cards about revenue.
struct ProfitCard: View {
    let reading: Reading<ProfitReport>
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats

    var body: some View {
        Card("Profit") {
            CardContent(reading: reading, height: 180) { report in
                if !report.includesCosts {
                    ProfitFilterNote(report: report)
                } else if !report.hasCosts {
                    EmptyReport(title: "No costs in this period", text: String(localized: "With an ad account connected, or costs added in the dashboard, you see what each channel earns after its costs."))
                } else {
                    let currency = reading.currency ?? site.currency
                    ProfitHeadline(numbers: report.totals, currency: currency)
                    Facts(profitFacts(report.totals, formats, currency), width: 130)
                }
            }
        } accessory: {
            if reading.value?.hasCosts == true { NavigationLink("See all", value: Route.profit).font(.subheadline).accessibilityIdentifier("all-profit") }
        }
        .accessibilityIdentifier("profit-card")
    }
}

private struct ProfitHeadline: View {
    let numbers: ProfitReport.Numbers
    let currency: String
    @Environment(\.formats) private var formats

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(formats.money(numbers.profit, currency)).font(.system(.largeTitle, design: .rounded, weight: .bold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.5)
                .foregroundStyle(numbers.profit < 0 ? Color.red : .primary)
            Text("Revenue of \(formats.money(numbers.revenue, currency)), less costs").font(.subheadline).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ProfitFilterNote: View {
    let report: ProfitReport

    var body: some View {
        let names = report.unmatchedFilters.map { $0.replacingOccurrences(of: "_", with: " ") }.formatted(.list(type: .or))
        Hint(String(localized: "Costs aren't known by \(names), so they're left out while that filter is on."))
    }
}

struct ProfitScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<ProfitReport>()
    @State private var group: MoneyGroup = .channel
    /// What it can be split by is known after the first answer.
    private var groups: [MoneyGroup] { reading.value?.groups ?? MoneyGroup.sources }
    private var currency: String { reading.currency ?? site.currency }

    var body: some View {
        ReportPage(reading: reading, title: "Profit", explanation: String(localized: "Costs next to the revenue they brought in.")) {
            if let report = reading.value {
                Card {
                    if report.includesCosts {
                        ProfitHeadline(numbers: report.totals, currency: currency)
                        Facts(
                            profitFacts(report.totals, formats, currency) + [
                                Fact("Without renewals", formats.times(report.totals.newMultiple)), Fact("New customers", formats.count(report.totals.newCustomers)),
                            ], width: 140)
                        if report.costsLeftOut > 0 { Hint(String(localized: "\(formats.money(report.costsLeftOut, currency)) in costs don't name what you filter by, so they're left out.")) }
                    } else {
                        ProfitFilterNote(report: report)
                    }
                }
                .outdated(reading.isOutdated)
            }
            Card {
                GroupPicker(groups: groups, chosen: $group)
                CardContent(reading: reading, height: 420) { report in
                    if report.rows.isEmpty {
                        EmptyNote("Nothing in this period.")
                    } else {
                        Lined(items: report.rows) { row($0) }
                        if report.count > report.rows.count { Hint(String(localized: "The first \(report.rows.count) of \(formats.count(report.count)).")) }
                    }
                }
            }
            Hint(credit).padding(.horizontal, 4)
        }
        .reading(reading, .profit(site.scope(settings.period, settings.filters), by: group, limit: 100))
        .accessibilityIdentifier("profit")
    }

    private var credit: String {
        let how =
            switch reading.value?.attribution {
            case "last_touch": String(localized: "the customer's last visit before paying")
            case "first_touch": String(localized: "the customer's first visit")
            default: String(localized: "the customer's last visit before paying that wasn't direct")
            }
        return String(localized: "Revenue is less refunds, and counts for \(how). Costs per new customer count first payments only.")
    }

    private func name(_ row: ProfitReport.Row) -> String {
        let parts = [group == .adGroup || group == .ad ? row.campaign : nil, group == .ad ? row.adGroup : nil, row.value].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.joined(separator: " › ")
    }

    private func note(_ note: ProfitReport.Row.Note) -> String {
        switch note {
        case .costsWithoutVisits: String(localized: "No visits like this. Check that the links are tagged like the cost.")
        case .adGroupsNotTagged: String(localized: "The ads' links don't say which one it was. In the dashboard, Settings → Data has what to add.")
        case .costsWithoutRevenue: String(localized: "Visits, but no payments in this period")
        case .revenueWithoutCosts: String(localized: "No costs with this name")
        case .notComparable: String(localized: "These costs don't name one, so they can't be compared.")
        }
    }

    private func row(_ row: ProfitReport.Row) -> some View {
        let numbers = row.numbers
        var details = [String(localized: "\(formats.money(numbers.revenue, currency)) revenue")]
        if numbers.cost > 0 { details.append(String(localized: "\(formats.money(numbers.cost, currency)) costs")) }
        if let each = numbers.costPerCustomer { details.append(String(localized: "\(formats.money(each, currency)) per new customer")) }
        if numbers.cost > 0, numbers.newCustomers > 0 { details.append(String(localized: "paid back: \(payback(days: numbers.paybackDays, share: numbers.paidBack, customers: numbers.newCustomers, formats))")) }
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                GroupName(group: group, value: group.dimension == nil ? name(row) : row.value, channel: row.channel, meta: row.meta, isUnattributed: row.isUnattributed)
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 1) {
                    Text(formats.money(numbers.profit, currency)).font(.subheadline.weight(.semibold)).foregroundStyle(numbers.profit < 0 ? Color.red : .money)
                    if numbers.multiple != nil { Text(formats.times(numbers.multiple)).font(.footnote).foregroundStyle(.secondary) }
                }
                .monospacedDigit().layoutPriority(1)
            }
            Text(details.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
            if let installs = row.installs { Text(self.installs(installs)).font(.footnote).foregroundStyle(.secondary).monospacedDigit() }
            if let note = row.note { Text(self.note(note)).font(.footnote).foregroundStyle(.orange) }
        }
        .accessibilityElement(children: .combine)
    }

    private func installs(_ installs: ProfitReport.Installs) -> String {
        guard let count = installs.count else { return String(localized: "App installs aren't known by ad here") }
        return [
            count == 1 ? String(localized: "1 app install") : String(localized: "\(formats.count(count)) app installs"),
            installs.costPerInstall.map { String(localized: "\(formats.money($0, currency)) each") },
            installs.revenue > 0 ? String(localized: "\(formats.money(installs.revenue, currency)) paid since") : nil,
        ].compactMap { $0 }.joined(separator: " · ")
    }
}

// MARK: - Do customers stay?

/// A share per month since the first payment, fading as people leave.
private struct MonthsGrid: View {
    let months: [RetentionReport.Month]
    @Environment(\.formats) private var formats
    @ScaledMetric(relativeTo: .footnote) private var width = 68.0

    private func details(_ month: RetentionReport.Month) -> String {
        if month.asked == 0 { return month.notAskedYet > 0 ? String(localized: "Not asked yet") : String(localized: "Too early") }
        return String(localized: "\(formats.count(month.stillPaying)) of \(formats.count(month.asked))")
    }

    var body: some View {
        AdaptiveGrid(minimum: width, spacing: 6, lineSpacing: 6) {
            ForEach(months) { month in
                VStack(spacing: 2) {
                    Text("Month \(month.month)").font(.caption2).foregroundStyle(.secondary)
                    Text(month.share.map { formats.percent($0, decimals: 0) } ?? "–").font(.subheadline.weight(.semibold)).monospacedDigit()
                    Text(details(month)).font(.caption2).foregroundStyle(.secondary)
                }
                .lineLimit(1).minimumScaleFactor(0.6)
                .padding(.vertical, 8).padding(.horizontal, 4).frame(maxWidth: .infinity)
                .background(Color.money.opacity(month.share.map { 0.06 + 0.3 * $0 } ?? 0.04), in: .rect(cornerRadius: 10, style: .continuous))
                .accessibilityElement(children: .combine)
            }
        }
    }
}

struct RetentionCard: View {
    let reading: Reading<RetentionReport>
    @Environment(\.formats) private var formats

    var body: some View {
        Card("Do customers stay?") {
            CardContent(reading: reading, height: 180) { report in
                if report.total.subscribers == 0 {
                    EmptyReport(title: "No subscribers yet", text: String(localized: "This starts with the first subscriber who comes from a visit."))
                } else {
                    Text("The share of subscribers still paying, by months since their first payment").font(.subheadline).foregroundStyle(.secondary)
                    MonthsGrid(months: Array(report.total.months.prefix(4)))
                    Hint(subscribers(report.total.subscribers, formats))
                }
            }
        } accessory: {
            if reading.value.map({ $0.total.subscribers > 0 }) == true { NavigationLink("See all", value: Route.retention).font(.subheadline).accessibilityIdentifier("all-retention") }
        }
        .accessibilityIdentifier("retention-card")
    }
}

struct RetentionScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<RetentionReport>()
    @State private var group: MoneyGroup = .channel
    @State private var period: Period = .allTime

    private var currency: String { reading.currency ?? site.currency }

    var body: some View {
        ReportPage(reading: reading, title: "Do customers stay?", explanation: String(localized: "The share of subscribers still paying, by months since their first payment")) {
            OwnPeriod(periods: [.allTime, .last12Months, .last90Days], chosen: $period)
            if let report = reading.value, report.total.customers > 0 {
                Card("All customers") {
                    Text(people(report.total)).font(.footnote).foregroundStyle(.secondary)
                    if report.total.subscribers > 0 { MonthsGrid(months: report.total.months) } else { EmptyNote("No subscribers") }
                }
                .outdated(reading.isOutdated)
            }
            Card {
                GroupPicker(groups: MoneyGroup.sources, chosen: $group)
                CardContent(reading: reading, height: 420) { report in
                    if report.total.customers == 0 {
                        EmptyNote(settings.filters.isEmpty ? "No new customers in this period" : "No new customers with these filters")
                    } else if !report.hasAnswers {
                        EmptyReport(title: "Too early to compare", symbol: "hourglass", text: early(report))
                    } else {
                        Lined(items: report.rows) { row in
                            VStack(alignment: .leading, spacing: 8) {
                                GroupName(group: group, value: row.value, channel: row.channel, meta: row.meta, isUnattributed: row.isUnattributed)
                                Text(people(row)).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
                                if row.subscribers > 0 { MonthsGrid(months: row.months) }
                            }
                        }
                        if report.count > report.rows.count { Hint(String(localized: "The first \(report.rows.count) of \(formats.count(report.count)).")) }
                    }
                }
            }
            Hint(String(localized: "Still paying: each month is checked a week later, as a renewal can be late. Someone who pays again within 30 days after their period ended counts as still paying. Payments refunded in full don't count."))
                .padding(.horizontal, 4)
            Hint(String(localized: "Not asked yet: their first payment still covers that month, such as a yearly plan after 3 months. They haven't stayed or left, so the share is only about those who were asked. With fewer than \(reading.value?.fewestAsked ?? 10) people there is no share, only the count."))
                .padding(.horizontal, 4)
        }
        .reading(reading, .retention(site.scope(period, settings.filters), by: group))
        .accessibilityIdentifier("retention")
    }

    private func people(_ row: RetentionReport.Row) -> String {
        var parts = [Phrase.customers(row.customers, formats), subscribers(row.subscribers, formats)]
        if let each = row.costPerCustomer { parts.append(String(localized: "\(formats.money(each, currency)) per new customer")) }
        if (row.cost ?? 0) > 0 { parts.append(String(localized: "paid back: \(payback(days: row.paybackDays, share: row.paidBack, customers: row.customers, formats))")) }
        return parts.joined(separator: " · ")
    }

    private func early(_ report: RetentionReport) -> String {
        guard let date = report.firstAnswer else {
            return String(localized: "This starts with the first subscriber who comes from a visit. The first answer comes about five weeks after their first payment, or after a year for a yearly plan.")
        }
        return date > .now
            ? String(localized: "You have your first subscriber with a known source. Whether they stay shows on \(formats.shortDay(date, in: site.timeZone)), a week after their first renewal is due.")
            : String(localized: "The first renewal of a subscriber with a known source is late. Whether they stay shows in a few days.")
    }
}

// MARK: - Failed payments

struct FailedPaymentsCard: View {
    let reading: Reading<FailedPaymentsReport>
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats

    var body: some View {
        Card("Failed payments and refunds") {
            CardContent(reading: reading, height: 160) { report in
                if report.isEmpty {
                    EmptyReport(
                        title: "No failed payments or refunds in this period",
                        text: String(localized: "Failed payments come from Stripe and Paddle so far, once the webhook sends them."))
                } else {
                    FailedSummary(report: report, currency: reading.currency ?? site.currency)
                }
            }
        } accessory: {
            if reading.value?.isEmpty == false { NavigationLink("See all", value: Route.failedPayments).font(.subheadline).accessibilityIdentifier("all-failed-payments") }
        }
        .accessibilityIdentifier("failed-payments-card")
    }
}

private struct FailedSummary: View {
    let report: FailedPaymentsReport
    let currency: String
    @Environment(\.formats) private var formats

    private var sentences: [String] {
        let total = report.total
        var all: [String] = []
        if total.billPeople > 0 {
            all.append(
                (total.billPeople == 1 ? String(localized: "A bill failed for 1 person.") : String(localized: "A bill failed for \(formats.count(total.billPeople)) people.")) + " "
                    + (total.billPaidLater == 0 ? String(localized: "Nobody has paid later yet.") : String(localized: "\(formats.count(total.billPaidLater)) paid later.")))
        }
        if total.openPeople > 0 {
            let amount = formats.money(total.openAmount, currency)
            all.append(total.openPeople == 1 ? String(localized: "1 person still owes \(amount).") : String(localized: "\(formats.count(total.openPeople)) people still owe \(amount)."))
        }
        if total.firstPeople > 0 {
            all.append(
                (total.firstPeople == 1
                    ? String(localized: "A first purchase failed for 1 person.") : String(localized: "A first purchase failed for \(formats.count(total.firstPeople)) people.")) + " "
                    + (total.firstPaidLater == 0 ? String(localized: "Nobody has bought later yet.") : String(localized: "\(formats.count(total.firstPaidLater)) bought later.")))
        }
        return all
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(sentences, id: \.self) { Text($0).font(.subheadline) }
            if report.total.refunds > 0 {
                let share = report.total.refundedShare.map { " (\(formats.percent($0)))" } ?? ""
                Text("Refunded: \(formats.money(report.total.refunds, currency))\(share)").font(.subheadline)
            }
            Hint(String(localized: "Failed payments are never part of your revenue."))
        }
        if report.aboveLimit > 0 {
            Hint(String(localized: "\(formats.count(report.aboveLimit)) more failed first purchases aren't in these numbers: OpenRev keeps up to 200 a day. So many at once usually means that someone is trying out stolen cards."))
        }
    }
}

struct FailedPaymentsScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<FailedPaymentsReport>()
    @State private var group: MoneyGroup = .channel

    private var currency: String { reading.currency ?? site.currency }

    var body: some View {
        ReportPage(reading: reading, title: "Failed payments and refunds") {
            if let report = reading.value, !report.isEmpty {
                Card { FailedSummary(report: report, currency: currency) }.outdated(reading.isOutdated)
                if !report.reasons.isEmpty { reasons(report.reasons).outdated(reading.isOutdated) }
            }
            Card {
                GroupPicker(groups: MoneyGroup.sources, chosen: $group)
                CardContent(reading: reading, height: 420) { report in
                    if report.rows.isEmpty {
                        EmptyReport(
                            title: "No failed payments or refunds in this period", symbol: "checkmark.circle",
                            text: String(localized: "Failed payments come from Stripe and Paddle so far, once the webhook sends them."))
                    } else {
                        Lined(items: report.rows) { row($0) }
                        if report.count > report.rows.count { Hint(String(localized: "The first \(report.rows.count) of \(formats.count(report.count)).")) }
                    }
                }
            }
            Hint(String(localized: "These are numbers of people. A payment that went through within an hour isn't counted as failed. Someone who gave up at their first purchase owes nothing."))
                .padding(.horizontal, 4)
        }
        .reading(reading, .failedPayments(site.scope(settings.period, settings.filters), by: group))
        .accessibilityIdentifier("failed-payments")
    }

    private func reasons(_ reasons: [FailedPaymentsReport.Reason]) -> some View {
        let most = reasons.map { $0.bills + $0.firstPurchases }.max() ?? 1
        return Card("Why payments failed") {
            ForEach(reasons) { reason in
                let details = [
                    reason.bills == 0 ? nil : reason.bills == 1 ? String(localized: "1 bill") : String(localized: "\(formats.count(reason.bills)) bills"),
                    reason.firstPurchases == 0 ? nil : reason.firstPurchases == 1 ? String(localized: "1 first purchase") : String(localized: "\(formats.count(reason.firstPurchases)) first purchases"),
                ].compactMap { $0 }
                VStack(alignment: .leading, spacing: 4) {
                    Text(reason.text).font(.subheadline)
                    ShareBar(share: Double(reason.bills + reason.firstPurchases) / Double(max(1, most)), color: .orange)
                    Text(details.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func row(_ row: FailedPaymentsReport.Row) -> some View {
        let numbers = row.numbers
        var facts: [Fact] = []
        if numbers.billPeople > 0 { facts += [Fact("Bill failed", formats.count(numbers.billPeople)), Fact("Paid later", formats.count(numbers.billPaidLater))] }
        if numbers.openPeople > 0 { facts.append(Fact("Still open", formats.money(numbers.openAmount, currency))) }
        if numbers.firstPeople > 0 { facts += [Fact("First purchase", formats.count(numbers.firstPeople)), Fact("Bought later", formats.count(numbers.firstPaidLater))] }
        if numbers.refunds > 0 { facts.append(Fact("Refunded", formats.money(numbers.refunds, currency))) }
        let why = [row.billReason.map { String(localized: "Bills: mostly \($0)") }, row.firstReason.map { String(localized: "First purchases: mostly \($0)") }].compactMap { $0 }
        return VStack(alignment: .leading, spacing: 4) {
            GroupName(group: group, value: row.value, meta: row.meta, isUnattributed: row.isUnattributed)
            Facts(facts, width: 96)
            if !why.isEmpty { Hint(why.joined(separator: ". ")) }
        }
    }
}

// MARK: - Revenue traced

private struct TracedRate: View {
    let title: LocalizedStringResource
    let share: TracedReport.Share
    let currency: String
    @Environment(\.formats) private var formats

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.subheadline)
                Spacer(minLength: 8)
                Text(share.shown.map { formats.percent($0) } ?? "–").font(.subheadline.weight(.semibold)).monospacedDigit()
                Text("of \(formats.money(share.revenue, currency))").font(.footnote).foregroundStyle(.secondary).monospacedDigit()
            }
            ShareBar(share: share.rate ?? 0, color: .money)
        }
        .accessibilityElement(children: .combine)
    }
}

struct TracedCard: View {
    let reading: Reading<TracedReport>
    @Environment(\.site) private var site

    var body: some View {
        Card("Revenue traced") {
            CardContent(reading: reading, height: 160) { report in
                if report.total.revenue <= 0, report.reasons.isEmpty {
                    EmptyNote("No payments in this period.")
                } else {
                    let currency = reading.currency ?? site.currency
                    TracedRate(title: "All of it", share: report.total, currency: currency)
                    if let first = report.firstPayments { TracedRate(title: "First payments", share: first, currency: currency) }
                    if let renewals = report.renewals { TracedRate(title: "Renewals", share: renewals, currency: currency) }
                    Hint(String(localized: "How much of your revenue OpenRev credits to a visit by itself. Filters don't change it."))
                }
            }
        } accessory: {
            if let report = reading.value, !report.reasons.isEmpty || report.leftOut?.isEmpty == false {
                NavigationLink("Why not all", value: Route.traced).font(.subheadline).accessibilityIdentifier("all-traced")
            }
        }
        .accessibilityIdentifier("traced-card")
    }
}

struct TracedScreen: View {
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(ReportSettings.self) private var settings
    @State private var reading = Reading<TracedReport>()

    private var currency: String { reading.currency ?? site.currency }

    private func sales(_ sales: TracedReport.Sales) -> String {
        "\(formats.money(sales.revenue, currency)) · \(sales.count == 1 ? String(localized: "1 sale") : String(localized: "\(formats.count(sales.count)) sales"))"
    }

    var body: some View {
        ReportPage(reading: reading, title: "Why the rest has no source", explanation: String(localized: "How much of your revenue OpenRev credits to a visit by itself. Filters don't change it.")) {
            if let report = reading.value {
                Group {
                    Card { TracedRate(title: "Revenue traced", share: report.total, currency: currency) }
                    if report.reasons.isEmpty {
                        Card { EmptyReport(title: "Nothing is missing", symbol: "checkmark.circle", text: String(localized: "Every sale that could be traced has a source.")) }
                    }
                    ForEach(report.reasons) { reason($0) }
                    if let left = report.leftOut, !left.isEmpty { leftOut(left) }
                }
                .outdated(reading.isOutdated)
            } else {
                Card { CardContent(reading: reading, height: 420) { _ in EmptyView() } }
            }
        }
        .reading(reading, .traced(site.scope(settings.period)))
        .accessibilityIdentifier("traced")
    }

    private func reason(_ reason: TracedReport.Reason) -> some View {
        let words = TracedWords.of(reason)
        return Card {
            VStack(alignment: .leading, spacing: 2) {
                Text(words.label).font(.headline).accessibilityAddTraits(.isHeader)
                Text([sales(reason.sales), ProviderName.of(reason.provider)].joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("What happened").font(.footnote.weight(.semibold))
                Text(words.why).font(.subheadline)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text("What to do").font(.footnote.weight(.semibold))
                Text(words.fix).font(.subheadline)
            }
        }
    }

    private func leftOut(_ left: TracedReport.LeftOut) -> some View {
        let rows: [(LocalizedStringResource, TracedReport.Sales?)] = [
            ("From before OpenRev", left.beforeOpenRev), ("Not sold on your website", left.outsideWebsite), ("Source set by hand", left.setByHand), ("Not checked yet", left.notChecked),
        ]
        return Card("Left out") {
            Hint(String(localized: "These don't say how well your set-up works, so the share doesn't count them."))
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                if let count = row.1 {
                    HStack(alignment: .firstTextBaseline) {
                        Text(row.0)
                        Spacer(minLength: 8)
                        Text(sales(count)).foregroundStyle(.secondary).monospacedDigit().layoutPriority(1)
                    }
                    .font(.subheadline)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

/// What a reason means. A newer server says it itself.
private struct TracedWords {
    let label: String
    let why: String
    let fix: String

    static func of(_ reason: TracedReport.Reason) -> TracedWords {
        let own = known(reason.code, ProviderName.of(reason.provider))
        return TracedWords(label: reason.label ?? own.label, why: reason.why ?? own.why, fix: reason.fix ?? own.fix)
    }

    private static func known(_ code: String, _ provider: String) -> TracedWords {
        switch code {
        case "erased":
            .init(
                label: String(localized: "Erased person"), why: String(localized: "You erased this customer. The amount still counts, without their name or visits."),
                fix: String(localized: "Nothing to fix."))
        case "before_script":
            .init(
                label: String(localized: "Before OpenRev"), why: String(localized: "OpenRev hadn't seen any visit to your website yet when this customer first bought."),
                fix: String(localized: "Nothing to fix for older sales. If the sale is new, check that the script is on your website."))
        case "no_visitor_id":
            .init(
                label: String(localized: "Checkout didn't say who bought"),
                why: String(localized: "\(provider) sent the sale without a visitor id, so OpenRev can't tell which visit led to it."),
                fix: String(localized: "Pass the visitor's id when you create the checkout."))
        case "script_blocked":
            .init(
                label: String(localized: "Script probably blocked"),
                why: String(localized: "Most of your other recent sales carry a visitor id, so your checkout works. This buyer's browser probably blocked the script."),
                fix: String(localized: "Serve the script from your own domain: ad blockers then leave it alone."))
        case "unknown_visitor_id":
            .init(
                label: String(localized: "Checkout sent another id"),
                why: String(localized: "The checkout sent an id that isn't a visitor of this website. Often it's your app's own user id."),
                fix: String(localized: "Send the value of the openrev_visitor_id cookie. You can keep your own id beside it."))
        case "no_visit":
            .init(
                label: String(localized: "No visit before the sale"), why: String(localized: "OpenRev knows this customer, but saw no visit before they paid."),
                fix: String(localized: "Check that the script is on every page people see before they pay."))
        case "visit_deleted":
            .init(
                label: String(localized: "Visit deleted"), why: String(localized: "OpenRev had the visit, and deleted it since because it was old."),
                fix: String(localized: "Keep visits for longer with RETENTION_DAYS."))
        case "shared_email":
            .init(
                label: String(localized: "Several visitors share the email"),
                why: String(localized: "More than one visitor has this buyer's email, and OpenRev doesn't guess which one paid."),
                fix: String(localized: "Pass the visitor's id when you create the checkout."))
        case "outside_website":
            .init(
                label: String(localized: "Not sold on your website"),
                why: String(localized: "\(provider) says this was an invoice, a point-of-sale order or an order made by hand."), fix: String(localized: "Nothing to fix: no visit led to it."))
        case "no_checkout":
            .init(
                label: String(localized: "Subscription made without a checkout"),
                why: String(localized: "Your code created this subscription itself, without Stripe Checkout, and it carries no visitor id."),
                fix: String(localized: "Add the id to the metadata of the subscription you create."))
        case "earlier_sale_untraced":
            .init(
                label: String(localized: "First sale has no source"), why: String(localized: "This renewal or refund belongs to a sale that has no source itself."),
                fix: String(localized: "Look at that customer's first sale: what fixes it fixes the next ones."))
        case "earlier_sale_missing":
            .init(
                label: String(localized: "First sale unknown"),
                why: String(localized: "OpenRev doesn't have the sale this belongs to. It's from before you connected the provider, or the customer started with a free trial."),
                fix: String(localized: "For new ones, pass the visitor's id when you create the checkout."))
        case "cookieless":
            .init(
                label: String(localized: "Cookieless mode"), why: String(localized: "Without cookies there's no visitor id to pass at checkout, and nothing else told who paid."),
                fix: String(localized: "Send buyers back to a success page that runs the script, or tell OpenRev their email."))
        default:
            .init(
                label: String(localized: "Reason unknown"), why: String(localized: "What OpenRev has stored about this sale doesn't say why."),
                fix: String(localized: "New sales tell more. Passing the visitor's id at checkout prevents most cases."))
        }
    }
}
