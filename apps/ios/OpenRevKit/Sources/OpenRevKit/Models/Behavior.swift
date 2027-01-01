import Foundation

// Who comes back and when people come and buy, app installs, and what changed after a note.

public struct TimingReport: Decodable, Sendable {
    /// Monday to Sunday, each with 24 hours from midnight.
    public struct Week: Decodable, Sendable, Hashable {
        public let days: [[Double]]

        private enum CodingKeys: String, CodingKey, CaseIterable { case monday, tuesday, wednesday, thursday, friday, saturday, sunday }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            days = try CodingKeys.allCases.map { day in
                let hours = try c.decode([Double].self, forKey: day)
                guard hours.count == 24 else { throw DecodingError.dataCorruptedError(forKey: day, in: c, debugDescription: "Not 24 hours") }
                return hours
            }
        }

        public subscript(_ day: Int, _ hour: Int) -> Double { days[day][hour] }
    }

    public struct Group: Decodable, Sendable, Hashable {
        public let visitors: Int
        public let revenue: Double?
        public let conversionRate: Double?
        public let revenuePerVisitor: Double?

        enum CodingKeys: String, CodingKey {
            case visitors, revenue
            case conversionRate = "conversion_rate"
            case revenuePerVisitor = "revenue_per_visitor"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            visitors = c.count(.visitors) ?? 0
            revenue = c.number(.revenue)
            conversionRate = c.number(.conversionRate)
            revenuePerVisitor = c.number(.revenuePerVisitor)
        }
    }

    public struct Hours: Sendable, Hashable {
        /// Why it's too early to read a pattern: not every weekday twice, or too few people or sales.
        public enum Missing: String, Sendable, Hashable { case days, amount }

        public let missing: Missing?
        /// People counted once, or sales.
        public let count: Int
        public let isEmpty: Bool
        /// How often each hour of the week was in the period. Amounts are only comparable after dividing by it.
        public let times: Week
        public let amounts: Week
        /// How many sales, when `amounts` is money.
        public let sales: Week?

        public func average(_ day: Int, _ hour: Int) -> Double { times[day, hour] > 0 ? amounts[day, hour] / times[day, hour] : 0 }

        public var highest: Double { (0..<7).flatMap { day in (0..<24).map { average(day, $0) } }.max() ?? 0 }

        /// The weekday and the hour with the most. Whole rows and columns: a single hour of one day is often chance.
        public var busiest: (day: Int, hour: Int)? {
            guard !isEmpty, missing == nil else { return nil }
            func first(_ sums: [Double]) -> Int { sums.indices.reduce(0) { sums[$1] > sums[$0] ? $1 : $0 } }
            return (
                first((0..<7).map { day in (0..<24).reduce(0) { $0 + average(day, $1) } }), first((0..<24).map { hour in (0..<7).reduce(0) { $0 + average($1, hour) } })
            )
        }
    }

    private struct Visits: Decodable {
        let missing: String?
        let people: Int?
        let total: Double
        let times: Week
        let visitors: Week
    }

    private struct Payments: Decodable {
        let missing: String?
        let total: Double
        let times: Week
        let payments: Week
        let revenue: Week
    }

    private struct Grids: Decodable {
        let visitors: Visits?
        let payments: Payments?
        enum CodingKeys: String, CodingKey { case visitors, payments }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            visitors = c.part(.visitors)
            payments = c.part(.payments)
        }
    }

    private struct Unknown: Decodable {
        let revenue: Double?
        enum CodingKeys: String, CodingKey { case revenue }
        init(from decoder: Decoder) throws { revenue = try decoder.container(keyedBy: CodingKeys.self).number(.revenue) }
    }

    /// Both nil for websites without cookies, where everyone is new each day.
    public let new: Group?
    public let returning: Group?
    /// Money that's in neither group.
    public let unknownRevenue: Double
    public let renewals: Double
    public let refunds: Double
    public let visits: Hours?
    public let purchases: Hours?

    enum CodingKeys: String, CodingKey {
        case new, returning, unknown, refunds, hours
        case renewals = "renewal_revenue"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let grids = try c.decode(Grids.self, forKey: .hours)
        new = c.part(.new)
        returning = c.part(.returning)
        unknownRevenue = c.part(.unknown, Unknown.self)?.revenue ?? 0
        renewals = c.number(.renewals) ?? 0
        refunds = c.number(.refunds) ?? 0
        visits = grids.visitors.map {
            Hours(missing: $0.missing.flatMap(Hours.Missing.init), count: $0.people ?? Int($0.total), isEmpty: $0.total == 0, times: $0.times, amounts: $0.visitors, sales: nil)
        }
        purchases = grids.payments.map {
            Hours(missing: $0.missing.flatMap(Hours.Missing.init), count: Int($0.total), isEmpty: $0.total == 0, times: $0.times, amounts: $0.revenue, sales: $0.payments)
        }
    }
}

// MARK: - App installs

public enum InstallGroup: String, Sendable, Hashable, CaseIterable, Identifiable {
    case campaign, ad
    case adGroup = "ad_group"
    public var id: String { rawValue }
    public static let allCases: [InstallGroup] = [.campaign, .adGroup, .ad]
}

public struct InstallReport: Decodable, Sendable {
    public struct Row: Decodable, Sendable, Hashable, Identifiable {
        /// What the source rests on.
        public enum Basis: String, Sendable, Hashable {
            case play, meta, website, none
            case metaSealed = "meta_sealed"
            case appleAds = "apple_ads"
        }

        public let basis: Basis
        public let source: String?
        public let campaign: String?
        public let campaignID: String?
        public let adGroup: String?
        public let adGroupID: String?
        public let ad: String?
        public let adID: String?
        public let installs: Int
        /// Installs of people who saw the ad without tapping it.
        public let views: Int
        public let reinstalls: Int
        /// What these people have paid since.
        public let revenue: Double?
        public let customers: Int?
        public var id: String { [basis.rawValue, source, campaignID ?? campaign, adGroupID ?? adGroup, adID ?? ad].map { $0 ?? "" }.joined(separator: "\u{0}") }

        enum CodingKeys: String, CodingKey {
            case basis, source, campaign, ad, installs, views, reinstalls, revenue, customers
            case campaignID = "campaign_id"
            case adGroup = "ad_group"
            case adGroupID = "ad_group_id"
            case adID = "ad_id"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            basis = c.text(.basis).flatMap(Basis.init) ?? .none
            source = c.text(.source)
            campaign = c.text(.campaign)
            campaignID = c.text(.campaignID)
            adGroup = c.text(.adGroup)
            adGroupID = c.text(.adGroupID)
            ad = c.text(.ad)
            adID = c.text(.adID)
            installs = c.count(.installs) ?? 0
            views = c.count(.views) ?? 0
            reinstalls = c.count(.reinstalls) ?? 0
            revenue = c.number(.revenue)
            customers = c.count(.customers)
        }
    }

    /// Apple's own totals, which never say who installed. Some of them are in the rows too.
    public struct AppleTotal: Decodable, Sendable, Hashable, Identifiable {
        public let network: String
        public let code: String?
        public let installs: Int
        public let views: Int
        public var id: String { "\(network) \(code ?? "")" }

        enum CodingKeys: String, CodingKey {
            case network, installs, views
            case code = "source_identifier"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            network = c.text(.network) ?? ""
            code = c.text(.code)
            installs = c.count(.installs) ?? 0
            views = c.count(.views) ?? 0
        }
    }

    public let installs: Int
    /// Of these, those nothing is known about.
    public let unknown: Int
    public let reinstalls: Int
    public let rows: [Row]
    public let appleTotals: [AppleTotal]

    enum CodingKeys: String, CodingKey {
        case installs, unknown, reinstalls, rows
        case appleTotals = "apple_totals"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        installs = try c.decode(Int.self, forKey: .installs)
        unknown = c.count(.unknown) ?? 0
        reinstalls = c.count(.reinstalls) ?? 0
        rows = c.list(.rows)
        appleTotals = c.list(.appleTotals)
    }

    public var isEmpty: Bool { rows.isEmpty && appleTotals.isEmpty }
}

// MARK: - Before and after a note

public struct NoteEffect: Decodable, Sendable {
    public enum State: String, Sendable, Hashable {
        case ready
        case tooEarly = "too_early"
        case noBefore = "no_before"
    }

    /// The first and last day of some weeks.
    public struct Days: Decodable, Sendable, Hashable {
        public let from: String
        public let to: String
    }

    public struct Change: Decodable, Sendable, Hashable {
        public enum Verdict: String, Sendable, Hashable {
            case more, less, none
            case tooLittle = "too_little"
        }

        public let before: Double
        public let after: Double
        /// 0.25 is 25% more. Nil when there was nothing before.
        public let change: Double?
        /// Where the true change likely is.
        public let low: Double?
        public let high: Double?
        /// How much it changes from one week to the next anyway.
        public let usual: Double?
        public let verdict: Verdict
        /// It was already going the same way before.
        public let already: Bool
        /// For shares: of how many people.
        public let peopleBefore: Int?
        public let peopleAfter: Int?
        /// The day OpenRev first knew of any, when that's after the note: then there's nothing to compare.
        public let first: String?
        public let name: String?

        enum CodingKeys: String, CodingKey {
            case before, after, change, range, usual, verdict, already, first, name
            case peopleBefore = "people_before"
            case peopleAfter = "people_after"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            before = c.number(.before) ?? 0
            after = c.number(.after) ?? 0
            change = c.number(.change)
            let range = c.list(.range, of: Double.self)
            (low, high) = range.count == 2 ? (range[0], range[1]) : (nil, nil)
            usual = c.number(.usual)
            verdict = c.text(.verdict).flatMap(Verdict.init) ?? .tooLittle
            already = c.flag(.already)
            peopleBefore = c.count(.peopleBefore)
            peopleAfter = c.count(.peopleAfter)
            first = c.text(.first)
            name = c.text(.name)
        }
    }

    public struct Amounts: Decodable, Sendable, Hashable {
        public let before: Double
        public let after: Double
    }

    public struct Other: Decodable, Sendable, Hashable, Identifiable {
        public let id: String
        public let text: String
        public let date: String
    }

    public let state: State
    /// The day to look again.
    public let lookAgain: String?
    public let weeks: Int
    public let before: Days?
    public let after: Days?
    public let visitors: Change?
    public let isEstimated: Bool
    public let goal: Change?
    public let newSales: Change?
    public let customers: Change?
    public let newRevenue: Amounts?
    public let refunds: Amounts?
    /// Older payments are still being converted to another currency.
    public let isConverting: Bool
    public let others: [Other]
    public let othersLeftOut: Int
    public let caveat: String?

    enum CodingKeys: String, CodingKey {
        case state, weeks, before, after, visitors, goal, customers, refunds, caveat
        case lookAgain = "look_again"
        case isEstimated = "estimated"
        case newSales = "new_sales"
        case newRevenue = "new_revenue"
        case isConverting = "converting"
        case others = "other_notes"
        case othersLeftOut = "other_notes_left_out"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let state = State(rawValue: try c.decode(String.self, forKey: .state)) else {
            throw DecodingError.dataCorruptedError(forKey: .state, in: c, debugDescription: "A state this app doesn't know")
        }
        self.state = state
        lookAgain = c.text(.lookAgain)
        weeks = c.count(.weeks) ?? 0
        before = c.part(.before)
        after = c.part(.after)
        visitors = c.part(.visitors)
        isEstimated = c.flag(.isEstimated)
        goal = c.part(.goal)
        newSales = c.part(.newSales)
        customers = c.part(.customers)
        newRevenue = c.part(.newRevenue)
        refunds = c.part(.refunds)
        isConverting = c.flag(.isConverting)
        others = c.list(.others)
        othersLeftOut = c.count(.othersLeftOut) ?? 0
        caveat = c.text(.caveat)
    }
}
