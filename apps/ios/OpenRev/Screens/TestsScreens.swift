import OpenRevKit
import SwiftUI

/// The website's A/B tests and feature flags.
struct TestsScreen: View {
    private enum Kind: Hashable { case tests, flags }
    @Environment(Watch.self) private var watch
    @State private var kind: Kind = .tests

    var body: some View {
        ReportPage(
            reading: watch.tests, title: "Tests",
            explanation: kind == .tests
                ? String(localized: "Half of your visitors see a new version. After a few weeks, you know which one is better.")
                : String(localized: "Turn something on for a share of your visitors, and for everyone when it works.")
        ) {
            Picker("Show", selection: $kind) {
                Text("A/B tests").tag(Kind.tests)
                Text("Feature flags").tag(Kind.flags)
            }
            .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 420)
            .accessibilityIdentifier("tests-kind")
            Card {
                CardContent(reading: watch.tests, height: 300) { all in
                    let shown = all.items.filter { ($0.kind == .flag) == (kind == .flags) }
                    if shown.isEmpty {
                        if kind == .tests {
                            EmptyReport(title: "No tests yet", symbol: AppSection.tests.symbol, text: String(localized: "Try another headline or picture. Tests are made in the dashboard, by pointing at it on your page."))
                        } else {
                            EmptyReport(title: "No flags yet", symbol: "flag", text: String(localized: "Flags are for developers: your code asks whether to show something. They're made in the dashboard."))
                        }
                    } else {
                        Lined(items: shown) { test in
                            LinkRow(route: .test(key: test.key, name: test.name)) { TestRow(test: test) }.accessibilityIdentifier("test-\(test.key)")
                        }
                    }
                }
            }
            if watch.tests.value?.items.contains(where: { $0.canBeChanged }) == true, !watch.canChange { PairAgain() }
        }
        .accessibilityIdentifier("tests")
    }
}

/// Where a change could be made, if this device were allowed to.
private struct PairAgain: View {
    var body: some View {
        Hint(String(localized: "This device can only look. To stop tests and turn flags on or off from here, an owner or admin of the website can pair it again with “May stop tests and turn flags on or off” ticked."))
            .padding(.horizontal, 4)
            .accessibilityIdentifier("pair-again")
    }
}

extension SiteTest {
    /// A test can only be stopped, a flag turned on and off.
    var canBeChanged: Bool { kind == .flag ? status == .draft || status == .live : status == .live }

    fileprivate var badge: (LocalizedStringResource, Color) {
        switch status {
        case .draft: kind == .flag ? ("Off", .secondary) : ("Draft", .secondary)
        case .live: kind == .flag ? ("On", .money) : ("Running", .money)
        case .ended: ("Over", .secondary)
        case .kept: ("New version for everyone", .brand)
        }
    }

    fileprivate var onPages: String {
        switch pages.count {
        case 0: String(localized: "Every page")
        case 1: pages[0]
        case 2: String(localized: "\(pages[0]) and \(pages[1])")
        default: String(localized: "\(pages[0]) and \(pages.count - 1) more")
        }
    }
}

private struct TestRow: View {
    let test: SiteTest
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats

    private var details: String {
        if test.kind == .flag { return String(localized: "\(formats.percent(test.share)) of visitors") }
        return [test.onPages, test.goal.map { String(localized: "Goal: \($0)") } ?? String(localized: "Purchases")].joined(separator: " · ")
    }

    private var when: String? {
        guard test.kind == .test else { return nil }
        if test.isOn, let end = test.ends { return String(localized: "Until \(formats.shortDay(end, in: site.timeZone))") }
        if let end = test.ended { return [test.outcome, String(localized: "Ended \(formats.shortDay(end, in: site.timeZone))")].compactMap { $0 }.joined(separator: " · ") }
        return test.weeks.map { String(localized: "\($0) weeks") }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(test.name).font(.subheadline.weight(.medium)).multilineTextAlignment(.leading)
            Badge(text: test.badge.0, color: test.badge.1)
            Text(details).font(.footnote).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            if let when { Text(when).font(.footnote).foregroundStyle(.secondary).lineLimit(2).multilineTextAlignment(.leading) }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - One of them

struct TestScreen: View {
    let key: String
    let name: String
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @Environment(Watch.self) private var watch
    @Environment(WindowModel.self) private var window
    @State private var reading = Reading<TestDetail>()
    @State private var isAsking = false
    @State private var isBusy = false
    @State private var problem: LoadProblem?

    private func day(_ date: Date) -> String { formats.shortDay(date, in: site.timeZone) }

    var body: some View {
        ReportPage(reading: reading, title: "\(reading.value?.test.name ?? name)") {
            if let detail = reading.value {
                if detail.test.status == .kept { Hint(String(localized: "Everyone gets the new version until you've built it into your website. Then show the original here again, in the dashboard.")).padding(.horizontal, 4) }
                if let report = detail.report { result(detail.test, report) }
                if detail.test.kind == .flag { flag(detail.test) }
                about(detail.test)
                if detail.test.canBeChanged { if reading.loaded?.report.canChange == true { change(detail.test) } else { PairAgain() } }
            } else {
                Card { CardContent(reading: reading, height: 420) { _ in EmptyView() } }
            }
        }
        .environment(\.currency, reading.currency)
        .reading(reading, .test(key, websiteID: site.websiteID))
        .onChange(of: reading.value?.test, initial: true) { _, test in if let test { app.opened(test) } }
        .accessibilityIdentifier("test")
    }

    // MARK: The result

    @ViewBuilder private func result(_ test: SiteTest, _ report: TestReport) -> some View {
        ForEach(notes(report), id: \.self) { text in
            Label { Text(text) } icon: { Image(systemName: "info.circle").foregroundStyle(.orange).accessibilityHidden(true) }
                .font(.footnote)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.12), in: .rect(cornerRadius: 14, style: .continuous))
        }
        Card {
            VStack(alignment: .leading, spacing: 6) {
                Text(report.answer).font(.system(.title2, design: .rounded, weight: .bold)).accessibilityAddTraits(.isHeader).accessibilityIdentifier("test-answer")
                Text(report.advice).font(.subheadline).foregroundStyle(.secondary)
            }
            if report.state == .harm || report.state == .gone, let ended = test.ended, let ends = test.ends {
                Hint(String(localized: "It stopped on \(day(ended)). The planned end was \(day(ends))."))
            }
            if report.state == .running, let started = test.started, let ends = test.ends { progress(started, ends) }
            if report.isEarly, report.state != .running, let final = report.final, test.goal == nil || report.versions.contains(where: { ($0.money ?? 0) != 0 }) {
                Hint(report.state == .decided
                    ? String(localized: "Early: refunds can still change this until \(day(final)). They can take a winner away, but not make one.")
                    : String(localized: "The numbers are early: refunds can still change this until \(day(final))."))
            }
        }
        if !report.isHidden, !report.versions.isEmpty {
            Columns(minimum: 260) { ForEach(report.versions) { version($0, test, report) } }
            if let count = report.conversions {
                Hint(test.goal.map { String(localized: "\(formats.count(count, compact: false)) of them reached “\($0)” so far, in both versions together. How many in each version shows at the end.") }
                    ?? String(localized: "\(formats.count(count, compact: false)) of them bought so far, in both versions together. How many in each version shows at the end."))
                .padding(.horizontal, 4)
            }
            if report.isOver, report.verdict != nil, report.verdict != .untrusted { differences(test, report) }
        }
    }

    private func notes(_ report: TestReport) -> [String] {
        var notes: [String] = []
        // Once it's decided, the answer says so.
        if report.hasProblem, report.verdict == nil { notes.append(String(localized: "Something is wrong with how the versions are shown or counted, so the result can't be trusted. The dashboard says what.")) }
        if let page = report.unwatched {
            notes.append(String(localized: "OpenRev can't open \(page) itself, so it only notices that the page is gone when several visitors keep getting an error there. Look at it now and then while visitors are sent there."))
        }
        if report.isConverting { notes.append(String(localized: "Older payments are still being converted to your new currency, so there are no amounts yet.")) }
        return notes
    }

    private func progress(_ started: Date, _ ends: Date) -> some View {
        let left = max(0, Int((ends.timeIntervalSinceNow / 86_400).rounded(.up)))
        return VStack(alignment: .leading, spacing: 6) {
            ShareBar(share: min(1, max(0.02, Date.now.timeIntervalSince(started) / max(1, ends.timeIntervalSince(started)))))
            HStack {
                Text("Since \(day(started))")
                Spacer(minLength: 8)
                Text(left == 1 ? "1 day left, until \(day(ends))" : "\(left) days left, until \(day(ends))").multilineTextAlignment(.trailing)
            }
            .font(.footnote).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    /// Side by side, with a bar each on the same scale. While the test runs there's no share: who's ahead by then is often chance.
    private func version(_ version: TestReport.Version, _ test: SiteTest, _ report: TestReport) -> some View {
        let isNew = version.name == "new"
        let won = report.verdict?.rawValue == version.name
        let color: Color = isNew ? .brand : .secondary
        let highest = report.versions.compactMap(\.rate).max() ?? 0
        return Card {
            HStack(alignment: .firstTextBaseline) {
                Text(isNew ? "New version" : "Original").font(.headline)
                Spacer(minLength: 8)
                if won { Badge(text: "Winner", color: .money) }
            }
            if let rate = version.rate {
                Text(formats.percent(rate, decimals: 2)).font(.system(.largeTitle, design: .rounded, weight: .bold)).monospacedDigit().foregroundStyle(won ? Color.money : .primary)
                ShareBar(share: highest > 0 ? rate / highest : 0, color: won ? .money : color, height: 12)
            }
            line(report.countsVisits ? "Visits" : "Visitors", formats.count(version.visitors, compact: false))
            if let count = version.conversions { line(test.goal.map { LocalizedStringResource("Reached “\($0)”") } ?? "Bought", formats.count(count, compact: false)) }
            if let money = version.money, report.versions.contains(where: { ($0.money ?? 0) != 0 }) {
                line("Paid, less refunds", formats.money(money, currency, .regular))
                if let each = version.moneyPerVisitor { line(report.countsVisits ? "Per visit" : "Per visitor", formats.money(each, currency, .exact)) }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("version-\(version.name)")
    }

    private var currency: String { reading.currency ?? site.currency }

    private func line(_ title: LocalizedStringResource, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).foregroundStyle(.secondary)
            Spacer(minLength: 12)
            Text(value).fontWeight(.medium).monospacedDigit().multilineTextAlignment(.trailing)
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }

    private func signed(_ value: Double) -> String { "\(value > 0 ? "+" : "")\(formats.percent((value * 100).rounded() / 100, decimals: 0))" }
    private func signedMoney(_ value: Double) -> String { "\(value > 0 ? "+" : "")\(formats.money(value, currency, .exact))" }

    private func differences(_ test: SiteTest, _ report: TestReport) -> some View {
        Card("New version against the original") {
            difference(test.goal == nil ? "Share who buy. This decides." : "Share who reach the goal. This decides.", report.difference, signed)
            if report.moneyDifference?.change != nil {
                Divider()
                difference(
                    report.countsVisits ? "Money per visit. It can only take a winner away." : "Money per visitor. It can only take a winner away.", report.moneyDifference, signedMoney)
                Hint(String(localized: "A few large orders can turn the money around, so it doesn't decide. Renewals don't count."))
            }
        }
    }

    private func difference(_ title: LocalizedStringResource, _ value: TestReport.Difference?, _ text: (Double) -> String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.footnote).foregroundStyle(.secondary)
            if let value, let change = value.change, let low = value.low, let high = value.high {
                Text("\(Text(text(change)).font(.title3.weight(.semibold))) likely between \(text(low)) and \(text(high))").font(.subheadline)
                LikelyRange(low: low, change: change, high: high)
            } else {
                Text("Too few to tell").font(.subheadline)
            }
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: A flag

    private func flag(_ test: SiteTest) -> some View {
        Card {
            HStack(alignment: .firstTextBaseline) {
                Text("Visitors who have it").font(.subheadline)
                Spacer(minLength: 8)
                Text(formats.percent(test.isOn ? test.share : 0)).font(.title2.weight(.semibold)).monospacedDigit()
            }
            .accessibilityElement(children: .combine)
            ShareBar(share: test.isOn ? test.share : 0, height: 12)
            Hint(test.isOn
                ? String(localized: "The flag is on.")
                : String(localized: "The flag is off, so nobody has it yet. When it's on, \(formats.percent(test.share)) of your visitors get it."))
        }
        .accessibilityIdentifier("flag-state")
    }

    // MARK: About it

    private func about(_ test: SiteTest) -> some View {
        Card("About") {
            if let about = test.about { Text(about).font(.subheadline) }
            line("Key in your code", test.key)
            if test.kind == .test {
                line("Pages", test.onPages)
                line("What decides", test.goal.map { String(localized: "Goal: \($0)") } ?? String(localized: "Purchases"))
                if let weeks = test.weeks { line("Length", String(localized: "\(weeks) weeks")) }
                if let started = test.started { line("Started", day(started)) }
                if let ended = test.ended { line("Ended", day(ended)) }
            }
        }
    }

    // MARK: Changes

    private struct Question {
        let title: LocalizedStringResource
        let text: String
        let button: LocalizedStringResource
    }

    private func question(_ test: SiteTest) -> Question {
        if test.kind == .test {
            return Question(
                title: "Stop the test",
                text: String(localized: "It ends without a result, and can't go on later. If the numbers just look good or bad so far, let it run: that often changes, and a test that does clear harm stops by itself."),
                button: "Stop it")
        }
        return test.isOn
            ? Question(title: "Turn the flag off", text: String(localized: "Within about 90 seconds, nobody has it any more. A page that's open keeps it until it's loaded again."), button: "Turn off")
            : Question(title: "Turn the flag on", text: String(localized: "\(formats.percent(test.share)) of your visitors get it within about 90 seconds."), button: "Turn on")
    }

    private func change(_ test: SiteTest) -> some View {
        let question = question(test)
        let role: ButtonRole? = test.isOn ? .destructive : nil
        return VStack(spacing: 8) {
            Button(role: role) { isAsking = true } label: {
                HStack(spacing: 8) {
                    if isBusy { ProgressView() }
                    Text(question.title)
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered).controlSize(.large).disabled(isBusy)
            .accessibilityIdentifier("change-test")
            .alert(Text(question.title), isPresented: $isAsking) {
                Button(role: role) { Task { await make(test) } } label: { Text(question.button) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(question.text)
            }
            if let problem { Hint([problem.title, problem.advice].joined(separator: " ")).accessibilityIdentifier("change-problem") }
        }
    }

    private func make(_ test: SiteTest) async {
        guard !isBusy else { return }
        isBusy = true
        problem = nil
        do {
            let change: Change = test.kind == .test ? .stop(test, websiteID: site.websiteID) : .turn(test, on: !test.isOn, websiteID: site.websiteID)
            _ = try await site.client.make(change, forgetting: [.tests(websiteID: site.websiteID)])
        } catch let found as LoadProblem {
            problem = found
        } catch {
            problem = .unreachable
        }
        isBusy = false
        // Also after a problem: someone else may have changed it.
        window.refresh()
    }
}

/// Where the true change likely is, and zero.
private struct LikelyRange: View {
    let low: Double
    let change: Double
    let high: Double

    private var color: Color { low > 0 ? .money : high < 0 ? .red : .secondary }

    var body: some View {
        GeometryReader { box in
            let from = min(low, 0), to = max(high, 0), room = max(to - from, .leastNonzeroMagnitude)
            let width = Double(box.size.width) - 12
            let x: (Double) -> CGFloat = { value in CGFloat(6 + width * (value - from) / room) }
            ZStack(alignment: .topLeading) {
                Capsule().fill(Color.secondary.opacity(0.14)).frame(height: 6).offset(y: 9)
                Capsule().fill(color.opacity(0.4)).frame(width: max(6, x(high) - x(low)), height: 6).offset(x: x(low), y: 9)
                Rectangle().fill(Color.primary.opacity(0.6)).frame(width: 1.5, height: 24).offset(x: x(0) - 0.75)
                Circle().fill(color).frame(width: 12, height: 12).offset(x: x(change) - 6, y: 6)
            }
        }
        .frame(height: 24)
        .environment(\.layoutDirection, .leftToRight)
        .accessibilityHidden(true)
    }
}
