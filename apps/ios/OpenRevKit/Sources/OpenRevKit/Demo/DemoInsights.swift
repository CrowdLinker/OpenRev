import Foundation

// The reports that compare or explain: profit, customers who stay, revenue with a source, who comes back and when, and
// what changed after a note. They follow the server's definitions (profit.ts, customer-retention.ts, traced.ts, timing.ts,
// before-after.ts, ai-pages.ts), and ServerTests checks that both give the same figures.

extension DemoCatalog {
    /// What its ads cost on a normal day now, by the source they're for.
    var adCosts: [(source: Int, daily: Double)] { id == Self.lumen.id ? [(2, 4900), (13, 2900)] : [(2, 3600)] }
}

extension DemoWorld {
    struct Cost {
        let day: CalendarDay
        let start: Int64
        let source: Int
        let amount: Int
    }

    /// The ads' costs of the days that begin in a range, a bill for each day.
    func costs(from: Int64, to: Int64) -> [Cost] {
        days(from: from, to: to).flatMap { day in
            let date = CalendarDay(Date(timeIntervalSince1970: Double(day) / 1000), in: catalog.timeZone)
            return catalog.adCosts.map { cost in
                var random = DemoRandom(UInt64(bitPattern: day) &* 0x2545_f491_4f6c_dd1d &+ UInt64(cost.source))
                let growth = max(0.25, 1 - Double(horizon - day) / Double(Self.dayLength) / 600)
                return Cost(day: date, start: day, source: cost.source, amount: Int((cost.daily * growth * (0.75 + random.unit() * 0.5)).rounded()))
            }
        }
    }

    /// Why nothing says where a sale came from.
    func untraced(_ sale: Sale) -> String? {
        if sale.touchVisit >= 0 || sale.kind == .refund { return nil }
        if sale.kind == .renewal { return "earlier_sale_untraced" }
        return sale.customer % 3 == 0 ? "script_blocked" : "no_visitor_id"
    }
}

extension DemoReports {
    private var day: Int64 { DemoWorld.dayLength }
    /// Without the filters, for reports they don't apply to.
    private var unfiltered: DemoReports { DemoReports(world: world, now: now, range: range) }
    private func person(_ sale: DemoWorld.Sale) -> Int { sale.visitor.map { Int($0) } ?? -1 - sale.customer }
    private func local(_ time: Int64) -> CalendarDay { CalendarDay(Date(timeIntervalSince1970: Double(time) / 1000), in: catalog.timeZone) }
    private func midnight(_ day: CalendarDay) -> Int64 { DemoWorld.milliseconds(day.date(in: catalog.timeZone)) }

    // MARK: Profit

    private struct Sums {
        var value = ""
        var channel: String?
        var meta = ""
        var new = 0.0
        var renewals = 0.0
        var refunds = 0.0
        var cost = 0.0
        var customers = 0
        /// What new customers paid, by days since their first payment.
        var byAge: [Int64: Double] = [:]

        var revenue: Double { new + renewals - refunds }

        /// The share of the costs they've paid back, and the day on which they had.
        var payback: (share: Double?, days: Int64?) {
            guard cost > 0 else { return (nil, nil) }
            var (sum, days) = (0.0, Int64?.none)
            for age in byAge.keys.sorted() {
                sum += byAge[age] ?? 0
                if sum >= cost, days == nil { days = age }
            }
            // Refunds since then may have taken it below again.
            return (sum / cost, sum < cost ? nil : days)
        }

        var json: JSON {
            let payback = payback
            return [
                "revenue": revenue, "new_revenue": new, "renewal_revenue": renewals, "refunds": refunds, "cost": cost, "profit": revenue - cost,
                "roas": cost > 0 ? revenue / cost : NSNull(), "new_roas": cost > 0 ? new / cost : NSNull(), "new_customers": customers,
                "cost_per_customer": cost > 0 && customers > 0 ? (cost / Double(customers)).rounded() : NSNull(),
                "new_customers_revenue": byAge.values.reduce(0, +), "paid_back": payback.share ?? NSNull(), "payback_days": payback.days ?? NSNull(),
            ]
        }
    }

    private static let costDimensions: [ReportDimension] = [.channel, .source, .campaign]
    /// Filters that nobody can apply to a cost: one has no country.
    private var unmatched: [String] { Set(filters.map(\.dimension)).subtracting(Self.costDimensions).map(\.rawValue).sorted() }

    private func sums(_ group: ReportDimension) -> (total: Sums, rows: [String: Sums], leftOut: Double) {
        let names = Names(catalog)
        var total = Sums()
        var rows: [String: Sums] = [:]
        func add(_ source: DemoCatalog.Source?, isVisit: Bool = true, _ change: (inout Sums) -> Void) {
            change(&total)
            let value = source.map { group == .channel ? $0.channel : group == .source ? $0.name : $0.campaign } ?? BreakdownRow.unattributed
            let channel = group == .source ? source?.channel : nil
            let key = "\(value)\u{0}\(channel ?? "")"
            var row = rows[key] ?? Sums(value: value, channel: channel)
            // Costs know a name, but no website.
            if isVisit { row.meta = max(row.meta, source?.domain ?? "") }
            change(&row)
            rows[key] = row
        }
        func source(of visit: Int32) -> DemoCatalog.Source? { visit < 0 ? nil : catalog.sources[Int(world.visits[Int(visit)].source)] }

        eachSale(from: range.from, to: range.to) { _, sale in
            add(source(of: sale.touchVisit)) { sums in
                switch sale.kind {
                case .new: sums.new += sale.amount
                case .renewal: sums.renewals += sale.amount
                case .refund: sums.refunds += sale.amount
                }
            }
        }
        // Those won in the range, and all they've paid up to now.
        var first: [Int: DemoWorld.Sale] = [:]
        eachSale(from: range.from, to: range.to) { _, sale in if sale.kind == .new, first[person(sale)] == nil { first[person(sale)] = sale } }
        for sale in world.sales {
            guard sale.time <= now else { break }
            guard let first = first[person(sale)] else { continue }
            add(source(of: first.touchVisit)) { $0.byAge[(sale.time - first.time) / day, default: 0] += sale.revenue }
        }
        for sale in first.values { add(source(of: sale.touchVisit)) { $0.customers += 1 } }

        let others = !unmatched.isEmpty
        var leftOut = 0.0
        for cost in world.costs(from: range.from, to: min(range.to, world.horizon)) {
            let source = catalog.sources[cost.source]
            let visit = DemoWorld.Visit(
                start: 0, visitor: 0, duration: 0, pages: 0, pageCount: 1, goals: 0, source: UInt8(cost.source), place: 0, machine: 0, isNew: false, link: 255)
            let fits = filters.filter { Self.costDimensions.contains($0.dimension) }.allSatisfy { Filter.passes($0, names.value($0.dimension, visit)) }
            guard fits else { continue }
            if others { leftOut += Double(cost.amount) } else { add(source, isVisit: false) { $0.cost += Double(cost.amount) } }
        }
        return (total, rows, leftOut)
    }

    func profit(_ group: ReportDimension, limit: Int) -> JSON {
        let (total, rows, leftOut) = sums(group)
        let sorted = rows.values.sorted { a, b in
            if a.cost != b.cost { return a.cost > b.cost }
            return a.revenue != b.revenue ? a.revenue > b.revenue : a.value < b.value
        }
        return [
            "group": group.rawValue, "attribution": "last_non_direct", "costs_included": unmatched.isEmpty, "ad_platforms": [String](), "unmatched_filters": unmatched,
            "costs_left_out": leftOut, "deleted_visits_revenue": 0, "totals": total.json, "count": rows.count, "unmatched_installs": NSNull(),
            "data": sorted.prefix(limit).map { row -> JSON in
                let hasPaid = row.new != 0 || row.renewals != 0 || row.refunds != 0
                let note: String? = row.cost > 0 ? (hasPaid ? nil : "costs_without_revenue") : hasPaid && unmatched.isEmpty ? "revenue_without_costs" : nil
                var json = row.json
                json["value"] = row.value
                if group == .source { json["channel"] = row.channel ?? NSNull() }
                json["meta"] = row.meta.isEmpty ? NSNull() : row.meta
                json["note"] = note ?? NSNull()
                return json
            },
        ]
    }

    // MARK: Customers who stay

    private struct Segment {
        let from: Int64
        let to: Int64
        let paidUntil: Int64
    }
    private enum Standing { case paying, left, notAsked, tooEarly }

    private func standing(_ segments: [Segment], _ mark: Int64) -> Standing {
        if mark > now { return .tooEarly }
        guard let index = segments.firstIndex(where: { $0.from <= mark && mark < $0.to }) else {
            let ended = segments.filter { $0.to <= mark }.map(\.to).max()
            guard let ended, let next = segments.first(where: { $0.from > mark }) else { return .left }
            return next.from - ended <= 30 * day ? .paying : .left
        }
        let segment = segments[index]
        // Only waiting for a late renewal.
        if segment.to == .max, segment.paidUntil <= mark { return .tooEarly }
        let firstEnd = segments[0].paidUntil
        return (index > 0 || segment.from >= firstEnd - 7 * day) && firstEnd <= mark ? .paying : .notAsked
    }

    func retention(_ group: ReportDimension, limit: Int) -> JSON {
        let months = [1, 2, 3, 6, 12]
        struct Tally {
            var value = ""
            var channel: String?
            var meta = ""
            var customers = 0
            var subscribers = 0
            var counts = [(paying: Int, left: Int, notAsked: Int, tooEarly: Int)](repeating: (0, 0, 0, 0), count: 5)
        }
        let (totalMoney, money, _) = sums(group)
        let hasCosts = unmatched.isEmpty
        var total = Tally()
        var rows: [String: Tally] = [:]
        var firstAnswer = Int64.max

        var charges: [Int: [DemoWorld.Sale]] = [:]
        var refunds: [Int: Int] = [:]
        for sale in world.sales {
            guard sale.time <= now else { break }
            guard let subscription = sale.subscription else { continue }
            if sale.kind != .refund { charges[subscription, default: []].append(sale) } else if let index = charges[subscription]?.lastIndex(where: { $0.amount == sale.amount }) { refunds[subscription] = index }
        }
        var won: Set<Int> = []
        eachSale(from: range.from, to: range.to) { _, sale in
            guard sale.kind == .new, won.insert(person(sale)).inserted else { return }
            let source = sale.touchVisit < 0 ? nil : catalog.sources[Int(world.visits[Int(sale.touchVisit)].source)]
            let value = source.map { group == .channel ? $0.channel : group == .source ? $0.name : $0.campaign } ?? BreakdownRow.unattributed
            let channel = group == .source ? source?.channel : nil
            let key = "\(value)\u{0}\(channel ?? "")"
            var row = rows[key] ?? Tally(value: value, channel: channel)
            row.meta = max(row.meta, source?.domain ?? "")
            row.customers += 1
            total.customers += 1
            defer { rows[key] = row }
            guard let subscription = sale.subscription else { return }
            row.subscribers += 1
            total.subscribers += 1
            // A charge that was given back bought nothing.
            let paid = (charges[subscription] ?? []).enumerated().filter { refunds[subscription] != $0.offset && $0.element.time < now }.map(\.element)
            let length = catalog.plans[sale.plan].interval == .year ? 365.25 : 365.25 / 12
            let segments = paid.enumerated().map { i, charge in
                let end = charge.time + Int64(length * Double(day))
                let grace = end + 7 * day
                let next = i + 1 < paid.count ? paid[i + 1].time : nil
                return Segment(from: charge.time, to: next.map { $0 <= grace ? $0 : end } ?? (now < grace ? .max : end), paidUntil: end)
            }
            var answered = false
            for (i, month) in months.enumerated() {
                let mark = sale.time + Int64((Double(month) * 365.25 / 12 * Double(day)).rounded()) + 7 * day
                let standing = segments.isEmpty ? (mark > now ? .tooEarly : .left) : standing(segments, mark)
                func count(_ tally: inout Tally) {
                    switch standing {
                    case .paying: tally.counts[i].paying += 1
                    case .left: tally.counts[i].left += 1
                    case .notAsked: tally.counts[i].notAsked += 1
                    case .tooEarly: tally.counts[i].tooEarly += 1
                    }
                }
                count(&row)
                count(&total)
                if source != nil, !answered, standing != .notAsked, (segments.first?.paidUntil ?? 0) <= mark {
                    answered = true
                    firstAnswer = min(firstAnswer, mark)
                }
            }
        }
        func json(_ tally: Tally, _ money: Sums?) -> JSON {
            let costs = hasCosts ? money?.json : nil
            func known(_ key: String) -> Any { (money?.cost ?? 0) > 0 ? costs?[key] ?? NSNull() : NSNull() }
            return [
                "customers": tally.customers, "subscribers": tally.subscribers, "cost": known("cost"), "cost_per_customer": known("cost_per_customer"),
                "paid_back": known("paid_back"), "payback_days": known("payback_days"),
                "months": zip(months, tally.counts).map { month, count -> JSON in
                    let asked = count.paying + count.left
                    return [
                        "month": month, "asked": asked, "still_paying": count.paying, "share": asked >= 10 ? Double(count.paying) / Double(asked) : NSNull(),
                        "not_asked_yet": count.notAsked, "canceled": 0, "too_early": count.tooEarly,
                    ]
                },
            ]
        }
        let sorted = rows.sorted { a, b in
            let (x, y) = (a.value, b.value)
            if (x.value == BreakdownRow.unattributed) != (y.value == BreakdownRow.unattributed) { return y.value == BreakdownRow.unattributed }
            if x.subscribers != y.subscribers { return x.subscribers > y.subscribers }
            return x.customers != y.customers ? x.customers > y.customers : x.value < y.value
        }
        return [
            "group": group.rawValue, "attribution": "last_non_direct", "months": months, "min_asked": 10, "total": json(total, totalMoney), "count": rows.count,
            "costs_included": hasCosts, "unmatched_filters": unmatched, "first_answer_at": firstAnswer == .max ? NSNull() : firstAnswer,
            "data": sorted.prefix(limit).map { key, tally in
                var row = json(tally, money[key])
                row["value"] = tally.value
                if group == .source { row["channel"] = tally.channel ?? NSNull() }
                row["meta"] = tally.meta.isEmpty ? NSNull() : tally.meta
                return row
            },
        ]
    }

    // MARK: Revenue with a source

    func traced() -> JSON {
        struct Share {
            var (revenue, payments, traced) = (0.0, 0, 0.0)
            var json: JSON { ["revenue": revenue, "payments": payments, "traced_revenue": traced, "rate": revenue > 0 ? traced / revenue : NSNull()] }
        }
        var (total, first, renewals) = (Share(), Share(), Share())
        var reasons: [String: (revenue: Double, payments: Int)] = [:]
        unfiltered.eachSale(from: range.from, to: range.to) { _, sale in
            guard sale.kind != .refund else { return }
            let reason = world.untraced(sale)
            func add(_ share: inout Share) {
                share.revenue += sale.amount
                share.payments += 1
                if reason == nil { share.traced += sale.amount }
            }
            add(&total)
            if sale.kind == .new { add(&first) } else { add(&renewals) }
            if let reason { reasons[reason, default: (0, 0)] = ((reasons[reason]?.revenue ?? 0) + sale.amount, (reasons[reason]?.payments ?? 0) + 1) }
        }
        let none: JSON = ["revenue": 0, "payments": 0]
        var json = total.json
        json["first_payments"] = first.json
        json["renewals"] = renewals.json
        json["left_out"] = ["before_openrev": none, "outside_website": none, "set_by_hand": none, "not_checked": none]
        json["reasons"] = reasons.sorted { ($0.value.revenue, $1.key) > ($1.value.revenue, $0.key) }.map { reason, sales in
            (["reason": reason, "provider": catalog.provider, "revenue": sales.revenue, "payments": sales.payments] as JSON).merging(words(reason)) { $1 }
        }
        return json
    }

    /// The same as src/shared/trace-reasons.ts, for the demo's reasons and providers.
    private func words(_ reason: String) -> JSON {
        let docs = "https://github.com/CrowdLinker/OpenRev/blob/main/docs", isShopify = catalog.provider == "shopify"
        switch reason {
        case "earlier_sale_untraced":
            return [
                "label": "First sale has no source", "why": "This renewal or refund belongs to a sale that has no source itself.",
                "fix": "Look at that customer's first sale: what fixes it fixes the next ones.", "guide": NSNull(),
            ]
        case "script_blocked":
            return [
                "label": "Script probably blocked",
                "why": "Most of your other recent sales carry a visitor id, so your checkout works. This buyer's browser probably blocked the script.",
                "fix": "Serve the script from your own domain: ad blockers then leave it alone.", "guide": docs + "/tracking/proxy.md",
            ]
        default:
            return [
                "label": "Checkout didn't say who bought",
                "why": "\(isShopify ? "Shopify" : "Stripe") sent the sale without a visitor id, so OpenRev can't tell which visit led to it.",
                "fix": isShopify
                    ? "Check that the OpenRev script is in your theme (layout/theme.liquid). It then adds the visitor to the cart by itself."
                    : "Pass the visitor's id when you create the checkout.",
                "guide": docs + "/revenue/\(catalog.provider).md",
            ]
        }
    }

    // MARK: Who comes back, and when

    func timing() -> JSON {
        let end = max(range.from, min(range.to, now))
        let hour: Int64 = 3_600_000
        let zone = catalog.timeZone
        func clock(_ time: Int64) -> Int64 { time + Int64(zone.secondsFromGMT(for: Date(timeIntervalSince1970: Double(time) / 1000))) * 1000 }
        // 1970 began on a Thursday.
        func cell(_ time: Int64) -> Int { Int((clock(time) / hour + 72) % 168) }
        func whole(_ time: Int64) -> Int64 { time - clock(time) % hour }
        func week(_ cells: [Double]) -> JSON {
            let days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
            return Dictionary(uniqueKeysWithValues: days.enumerated().map { ($1, Array(cells[($0 * 24)..<($0 * 24 + 24)])) })
        }
        func grid(_ first: Int64?, _ count: Int, _ needed: Int) -> JSON {
            guard let first else { return ["from": NSNull(), "from_date": NSNull(), "enough": false, "missing": "amount", "times": week(.init(repeating: 0, count: 168))] }
            let start = max(whole(first), range.from)
            let missing: String? = count < needed ? "amount" : end - start < 14 * day - 2 * hour ? "days" : nil
            var times = [Double](repeating: 0, count: 168)
            var time = whole(start)
            while time < end {
                times[cell(time)] += 1
                time += hour
            }
            return ["from": start, "from_date": local(start).description, "enough": missing == nil, "missing": missing ?? NSNull(), "times": week(times)]
        }

        var visitors = Set<Int32>()
        var new = Set<Int32>()
        var hours = Set<[Int64]>()
        var visited = [Double](repeating: 0, count: 168)
        eachVisit(from: range.from, to: range.to) { _, visit in
            // New is who was first here within the period, even if that first visit isn't among the filtered ones.
            if visitors.insert(visit.visitor).inserted, let first = world.visits(of: visit.visitor).first, world.visits[Int(first)].start >= range.from { new.insert(visit.visitor) }
            if hours.insert([whole(visit.start), Int64(visit.visitor)]).inserted { visited[cell(visit.start)] += 1 }
        }
        struct Buyers {
            var (revenue, payments, people) = (0.0, 0, Set<Int>())
            var json: JSON { ["revenue": revenue, "payments": payments, "customers": people.count] }
        }
        var (newBuyers, oldBuyers, unknown) = (Buyers(), Buyers(), Buyers())
        var (renewals, refunds) = (0.0, 0.0)
        var (bought, earned) = (visited.map { _ in 0.0 }, visited.map { _ in 0.0 })
        eachSale(from: range.from, to: range.to) { _, sale in
            switch sale.kind {
            case .renewal: renewals += sale.amount
            case .refund: refunds += sale.amount
            case .new:
                func add(_ buyers: inout Buyers) {
                    buyers.revenue += sale.amount
                    buyers.payments += 1
                    buyers.people.insert(person(sale))
                }
                bought[cell(sale.time)] += 1
                earned[cell(sale.time)] += sale.amount
                guard let visitor = sale.visitor, let first = world.visits(of: visitor).first else { return add(&unknown) }
                if world.visits[Int(first)].start >= range.from { add(&newBuyers) } else { add(&oldBuyers) }
            }
        }
        func group(_ buyers: Buyers, _ visitors: Int) -> JSON {
            let share = visitors > 0 ? min(1, Double(buyers.people.count) / Double(visitors)) : 0
            return buyers.json.merging(["visitors": visitors, "conversion_rate": share, "revenue_per_visitor": visitors > 0 ? buyers.revenue / Double(visitors) : 0]) { a, _ in a }
        }
        let sales = Int(bought.reduce(0, +))
        return [
            "new": group(newBuyers, new.count), "returning": group(oldBuyers, max(0, visitors.count - new.count)), "unknown": unknown.json, "renewal_revenue": renewals,
            "refunds": refunds,
            "hours": [
                "visitors": grid(world.visits.first?.start, visitors.count, 500)
                    .merging(["total": visited.reduce(0, +), "people": visitors.count, "visitors": week(visited)]) { a, _ in a },
                "payments": grid(world.sales.first { $0.kind == .new }?.time, sales, 100)
                    .merging(["total": sales, "payments": week(bought), "revenue": week(earned)]) { a, _ in a },
            ] as JSON,
        ]
    }

    // MARK: What AI reads, and what it brings

    func aiPages(sort: String, unvisited: Bool, limit: Int) -> JSON {
        struct Tally {
            var reads: [String: Int] = [:]
            var (visitors, buyers) = (Set<Int32>(), Set<Int32>())
            var (visits, revenue) = (0, 0.0)
            var total: Int { reads.values.reduce(0, +) }
        }
        var pages: [String: Tally] = [:]
        for day in world.days(from: midnight(local(range.from)), to: midnight(local(range.to - 1).adding(days: 1))) {
            for crawl in world.crawls(on: day) where crawl.crawler.category != "search" { pages[crawl.path, default: Tally()].reads[crawl.crawler.category, default: 0] += crawl.hits }
        }
        func landing(_ visit: DemoWorld.Visit) -> String? { catalog.sources[Int(visit.source)].channel == "AI" ? catalog.pages[visit.page(0)].path : nil }
        unfiltered.eachVisit(from: range.from, to: range.to) { _, visit in
            guard let page = landing(visit) else { return }
            pages[page, default: Tally()].visitors.insert(visit.visitor)
            pages[page]?.visits += 1
        }
        unfiltered.eachSale(from: range.from, to: range.to) { _, sale in
            guard sale.touchVisit >= 0, let page = landing(world.visits[Int(sale.touchVisit)]) else { return }
            pages[page, default: Tally()].revenue += sale.revenue
            if sale.kind == .new, let visitor = sale.visitor { pages[page]?.buyers.insert(visitor) }
        }
        let shown = pages.filter { !unvisited || ($0.value.total > 0 && $0.value.visitors.isEmpty) }.sorted { a, b in
            let (x, y) = (a.value, b.value)
            let first = sort == "revenue" ? (x.revenue, y.revenue) : sort == "visitors" ? (Double(x.visitors.count), Double(y.visitors.count)) : (Double(x.total), Double(y.total))
            if first.0 != first.1 { return first.0 > first.1 }
            if x.total != y.total { return x.total > y.total }
            return x.visitors.count != y.visitors.count ? x.visitors.count > y.visitors.count : a.key < b.key
        }
        return [
            "total": shown.count, "sort": sort, "from": NSNull(),
            "rows": shown.prefix(limit).map { path, page -> JSON in
                [
                    "path": path, "reads": page.total, "ai_training": page.reads["ai_training"] ?? 0, "ai_search": page.reads["ai_search"] ?? 0,
                    "ai_user": page.reads["ai_user"] ?? 0, "visitors": page.visitors.count, "sessions": page.visits, "customers": page.buyers.count, "revenue": page.revenue,
                ]
            },
        ]
    }

    // MARK: Before and after a note

    private struct Part { var (count, of) = (0.0, 0.0) }

    private static func countDistance(_ a: Double, _ b: Double) -> Double? { a + b < 10 ? nil : (a - b) / (a + b).squareRoot() }
    private static func shareDistance(_ a: Part, _ b: Part) -> Double? {
        let share = (a.count + b.count) / max(1, a.of + b.of)
        let least = min(a.of, b.of)
        if least < 100 || least * share < 5 { return nil }
        let error = (share * (1 - share) * (1 / a.of + 1 / b.of)).squareRoot()
        return error > 0 ? (a.count / a.of - b.count / b.of) / error : 0
    }

    private static func judge(_ a: Double, _ b: Double, error: Double, z: Double?, weekly: [Double], earlier: (from: Double, z: Double?)?) -> JSON {
        let change = a > 0 ? b / a - 1 : nil
        let steps = zip(weekly.dropFirst(), weekly).map { abs(log($1 / $0)) }.sorted()
        let middle = steps.count / 2
        let usual = steps.count < 3 ? nil : steps.count % 2 == 1 ? steps[middle] : (steps[middle - 1] + steps[middle]) / 2
        let moved = a > 0 && b > 0 ? log(b / a) : Double.infinity
        let isReal = z.map { abs($0) > 2.58 } ?? false && usual.map { abs(moved) > $0 } ?? true
        var json: JSON = [
            "before": a, "after": b, "change": change ?? NSNull(), "usual": usual.map { exp($0) - 1 } ?? NSNull(),
            "range": change.flatMap { change in z.map { _ in [max(-1, change - 1.96 * error), change + 1.96 * error] } } ?? NSNull(),
            "verdict": z.map { z in isReal ? (z > 0 ? "more" : "less") : "none" } ?? "too_little",
        ]
        if isReal, let z, let earlier, let before = earlier.z, abs(before) > 2.58, before.sign == z.sign {
            if earlier.from <= 0 || a <= 0 || abs(log(a / earlier.from)) >= abs(moved) / 2 { json["already"] = true }
        }
        return json
    }

    private static func counts(_ before: Double, _ after: Double, _ weekly: [Double], _ weeks: Int) -> JSON {
        let least = max(after, 4)
        let error = before > 0 ? (least + least * least / before).squareRoot() / before : 0
        let near = weekly.prefix(weeks).reduce(0, +)
        let far = weekly.dropFirst(weeks).prefix(weeks).reduce(0, +)
        return judge(
            before, after, error: error, z: countDistance(after, before), weekly: weekly.map { $0 + 0.5 },
            earlier: weekly.count >= 2 * weeks ? (far, countDistance(near, far)) : nil)
    }

    private static func shares(_ before: Part, _ after: Part, _ weekly: [Part], _ weeks: Int) -> JSON {
        func rate(_ part: Part) -> Double { part.of > 0 ? min(1, part.count / part.of) : 0 }
        func add(_ parts: ArraySlice<Part>) -> Part { parts.reduce(Part()) { Part(count: $0.count + $1.count, of: $0.of + $1.of) } }
        let (a, b) = (rate(before), rate(after))
        let least = after.of > 0 ? min(1, max(after.count, 4) / after.of) : 0
        let error = a > 0 && least > 0 ? least / a * ((before.count > 0 ? (1 - a) / before.count : 0) + (1 - least) / max(after.count, 4)).squareRoot() : 0
        let (near, far) = (add(weekly.prefix(weeks)), add(weekly.dropFirst(weeks).prefix(weeks)))
        var json = judge(
            a, b, error: error, z: shareDistance(after, before), weekly: weekly.map { ($0.count + 0.5) / ($0.of + 1) },
            earlier: weekly.count >= 2 * weeks ? (rate(far), shareDistance(near, far)) : nil)
        json["people_before"] = before.count
        json["people_after"] = after.count
        return json
    }

    func noteEffect(_ id: String) -> JSON? {
        guard let note = world.notes.first(where: { $0.id == id }), let first = world.visits.first?.start else { return nil }
        func dated(_ note: (id: String, time: Int64, text: String)) -> JSON { ["id": note.id, "ts": note.time, "text": note.text, "date": local(note.time).description] }
        let date = local(note.time)
        func start(_ days: Int) -> Int64 { midnight(date.adding(days: days)) }
        func between(_ a: CalendarDay, _ b: CalendarDay) -> Int { Int((Double(midnight(b) - midnight(a)) / Double(day)).rounded()) }
        let possible = max(0, (between(local(first), date) - 1) / 7)
        let passed = max(0, (between(date, local(now)) - 1) / 7)
        let weeks = min(4, possible, passed)
        var json: JSON = [
            "note": dated(note), "weeks": weeks, "weeks_max": 4, "state": possible == 0 ? "no_before" : passed == 0 ? "too_early" : "ready", "other_notes": [JSON](),
            "caveat": "Ads, the season and other changes count in these numbers too, so this isn't proof that the note's change made the difference.",
        ]
        guard weeks > 0 else {
            if possible > 0 { json["look_again"] = date.adding(days: 8).description }
            return json
        }
        struct Side { var (visitors, goal, sales, buyers, revenue, refunds) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0) }
        func side(_ from: Int64, _ to: Int64) -> Side {
            let totals = unfiltered.overview(from: from, to: to)
            var side = Side()
            side.visitors = Double(totals["visitors"] as? Int ?? 0)
            side.goal = Double((totals["kpi"] as? JSON)?["visitors"] as? Int ?? 0)
            var buyers = Set<Int32>()
            unfiltered.eachSale(from: from, to: to) { _, sale in
                if sale.kind == .refund { side.refunds += sale.amount }
                guard sale.kind == .new else { return }
                side.sales += 1
                side.revenue += sale.amount
                if let visitor = sale.visitor { buyers.insert(visitor) }
            }
            side.buyers = Double(buyers.count)
            return side
        }
        let (before, after) = (side(start(-7 * weeks), start(0)), side(start(1), start(1 + 7 * weeks)))
        // A week is the sum of its days here: visitors who came on two of them count twice, before and after alike.
        let weekly = (1...min(8, possible)).map { week -> Side in
            var sum = side(start(-7 * week), start(-7 * week + 7))
            (sum.visitors, sum.goal) = (0, 0)
            for i in 0..<7 {
                let day = side(start(-7 * week + i), start(-7 * week + i + 1))
                sum.visitors += day.visitors
                sum.goal += day.goal
            }
            return sum
        }
        func share(_ part: KeyPath<Side, Double>) -> JSON {
            Self.shares(
                Part(count: before[keyPath: part], of: before.visitors), Part(count: after[keyPath: part], of: after.visitors),
                weekly.map { Part(count: $0[keyPath: part], of: $0.visitors) }, weeks)
        }
        json["before"] = ["from": local(start(-7 * weeks)).description, "to": local(start(0) - 1).description]
        json["after"] = ["from": local(start(1)).description, "to": local(start(1 + 7 * weeks) - 1).description]
        json["visitors"] = Self.counts(before.visitors, after.visitors, weekly.map(\.visitors), weeks)
        json["goal"] = share(\.goal).merging(["name": catalog.kpiGoal]) { a, _ in a }
        json["new_sales"] = Self.counts(before.sales, after.sales, weekly.map(\.sales), weeks)
        json["customers"] = share(\.buyers)
        json["new_revenue"] = ["before": before.revenue, "after": after.revenue]
        json["refunds"] = ["before": before.refunds, "after": after.refunds]
        json["other_notes"] = world.notes.filter { $0.id != id && $0.time >= start(-7 * weeks) && $0.time < start(1 + 7 * weeks) }.sorted { $0.time < $1.time }.map(dated)
        return json
    }
}
