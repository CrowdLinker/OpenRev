import Foundation

/// An A/B test of a page, or a feature flag.
public struct SiteTest: Decodable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Sendable, Hashable { case test, flag }
    public enum Status: String, Sendable, Hashable {
        /// Not started. For a flag: off.
        case draft
        /// Running. For a flag: on.
        case live
        case ended
        /// Over, and everyone gets the new version until it's built into the website.
        case kept
    }

    public enum Outcome: String, Sendable, Hashable {
        case new, original, none, untrusted, waiting, stopped, harm
        case tooFew = "too_few"
        case pageGone = "page_gone"
        /// One that came after this version of the app.
        case other
        /// Somebody can go on from here: the test said something.
        public var isDecided: Bool { [.new, .original, .none, .tooFew, .untrusted, .harm].contains(self) }
    }

    public struct Version: Decodable, Sendable, Hashable, Identifiable {
        public let name: String
        /// The share of visitors who get it, from 0 to 1.
        public let share: Double
        public var id: String { name }

        enum CodingKeys: String, CodingKey {
            case name
            case share = "share_percent"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name)
            share = (c.number(.share) ?? 0) / 100
        }
    }

    public let id: String
    public let key: String
    public let kind: Kind
    public let name: String
    public let about: String?
    public let status: Status
    /// Empty for every page.
    public let pages: [String]
    /// Nil when purchases decide.
    public let goal: String?
    public let weeks: Int?
    public let versions: [Version]
    public let started: Date?
    public let ends: Date?
    public let ended: Date?
    /// A sentence to show.
    public let outcome: String?
    public let outcomeCode: Outcome?
    /// When it was last changed, in the server's own numbers.
    let version: Int64?

    enum CodingKeys: String, CodingKey {
        case id, key, kind, name, about, status, pages, goal, weeks, versions, outcome
        case started = "started_at"
        case ends = "ends_at"
        case ended = "ended_at"
        case outcomeCode = "outcome_code"
        case version = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        key = c.text(.key) ?? id
        guard let kind = Kind(rawValue: try c.decode(String.self, forKey: .kind)), let status = Status(rawValue: try c.decode(String.self, forKey: .status)) else {
            throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "Something this app doesn't know")
        }
        self.kind = kind
        self.status = status
        name = c.text(.name) ?? key
        about = c.text(.about)
        pages = c.list(.pages)
        goal = c.text(.goal)
        weeks = c.count(.weeks)
        versions = c.list(.versions)
        started = c.date(.started)
        ends = c.date(.ends)
        ended = c.date(.ended)
        outcome = c.text(.outcome)
        outcomeCode = c.text(.outcomeCode).map { Outcome(rawValue: $0) ?? .other }
        version = c.number(.version).flatMap { Int64(exactly: $0) }
    }

    public var isOn: Bool { status == .live }

    /// How many visitors get a flag, or a test's new version.
    public var share: Double { versions.count > 1 ? versions[1].share : 0 }

    /// A test that was decided lately, which somebody may not have seen yet.
    public func isNews(at now: Date = .now) -> Bool {
        guard kind == .test, status == .ended, outcomeCode?.isDecided == true, let ended else { return false }
        return now.timeIntervalSince(ended) < 7 * 86_400
    }
}

/// How a test went, or goes.
public struct TestReport: Decodable, Sendable, Hashable {
    public enum State: String, Sendable, Hashable { case running, waiting, decided, stopped, harm, gone }
    public enum Verdict: String, Sendable, Hashable {
        case new, original, none, mixed, untrusted
        case tooFew = "too_few"
    }

    public struct Version: Decodable, Sendable, Hashable, Identifiable {
        public let name: String
        public let visitors: Int
        /// Nil while the test runs: an early lead is mostly chance.
        public let conversions: Int?
        public let rate: Double?
        public let money: Double?
        public let moneyPerVisitor: Double?
        public var id: String { name }

        enum CodingKeys: String, CodingKey {
            case name, visitors, conversions, rate, money
            case moneyPerVisitor = "money_per_visitor"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name)
            visitors = c.count(.visitors) ?? 0
            conversions = c.count(.conversions)
            rate = c.number(.rate)
            money = c.number(.money)
            moneyPerVisitor = c.number(.moneyPerVisitor)
        }

        private init(name: String, visitors: Int) {
            (self.name, self.visitors) = (name, visitors)
            (conversions, rate, money, moneyPerVisitor) = (nil, nil, nil, nil)
        }

        fileprivate var onlyVisitors: Version { Version(name: name, visitors: visitors) }
    }

    public struct Difference: Decodable, Sendable, Hashable {
        /// 0.67 is 67% more. Of money it's an amount per visitor, in minor units.
        public let change: Double?
        public let low: Double?
        public let high: Double?

        enum CodingKeys: String, CodingKey { case change, low, high }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            change = c.number(.change)
            low = c.number(.low)
            high = c.number(.high)
        }
    }

    public let state: State
    public let verdict: Verdict?
    public let answer: String
    public let advice: String
    /// Refunds can still change it until `final`.
    public let isEarly: Bool
    public let decides: Date?
    public let final: Date?
    /// The website has no cookies, so visits are counted instead of visitors.
    public let countsVisits: Bool
    public let versions: [Version]
    /// Of both versions together, while the test runs.
    public let conversions: Int?
    public let difference: Difference?
    public let moneyDifference: Difference?
    /// What to know about the numbers, in sentences to show.
    public let warnings: [String]
    /// Purchases decide, and this person can't see revenue.
    public let isHidden: Bool

    enum CodingKeys: String, CodingKey {
        case state, verdict, answer, advice, versions, conversions, difference, counts, warnings, hidden
        case isEarly = "early"
        case decides = "decides_at"
        case final = "final_at"
        case moneyDifference = "money_difference"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let state = State(rawValue: try c.decode(String.self, forKey: .state)) else {
            throw DecodingError.dataCorruptedError(forKey: .state, in: c, debugDescription: "A state this app doesn't know")
        }
        self.state = state
        verdict = c.text(.verdict).flatMap(Verdict.init)
        answer = c.text(.answer) ?? ""
        advice = c.text(.advice) ?? ""
        isEarly = c.flag(.isEarly)
        decides = c.date(.decides)
        final = c.date(.final)
        countsVisits = c.text(.counts) == "visits"
        // Whatever a server sends, a running test doesn't say who's ahead.
        let isOver = state != .running && state != .waiting
        versions = c.list(.versions, of: Version.self).map { isOver ? $0 : $0.onlyVisitors }
        conversions = c.count(.conversions)
        difference = isOver ? c.part(.difference) : nil
        moneyDifference = isOver ? c.part(.moneyDifference) : nil
        warnings = c.list(.warnings)
        isHidden = c.flag(.hidden)
    }

    public var isOver: Bool { state != .running && state != .waiting }
}

public struct TestDetail: Decodable, Sendable, Hashable {
    /// What somebody can do with it now.
    public enum Step: String, Sendable, Hashable, CaseIterable { case stop, on, off }

    /// What to ask before it happens, in the server's words.
    public struct Question: Decodable, Sendable, Hashable {
        public let title: String
        public let text: String
        public let button: String
    }

    private struct Questions: Decodable {
        let stop: Question?
        let on: Question?
        let off: Question?
    }

    public let test: SiteTest
    /// Nil for flags and drafts.
    public let report: TestReport?
    /// Nil when nothing can be done, or not by this person.
    public let step: Step?
    public let question: Question?

    enum CodingKeys: String, CodingKey { case test, report, ask }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        test = try c.decode(SiteTest.self, forKey: .test)
        report = c.part(.report)
        let asks: Questions? = c.part(.ask)
        let isFlag = test.kind == .flag
        if isFlag, let on = asks?.on { (step, question) = (.on, on) } else if isFlag, let off = asks?.off { (step, question) = (.off, off) } else if !isFlag, let stop = asks?.stop { (step, question) = (.stop, stop) } else { (step, question) = (nil, nil) }
    }
}
