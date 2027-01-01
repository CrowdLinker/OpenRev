import Foundation

/// The demo's recordings and heatmaps. They're made-up files of OpenRev's (docs/api/player.md), with times counted from now.
/// Each recording is given to a visitor of the demo who did about the same, so that one leads to the other.
struct DemoWatching {
    typealias JSON = [String: Any]

    private let website: String
    private let now: Int64
    private var recordings: [JSON] = []
    private var details: [String: JSON] = [:]

    /// A website without files has both turned off.
    private static func folder(_ website: String) -> URL? {
        guard DemoCatalog.all.contains(where: { $0.id == website }), let folder = Bundle.module.url(forResource: "Watch", withExtension: nil)?.appending(path: website),
            FileManager.default.fileExists(atPath: folder.path)
        else { return nil }
        return folder
    }

    private static func read(_ website: String, _ name: String) -> JSON? {
        folder(website).flatMap { try? Data(contentsOf: $0.appending(path: name)) }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? JSON }
    }

    /// Letters, digits and dashes: a name in an address can't lead out of the folder.
    private static func isName(_ text: String) -> Bool { !text.isEmpty && text.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") } }

    /// A part of a recording or a page's picture, for `recordings/<id>/parts/<n>` and `heatmaps/pictures/<id>`.
    static func file(_ path: [String], website: String?) -> Data? {
        guard let website, path.allSatisfy(isName), let folder = folder(website) else { return nil }
        if path.count == 4, path[0] == "recordings", path[2] == "parts" { return try? Data(contentsOf: folder.appending(path: "recordings/\(path[1])-\(path[3]).gz")) }
        if path.count == 3, path[0] == "heatmaps", path[1] == "pictures" { return try? Data(contentsOf: folder.appending(path: "pictures/\(path[2]).gz")) }
        return nil
    }

    init(_ reports: DemoReports) {
        website = reports.catalog.id
        now = reports.now
        var taken: Set<Int32> = []
        for row in Self.read(website, "recordings.json")?["data"] as? [JSON] ?? [] {
            guard let id = row["id"] as? String, let started = Self.time(row["started_at"]), var detail = Self.read(website, "recordings/\(id).json")?["data"] as? JSON,
                let (visit, buyer) = Self.visit(for: row, in: reports, not: taken)
            else { continue }
            taken.insert(visit.visitor)
            var about = Names(reports.catalog).origin(visit).filter { ["source", "channel", "country", "city", "device", "browser", "os"].contains($0.key) }
            about["visitor_id"] = reports.visitorID(visit.visitor)
            let shift = visit.start - started
            var shown = Self.moved(row, by: shift) as? JSON ?? row
            shown.merge(about) { $1 }
            if buyer == false { shown["paid"] = false }
            recordings.append(shown)
            detail = Self.moved(detail, by: shift) as? JSON ?? detail
            detail["recording"] = (detail["recording"] as? JSON ?? [:]).merging(about) { $1 }
            details[id] = detail
        }
        recordings.sort { (Self.time($0["started_at"]) ?? 0) > (Self.time($1["started_at"]) ?? 0) }
    }

    /// The latest visit on a phone that fits: of somebody who paid as much in it, or of somebody who never paid.
    private static func visit(for row: JSON, in reports: DemoReports, not taken: Set<Int32>) -> (DemoWorld.Visit, Bool)? {
        let world = reports.world, names = Names(reports.catalog)
        let length = (time(row["ended_at"]) ?? 0) - (time(row["started_at"]) ?? 0)
        func fits(_ visit: DemoWorld.Visit) -> Bool { !taken.contains(visit.visitor) && names.value(.device, visit) == "mobile" && visit.start + max(length, Int64(visit.duration)) <= reports.now }
        if row["paid"] as? Bool == true {
            let paid = (row["revenue"] as? NSNumber)?.doubleValue
            return world.sales.last { sale in
                sale.time <= reports.now && sale.kind == .new && sale.amount == paid && sale.visitor != nil && sale.lastVisit >= 0 && fits(world.visits[Int(sale.lastVisit)])
            }.map { (world.visits[Int($0.lastVisit)], true) }
        }
        let buyers = Set(world.sales.compactMap(\.visitor))
        func last(_ isRight: (DemoWorld.Visit) -> Bool) -> DemoWorld.Visit? { world.visits.last { fits($0) && !buyers.contains($0.visitor) && isRight($0) } }
        return (last { names.value(.entryPage, $0) == row["entry_page"] as? String } ?? last { _ in true }).map { ($0, false) }
    }

    private static func time(_ value: Any?) -> Int64? { (value as? NSNumber)?.int64Value }

    /// Every time in it, moved.
    private static func moved(_ value: Any, by shift: Int64) -> Any {
        if let list = value as? [Any] { return list.map { moved($0, by: shift) } }
        guard let object = value as? JSON else { return value }
        var copy: JSON = [:]
        for (key, value) in object {
            copy[key] = ["started_at", "ended_at", "ts", "taken_at"].contains(key) ? time(value).map { $0 + shift } ?? value : moved(value, by: shift)
        }
        return copy
    }

    func answer(_ path: [String], _ query: [String: String], in range: DemoRange) -> (data: Any, extra: JSON)? {
        switch (path[0], path.count) {
        case ("recordings", 1): return (list(query, range), ["on": !recordings.isEmpty, "more": false])
        case ("recordings", 2): return details[path[1]].map { ($0, [:]) }
        case ("heatmaps", 1):
            let data = Self.read(website, "heatmaps.json")?["data"] as? JSON
            return (data ?? ["on": false, "pages": [Any]()], [:])
        case ("heatmaps", 2) where path[1] == "page":
            let page = query["path"] ?? ""
            let name = page == "/" ? "home" : String(page.dropFirst())
            let none = ["desktop": 0, "mobile": 0, "tablet": 0]
            guard Self.isName(name) else { return nil }
            func map(_ device: String) -> JSON? { Self.isName(device) ? Self.read(website, "heatmaps/\(name)-\(device).json")?["data"] as? JSON : nil }
            if let found = query["device"].map(map) ?? map("mobile") ?? map("desktop") { return (Self.moved(found, by: now), [:]) }
            let other = map("mobile") ?? map("desktop")
            return (
                [
                    "on": other != nil, "path": page, "device": query["device"] ?? "mobile", "devices": other?["devices"] ?? none, "page_views": ["all": 0, "buyers": 0], "few": true,
                    "places": [Any](), "depth": [Any](), "picture": NSNull(),
                ] as JSON, [:]
            )
        default: return nil
        }
    }

    private func list(_ query: [String: String], _ range: DemoRange) -> [JSON] {
        func count(_ row: JSON, _ name: String) -> Int { (row[name] as? NSNumber)?.intValue ?? 0 }
        func flag(_ row: JSON, _ name: String) -> Bool { (row[name] as? NSNumber)?.boolValue ?? false }
        return recordings.filter { row in
            if let device = query["device"], row["device"] as? String != device { return false }
            if let visitor = query["visitor"] { return row["visitor_id"] as? String == visitor }
            guard let started = Self.time(row["started_at"]), started >= range.from, started < range.to else { return false }
            return switch query["show"] {
            case "paid": flag(row, "paid")
            case "left": flag(row, "checkout") && !flag(row, "paid")
            case "checkout": flag(row, "checkout")
            case "goal": count(row, "goals") > 0
            case "errors": count(row, "errors") > 0
            case "trouble": count(row, "errors") + count(row, "rage_clicks") + count(row, "dead_clicks") > 0
            default: true
            }
        }
    }
}
