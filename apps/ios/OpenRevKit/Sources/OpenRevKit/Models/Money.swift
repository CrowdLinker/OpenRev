import Foundation

// Reports about money beyond the totals: costs and profit, customers who stay, payments that failed, and how much of the
// revenue has a source. Only people who can see revenue get them.

/// What a report about money can be split by. Ad groups and ads exist only for connected ad accounts.
public enum MoneyGroup: String, Sendable, Hashable, CaseIterable, Identifiable {
    case channel, source, ad
    case campaign = "utm_campaign"
    case adGroup = "ad_group"
    public var id: String { rawValue }

    public static let sources: [MoneyGroup] = [.channel, .source, .campaign]

    public var dimension: ReportDimension? {
        switch self {
        case .channel: .channel
        case .source: .source
        case .campaign: .campaign
        case .adGroup, .ad: nil
        }
    }
}

public struct ProfitReport: WholeAnswer, Decodable, Sendable {
    public struct Numbers: Decodable, Sendable, Hashable {
        /// Less refunds.
        public let revenue: Double
        public let renewals: Double
        public let cost: Double
        public let profit: Double
        /// Revenue for each unit of costs.
        public let multiple: Double?
        /// The same without renewals.
        public let newMultiple: Double?
        public let newCustomers: Int
        public let costPerCustomer: Double?
        /// The share of the costs that the new customers have paid back. 1 is all of it.
        public let paidBack: Double?
        /// Days after their first payment until they had.
        public let paybackDays: Int?

        enum CodingKeys: String, CodingKey {
            case revenue, cost, profit
            case renewals = "renewal_revenue"
            case multiple = "roas"
            case newMultiple = "new_roas"
            case newCustomers = "new_customers"
            case costPerCustomer = "cost_per_customer"
            case paidBack = "paid_back"
            case paybackDays = "payback_days"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            revenue = c.number(.revenue) ?? 0
            renewals = c.number(.renewals) ?? 0
            cost = c.number(.cost) ?? 0
            profit = c.number(.profit) ?? 0
            multiple = c.number(.multiple)
            newMultiple = c.number(.newMultiple)
            newCustomers = c.count(.newCustomers) ?? 0
            costPerCustomer = c.number(.costPerCustomer)
            paidBack = c.number(.paidBack)
            paybackDays = c.count(.paybackDays)
        }
    }

    public struct Installs: Decodable, Sendable, Hashable {
        /// Nil when there are some, but nobody says from which ad.
        public let count: Int?
        public let costPerInstall: Double?
        public let revenue: Double

        enum CodingKeys: String, CodingKey {
            case revenue
            case count = "installs"
            case costPerInstall = "cost_per_install"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            count = c.count(.count)
            costPerInstall = c.number(.costPerInstall)
            revenue = c.number(.revenue) ?? 0
        }
    }

    public struct Row: Decodable, Sendable, Hashable, Identifiable {
        /// What stops a row from being a comparison.
        public enum Note: String, Sendable, Hashable {
            case costsWithoutVisits = "costs_without_visits"
            case adGroupsNotTagged = "ad_groups_not_tagged"
            case costsWithoutRevenue = "costs_without_revenue"
            case revenueWithoutCosts = "revenue_without_costs"
            case notComparable = "not_comparable"
        }

        public let value: String
        /// Of a source: the channel the row is about.
        public let channel: String?
        public let meta: String?
        public let campaign: String?
        public let adGroup: String?
        public let numbers: Numbers
        public let installs: Installs?
        public let note: Note?
        public let id: String

        enum CodingKeys: String, CodingKey {
            case value, channel, meta, campaign, note
            case adGroup = "ad_group"
            case campaignID = "campaign_id"
            case adGroupID = "ad_group_id"
            case adID = "ad_id"
            case installs = "app_installs"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = c.text(.value) ?? ""
            channel = c.text(.channel)
            meta = c.text(.meta)
            campaign = c.text(.campaign)
            adGroup = c.text(.adGroup)
            numbers = try Numbers(from: decoder)
            installs = c.part(.installs)
            note = c.text(.note).flatMap(Note.init)
            id = [value, channel, c.text(.campaignID), c.text(.adGroupID), c.text(.adID)].map { $0 ?? "" }.joined(separator: "\u{0}")
        }

        public var isUnattributed: Bool { value == BreakdownRow.unattributed }
    }

    public let totals: Numbers
    public let rows: [Row]
    /// Rows on the server, of which `rows` has the first.
    public let count: Int
    /// False while a filter is set that costs can't follow, such as a country.
    public let includesCosts: Bool
    public let unmatchedFilters: [String]
    /// Costs that don't name what's filtered by.
    public let costsLeftOut: Double
    public let platforms: [String]
    /// How a sale is credited: `last_non_direct`, `last_touch` or `first_touch`.
    public let attribution: String?

    enum CodingKeys: String, CodingKey {
        case totals, count, attribution
        case rows = "data"
        case includesCosts = "costs_included"
        case unmatchedFilters = "unmatched_filters"
        case costsLeftOut = "costs_left_out"
        case platforms = "ad_platforms"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        totals = try c.decode(Numbers.self, forKey: .totals)
        rows = c.list(.rows)
        count = c.count(.count) ?? rows.count
        includesCosts = c.number(.includesCosts) != 0
        unmatchedFilters = c.list(.unmatchedFilters)
        costsLeftOut = c.number(.costsLeftOut) ?? 0
        platforms = c.list(.platforms)
        attribution = c.text(.attribution)
    }

    /// The website has costs to compare revenue with.
    public var hasCosts: Bool { totals.cost > 0 || costsLeftOut > 0 }

    /// What the report can be split by here.
    public var groups: [MoneyGroup] {
        MoneyGroup.sources + (platforms.isEmpty ? [] : [.adGroup]) + (platforms.contains("meta_ads") ? [.ad] : [])
    }
}

// MARK: - Customers who stay

public struct RetentionReport: WholeAnswer, Decodable, Sendable {
    public struct Month: Decodable, Sendable, Hashable, Identifiable {
        public let month: Int
        /// Subscribers whose answer is known: they paid again, or left.
        public let asked: Int
        public let stillPaying: Int
        /// Nil while too few were asked.
        public let share: Double?
        /// Their first payment still covers this month.
        public let notAskedYet: Int
        /// How many of those have canceled already.
        public let canceled: Int
        public var id: Int { month }

        enum CodingKeys: String, CodingKey {
            case month, asked, share, canceled
            case stillPaying = "still_paying"
            case notAskedYet = "not_asked_yet"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            month = try c.decode(Int.self, forKey: .month)
            asked = c.count(.asked) ?? 0
            stillPaying = c.count(.stillPaying) ?? 0
            share = c.number(.share)
            notAskedYet = c.count(.notAskedYet) ?? 0
            canceled = c.count(.canceled) ?? 0
        }
    }

    public struct Row: Decodable, Sendable, Hashable, Identifiable {
        /// Empty for the totals.
        public let value: String
        public let channel: String?
        public let meta: String?
        /// One-time buyers included.
        public let customers: Int
        public let subscribers: Int
        public let months: [Month]
        public let cost: Double?
        public let costPerCustomer: Double?
        public let paidBack: Double?
        public let paybackDays: Int?
        public var id: String { "\(channel ?? "")\u{0}\(value)" }
        public var isUnattributed: Bool { value == BreakdownRow.unattributed }

        enum CodingKeys: String, CodingKey {
            case value, channel, meta, customers, subscribers, months, cost
            case costPerCustomer = "cost_per_customer"
            case paidBack = "paid_back"
            case paybackDays = "payback_days"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = c.text(.value) ?? ""
            channel = c.text(.channel)
            meta = c.text(.meta)
            customers = c.count(.customers) ?? 0
            subscribers = c.count(.subscribers) ?? 0
            months = c.list(.months)
            cost = c.number(.cost)
            costPerCustomer = c.number(.costPerCustomer)
            paidBack = c.number(.paidBack)
            paybackDays = c.count(.paybackDays)
        }
    }

    public let total: Row
    public let rows: [Row]
    public let count: Int
    /// Fewer asked than this have no share.
    public let fewestAsked: Int
    /// When the first subscriber is asked, or was.
    public let firstAnswer: Date?

    enum CodingKeys: String, CodingKey {
        case total, count
        case rows = "data"
        case fewestAsked = "min_asked"
        case firstAnswer = "first_answer_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        total = try c.decode(Row.self, forKey: .total)
        rows = c.list(.rows)
        count = c.count(.count) ?? rows.count
        fewestAsked = c.count(.fewestAsked) ?? 10
        firstAnswer = c.date(.firstAnswer)
    }

    /// Some month of some group can be read already.
    public var hasAnswers: Bool { rows.contains { !$0.isUnattributed && $0.months.contains { $0.asked > 0 } } }
}

// MARK: - Failed payments

public struct FailedPaymentsReport: WholeAnswer, Decodable, Sendable {
    public struct Numbers: Decodable, Sendable, Hashable {
        /// People with a bill that failed, and those of them who have paid since.
        public let billPeople: Int
        public let billPaidLater: Int
        /// People who still owe something, and how much.
        public let openPeople: Int
        public let openAmount: Double
        /// People whose first purchase failed, and those of them who bought after all.
        public let firstPeople: Int
        public let firstPaidLater: Int
        public let refunds: Double
        public let refundedShare: Double?

        enum CodingKeys: String, CodingKey {
            case refunds
            case billPeople = "bill_people"
            case billPaidLater = "bill_paid_later"
            case openPeople = "open_people"
            case openAmount = "open_amount"
            case firstPeople = "first_people"
            case firstPaidLater = "first_paid_later"
            case refundedShare = "refunded_share"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            billPeople = c.count(.billPeople) ?? 0
            billPaidLater = c.count(.billPaidLater) ?? 0
            openPeople = c.count(.openPeople) ?? 0
            openAmount = c.number(.openAmount) ?? 0
            firstPeople = c.count(.firstPeople) ?? 0
            firstPaidLater = c.count(.firstPaidLater) ?? 0
            refunds = c.number(.refunds) ?? 0
            refundedShare = c.number(.refundedShare)
        }

        public var hasFailures: Bool { billPeople > 0 || firstPeople > 0 }
    }

    public struct Row: Decodable, Sendable, Hashable, Identifiable {
        public let value: String
        public let meta: String?
        public let numbers: Numbers
        /// The most common reason, in words.
        public let billReason: String?
        public let firstReason: String?
        public var id: String { value }
        public var isUnattributed: Bool { value == BreakdownRow.unattributed }

        enum CodingKeys: String, CodingKey {
            case value, meta
            case billReason = "bill_reason_text"
            case firstReason = "first_reason_text"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            value = c.text(.value) ?? ""
            meta = c.text(.meta)
            numbers = try Numbers(from: decoder)
            billReason = c.text(.billReason)
            firstReason = c.text(.firstReason)
        }
    }

    public struct Reason: Decodable, Sendable, Hashable, Identifiable {
        public let text: String
        public let bills: Int
        public let firstPurchases: Int
        public var id: String { text }

        enum CodingKeys: String, CodingKey {
            case text
            case bills = "bill_people"
            case firstPurchases = "first_people"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            text = try c.decode(String.self, forKey: .text)
            bills = c.count(.bills) ?? 0
            firstPurchases = c.count(.firstPurchases) ?? 0
        }
    }

    public let total: Numbers
    public let rows: [Row]
    public let count: Int
    public let reasons: [Reason]
    /// Failed first purchases above a day's limit, which are in no other number.
    public let aboveLimit: Int

    enum CodingKeys: String, CodingKey {
        case total, count, reasons
        case rows = "data"
        case aboveLimit = "above_limit"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        total = try c.decode(Numbers.self, forKey: .total)
        rows = c.list(.rows)
        count = c.count(.count) ?? rows.count
        reasons = c.list(.reasons)
        aboveLimit = c.count(.aboveLimit) ?? 0
    }

    public var isEmpty: Bool { rows.isEmpty && aboveLimit == 0 }
}

// MARK: - Revenue with a source

public struct TracedReport: Decodable, Sendable {
    public struct Share: Decodable, Sendable, Hashable {
        public let revenue: Double
        public let traced: Double
        /// From 0 to 1, or nil without revenue.
        public let rate: Double?

        enum CodingKeys: String, CodingKey {
            case revenue, rate
            case traced = "traced_revenue"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            revenue = c.number(.revenue) ?? 0
            traced = c.number(.traced) ?? 0
            rate = c.number(.rate)
        }

        public var missing: Double { max(0, revenue - traced) }

        /// Rounded down, so that it's only 100% when nothing is missing. From the whole amounts: 0.29 × 100 is 28.999….
        public var shown: Double? {
            guard rate != nil, revenue > 0 else { return nil }
            func of(_ parts: Double) -> Double { (traced * parts / revenue).rounded(.down) }
            return of(100) == 99 ? of(1000) / 1000 : of(100) / 100
        }
    }

    public struct Sales: Decodable, Sendable, Hashable {
        public let revenue: Double
        public let count: Int

        enum CodingKeys: String, CodingKey {
            case revenue
            case count = "payments"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            revenue = c.number(.revenue) ?? 0
            count = c.count(.count) ?? 0
        }
    }

    public struct Reason: Decodable, Sendable, Hashable, Identifiable {
        public let code: String
        public let provider: String
        public let sales: Sales
        /// In words, from servers that say so.
        public let label: String?
        public let why: String?
        public let fix: String?
        /// A page that says how, on the web.
        public let guide: URL?
        public var id: String { "\(code) \(provider)" }

        enum CodingKeys: String, CodingKey {
            case provider, label, why, fix, guide
            case code = "reason"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            code = c.text(.code) ?? ""
            provider = c.text(.provider) ?? ""
            sales = try Sales(from: decoder)
            label = c.text(.label)
            why = c.text(.why)
            fix = c.text(.fix)
            guide = c.link(.guide)
        }
    }

    /// Sales the share leaves out, because no set-up could have traced them.
    public struct LeftOut: Decodable, Sendable, Hashable {
        public let beforeOpenRev: Sales?
        public let outsideWebsite: Sales?
        public let setByHand: Sales?
        public let notChecked: Sales?

        enum CodingKeys: String, CodingKey {
            case beforeOpenRev = "before_openrev"
            case outsideWebsite = "outside_website"
            case setByHand = "set_by_hand"
            case notChecked = "not_checked"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            func some(_ key: CodingKeys) -> Sales? { c.part(key, Sales.self).flatMap { $0.count > 0 ? $0 : nil } }
            beforeOpenRev = some(.beforeOpenRev)
            outsideWebsite = some(.outsideWebsite)
            setByHand = some(.setByHand)
            notChecked = some(.notChecked)
        }

        public var isEmpty: Bool { beforeOpenRev == nil && outsideWebsite == nil && setByHand == nil && notChecked == nil }
    }

    public let total: Share
    public let firstPayments: Share?
    public let renewals: Share?
    public let reasons: [Reason]
    public let leftOut: LeftOut?

    enum CodingKeys: String, CodingKey {
        case renewals, reasons
        case firstPayments = "first_payments"
        case leftOut = "left_out"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        total = try Share(from: decoder)
        firstPayments = c.part(.firstPayments)
        renewals = c.part(.renewals)
        reasons = c.list(.reasons)
        leftOut = c.part(.leftOut)
    }
}
