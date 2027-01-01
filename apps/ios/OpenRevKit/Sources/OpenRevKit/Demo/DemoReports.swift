import Foundation

/// Answers the API's questions from a demo world. Follows the server's definitions (src/server/services/stats.ts and
/// mrr.ts); ServerTests checks that both give the same figures for the same visits.
struct DemoReports {
    typealias JSON = [String: Any]

    let world: DemoWorld
    let now: Int64
    let range: DemoRange
    let filters: [Filter]
    private let accepts: Predicate

    var catalog: DemoCatalog { world.catalog }

    init(world: DemoWorld, now: Int64, query: [String: String]) {
        self.world = world
        self.now = now
        range = DemoRange(query: query, timeZone: world.catalog.timeZone, now: now, first: world.visits.first?.start ?? now)
        filters = query["filters"].flatMap { try? JSONDecoder().decode([Filter].self, from: Data($0.utf8)) } ?? []
        accepts = Predicate(filters, world.catalog)
    }

    // MARK: Visits as of now

    /// A visit that's going on has only the pages seen so far.
    private func pages(_ visit: DemoWorld.Visit) -> Int {
        visit.end <= now ? Int(visit.pageCount) : (0..<Int(visit.pageCount)).count { visit.pageTime($0) <= now }
    }
    private func acted(_ visit: DemoWorld.Visit) -> Bool { visit.actionTime <= now }
    func goals(_ visit: DemoWorld.Visit) -> UInt8 { acted(visit) ? visit.goals : 0 }
    private func duration(_ visit: DemoWorld.Visit) -> Int64 { min(visit.end, now) - visit.start }

    func eachVisit(from: Int64, to: Int64, _ body: (Int, DemoWorld.Visit) -> Void) {
        let end = min(to, now + 1)
        var i = world.firstVisit(from: from)
        while i < world.visits.count, world.visits[i].start < end {
            if accepts.matches(world.visits[i]) { body(i, world.visits[i]) }
            i += 1
        }
    }

    /// Visits with events in the range: they can have started a little before it.
    func eachVisitAround(from: Int64, to: Int64, _ body: (Int, DemoWorld.Visit) -> Void) {
        eachVisit(from: from - 3_600_000, to: to, body)
    }

    func eachSale(from: Int64, to: Int64, _ body: (Int, DemoWorld.Sale) -> Void) {
        let end = min(to, now + 1)
        var i = world.firstSale(from: from)
        while i < world.sales.count, world.sales[i].time < end {
            let sale = world.sales[i]
            if filters.isEmpty || (sale.touchVisit >= 0 && accepts.matches(world.visits[Int(sale.touchVisit)])) { body(i, sale) }
            i += 1
        }
    }

    // MARK: Totals

    func overview(from: Int64, to: Int64) -> JSON {
        var visitors = Set<Int32>()
        var new = Set<Int32>()
        var (sessions, pageviews, bounces, time) = (0, 0, 0, Int64(0))
        eachVisit(from: from, to: to) { _, visit in
            visitors.insert(visit.visitor)
            if visit.isNew { new.insert(visit.visitor) }
            sessions += 1
            pageviews += pages(visit)
            if pages(visit) <= 1, goals(visit) == 0 { bounces += 1 }
            time += duration(visit)
        }
        var (revenue, refunds, newRevenue, renewals, payments) = (0.0, 0.0, 0.0, 0.0, 0)
        var buyers = Set<Int32>()
        var customers = Set<Int>()
        eachSale(from: from, to: to) { _, sale in
            revenue += sale.revenue
            switch sale.kind {
            case .refund: refunds += sale.amount
            case .new:
                newRevenue += sale.amount
                if let visitor = sale.visitor { buyers.insert(visitor) }
            case .renewal: renewals += sale.amount
            }
            if sale.kind != .refund {
                payments += 1
                customers.insert(customerKey(sale))
            }
        }
        var converted = Set<Int32>()
        var conversions = 0
        if let kpi = catalog.goals.firstIndex(of: catalog.kpiGoal) {
            eachVisitAround(from: from, to: to) { _, visit in
                guard goals(visit) & (1 << UInt8(kpi)) != 0, visit.actionTime >= from, visit.actionTime < to else { return }
                conversions += 1
                converted.insert(visit.visitor)
            }
        }
        let count = Double(visitors.count)
        func share(_ part: Double) -> Double { count > 0 ? part / count : 0 }
        return [
            "visitors": visitors.count, "new_visitors": new.count, "returning_visitors": max(0, visitors.count - new.count), "sessions": sessions,
            "pageviews": pageviews, "bounce_rate": Self.average(Double(bounces), sessions),
            "avg_session_duration": Self.average(Double(time) / 1000, sessions), "revenue": revenue, "refunds": refunds,
            "new_revenue": newRevenue, "renewal_revenue": renewals, "payments": payments, "customers": customers.count,
            "conversion_rate": min(1, share(Double(buyers.count))), "revenue_per_visitor": share(revenue), "currency": catalog.currency,
            "kpi": ["goal": catalog.kpiGoal, "conversions": conversions, "visitors": converted.count, "conversion_rate": share(Double(converted.count))],
        ]
    }

    private static func average(_ total: Double, _ count: Int) -> Double { count > 0 ? total / Double(count) : 0 }

    /// Visitors for payments linked to one, otherwise the customer.
    private func customerKey(_ sale: DemoWorld.Sale) -> Int { sale.visitor.map { Int($0) } ?? -1 - sale.customer }

    func timeseries() -> [JSON] {
        let buckets = range.buckets()
        let starts = buckets.map(\.start)
        func bucket(_ time: Int64) -> Int { max(0, (starts.firstIndex { $0 > time } ?? starts.count) - 1) }

        struct Tally {
            var visitors = Set<Int32>()
            var (sessions, pageviews, bounces, time) = (0, 0, 0, Int64(0))
            var (revenue, payments) = (0.0, 0)
            var buyers = Set<Int32>()
            var converted = Set<Int32>()
        }
        var tallies = [Tally](repeating: Tally(), count: buckets.count)
        eachVisit(from: range.from, to: range.to) { _, visit in
            let b = bucket(visit.start)
            tallies[b].visitors.insert(visit.visitor)
            tallies[b].sessions += 1
            tallies[b].pageviews += pages(visit)
            if pages(visit) <= 1, goals(visit) == 0 { tallies[b].bounces += 1 }
            tallies[b].time += duration(visit)
        }
        eachSale(from: range.from, to: range.to) { _, sale in
            let b = bucket(sale.time)
            tallies[b].revenue += sale.revenue
            if sale.kind != .refund { tallies[b].payments += 1 }
            if sale.kind == .new, let visitor = sale.visitor { tallies[b].buyers.insert(visitor) }
        }
        let kpi: UInt8 = 1 << UInt8(catalog.goals.firstIndex(of: catalog.kpiGoal) ?? 0)
        eachVisitAround(from: range.from, to: range.to) { _, visit in
            guard goals(visit) & kpi != 0, visit.actionTime >= range.from, visit.actionTime < range.to else { return }
            tallies[bucket(visit.actionTime)].converted.insert(visit.visitor)
        }
        return zip(buckets, tallies).map { bucket, t -> JSON in
            var json: JSON = ["date": bucket.label, "start": bucket.start]
            json["visitors"] = t.visitors.count
            json["sessions"] = t.sessions
            json["pageviews"] = t.pageviews
            json["bounce_rate"] = Self.average(Double(t.bounces), t.sessions)
            json["avg_session_duration"] = Self.average(Double(t.time) / 1000, t.sessions)
            json["revenue"] = t.revenue
            json["payments"] = t.payments
            json["customers"] = t.buyers.count
            json["conversions"] = t.converted.count
            return json
        }
    }

    // MARK: Breakdowns

    func breakdown(_ dimension: ReportDimension, sort: String, limit: Int) -> [JSON] {
        struct Tally {
            var visitors = Set<Int32>()
            var (sessions, pageviews, bounces, completions, time) = (0, 0, 0, 0, Int64(0))
            var (revenue, payments) = (0.0, 0)
            var buyers = Set<Int32>()
        }
        var tallies: [String: Tally] = [:]
        var metas: [String: String] = [:]
        var total = Set<Int32>()
        let pageFilters = filters.filter { $0.dimension == .page }
        let names = Names(catalog)

        switch dimension {
        case .page:
            func shown(_ page: Int) -> Bool { pageFilters.allSatisfy { Predicate.matches($0, catalog.pages[page].path) } }
            eachVisitAround(from: range.from, to: range.to) { _, visit in
                for i in 0..<pages(visit) {
                    let time = visit.pageTime(i)
                    guard time >= range.from, time < range.to, shown(visit.page(i)) else { continue }
                    let path = catalog.pages[visit.page(i)].path
                    tallies[path, default: Tally()].visitors.insert(visit.visitor)
                    tallies[path]?.pageviews += 1
                }
            }
            // A page gets credit for every payment by someone who saw it before.
            eachSale(from: range.from, to: range.to) { _, sale in
                guard let visitor = sale.visitor else { return }
                var seen = Set<Int>()
                for index in world.visits(of: visitor) {
                    let visit = world.visits[Int(index)]
                    for i in 0..<Int(visit.pageCount) where visit.pageTime(i) <= sale.time { seen.insert(visit.page(i)) }
                }
                for page in seen where shown(page) {
                    let path = catalog.pages[page].path
                    tallies[path, default: Tally()].revenue += sale.revenue
                    if sale.kind != .refund { tallies[path]?.payments += 1 }
                    if sale.kind == .new { tallies[path]?.buyers.insert(visitor) }
                }
            }
        case .goal, .outbound:
            func happened(_ visit: DemoWorld.Visit) -> [String] {
                guard acted(visit), visit.actionTime >= range.from, visit.actionTime < range.to else { return [] }
                if dimension == .outbound { return visit.link == 255 ? [] : [catalog.links[Int(visit.link)]] }
                return catalog.goals.indices.filter { visit.goals & (1 << UInt8($0)) != 0 }.map { catalog.goals[$0] }
            }
            eachVisitAround(from: range.from, to: range.to) { _, visit in
                for name in happened(visit) {
                    tallies[name, default: Tally()].visitors.insert(visit.visitor)
                    tallies[name]?.completions += 1
                }
            }
            if dimension == .goal {
                eachVisit(from: range.from, to: range.to) { _, visit in total.insert(visit.visitor) }
                // Payments in the range by people who completed the goal in it. Filters apply to the goal's visit.
                let everything = DemoReports(world: world, now: now, range: range)
                everything.eachSale(from: range.from, to: range.to) { _, sale in
                    guard let visitor = sale.visitor else { return }
                    var names = Set<String>()
                    for index in world.visits(of: visitor) where accepts.matches(world.visits[Int(index)]) { names.formUnion(happened(world.visits[Int(index)])) }
                    for name in names {
                        tallies[name, default: Tally()].revenue += sale.revenue
                        if sale.kind != .refund { tallies[name]?.payments += 1 }
                        if sale.kind == .new { tallies[name]?.buyers.insert(visitor) }
                    }
                }
            }
        default:
            func key(_ visit: DemoWorld.Visit) -> String {
                let value = names.value(dimension, visit)
                let meta = names.meta(dimension, visit)
                let key = dimension == .region || dimension == .city ? "\(meta)\u{0}\(value)" : value
                if !meta.isEmpty { metas[key] = meta }
                return key
            }
            eachVisit(from: range.from, to: range.to) { _, visit in
                let key = key(visit)
                tallies[key, default: Tally()].visitors.insert(visit.visitor)
                tallies[key]?.sessions += 1
                tallies[key]?.pageviews += pages(visit)
                if pages(visit) <= 1, goals(visit) == 0 { tallies[key]?.bounces += 1 }
                tallies[key]?.time += duration(visit)
            }
            eachSale(from: range.from, to: range.to) { _, sale in
                let key = sale.touchVisit >= 0 ? key(world.visits[Int(sale.touchVisit)]) : BreakdownRow.unattributed
                tallies[key, default: Tally()].revenue += sale.revenue
                if sale.kind != .refund { tallies[key]?.payments += 1 }
                if sale.kind == .new, let visitor = sale.visitor { tallies[key]?.buyers.insert(visitor) }
            }
        }

        struct Row {
            let json: JSON
            let visitors, revenue, conversion: Double
        }
        let rows = tallies.map { key, t -> Row in
            let visitors = Double(t.visitors.count)
            let conversion =
                dimension == .goal
                ? (total.isEmpty ? 0 : visitors / Double(total.count)) : visitors > 0 ? min(1, Double(t.buyers.count) / visitors) : 0
            var json: JSON = [
                "value": key.split(separator: "\u{0}", omittingEmptySubsequences: false).last.map(String.init) ?? key, "meta": metas[key] ?? NSNull(),
                "visitors": t.visitors.count, "revenue": t.revenue, "payments": t.payments, "customers": t.buyers.count, "conversion_rate": conversion,
                "revenue_per_visitor": visitors > 0 ? t.revenue / visitors : 0,
            ]
            switch dimension {
            case .page: json["pageviews"] = t.pageviews
            case .goal, .outbound: json["completions"] = t.completions
            // Money without a visit has no figures about visits.
            case _ where t.sessions == 0: break
            default:
                json["sessions"] = t.sessions
                json["pageviews"] = t.pageviews
                json["bounce_rate"] = Self.average(Double(t.bounces), t.sessions)
                json["avg_session_duration"] = Self.average(Double(t.time) / 1000, t.sessions)
            }
            return Row(json: json, visitors: visitors, revenue: t.revenue, conversion: conversion)
        }
        let sorted = rows.sorted { a, b in
            let first = sort == "revenue" ? (a.revenue, b.revenue) : sort == "conversion_rate" ? (a.conversion, b.conversion) : (a.visitors, b.visitors)
            if first.0 != first.1 { return first.0 > first.1 }
            if a.revenue != b.revenue { return a.revenue > b.revenue }
            if a.visitors != b.visitors { return a.visitors > b.visitors }
            return (a.json["value"] as? String ?? "") < (b.json["value"] as? String ?? "")
        }
        return sorted.prefix(limit).map(\.json)
    }

    init(world: DemoWorld, now: Int64, range: DemoRange) {
        self.world = world
        self.now = now
        self.range = range
        filters = []
        accepts = Predicate([], world.catalog)
    }

    // MARK: Funnels

    func funnel(_ funnel: DemoCatalog.Funnel) -> [JSON] {
        var reached: [[Int32: Int64]] = []
        for step in funnel.steps {
            let before = reached.last
            var times: [Int32: Int64] = [:]
            func reach(_ visitor: Int32, _ time: Int64) {
                guard time >= range.from, time < range.to, time <= now else { return }
                if let before { guard let earlier = before[visitor], time >= earlier else { return } }
                times[visitor] = min(times[visitor] ?? .max, time)
            }
            if step.type == "payment" {
                eachSale(from: range.from, to: range.to) { _, sale in
                    if sale.kind != .refund, let visitor = sale.visitor { reach(visitor, sale.time) }
                }
            } else {
                let goal = step.type == "goal" ? catalog.goals.firstIndex(of: step.value ?? "") : nil
                let paths = Set(catalog.pages.indices.filter { page in
                    let path = catalog.pages[page].path
                    return step.match == "starts_with" ? path.hasPrefix(step.value ?? "") : path == step.value
                })
                eachVisitAround(from: range.from, to: range.to) { _, visit in
                    if let goal {
                        if goals(visit) & (1 << UInt8(goal)) != 0 { reach(visit.visitor, visit.actionTime) }
                    } else {
                        for i in 0..<Int(visit.pageCount) where paths.contains(visit.page(i)) { reach(visit.visitor, visit.pageTime(i)) }
                    }
                }
            }
            reached.append(times)
        }
        let everything = DemoReports(world: world, now: now, range: range)
        return funnel.steps.indices.map { i in
            var revenue = 0.0
            everything.eachSale(from: range.from, to: range.to) { _, sale in
                if let visitor = sale.visitor, reached[i][visitor] != nil { revenue += sale.revenue }
            }
            let (first, before, count) = (reached[0].count, reached[max(0, i - 1)].count, reached[i].count)
            return [
                "step": Self.json(funnel.steps[i]), "visitors": count, "revenue": revenue, "conversion_rate": first > 0 ? Double(count) / Double(first) : 0,
                "step_conversion_rate": before > 0 ? Double(count) / Double(before) : 0, "dropoff": max(0, before - count),
            ]
        }
    }

    static func json(_ step: DemoCatalog.Funnel.Step) -> JSON {
        var json: JSON = ["type": step.type, "label": step.label]
        json["value"] = step.value
        json["match"] = step.match
        return json
    }

    // MARK: Recurring revenue

    private struct Subscription {
        struct Segment {
            let from: Int64
            let to: Int64
            let mrr: Double
        }
        let first: Int64
        let visit: Int32
        var segments: [Segment] = []
        func mrr(at time: Int64) -> Double { segments.first { $0.from <= time && time < $0.to }?.mrr ?? 0 }
    }

    private func subscriptions() -> [Subscription] {
        let grace = 7 * DemoWorld.dayLength
        var charges: [Int: [DemoWorld.Sale]] = [:]
        let end = min(range.to + grace, now)
        for sale in world.sales {
            guard sale.time < end else { break }
            if let subscription = sale.subscription, sale.kind != .refund { charges[subscription, default: []].append(sale) }
        }
        return charges.sorted { $0.key < $1.key }.compactMap { _, charges in
            var subscription = Subscription(first: charges[0].time, visit: charges[0].touchVisit)
            if !filters.isEmpty, subscription.visit < 0 || !accepts.matches(world.visits[Int(subscription.visit)]) { return nil }
            for (i, charge) in charges.enumerated() {
                let yearly = catalog.plans[charge.plan].interval == .year
                let end = charge.time + Int64((yearly ? 365.25 : 365.25 / 12) * Double(DemoWorld.dayLength))
                let to: Int64
                if i + 1 < charges.count { to = charges[i + 1].time <= end + grace ? charges[i + 1].time : end } else { to = now < end + grace ? .max : end }
                subscription.segments.append(.init(from: charge.time, to: to, mrr: (yearly ? charge.amount / 12 : charge.amount).rounded()))
            }
            return subscription
        }
    }

    private struct Changes {
        var (new, expansion, reactivation, contraction, churn) = (0.0, 0.0, 0.0, 0.0, 0.0)
        var (joined, left) = (0, 0)

        var json: JSON {
            [
                "new": new, "expansion": expansion, "reactivation": reactivation, "contraction": contraction, "churn": churn, "new_subscribers": joined,
                "churned_subscribers": left,
            ]
        }
    }

    private func changes(_ subscriptions: [Subscription], _ a: Int64, _ b: Int64) -> Changes {
        var changes = Changes()
        for subscription in subscriptions {
            let (before, after) = (subscription.mrr(at: a), subscription.mrr(at: b))
            if before == after { continue }
            if before == 0 {
                if subscription.first > a {
                    changes.new += after
                    changes.joined += 1
                } else {
                    changes.reactivation += after
                }
            } else if after == 0 {
                changes.churn -= before
                changes.left += 1
            } else if after > before {
                changes.expansion += after - before
            } else {
                changes.contraction += after - before
            }
        }
        return changes
    }

    func mrr() -> JSON {
        let all = subscriptions()
        let start = range.from - 1
        let end = min(range.to, now) - 1
        let buckets = range.buckets()
        var sums = Changes()
        var points: [JSON] = []
        for (i, bucket) in buckets.enumerated() where bucket.start <= now {
            let to = min(i + 1 < buckets.count ? buckets[i + 1].start : range.to, range.to, now) - 1
            let change = changes(all, max(bucket.start, range.from) - 1, to)
            sums.new += change.new
            sums.expansion += change.expansion
            sums.reactivation += change.reactivation
            sums.contraction += change.contraction
            sums.churn += change.churn
            sums.joined += change.joined
            sums.left += change.left
            let amounts = all.map { $0.mrr(at: to) }
            points.append(
                ["date": bucket.label, "start": bucket.start, "mrr": amounts.reduce(0, +), "subscribers": amounts.count { $0 > 0 }]
                    .merging(change.json) { a, _ in a })
        }
        let before = all.map { ($0.mrr(at: start), $0.mrr(at: end)) }
        let existing = before.filter { $0.0 > 0 }
        let mrrStart = existing.reduce(0) { $0 + $1.0 }
        let mrrEnd = before.reduce(0) { $0 + $1.1 }
        let subscribers = before.count { $0.1 > 0 }
        func ratio(_ part: Double, _ whole: Double) -> Any { whole > 0 ? part / whole : NSNull() }
        let summary: JSON = [
            "mrr": mrrEnd, "arr": mrrEnd * 12, "subscribers": subscribers, "arpu": subscribers > 0 ? (mrrEnd / Double(subscribers)).rounded() : 0,
            "mrr_start": mrrStart, "subscribers_start": existing.count, "net_change": mrrEnd - mrrStart,
            "churn_rate": ratio(Double(existing.count { $0.1 == 0 }), Double(existing.count)),
            "revenue_churn_rate": ratio(existing.reduce(0) { $0 + max(0, $1.0 - $1.1) }, mrrStart),
            "net_revenue_retention": ratio(existing.reduce(0) { $0 + $1.1 }, mrrStart), "assumed_interval": 0,
        ]
        return ["summary": summary.merging(sums.json) { a, _ in a }, "timeseries": points]
    }

    func mrrBreakdown(_ dimension: ReportDimension) -> [JSON] {
        struct Tally { var (mrr, subscribers, new, joined, churned) = (0.0, 0, 0.0, 0, 0.0) }
        let names = Names(catalog)
        let start = range.from - 1
        let end = min(range.to, now) - 1
        var tallies: [String: Tally] = [:]
        var metas: [String: String] = [:]
        for subscription in subscriptions() {
            var key = BreakdownRow.unattributed
            if subscription.visit >= 0 {
                let visit = world.visits[Int(subscription.visit)]
                key = names.value(dimension, visit)
                metas[key] = catalog.sources[Int(visit.source)].domain
            }
            let (before, after) = (subscription.mrr(at: start), subscription.mrr(at: end))
            if after > 0 {
                tallies[key, default: Tally()].mrr += after
                tallies[key]?.subscribers += 1
                if subscription.first > start, subscription.first <= end {
                    tallies[key]?.new += after
                    tallies[key]?.joined += 1
                }
            } else if before > 0 {
                tallies[key, default: Tally()].churned += before
            }
        }
        return tallies.sorted { ($0.value.mrr, $0.value.new, $1.key) > ($1.value.mrr, $1.value.new, $0.key) }.map { key, t in
            [
                "value": key, "meta": (metas[key]?.isEmpty == false ? metas[key] : nil) ?? NSNull(), "mrr": t.mrr, "subscribers": t.subscribers,
                "new_mrr": t.new, "new_subscribers": t.joined, "churned_mrr": t.churned,
            ]
        }
    }

    func lifetimeValue(_ dimension: ReportDimension) -> [JSON] {
        struct Customer { var (first, value, renewals, orders, visit) = (Int64.max, 0.0, 0, 0, Int32(-1)) }
        var customers: [Int: Customer] = [:]
        for sale in world.sales {
            guard sale.time <= now else { break }
            let key = customerKey(sale)
            var customer = customers[key] ?? Customer()
            customer.value += sale.revenue
            customer.first = min(customer.first, sale.time)
            if sale.kind == .renewal { customer.renewals += 1 }
            if sale.kind != .refund { customer.orders += 1 }
            if sale.firstVisit >= 0 { customer.visit = sale.firstVisit }
            customers[key] = customer
        }
        struct Tally { var (customers, revenue, renewals, repeats) = (0, 0.0, 0, 0) }
        let names = Names(catalog)
        var tallies: [String: Tally] = [:]
        var metas: [String: String] = [:]
        for customer in customers.values where customer.first >= range.from && customer.first < range.to {
            var key = BreakdownRow.unattributed
            if customer.visit >= 0 {
                let visit = world.visits[Int(customer.visit)]
                key = names.value(dimension, visit)
                metas[key] = max(metas[key] ?? "", catalog.sources[Int(visit.source)].domain)
            }
            tallies[key, default: Tally()].customers += 1
            tallies[key]?.revenue += customer.value
            tallies[key]?.renewals += customer.renewals
            if customer.orders > 1 { tallies[key]?.repeats += 1 }
        }
        return tallies.sorted { ($0.value.revenue, $1.key) > ($1.value.revenue, $0.key) }.map { key, t in
            [
                "value": key, "meta": (metas[key]?.isEmpty == false ? metas[key] : nil) ?? NSNull(), "customers": t.customers, "revenue": t.revenue,
                "avg_ltv": t.revenue / Double(max(1, t.customers)), "renewals": t.renewals, "repeat_rate": Double(t.repeats) / Double(max(1, t.customers)),
            ]
        }
    }

    // MARK: People

    private func visitorID(_ visitor: Int32) -> String { DemoWorld.id("visitor", catalog.id, Int(visitor)) }
    private func visitID(_ index: Int) -> String { DemoWorld.id("visit", catalog.id, index) }

    private func known(_ visitor: Int32) -> DemoWorld.Person? {
        world.people[visitor].flatMap { $0.since > 0 && $0.since <= now ? $0 : nil }
    }

    private func identity(_ visitor: Int32) -> JSON {
        let person = known(visitor)
        return [
            "user_id": person.map { "user_\($0.index)" } ?? NSNull(), "name": person?.name ?? NSNull(), "email": person?.email ?? NSNull(), "image": NSNull(),
        ]
    }

    private func past(_ visitor: Int32) -> [Int32] { world.visits(of: visitor).filter { world.visits[Int($0)].start <= now } }

    private func visitorJSON(_ visitor: Int32, sales: [DemoWorld.Sale]) -> JSON {
        let past = past(visitor)
        guard let first = past.first, let last = past.last else { return [:] }
        let firstVisit = world.visits[Int(first)]
        var json: JSON = [
            "id": visitorID(visitor), "first_seen": firstVisit.start, "last_seen": past.map { min(world.visits[Int($0)].end, now) }.max() ?? world.visits[Int(last)].end,
            "sessions": past.count, "revenue": sales.reduce(0) { $0 + $1.revenue }, "payments": sales.count { $0.kind != .refund },
        ]
        json.merge(identity(visitor)) { a, _ in a }
        json.merge(Names(catalog).origin(firstVisit).filter { Self.listed.contains($0.key) }) { a, _ in a }
        return json
    }

    /// What the server's lists of people say about their visit. A visitor's own page has all of it, per visit.
    private static let listed: Set = ["source", "channel", "referrer_domain", "country", "city", "device", "browser", "os", "entry_page"]
    private static let onPayments: Set = ["source", "channel", "referrer_domain", "country", "city", "device", "utm_campaign"]

    private var salesByVisitor: [Int32: [DemoWorld.Sale]] {
        var sales: [Int32: [DemoWorld.Sale]] = [:]
        for sale in world.sales where sale.time <= now { if let visitor = sale.visitor { sales[visitor, default: []].append(sale) } }
        return sales
    }

    func visitors(search: String, customersOnly: Bool, goal: String?, limit: Int, offset: Int) -> [JSON] {
        let sales = salesByVisitor
        let search = search.lowercased()
        let goalBit: UInt8? = goal.map { name in catalog.goals.firstIndex(of: name).map { 1 << UInt8($0) } ?? 0 }
        var latest: [Int32: Int64] = [:]
        eachVisit(from: range.from, to: range.to) { _, visit in latest[visit.visitor] = 0 }
        for visitor in latest.keys {
            if customersOnly, !(sales[visitor]?.contains { $0.kind != .refund } ?? false) { latest[visitor] = nil; continue }
            if !search.isEmpty {
                let person = known(visitor)
                let found = person.map { "\($0.name) \($0.email) user_\($0.index)".lowercased().contains(search) } ?? false
                if !found, visitorID(visitor) != search { latest[visitor] = nil; continue }
            }
            let past = past(visitor)
            if let goalBit, !past.contains(where: { goals(world.visits[Int($0)]) & goalBit != 0 }) { latest[visitor] = nil; continue }
            latest[visitor] = past.last.map { world.visits[Int($0)].start }
        }
        return latest.sorted { ($0.value, $0.key) > ($1.value, $1.key) }.dropFirst(offset).prefix(limit).map { visitorJSON($0.key, sales: sales[$0.key] ?? []) }
    }

    func profile(_ id: String) -> JSON? {
        guard let visitor = (0..<Int32(world.visitorCount)).first(where: { visitorID($0) == id }), !past(visitor).isEmpty else { return nil }
        let sales = world.sales.filter { $0.visitor == visitor && $0.time <= now }
        let names = Names(catalog)
        let visits = past(visitor).reversed().map { (Int($0), world.visits[Int($0)]) }
        var person = visitorJSON(visitor, sales: []).filter { !Self.listed.contains($0.key) && $0.key != "revenue" && $0.key != "payments" }
        if known(visitor) != nil {
            let plan = sales.last.map { catalog.plans[$0.plan].name }
            person["props"] = plan.map { ["plan": $0, "newsletter": "yes"] } ?? ["newsletter": "yes"]
        }
        return [
            "visitor": person,
            "sessions": visits.map { index, visit in
                names.origin(visit).merging([
                    "id": visitID(index), "visitor_id": id, "started_at": visit.start, "last_seen_at": min(visit.end, now), "duration": duration(visit),
                    "pageviews": pages(visit), "goals": goals(visit).nonzeroBitCount,
                ]) { a, _ in a }
            },
            "events": visits.flatMap { events($0.0, $0.1) }.map { $0.filter { $0.key != "visitor_id" } }.sorted { ($0["ts"] as? Int64 ?? 0) > ($1["ts"] as? Int64 ?? 0) },
            "payments": sales.reversed().map { paymentJSON($0).filter { !Self.onPayments.contains($0.key) && $0.key != "visitor_name" } }, "revenue": sales.reduce(0) { $0 + $1.revenue },
        ]
    }

    func events(_ index: Int, _ visit: DemoWorld.Visit) -> [JSON] {
        let session = visitID(index)
        func event(_ number: Int, _ time: Int64, _ type: String, name: String? = nil, path: String?, props: JSON? = nil) -> JSON {
            [
                "id": DemoWorld.id("event\(number)", catalog.id, index), "session_id": session, "visitor_id": visitorID(visit.visitor), "ts": time, "type": type,
                "name": name ?? NSNull(), "path": path ?? NSNull(), "hostname": catalog.domain, "props": props ?? NSNull(),
            ]
        }
        var events = (0..<pages(visit)).map { event($0, visit.pageTime($0), "pageview", path: catalog.pages[visit.page($0)].path) }
        guard acted(visit) else { return events }
        let path = catalog.pages[visit.page(Int(visit.pageCount) - 1)].path
        for (i, goal) in catalog.goals.enumerated() where visit.goals & (1 << UInt8(i)) != 0 {
            let props = Self.properties(ofGoal: i, visit: index)
            events.append(event(10 + i, visit.actionTime + Int64(i), "goal", name: goal, path: path, props: props.isEmpty ? nil : props))
        }
        if visit.link != 255 { events.append(event(20, visit.actionTime + 9, "outbound", name: catalog.links[Int(visit.link)], path: path)) }
        return events
    }

    func paymentJSON(_ sale: DemoWorld.Sale) -> JSON {
        let number = Int(sale.time % 1_000_000_007) ^ sale.customer
        var json: JSON = [
            "id": DemoWorld.id("payment", catalog.id, number), "provider": catalog.provider, "transaction_id": "demo_\(number)", "type": sale.kind.rawValue,
            "amount": sale.amount, "currency": catalog.currency, "revenue": sale.revenue, "revenue_currency": catalog.currency, "ts": sale.time,
            "customer_id": "cus_\(sale.customer)", "subscription_id": sale.subscription.map { "sub_\($0)" } ?? NSNull(),
            "billing_interval": sale.subscription != nil ? catalog.plans[sale.plan].interval?.rawValue ?? NSNull() : NSNull(),
            "description": catalog.plans[sale.plan].name, "visitor_id": sale.visitor.map(visitorID) ?? NSNull(),
        ]
        if let visitor = sale.visitor {
            let identity = identity(visitor)
            json["visitor_name"] = identity["name"]
            json["name"] = identity["name"]
            json["email"] = identity["email"]
        } else {
            json["email"] = "customer\(sale.customer)@mail.example"
        }
        if sale.touchVisit >= 0 {
            json.merge(Names(catalog).origin(world.visits[Int(sale.touchVisit)]).filter { Self.onPayments.contains($0.key) }) { a, _ in a }
        }
        return json
    }

    func payments(limit: Int, offset: Int) -> [JSON] {
        var found: [DemoWorld.Sale] = []
        eachSale(from: range.from, to: range.to) { _, sale in found.append(sale) }
        return found.reversed().dropFirst(offset).prefix(limit).map(paymentJSON)
    }

    func realtime() -> JSON {
        let names = Names(catalog)
        var live: [(Int, DemoWorld.Visit)] = []
        var recent: [JSON] = []
        eachVisit(from: now - 90 * 60_000, to: now + 1) { index, visit in
            if min(visit.end, now) > now - 5 * 60_000 { live.append((index, visit)) }
            for event in events(index, visit) where (event["ts"] as? Int64 ?? 0) > now - 30 * 60_000 {
                recent.append(event.merging(names.origin(visit)) { a, _ in a })
            }
        }
        // Whenever someone looks around, somebody is there: at a quiet hour the last few people stay longer.
        let company = 1 + Int(catalog.visits.upperBound / 100)
        var staying: Set<Int> = []
        if live.count < company {
            var latest: [(Int, DemoWorld.Visit)] = []
            eachVisit(from: now - DemoWorld.dayLength, to: now + 1) { index, visit in latest.append((index, visit)) }
            var visitors = Set(live.map(\.1.visitor))
            for item in latest.reversed() where live.count < company && visitors.insert(item.1.visitor).inserted {
                live.append(item)
                staying.insert(item.0)
            }
        }
        var payments: [JSON] = []
        eachSale(from: now - DemoWorld.dayLength + 1, to: now + 1) { _, sale in payments.append(paymentJSON(sale)) }
        return [
            "visitors": Set(live.map(\.1.visitor)).count,
            "sessions": live.sorted { min($0.1.end, now) > min($1.1.end, now) }.map { index, visit -> JSON in
                let isStaying = staying.contains(index)
                let started = isStaying ? max(visit.start, now - 8 * 60_000) : visit.start
                let place = catalog.places[Int(visit.place)]
                let seen = (0..<max(1, pages(visit))).map(visit.page)
                var score = 0.013 * catalog.sources[Int(visit.source)].intent
                if !visit.isNew { score *= 1.6 }
                if seen.count >= 3 { score *= 1.3 }
                if goals(visit) != 0 { score *= 1.5 }
                if seen.contains(catalog.pricingPage) { score *= 2.2 }
                if known(visit.visitor) != nil { score *= 1.5 }
                var json: JSON = [
                    "id": visitID(index), "visitor_id": visitorID(visit.visitor), "started_at": started, "last_seen_at": isStaying ? now : min(visit.end, now),
                    "pageviews": pages(visit), "page": catalog.pages[seen.last ?? 0].path, "latitude": place.latitude, "longitude": place.longitude,
                    "is_new": visit.isNew ? 1 : 0, "buyer_score": min(0.99, score),
                ]
                json.merge(identity(visit.visitor)) { a, _ in a }
                json.merge(names.origin(visit)) { a, _ in a }
                return json
            },
            "recent_events": Array(recent.sorted { ($0["ts"] as? Int64 ?? 0) > ($1["ts"] as? Int64 ?? 0) }.prefix(50)),
            "recent_payments": Array(payments.reversed().prefix(20)),
        ]
    }
}

/// A visit's value for each dimension.
struct Names {
    let catalog: DemoCatalog
    init(_ catalog: DemoCatalog) { self.catalog = catalog }

    func value(_ dimension: ReportDimension, _ visit: DemoWorld.Visit) -> String {
        let source = catalog.sources[Int(visit.source)]
        let place = catalog.places[Int(visit.place)]
        let machine = catalog.machines[Int(visit.machine)]
        return switch dimension {
        case .channel: source.channel
        case .source: source.name
        case .referrer: source.domain
        case .campaign: source.campaign
        case .utmSource: source.utmSource
        case .utmMedium: source.utmMedium
        case .ref: source.ref
        case .entryPage: catalog.pages[visit.page(0)].path
        case .exitPage: catalog.pages[visit.page(Int(visit.pageCount) - 1)].path
        case .hostname: catalog.domain
        case .country: place.country
        case .region: place.region
        case .city: place.city
        case .device: machine.device
        case .browser: machine.browser
        case .os: machine.os
        case .utmTerm, .utmContent, .page, .outbound, .goal: ""
        }
    }

    func meta(_ dimension: ReportDimension, _ visit: DemoWorld.Visit) -> String {
        switch dimension {
        case .source: catalog.sources[Int(visit.source)].domain
        case .region, .city: catalog.places[Int(visit.place)].country
        default: ""
        }
    }

    func origin(_ visit: DemoWorld.Visit) -> [String: Any] {
        func text(_ dimension: ReportDimension) -> Any {
            let value = value(dimension, visit)
            return value.isEmpty ? NSNull() : value
        }
        return [
            "source": text(.source), "channel": text(.channel), "referrer_domain": text(.referrer), "utm_campaign": text(.campaign), "country": text(.country),
            "region": text(.region), "city": text(.city), "device": text(.device), "browser": text(.browser), "os": text(.os), "entry_page": text(.entryPage),
        ]
    }
}

extension Filter {
    /// Whether a value passes, compared as the server does.
    static func passes(_ filter: Filter, _ value: String) -> Bool { Predicate.matches(filter, value) }
}

/// Filters, prepared once for all visits.
private struct Predicate {
    /// Whether each source, place, machine… passes. Looking up a table beats comparing text 200,000 times.
    private var sources: [Bool]
    private var places: [Bool]
    private var machines: [Bool]
    /// Filters on pages, goals and links: which ones count, and whether a visit must have one of them or none.
    private var pages: [(allowed: [Bool], wanted: Bool, position: Position)] = []
    private var goals: [(mask: UInt8, wanted: Bool)] = []
    private var links: [(allowed: Set<UInt8>, wanted: Bool)] = []
    private var never = false

    private enum Position { case any, entry, exit }

    init(_ filters: [Filter], _ catalog: DemoCatalog) {
        sources = catalog.sources.map { _ in true }
        places = catalog.places.map { _ in true }
        machines = catalog.machines.map { _ in true }
        let names = Names(catalog)
        func visit(source: Int = 0, place: Int = 0, machine: Int = 0) -> DemoWorld.Visit {
            .init(
                start: 0, visitor: 0, duration: 0, pages: 0, pageCount: 1, goals: 0, source: UInt8(source), place: UInt8(place), machine: UInt8(machine),
                isNew: false, link: 255)
        }
        for filter in filters {
            let positive = Filter(filter.dimension, filter.match == .isNot ? .is : filter.match == .doesNotContain ? .contains : filter.match, filter.values)
            let wanted = positive.match == filter.match
            switch filter.dimension {
            case .channel, .source, .referrer, .campaign, .utmSource, .utmMedium, .utmTerm, .utmContent, .ref:
                for i in sources.indices { sources[i] = sources[i] && Self.matches(filter, names.value(filter.dimension, visit(source: i))) }
            case .country, .region, .city:
                for i in places.indices { places[i] = places[i] && Self.matches(filter, names.value(filter.dimension, visit(place: i))) }
            case .device, .browser, .os:
                for i in machines.indices { machines[i] = machines[i] && Self.matches(filter, names.value(filter.dimension, visit(machine: i))) }
            case .hostname: never = never || !Self.matches(filter, catalog.domain)
            case .page: pages.append((catalog.pages.map { Self.matches(positive, $0.path) }, wanted, .any))
            case .entryPage: pages.append((catalog.pages.map { Self.matches(filter, $0.path) }, true, .entry))
            case .exitPage: pages.append((catalog.pages.map { Self.matches(filter, $0.path) }, true, .exit))
            case .goal:
                let mask = catalog.goals.indices.reduce(UInt8(0)) { Self.matches(positive, catalog.goals[$1]) ? $0 | (1 << UInt8($1)) : $0 }
                goals.append((mask, wanted))
            case .outbound: links.append((Set(catalog.links.indices.filter { Self.matches(positive, catalog.links[$0]) }.map(UInt8.init)), wanted))
            }
        }
    }

    static func matches(_ filter: Filter, _ value: String) -> Bool {
        switch filter.match {
        case .is: filter.values.contains(value)
        case .isNot: !filter.values.contains(value)
        case .contains: filter.values.contains { value.lowercased().contains($0.lowercased()) }
        case .doesNotContain: !filter.values.contains { value.lowercased().contains($0.lowercased()) }
        }
    }

    func matches(_ visit: DemoWorld.Visit) -> Bool {
        guard !never, sources[Int(visit.source)], places[Int(visit.place)], machines[Int(visit.machine)] else { return false }
        for (allowed, wanted, position) in pages {
            let found =
                switch position {
                case .any: (0..<Int(visit.pageCount)).contains { allowed[visit.page($0)] }
                case .entry: allowed[visit.page(0)]
                case .exit: allowed[visit.page(Int(visit.pageCount) - 1)]
                }
            if found != wanted { return false }
        }
        for (mask, wanted) in goals where (visit.goals & mask != 0) != wanted { return false }
        for (allowed, wanted) in links where allowed.contains(visit.link) != wanted { return false }
        return true
    }
}
