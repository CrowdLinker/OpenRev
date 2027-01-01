import Foundation
import Observation
import OpenRevKit

/// What the app keeps an eye on while a website is open: what needs somebody, and which screens its server has.
@Observable final class Watch {
    let health = Reading<HealthReport>()
    let tests = Reading<Rows<SiteTest>>()
    let forms = Reading<Rows<FormSummary>>()

    /// Screens that this server is too old for. Speed came with Health.
    var missing: Set<AppSection> {
        var missing: Set<AppSection> = []
        if health.isUnknown { missing.formUnion([.health, .speed]) }
        if tests.isUnknown { missing.insert(.tests) }
        if forms.isUnknown { missing.insert(.forms) }
        return missing
    }

    func places(in group: PlaceGroup) -> [AppSection] { group.places.filter { !missing.contains($0) } }

    /// May this person's key stop tests and turn flags on and off?
    var canChange: Bool { tests.loaded?.report.canChange == true }

    /// How many things need somebody, for the sidebar.
    func badge(_ place: AppSection) -> Int { place == .health ? health.value?.urgent.count ?? 0 : 0 }

    /// How it stands there, in a few words.
    func status(_ place: AppSection) -> String? {
        switch place {
        case .health:
            guard let report = health.value else { return nil }
            if report.uptime?.state == .down { return String(localized: "Your website is down") }
            if report.problems.isEmpty { return report.checked != nil && report.hasEnough ? String(localized: "No problems found") : nil }
            return report.problems.count == 1 ? String(localized: "1 problem") : String(localized: "\(report.problems.count) problems")
        case .tests:
            guard let all = tests.value?.items else { return nil }
            let running = all.filter { $0.kind == .test && $0.isOn }.count, on = all.filter { $0.kind == .flag && $0.isOn }.count
            return [
                running == 0 ? nil : running == 1 ? String(localized: "1 test running") : String(localized: "\(running) tests running"),
                on == 0 ? nil : on == 1 ? String(localized: "1 flag on") : String(localized: "\(on) flags on"),
            ].compactMap { $0 }.formatted(.list(type: .and, width: .narrow))
        case .forms:
            let live = forms.value?.items.filter { $0.status == .live }.count ?? 0
            return live == 0 ? nil : String(localized: "\(live) live")
        default: return nil
        }
    }

    /// The worst first. Tests that were decided count until someone has opened them.
    func attention(opened: Set<String>) -> [Attention] {
        (health.value?.urgent ?? []).map { Attention(id: $0.id, symbol: $0.isOutage ? "bolt.horizontal.circle.fill" : "exclamationmark.triangle.fill", isProblem: true, title: $0.title, text: $0.text, route: .place(.health)) }
            + (tests.value?.items ?? []).filter { $0.isNews() && !opened.contains($0.id) }.map {
                Attention(id: $0.id, symbol: "flask.fill", isProblem: false, title: $0.name, text: $0.outcome ?? String(localized: "This test is over."), route: .test(key: $0.key, name: $0.name))
            }
    }
}

/// Something that needs somebody.
struct Attention: Identifiable, Hashable {
    let id: String
    let symbol: String
    let isProblem: Bool
    let title: String
    let text: String
    let route: Route
}

extension Reading {
    /// The server is too old to know this report.
    var isUnknown: Bool { if case .notFound = problem { loaded == nil } else { false } }
}
