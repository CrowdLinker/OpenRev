import Foundation

/// A form that asks visitors something. Forms are made in the dashboard; the app reads what people answered.
public struct FormSummary: Decodable, Sendable, Hashable, Identifiable {
    public enum Status: String, Sendable, Hashable { case draft, live, paused }
    /// What opens it.
    public enum Trigger: String, Sendable, Hashable { case sale, seconds, scroll, click, leave, code }

    public let id: String
    public let name: String
    public let status: Status
    public let trigger: Trigger?
    public let questions: Int
    public let shown: Int
    public let responses: Int
    /// Only buyers are asked, and this person can't see revenue: then counts would tell of sales.
    public let isHidden: Bool

    enum CodingKeys: String, CodingKey {
        case id, name, status, questions, shown, responses
        case trigger = "on"
        case isHidden = "hidden"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = c.text(.name) ?? ""
        status = c.text(.status).flatMap(Status.init) ?? .draft
        trigger = c.text(.trigger).flatMap(Trigger.init)
        questions = c.count(.questions) ?? 0
        shown = c.count(.shown) ?? 0
        responses = c.count(.responses) ?? 0
        isHidden = c.flag(.isHidden)
    }
}

public struct FormResults: Decodable, Sendable {
    public struct Form: Decodable, Sendable, Hashable {
        public let id: String
        public let name: String
        public let status: FormSummary.Status
        public let trigger: FormSummary.Trigger?

        enum CodingKeys: String, CodingKey {
            case id, name, status
            case trigger = "on"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = c.text(.id) ?? ""
            name = c.text(.name) ?? ""
            status = c.text(.status).flatMap(FormSummary.Status.init) ?? .draft
            trigger = c.text(.trigger).flatMap(FormSummary.Trigger.init)
        }
    }

    public struct Totals: Decodable, Sendable, Hashable {
        public let shown: Int
        public let people: Int
        public let responses: Int
        public let customers: Int?
        public let revenue: Double?

        enum CodingKeys: String, CodingKey { case shown, people, responses, customers, revenue }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            shown = c.count(.shown) ?? 0
            people = c.count(.people) ?? 0
            responses = c.count(.responses) ?? 0
            customers = c.count(.customers)
            revenue = c.number(.revenue)
        }
    }

    public struct Question: Decodable, Sendable, Hashable, Identifiable {
        public enum Kind: String, Sendable, Hashable { case one, many, stars, score, short, long }

        /// An option or a score.
        public struct Row: Decodable, Sendable, Hashable, Identifiable {
            public let id: String
            public let label: String
            /// Of the people who answered, from 0 to 1.
            public let share: Double
            /// It isn't offered any more.
            public let isGone: Bool
            public let people: Int?
            public let customers: Int?
            public let revenue: Double?
            public let boughtAfter: Int?

            enum CodingKeys: String, CodingKey {
                case id, label, share, people, customers, revenue
                case isGone = "gone"
                case boughtAfter = "bought_after"
            }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                label = c.text(.label) ?? ""
                id = c.text(.id) ?? label
                share = c.number(.share) ?? 0
                isGone = c.flag(.isGone)
                people = c.count(.people)
                customers = c.count(.customers)
                revenue = c.number(.revenue)
                boughtAfter = c.count(.boughtAfter)
            }
        }

        /// Where OpenRev says the sales of the people with one answer came from.
        public struct Tracked: Decodable, Sendable, Hashable {
            public enum State: String, Sendable, Hashable {
                case traced, none
                case byHand = "by_hand"
            }
            /// The option.
            public let option: String
            public let state: State
            /// Nil for visits without a source.
            public let source: String?
            public let customers: Int
            public let revenue: Double

            enum CodingKeys: String, CodingKey {
                case state, source, customers, revenue
                case option = "id"
            }

            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                option = c.text(.option) ?? ""
                state = c.text(.state).flatMap(State.init) ?? .none
                source = c.text(.source)
                customers = c.count(.customers) ?? 0
                revenue = c.number(.revenue) ?? 0
            }
        }

        public let id: String
        /// Nil for a kind this app doesn't know yet.
        public let kind: Kind?
        public let title: String
        public let isGone: Bool
        public let people: Int?
        /// How many wrote something.
        public let written: Int?
        public let rows: [Row]
        public let average: Double?
        /// The share of 9 and 10, less that of 0 to 6: from -100 to 100.
        public let recommendation: Int?
        public let tracked: [Tracked]

        public var isText: Bool { kind == .short || kind == .long }
        public var isScale: Bool { kind == .stars || kind == .score }

        enum CodingKeys: String, CodingKey {
            case id, title, people, written, rows, average, tracked
            case kind = "type"
            case isGone = "gone"
            case recommendation = "nps"
        }

        /// What `Tracked.option` stands for, in the form's words.
        public func label(of option: String) -> String { rows.first { $0.id == option }?.label ?? option }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            kind = c.text(.kind).flatMap(Kind.init)
            title = c.text(.title) ?? ""
            isGone = c.flag(.isGone)
            people = c.count(.people)
            written = c.count(.written)
            rows = c.list(.rows)
            average = c.number(.average)
            recommendation = c.count(.recommendation)
            tracked = c.list(.tracked)
        }
    }

    public let form: Form
    public let questions: [Question]
    /// Nil for people who only get shares.
    public let totals: Totals?
    /// Too few people to compare the answers.
    public let isEarly: Bool
    public let isHidden: Bool
    /// Whether this person may read what single visitors answered. Nil from servers that don't say.
    public let canReadAnswers: Bool?

    enum CodingKeys: String, CodingKey {
        case form, questions, totals
        case canReadAnswers = "can_read_answers"
        case isEarly = "early"
        case isHidden = "hidden"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        form = try c.decode(Form.self, forKey: .form)
        questions = c.list(.questions)
        totals = c.part(.totals)
        isEarly = c.flag(.isEarly)
        isHidden = c.flag(.isHidden)
        canReadAnswers = c.number(.canReadAnswers).map { $0 != 0 }
    }
}

/// What one visitor answered.
public struct FormResponse: Decodable, Sendable, Hashable, Identifiable {
    public struct Answer: Decodable, Sendable, Hashable {
        public let question: String
        public let picked: [String]
        public let score: Double?
        /// Exactly what the visitor wrote.
        public let text: String?

        enum CodingKeys: String, CodingKey { case question, picked, score, text }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            question = c.text(.question) ?? ""
            picked = c.list(.picked)
            score = c.number(.score)
            text = c.text(.text)
        }
    }

    public let id: String
    public let date: Date
    public let isComplete: Bool
    public let path: String?
    public let source: String?
    public let channel: String?
    public let visitorID: String?
    public let answers: [Answer]

    enum CodingKeys: String, CodingKey {
        case id, path, source, channel, answers
        case date = "ts"
        case isComplete = "completed"
        case visitorID = "visitor_id"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        date = Date(timeIntervalSince1970: try c.decode(Double.self, forKey: .date) / 1000)
        isComplete = c.flag(.isComplete)
        path = c.text(.path)
        source = c.text(.source)
        channel = c.text(.channel)
        visitorID = c.text(.visitorID)
        answers = c.list(.answers)
    }
}
