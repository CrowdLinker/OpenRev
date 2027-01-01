import Foundation

extension OpenRev {
    /// A form, as you made it in the dashboard.
    public struct Form: Decodable, Sendable, Identifiable, Equatable {
        public let id: String
        public let version: Int
        public let questions: [Question]
        public let words: Words
        public let look: Look
        let paint: Paint
        let when: When
        let `repeat`: String

        public struct Question: Decodable, Sendable, Identifiable, Equatable {
            public let id: String
            public let type: Kind
            public let title: String
            public let hint: String
            /// It can be skipped.
            public let optional: Bool
            public let options: [Option]
            /// Offers "Other" too, with a line of text: the choice "other".
            public let other: Bool
            /// The options come in another order each time.
            public let shuffle: Bool
            /// What the lowest and the highest score mean.
            public let low: String
            public let high: String
        }
        /// `one` and `many`: pick from the options. `stars`: 1 to 5. `score`: 0 to 10. `short` and `long`: text.
        public enum Kind: String, Decodable, Sendable { case one, many, stars, score, short, long }
        public struct Option: Decodable, Sendable, Identifiable, Equatable {
            public let id: String
            public let label: String
        }
        public struct Words: Decodable, Sendable, Equatable { public let next, send, skip, other, close, thanks: String }
        public struct Look: Decodable, Sendable, Equatable {
            /// "auto", "light" or "dark".
            public let theme: String
            /// The color, as #rrggbb.
            public let color: String
            public let credit: Bool
        }
        /// The color on a light and a dark card: for lines, for areas, and to write on those.
        struct Paint: Decodable, Sendable, Equatable { let light, dark: [String] }
        struct When: Decodable, Sendable, Equatable { let on: String }
    }

    /// An answer to one question of a form.
    public struct FormAnswer: Sendable, Equatable {
        let question: String
        var choices: [String]?
        var score: Int?
        var text: String?

        /// The ids of the options they picked, or "other" with its text.
        public static func choices(_ question: String, _ options: [String], other: String? = nil) -> FormAnswer {
            FormAnswer(question: question, choices: options, text: other)
        }
        /// 1 to 5 stars, or a score from 0 to 10.
        public static func score(_ question: String, _ score: Int) -> FormAnswer { FormAnswer(question: question, score: score) }
        public static func text(_ question: String, _ text: String) -> FormAnswer { FormAnswer(question: question, text: text) }

        var json: JSON {
            var fields: [String: JSON] = ["q": .string(question)]
            fields["choices"] = choices.map { .array($0.map(JSON.string)) }
            fields["score"] = score.map(JSON.int)
            fields["text"] = text.map { .string(String($0.prefix(2000))) }
            return .object(fields)
        }
    }

    /// What came of a form.
    public enum FormResult: Sendable {
        /// They got to the end.
        case answered
        /// They closed it. What they answered until then is sent.
        case closed
        /// They answered it before, so nothing was shown.
        case alreadyAnswered
        /// Nothing was shown: the form isn't live, there's no network, or they opted out.
        case unavailable
    }

    /// A live form to draw yourself, or nil if there is nothing to ask. It counts as shown. In SwiftUI, `.openRevForm`
    /// shows it in a sheet.
    public static func getForm(_ id: String) async -> Form? {
        guard case .show(let form) = await findForm(id) else { return nil }
        client?.countForm(form)
        return form
    }

    /// The answers to a form from `getForm`. False if they weren't taken, for example because they answered before.
    /// `completed: false` is for someone who stopped halfway.
    @discardableResult
    public static func sendAnswers(_ id: String, _ answers: [FormAnswer], completed: Bool = true) async -> Bool {
        guard let client else { return false }
        return await withCheckedContinuation { done in client.answer(id, answers, completed: completed) { done.resume(returning: $0) } }
    }

    static func findForm(_ id: String) async -> FormToShow {
        guard let client else { return .unavailable }
        return await withCheckedContinuation { done in client.findForm(id) { done.resume(returning: $0) } }
    }
}

enum FormToShow: Sendable, Equatable {
    case show(OpenRev.Form)
    case answered
    case unavailable
}

/// Which forms were answered, and in which visit. Nothing that was written. The Kotlin SDK's Forms.kt is the same, and
/// both run packages/sdk-cases/forms.json.
struct AnsweredForms: Codable, Sendable, Equatable {
    struct Last: Codable, Sendable, Equatable {
        var visit: String
        /// False: they closed it halfway.
        var done: Bool
    }
    var forms: [String: Last] = [:]

    /// Whether OpenRev would refuse another answer. What was left halfway can be finished in the same visit.
    func isOver(_ form: OpenRev.Form, visit: String) -> Bool {
        guard let last = forms[form.id] else { return false }
        let same = last.visit == visit
        return form.repeat == "visit" ? same && last.done : !same || last.done
    }
}

extension OpenRev.Form {
    /// The form with this id in the answer of /api/forms. One form that this version of the SDK can't read doesn't
    /// take the others with it. OpenRev before 0.7.0 doesn't know forms for apps, and gives the website's.
    static func find(_ id: String, in data: Data) -> OpenRev.Form? {
        struct Maybe: Decodable {
            let form: OpenRev.Form?
            init(from decoder: any Decoder) throws { form = try? OpenRev.Form(from: decoder) }
        }
        struct All: Decodable { let forms: [Maybe] }
        return (try? JSONDecoder().decode(All.self, from: data))?.forms.compactMap(\.form).first { $0.id == id && $0.when.on == "app" }
    }
}

extension OpenRev.Form.Question {
    /// The id of the option "Other", which has a line of text.
    static let otherId = "other"

    /// What can be picked: the options, mixed if the form says so, then "Other"; or the numbers of a scale.
    func offered(other label: String) -> [OpenRev.Form.Option] {
        switch type {
        case .stars: return (1...5).map { .init(id: String($0), label: String($0)) }
        case .score: return (0...10).map { .init(id: String($0), label: String($0)) }
        case .short, .long: return []
        case .one, .many:
            let options = shuffle ? options.shuffled() : options
            return other ? options + [.init(id: Self.otherId, label: label)] : options
        }
    }

    /// What someone picked and wrote, as an answer. Nil while there is none.
    func answer(picked: [String], text: String) -> OpenRev.FormAnswer? {
        let written = text.contains { !$0.isWhitespace }
        switch type {
        case .short, .long: return written ? .text(id, text) : nil
        case .stars, .score: return picked.first.flatMap(Int.init).map { .score(id, $0) }
        case .one, .many: return picked.isEmpty ? nil : .choices(id, picked, other: written && picked.contains(Self.otherId) ? text : nil)
        }
    }
}
