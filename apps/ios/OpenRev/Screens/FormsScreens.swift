import OpenRevKit
import SwiftUI

/// Forms that ask visitors something.
struct FormsScreen: View {
    @Environment(Watch.self) private var watch

    var body: some View {
        ReportPage(
            reading: watch.forms, title: "Forms",
            explanation: String(localized: "Ask your visitors one question, or a few. The answers show here, next to what OpenRev measures.")
        ) {
            Card {
                CardContent(reading: watch.forms, height: 200) { forms in
                    if forms.items.isEmpty {
                        EmptyReport(title: "No forms yet", symbol: AppSection.forms.symbol, text: String(localized: "Owners and admins of this website can make one in the dashboard."))
                    } else {
                        Lined(items: forms.items) { form in
                            LinkRow(route: .form(id: form.id, name: form.name)) { FormRow(form: form) }.accessibilityIdentifier("form-\(form.name)")
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("forms")
    }
}

extension FormSummary.Status {
    fileprivate var title: LocalizedStringResource {
        switch self {
        case .draft: "Draft"
        case .live: "Live"
        case .paused: "Paused"
        }
    }
}

extension FormSummary.Trigger {
    fileprivate var title: String {
        switch self {
        case .sale: String(localized: "After a sale")
        case .seconds: String(localized: "After some seconds")
        case .scroll: String(localized: "Down the page")
        case .click: String(localized: "With a click")
        case .leave: String(localized: "When someone leaves")
        case .code: String(localized: "From your code")
        }
    }
}

private struct FormRow: View {
    let form: FormSummary
    @Environment(\.formats) private var formats

    private var details: String {
        var parts = [form.trigger?.title, form.questions == 1 ? String(localized: "1 question") : String(localized: "\(form.questions) questions")].compactMap { $0 }
        if !form.isHidden { parts.append(form.responses == 1 ? String(localized: "1 answer") : String(localized: "\(formats.count(form.responses)) answers")) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(form.name).font(.subheadline.weight(.medium)).multilineTextAlignment(.leading)
            Badge(text: form.status.title, color: form.status == .live ? .money : .secondary)
            Text(details).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.leading)
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - One form

struct FormScreen: View {
    private enum Part: Hashable { case results, answers }
    let id: String
    let name: String
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @State private var reading = Reading<FormResults>()
    @State private var part: Part = .results
    @State private var period: Period = .allTime
    @State private var writtenOnly = false

    private var currency: String { reading.currency ?? site.currency }

    /// What single people wrote isn't for everyone. Older servers don't say, and refuse.
    private var canRead: Bool { reading.value?.canReadAnswers ?? true }

    var body: some View {
        ReportPage(reading: reading, title: "\(reading.value?.form.name ?? name)") {
            if canRead {
                Picker("Show", selection: $part) {
                    Text("Results").tag(Part.results)
                    Text("Single answers").tag(Part.answers)
                }
                .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 420)
                .accessibilityIdentifier("form-part")
            }
            switch part {
            case .results: results
            case .answers: FormAnswers(id: id, questions: reading.value?.questions ?? [], writtenOnly: $writtenOnly)
            }
        }
        .reading(reading, .formResults(id, site.scope(period)))
        .onChange(of: canRead) { if !canRead { part = .results } }
        .accessibilityIdentifier("form")
    }

    @ViewBuilder private var results: some View {
        OwnPeriod(periods: [.allTime, .last12Months, .last90Days, .last30Days], chosen: $period)
        if let report = reading.value {
            Group {
                if report.isHidden { Hint(String(localized: "Only buyers get this form, so how many answered is a number of customers. You see shares, without counts.")).padding(.horizontal, 4) }
                if let totals = report.totals { summary(totals) }
                if report.isEarly, let people = report.totals?.people, people > 0 {
                    Hint(people == 1
                        ? String(localized: "It's too early to compare: 1 person has answered. Wait for at least 30.")
                        : String(localized: "It's too early to compare: \(people) people have answered. Wait for at least 30."))
                    .padding(.horizontal, 4)
                }
                if report.totals?.people == 0 {
                    Card {
                        EmptyReport(
                            title: period == .allTime ? "No answers yet" : "No answers in this time", symbol: AppSection.forms.symbol,
                            text: report.form.status == .live ? String(localized: "They show here as soon as someone answers.") : String(localized: "Nobody sees this form until it's live."))
                    }
                } else {
                    Columns { ForEach(report.questions) { question($0, report) } }
                    Hint(footer(report)).padding(.horizontal, 4)
                }
            }
            .outdated(reading.isOutdated)
        } else {
            Card { CardContent(reading: reading, height: 420) { _ in EmptyView() } }
        }
    }

    private func footer(_ report: FormResults) -> String {
        let once = String(localized: "Everyone counts once, with their latest answer.")
        guard app.seesRevenue(site), report.totals?.revenue != nil else { return once }
        return once + " " + String(localized: "Revenue is everything these people ever paid, less refunds, as far as OpenRev could link their payments to a visitor. Someone who picks two options is in both rows, so rows can add up to more than the total. “Bought after” are people who bought something after they answered. Renewals don't count.")
    }

    private func summary(_ totals: FormResults.Totals) -> some View {
        var facts = [Fact("Shown", formats.count(totals.shown)), Fact("People who answered", formats.count(totals.people))]
        if let customers = totals.customers {
            facts.append(Fact("Customers", totals.people > 0 ? "\(formats.count(customers)) (\(formats.percent(Double(customers) / Double(totals.people), decimals: 0)))" : formats.count(customers)))
        }
        if app.seesRevenue(site), let revenue = totals.revenue { facts.append(Fact("Revenue", formats.money(revenue, currency))) }
        return Card { Facts(facts, width: 130) }
    }

    private func share(_ value: Double) -> String { value > 0 && value < 0.01 ? "<\(formats.percent(0.01, decimals: 0))" : formats.percent(value, decimals: 0) }

    private func question(_ question: FormResults.Question, _ report: FormResults) -> some View {
        Card {
            VStack(alignment: .leading, spacing: 2) {
                Text(question.title).font(.headline).accessibilityAddTraits(.isHeader)
                let facts = [
                    question.isGone ? String(localized: "Not asked any more") : nil,
                    question.people.map { $0 == 1 ? String(localized: "1 person") : String(localized: "\(formats.count($0)) people") },
                    question.average.map { String(localized: "\($0.formatted(.number.precision(.fractionLength(0...1)))) on average") },
                    question.recommendation.map { String(localized: "\($0 > 0 ? "+" : "")\($0) recommendation score (NPS)") },
                ].compactMap { $0 }
                if !facts.isEmpty { Text(facts.joined(separator: " · ")).font(.footnote).foregroundStyle(.secondary) }
            }
            ForEach(question.rows) { row($0) }
            if let written = question.written, written > 0 {
                HStack {
                    Text(written == 1 ? "1 person wrote something." : "\(formats.count(written)) people wrote something.").font(.footnote).foregroundStyle(.secondary)
                    Spacer(minLength: 8)
                    if canRead, app.seesRevenue(site) {
                        Button("Read it") {
                            writtenOnly = true
                            part = .answers
                        }
                        .font(.footnote.weight(.medium))
                    }
                }
            } else if question.rows.isEmpty {
                EmptyNote("No answers yet.")
            }
            if !question.tracked.isEmpty { Divider(); tracked(question) }
        }
    }

    private func row(_ row: FormResults.Question.Row) -> some View {
        var facts = [String]()
        if let people = row.people { facts.append(people == 1 ? String(localized: "1 person") : String(localized: "\(formats.count(people)) people")) }
        if let customers = row.customers { facts.append(Phrase.customers(customers, formats)) }
        if let bought = row.boughtAfter, bought > 0 { facts.append(String(localized: "\(formats.count(bought)) bought after")) }
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(row.isGone ? String(localized: "\(row.label) (removed)") : row.label).font(.subheadline)
                Spacer(minLength: 8)
                if app.seesRevenue(site), let revenue = row.revenue, revenue != 0 { Text(formats.money(revenue, currency)).font(.footnote.weight(.medium)).foregroundStyle(Color.money) }
                Text(share(row.share)).font(.subheadline.weight(.semibold))
            }
            .monospacedDigit()
            ShareBar(share: row.share)
            if !facts.isEmpty { FactsLine(facts: facts).font(.footnote).foregroundStyle(.secondary) }
        }
        .accessibilityElement(children: .combine)
    }

    /// What people said, next to where OpenRev saw them come from.
    private func tracked(_ question: FormResults.Question) -> some View {
        let rows = question.tracked
        let options = rows.reduce(into: [String]()) { if !$0.contains($1.option) { $0.append($1.option) } }
        return VStack(alignment: .leading, spacing: 10) {
            Text("Said and tracked").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
            ForEach(options, id: \.self) { option in
                let sources = rows.filter { $0.option == option }
                VStack(alignment: .leading, spacing: 3) {
                    Text("Said: \(question.label(of: option))").font(.footnote.weight(.medium))
                    ForEach(Array(sources.prefix(3).enumerated()), id: \.offset) { _, row in
                        HStack(alignment: .firstTextBaseline) {
                            Text("Tracked: \(source(row))")
                            Spacer(minLength: 8)
                            Text([Phrase.customers(row.customers, formats), formats.money(row.revenue, currency)].joined(separator: " · ")).monospacedDigit().layoutPriority(1)
                        }
                        .font(.footnote).foregroundStyle(.secondary)
                    }
                    if sources.count > 3 { Text(sources.count == 4 ? "1 more source" : "\(sources.count - 3) more sources").font(.footnote).foregroundStyle(.secondary) }
                }
                .accessibilityElement(children: .combine)
            }
            Hint(String(localized: "The same people's sales, by the source OpenRev measured. Often both are true: someone hears a podcast, then searches for your name. The answers don't change your reports."))
        }
    }

    private func source(_ row: FormResults.Question.Tracked) -> String {
        switch row.state {
        case .traced: row.source ?? String(localized: "Direct")
        case .byHand: String(localized: "Set by hand")
        case .none: String(localized: "No source")
        }
    }
}

/// A period of a screen's own: what the reports are about would be too short.
struct OwnPeriod: View {
    let periods: [Period]
    @Binding var chosen: Period

    var body: some View {
        HStack {
            Menu {
                Picker("Period", selection: $chosen) { ForEach(periods, id: \.self) { Text($0.title).tag($0) } }
            } label: {
                Label(chosen.title, systemImage: "calendar").font(.subheadline.weight(.medium))
            }
            .buttonStyle(.bordered).buttonBorderShape(.capsule)
            .accessibilityIdentifier("own-period")
            Spacer(minLength: 0)
        }
    }
}

// MARK: - Single answers

private struct FormAnswers: View {
    let id: String
    let questions: [FormResults.Question]
    @Binding var writtenOnly: Bool
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @State private var first = Reading<Rows<FormResponse>>()
    /// The pages after the first, and where the next one starts.
    @State private var older: [FormResponse] = []
    @State private var next: String?
    @State private var isReading = false
    @State private var problem: LoadProblem?

    private func title(_ id: String) -> String? { questions.first { $0.id == id }?.title }

    private func details(_ response: FormResponse) -> String {
        [
            formats.dateAndTime(response.date, in: site.timeZone), response.path, response.source.map { String(localized: "from \(SourceName.of($0, channel: response.channel))") },
            response.isComplete ? nil : String(localized: "not finished"),
        ].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Picker("Show", selection: $writtenOnly) {
            Text("All").tag(false)
            Text("With text").tag(true)
        }
        .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 320)
        Card {
            CardContent(reading: first, height: 420) { page in
                if page.items.isEmpty {
                    EmptyNote(writtenOnly ? "Nobody wrote anything yet." : "No answers yet.")
                } else {
                    Lined(items: page.items + older) { answer($0) }
                    if let problem {
                        ListProblem(problem: problem) { Task { await more() } }
                    } else if next != nil {
                        Button { Task { await more() } } label: {
                            HStack(spacing: 8) {
                                if isReading { ProgressView() }
                                Text("Show more")
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered).disabled(isReading).accessibilityIdentifier("more-answers")
                    }
                }
            }
        }
        .reading(first, .formAnswers(id, websiteID: site.websiteID, writtenOnly: writtenOnly))
        .onChange(of: first.loaded?.date, initial: true) {
            older = []
            problem = nil
            next = first.loaded?.report.next
        }
        .accessibilityIdentifier("form-answers")
    }

    private func answer(_ response: FormResponse) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(response.answers.enumerated()), id: \.offset) { _, answer in
                VStack(alignment: .leading, spacing: 2) {
                    if let title = title(answer.question) { Text(title).font(.footnote).foregroundStyle(.secondary) }
                    let picked = (answer.score.map { [$0.formatted()] } ?? []) + answer.picked
                    if !picked.isEmpty { Text(picked.joined(separator: ", ")).font(.subheadline.weight(.medium)) }
                    if let text = answer.text { Text(text).font(.subheadline).textSelection(.enabled) }
                }
            }
            Text(details(response)).font(.footnote).foregroundStyle(.secondary)
            if let visitor = response.visitorID {
                NavigationLink("See the visitor", value: Route.visitor(id: visitor, name: VisitorName.of(id: visitor, name: nil, email: nil))).font(.footnote.weight(.medium))
            }
        }
    }

    private func more() async {
        guard !isReading, let cursor = next else { return }
        let asked = first.loaded?.date
        isReading = true
        problem = nil
        defer { isReading = false }
        do {
            let page = try await site.client.load(.formAnswers(id, websiteID: site.websiteID, writtenOnly: writtenOnly, before: cursor))
            // The list may be another by now.
            guard first.loaded?.date == asked else { return }
            let known = Set((first.value?.items ?? []).map(\.id) + older.map(\.id))
            older += page.value.items.filter { !known.contains($0.id) }
            next = page.report.next
        } catch let found as LoadProblem {
            if first.loaded?.date == asked { problem = found }
        } catch {}
    }
}
