import Foundation

/// The demo's visits and payments as rows of a real OpenRev database, so the app's tests run against a server with
/// something in it, and the demo's figures can be checked against the server's.
package enum DemoExport {
    /// Calls `write` with one JSON object per row: its table, when it comes to exist, and its columns. Rows up to
    /// `ahead` seconds from now are included, for a server that should look alive while tests run.
    package static func rows(now date: Date, ahead: TimeInterval, write: (Data) throws -> Void) throws {
        let now = DemoWorld.milliseconds(date)
        let end = now + Int64(ahead * 1000)
        func row(_ table: String, _ at: Int64, _ columns: [String: Any]) throws {
var line = Data(#"{"table":"\#(table)","at":\#(at),"row":{"#.utf8)
            for (index, column) in columns.enumerated() {
                line.append(contentsOf: (index == 0 ? "\"" : ",\"").utf8)
                line.append(contentsOf: column.key.utf8)
                line.append(contentsOf: "\":".utf8)
                append(column.value, to: &line)
            }
            line.append(contentsOf: "}}".utf8)
            try write(line)
        }

        for catalog in DemoCatalog.all {
            let world = DemoWorld(catalog, now: date)
            let site = catalog.id
            let end = min(end, world.horizon - 1)
            let settings = try JSONSerialization.data(withJSONObject: ["kpiGoal": catalog.kpiGoal])
            try row("sites", 0, [
                "id": site, "domain": catalog.domain, "name": catalog.name, "timezone": catalog.timeZone.identifier, "currency": catalog.currency,
                "settings": String(decoding: settings, as: UTF8.self), "created_at": world.visits.first?.start ?? now,
            ])
            for funnel in catalog.funnels {
                let steps = try JSONSerialization.data(withJSONObject: funnel.steps.map(DemoReports.json))
                try row("funnels", 0, ["id": funnel.id, "site_id": site, "name": funnel.name, "steps": String(decoding: steps, as: UTF8.self), "created_at": now])
            }

            // Asked as of the end, so visits are complete: the loader adds each row when its time comes.
            let reports = DemoReports(world: world, now: end + DemoWorld.dayLength, query: [:])
            let names = Names(catalog)
            let sales = Dictionary(grouping: world.sales.filter { $0.visitor != nil }) { $0.visitor! }
            /// A visitor as they are at `time`, or now if that's later.
            func writeVisitor(_ visitor: Int32, at time: Int64, _ until: Int64) throws {
                let until = max(now, until)
                let own = world.visits(of: visitor)
                let past = own.filter { world.visits[Int($0)].start <= max(now, time) }
                let person = world.people[visitor].flatMap { $0.since > 0 && $0.since <= until ? $0 : nil }
                let plan = sales[visitor]?.last { $0.time <= until }.map { catalog.plans[$0.plan].name }
                try row("visitors", time, [
                    "site_id": site, "id": DemoWorld.id("visitor", site, Int(visitor)), "first_seen": world.visits[Int(own.first ?? 0)].start,
                    "last_seen": world.visits[Int(past.last ?? 0)].start, "sessions": past.count, "user_id": person.map { "user_\($0.index)" } ?? NSNull(),
                    "name": person?.name ?? NSNull(), "email": person?.email ?? NSNull(),
                    "props": person == nil ? NSNull() : plan.map { #"{"plan":"\#($0)","newsletter":"yes"}"# } ?? #"{"newsletter":"yes"}"#,
                ])
            }
            func visitID(_ index: Int32) -> Any { index < 0 ? NSNull() : DemoWorld.id("visit", site, Int(index)) }

            for (index, visit) in world.visits.enumerated() {
                guard visit.start <= end else { break }
                let place = catalog.places[Int(visit.place)]
                let source = catalog.sources[Int(visit.source)]
                func text(_ value: String) -> Any { value.isEmpty ? NSNull() : value }
                try row("sessions", visit.start, names.origin(visit).merging([
                    "id": visitID(Int32(index)), "site_id": site, "visitor_id": DemoWorld.id("visitor", site, Int(visit.visitor)), "started_at": visit.start,
                    "last_seen_at": visit.end, "duration": Int(visit.duration), "pageviews": Int(visit.pageCount), "goals": visit.goals.nonzeroBitCount,
                    "is_new": visit.isNew ? 1 : 0, "exit_page": names.value(.exitPage, visit), "hostname": catalog.domain, "utm_source": text(source.utmSource),
                    "utm_medium": text(source.utmMedium), "ref": text(source.ref), "latitude": place.latitude, "longitude": place.longitude, "language": "en",
                ]) { _, new in new })
                for event in reports.events(index, visit) {
                    var event = event
                    event["site_id"] = site
                    if let props = event["props"] as? [String: Any] {
                        event["props"] = String(decoding: try JSONSerialization.data(withJSONObject: props), as: UTF8.self)
                    }
                    try row("events", event["ts"] as? Int64 ?? visit.start, event)
                }
                // One row per visitor, written again with each visit and payment after now.
                let isLast = world.visits(of: visit.visitor).last { world.visits[Int($0)].start <= max(now, visit.start) } == Int32(index)
                if isLast { try writeVisitor(visit.visitor, at: visit.start, visit.end) }
            }

            for day in world.days(from: 0, to: end + 1) {
                for searches in world.searches(on: day) {
                    try row("search_stats", 0, [
                        "site_id": site, "ts": day, "query": searches.keyword.query, "page": searches.keyword.page, "clicks": searches.clicks, "impressions": searches.impressions,
                        "position": searches.positions,
                    ])
                }
                for crawl in world.crawls(on: day) {
                    try row("crawler_stats", 0, ["site_id": site, "ts": day, "bot": crawl.crawler.name, "path": crawl.path, "hits": crawl.hits])
                }
            }
            for cost in world.costs(from: 0, to: end + 1) {
                let source = catalog.sources[cost.source]
                let id = DemoWorld.id("cost\(cost.source)", site, Int(cost.start / DemoWorld.dayLength))
                try row("costs", 0, [
                    "id": id, "site_id": site, "cost_key": id, "day_from": cost.day.description, "day_to": cost.day.description, "monthly": 0, "amount": cost.amount,
                    "currency": catalog.currency, "cost": cost.amount, "cost_currency": catalog.currency, "channel": source.channel, "source": source.name, "campaign": source.campaign,
                    "origin": "api", "created_at": now, "updated_at": now,
                ])
            }
            for note in world.notes {
                try row("notes", 0, ["id": note.id, "site_id": site, "ts": note.time, "text": note.text, "created_at": note.time])
            }
            for mention in world.mentions {
                let post = mention.post
                let kind = post.isProfile ? "bio" : "post"
                try row("social_posts", 0, [
                    "site_id": site, "platform": post.platform, "id": mention.id, "kind": kind, "url": mention.url, "author": post.author, "author_name": (post.name as Any?) ?? NSNull(),
                    "text": (post.text as Any?) ?? NSNull(), "created_at": mention.time, "likes": post.likes, "reposts": post.reposts, "replies": post.replies, "views": (post.views as Any?) ?? NSNull(),
                    "links": String(decoding: try JSONSerialization.data(withJSONObject: post.links, options: .withoutEscapingSlashes), as: UTF8.self), "updated_at": now,
                ])
                for path in post.links {
                    try row("social_links", 0, [
                        "site_id": site, "platform": post.platform, "post_id": mention.id, "path": path, "kind": kind, "created_at": mention.time,
                    ])
                }
            }

            for sale in world.sales {
                guard sale.time <= end else { break }
                if sale.time > now, let visitor = sale.visitor { try writeVisitor(visitor, at: sale.time, sale.time) }
                var payment = reports.paymentJSON(sale)
                for key in ["source", "channel", "referrer_domain", "country", "region", "city", "device", "browser", "os", "utm_campaign", "entry_page", "visitor_name"] {
                    payment[key] = nil
                }
                payment["site_id"] = site
                payment["first_session_id"] = visitID(sale.firstVisit)
                payment["last_session_id"] = visitID(sale.lastVisit)
                payment["touch_session_id"] = visitID(sale.touchVisit)
                payment["billing_interval_count"] = sale.subscription == nil ? NSNull() : 1
                payment["created_at"] = sale.time
                payment["match_reason"] = world.untraced(sale) ?? NSNull()
                try row("payments", sale.time, payment)
            }
        }
    }

    /// Rows hold only text, numbers and null. JSONSerialization takes minutes for all of them on Linux.
    private static func append(_ value: Any, to line: inout Data) {
        switch value {
        case let text as String:
            line.append(UInt8(ascii: "\""))
            for byte in text.utf8 {
                switch byte {
                case UInt8(ascii: "\""), UInt8(ascii: "\\"): line.append(contentsOf: [UInt8(ascii: "\\"), byte])
                case ..<32: line.append(contentsOf: "\\u00\(byte < 16 ? "0" : "")\(String(byte, radix: 16))".utf8)
                default: line.append(byte)
                }
            }
            line.append(UInt8(ascii: "\""))
        case let number as any BinaryInteger: line.append(contentsOf: number.description.utf8)
        case let number as Double: line.append(contentsOf: number.description.utf8)
        default: line.append(contentsOf: "null".utf8)
        }
    }
}
