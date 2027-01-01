import Foundation

// Site Health, page speed, app installs, failed payments and forms of the demo. Their numbers follow the demo's visits and
// sales, so they fit the other reports. Titles and advice are the server's own sentences.

extension DemoReports {
    private var day: Int64 { DemoWorld.dayLength }
    private var isLumen: Bool { catalog.id == DemoCatalog.lumen.id }
    private var unfiltered: DemoReports { DemoReports(world: world, now: now, range: range) }

    /// The same for a thing whenever it's asked for, from 0 up to 1.
    private func chance(_ thing: String, _ number: Int) -> Double {
        var random = DemoRandom("\(catalog.id)\(thing)".utf8.reduce(UInt64(number) &* 0x9e37_79b9_7f4a_7c15) { $0 &* 31 &+ UInt64($1) })
        return random.unit()
    }

    // MARK: Site Health

    func health() -> JSON {
        let hour: Int64 = 3_600_000
        func problem(
            _ kind: String, _ target: String, _ level: String, visits: Int, revenue: Double, _ title: String, _ text: String, _ fix: String, daysAgo: Double, ended: Double? = nil, from: [JSON] = []
        ) -> JSON {
            [
                "kind": kind, "target": target, "level": level, "visits": visits, "revenue": revenue, "title": title, "text": text, "fix": fix,
                "started_at": now - Int64(daysAgo * Double(day)), "ended_at": ended.map { now - Int64($0 * Double(day)) } ?? NSNull(), "ignored": 0, "detail": ["from": from],
            ]
        }
        let redirect = "Put the page back or redirect its address to the right one, and correct the link if it's yours."
        let log = "Look for this address in your server's error log, or ask whoever builds your website."
        let slow = "Open Speed to see on which devices and in which countries. Large images, heavy scripts and a slow server are the usual causes."
        let problems: [JSON] =
            isLumen
            ? [
                problem(
                    "not_found", "/pricing-2026", "medium", visits: 38, revenue: 9800, "/pricing-2026 doesn't exist (404)",
                    "38 visits ended up there in the last 7 days. Most came from newsletter.example.", redirect, daysAgo: 3.2,
                    from: [["address": "https://newsletter.example/issue-41", "visits": 29], ["source": "Google", "visits": 6], ["page": "/blog/why-we-self-host", "visits": 3]]),
                problem(
                    "slow_page", "/compare/spreadsheets", "low", visits: 1180, revenue: 61_200, "/compare/spreadsheets is slow",
                    "One in four loads has a main content time (LCP) of 4.6 s or worse, which Google calls poor. 1,180 visitors saw it in the last 30 days.", slow, daysAgo: 9),
            ]
            : [
                problem(
                    "page_error", "/products/moss-vase", "high", visits: 57, revenue: 26_700, "/products/moss-vase gives an error (500)",
                    "57 visits ended up there in the last 7 days. Most came from your page /collections/tableware. 12 visits came from ads you pay for.", log, daysAgo: 0.4,
                    from: [["page": "/collections/tableware", "visits": 41], ["source": "Instagram", "visits": 12], ["source": "Pinterest", "visits": 4]])
            ]
        let ended = [
            problem(
                "slow_page", "/", "low", visits: 2210, revenue: 88_000, "/ is slow",
                "One in four loads has a main content time (LCP) of 4.2 s or worse, which Google calls poor. 2,210 visitors saw it in the last 30 days.", slow, daysAgo: 24, ended: 11)
        ]
        func outage(_ daysAgo: Double, minutes: Int64, _ reason: Any) -> JSON {
            let start = now - Int64(daysAgo * Double(day))
            return ["started_at": start, "ended_at": start + minutes * 60_000, "reason": reason, "sure": true]
        }
        let minutes = isLumen ? [0.0, 12, 12] : [0, 0, 41]
        var pageviews = 0
        unfiltered.eachVisit(from: now - 7 * day, to: now + 1) { _, visit in pageviews += Int(visit.pageCount) }
        return [
            "problems": problems, "ignored": [JSON](), "ended": ended, "checked_at": now - 23 * 60_000, "last_pageview": now - 40_000, "pageviews": pageviews, "enough": true, "status_share": 1,
            "site_check": ["on": true, "checked_at": now - 7 * hour, "outcome": "ok", "pages": catalog.pages.count],
            "uptime": [
                "on": true, "path": "/", "state": "up", "why": NSNull(), "checked_at": now - 130_000, "every_minutes": 5, "jobs_wait": false,
                "periods": zip([1, 7, 30], minutes).map { days, minutes in ["days": days, "up": 1 - minutes / (Double(days) * 1440), "measured": 1] as JSON },
                "outages": isLumen ? [outage(5.3, minutes: 12, 503)] : [outage(16.8, minutes: 41, "unreachable")],
            ] as JSON,
            "page_errors": ["on": true, "collected": true, "left_out": [JSON]()] as JSON,
        ]
    }

    // MARK: Speed

    private static let limits: [(key: String, good: Double, poor: Double)] = [("lcp", 2500, 4000), ("inp", 200, 500), ("cls", 0.1, 0.25), ("fcp", 1800, 3000), ("ttfb", 800, 1800)]

    /// How many of all loads are this fast, if one in four is slower than `p75`.
    private func stats(_ loads: Int, slowness: Double, _ seed: String, _ number: Int) -> JSON {
        Self.limits.reduce(into: [:]) { json, metric in
            let typical: Double = ["lcp": 1900, "inp": 140, "cls": 0.05, "fcp": 1150, "ttfb": 420][metric.key] ?? 1
            let value = typical * slowness * (0.9 + chance(seed + metric.key, number) * 0.2)
            let share = { (limit: Double) in min(0.99, max(0.02, 1 - 0.25 * pow(value / limit, 1.9))) }
            let (good, notPoor) = (share(metric.good), share(metric.poor))
            guard loads > 0 else { return json[metric.key] = NSNull() }
            json[metric.key] =
                [
                    "p75": metric.key == "cls" ? (value * 1000).rounded() / 1000 : value.rounded(), "rating": value <= metric.good ? "good" : value <= metric.poor ? "needs_work" : "poor",
                    "samples": loads, "few": loads < 50, "good": good, "needs_work": max(0, notPoor - good), "poor": 1 - max(good, notPoor),
                ] as JSON
        }
    }

    func speed(device: String?) -> JSON {
        let reports = unfiltered
        let interval = range.interval == .hour ? "day" : range.interval.rawValue
        struct Tally { var (loads, visitors) = (0, Set<Int32>()) }
        var (pages, devices, countries, browsers) = ([String: Tally](), [String: Int](), [String: Int](), [String: Int]())
        var byDay: [CalendarDay: (loads: Int, start: Int64)] = [:]
        var total = 0
        var visits = [(visits: 0, buyers: 0, revenue: 0.0), (visits: 0, buyers: 0, revenue: 0.0)]
        var slow: [Int: Int] = [:]
        reports.eachVisit(from: range.from, to: range.to) { index, visit in
            let machine = catalog.machines[Int(visit.machine)]
            devices[machine.device, default: 0] += Int(visit.pageCount)
            guard device == nil || machine.device == device else { return }
            total += Int(visit.pageCount)
            for i in 0..<Int(visit.pageCount) {
                let path = catalog.pages[visit.page(i)].path
                pages[path, default: Tally()].loads += 1
                pages[path]?.visitors.insert(visit.visitor)
            }
            countries[catalog.places[Int(visit.place)].country, default: 0] += Int(visit.pageCount)
            browsers[machine.browser, default: 0] += Int(visit.pageCount)
            let date = CalendarDay(Date(timeIntervalSince1970: Double(visit.start) / 1000), in: catalog.timeZone)
            byDay[date, default: (0, DemoWorld.milliseconds(date.date(in: catalog.timeZone)))].loads += Int(visit.pageCount)
            let side = chance("slow visit", index) < (machine.device == "mobile" ? 0.34 : 0.2) ? 1 : 0
            slow[index] = side
            visits[side].visits += 1
        }
        let paid = Dictionary(reports.breakdown(.page, sort: "visitors", limit: 1000).map { ($0["value"] as? String ?? "", $0["revenue"] as? Double ?? 0) }) { a, _ in a }
        // Who waits buys less often: some of the slow visits that led to a sale count as fast ones.
        reports.eachSale(from: range.from, to: range.to) { number, sale in
            guard sale.kind == .new, let side = slow[Int(sale.touchVisit)] else { return }
            let counted = side == 1 && chance("patience", number) < 0.25 ? 0 : side
            visits[counted].buyers += 1
            visits[counted].revenue += sale.amount
        }
        func side(_ i: Int) -> JSON {
            let side = visits[i]
            return ["visits": side.visits, "conversions": side.buyers, "conversion_rate": side.visits > 0 ? Double(side.buyers) / Double(side.visits) : 0, "revenue": side.revenue]
        }
        let (fast, late) = (visits[0], visits[1])
        let all = Double(fast.buyers + late.buyers) / Double(max(1, fast.visits + late.visits))
        let error = (all * (1 - all) * (1 / Double(max(1, fast.visits)) + 1 / Double(max(1, late.visits)))).squareRoot()
        let apart = Double(fast.buyers) / Double(max(1, fast.visits)) - Double(late.buyers) / Double(max(1, late.visits))
        let verdict = Double(late.visits) * all < 5 || late.visits < 100 ? "too_little" : abs(apart) > 2.58 * error ? (apart > 0 ? "fast" : "slow") : "none"

        let onPhone = device == "mobile" ? 1.35 : device == "desktop" ? 0.9 : 1.0
        func slowness(_ page: String) -> Double { (page.hasPrefix("/compare") || page.hasPrefix("/collections") ? 2.35 : page == "/features" || page.hasPrefix("/products/tide") ? 1.5 : 0.95) * onPhone }
        let rows = pages.sorted { ($0.value.visitors.count, $1.key) > ($1.value.visitors.count, $0.key) }.map { path, tally -> JSON in
            let about: JSON = ["page": path, "visitors": tally.visitors.count, "revenue": paid[path] ?? 0]
            return about.merging(stats(tally.loads, slowness: slowness(path), path, 1)) { a, _ in a }
        }
        let fixes = rows.flatMap { row -> [JSON] in
            Self.limits.prefix(3).compactMap { metric in
                guard let stat = row[metric.key] as? JSON, stat["rating"] as? String != "good", stat["few"] as? Bool == false else { return nil }
                return [
                    "page": row["page"] ?? "/", "metric": metric.key, "p75": stat["p75"] ?? 0, "rating": stat["rating"] ?? "poor", "share": 1 - (stat["good"] as? Double ?? 1),
                    "visitors": row["visitors"] ?? 0, "revenue": row["revenue"] ?? 0,
                ]
            }
        }
        func lost(_ fix: JSON) -> Double { (fix["share"] as? Double ?? 0) * (fix["revenue"] as? Double ?? 0) }
        func named(_ tallies: [String: Int], _ factor: (String) -> Double) -> [JSON] {
            tallies.sorted { ($0.value, $1.key) > ($1.value, $0.key) }.map { value, loads in
                (["value": value] as JSON).merging(stats(loads, slowness: factor(value), value, 2)) { a, _ in a }
            }
        }
        let far: Set = ["IN", "AU", "NZ", "ZA", "KE", "JP", "SG", "BR"]
        let buckets = DemoRange(
            query: [
                "from": CalendarDay(Date(timeIntervalSince1970: Double(range.from) / 1000), in: catalog.timeZone).description,
                "to": CalendarDay(Date(timeIntervalSince1970: Double(range.to - 1) / 1000), in: catalog.timeZone).description, "interval": interval,
            ], timeZone: catalog.timeZone, now: now, first: 0
        ).buckets()
        return [
            "enabled": true, "sample_rate": 1, "device": device ?? NSNull(), "interval": interval, "summary": stats(total, slowness: 1.05 * onPhone, "all", 0),
            "timeseries": buckets.enumerated().map { i, bucket -> JSON in
                let end = i + 1 < buckets.count ? buckets[i + 1].start : Int64.max
                let loads = byDay.values.reduce(0) { $0 + ($1.start >= bucket.start && $1.start < end ? $1.loads : 0) }
                return (["date": bucket.label, "start": bucket.start] as JSON).merging(stats(loads, slowness: 1.05 * onPhone, "day", Int(bucket.start / day))) { a, _ in a }
            },
            "fix_first": Array(fixes.sorted { lost($0) > lost($1) }.prefix(5)), "converted_by": "purchase", "goal": NSNull(),
            "visits": ["fast": side(0), "slow": side(1), "verdict": verdict] as JSON, "visits_from": NSNull(), "pages": Array(rows.prefix(50)),
            "devices": named(devices) { $0 == "mobile" ? 1.35 : $0 == "tablet" ? 1.1 : 0.9 }, "countries": Array(named(countries) { (far.contains($0) ? 1.45 : 0.95) * onPhone }.prefix(50)),
            "browsers": named(browsers) { $0 == "Firefox" ? 1.1 : onPhone },
        ]
    }

    // MARK: Failed payments

    func failedPayments(_ group: ReportDimension) -> JSON {
        struct Tally {
            var (bills, billsPaid, open, first, firstPaid) = (0, 0, 0, 0, 0)
            var (owed, sales, refunds) = (0.0, 0.0, 0.0)
            var (billReasons, firstReasons) = ([String: Int](), [String: Int]())

            var json: JSON {
                [
                    "bill_people": bills, "bill_paid_later": billsPaid, "open_people": open, "open_amount": owed, "first_people": first, "first_paid_later": firstPaid, "sales": sales,
                    "refunds": refunds, "refunded_share": sales > 0 ? refunds / sales : NSNull(),
                ]
            }
        }
        let reasons = [
            "insufficient_funds": "Not enough money on the card or account", "expired": "The card has expired", "declined": "The bank refused it without saying why",
            "authentication": "The buyer didn't confirm it with their bank",
        ]
        func reason(_ seed: String, _ number: Int) -> String {
            switch chance(seed, number) {
            case ..<0.46: "insufficient_funds"
            case ..<0.68: seed == "bill" ? "expired" : "authentication"
            default: "declined"
            }
        }
        let names = Names(catalog)
        var total = Tally()
        var rows: [String: Tally] = [:]
        var metas: [String: String] = [:]
        func add(_ visit: Int32, _ change: (inout Tally) -> Void) {
            var key = BreakdownRow.unattributed
            if visit >= 0 {
                key = names.value(group, world.visits[Int(visit)])
                metas[key] = max(metas[key] ?? "", catalog.sources[Int(world.visits[Int(visit)].source)].domain)
            }
            change(&total)
            change(&rows[key, default: Tally()])
        }
        // Shopify doesn't say which payments failed.
        let tells = catalog.provider == "stripe"
        var ends: [Int: (sale: DemoWorld.Sale, due: Int64)] = [:]
        for sale in world.sales {
            guard sale.time <= now else { break }
            if let subscription = sale.subscription, sale.kind != .refund {
                let length = catalog.plans[sale.plan].interval == .year ? 365.25 : 365.25 / 12
                ends[subscription] = (sale, sale.time + Int64(length * Double(day)))
            }
        }
        eachSale(from: range.from, to: range.to) { _, sale in
            let number = Int(sale.time / 1000) ^ sale.customer
            add(sale.touchVisit) { if sale.kind == .refund { $0.refunds += sale.amount } else { $0.sales += sale.amount } }
            guard tells else { return }
            if sale.kind == .renewal, chance("late", number) < 0.055 {
                let why = reason("bill", number)
                add(sale.touchVisit) {
                    $0.bills += 1
                    $0.billsPaid += 1
                    $0.billReasons[why, default: 0] += 1
                }
            } else if sale.kind == .new, chance("again", number) < 0.06 {
                let why = reason("first", number)
                add(sale.touchVisit) {
                    $0.first += 1
                    $0.firstPaid += 1
                    $0.firstReasons[why, default: 0] += 1
                }
            }
        }
        if tells {
            for (subscription, end) in ends where end.due >= range.from && end.due < min(range.to, now) && chance("unpaid", subscription) < 0.5 {
                guard filters.isEmpty || (end.sale.touchVisit >= 0 && passes(end.sale.touchVisit)) else { continue }
                let why = reason("bill", subscription)
                add(end.sale.touchVisit) {
                    $0.bills += 1
                    $0.open += 1
                    $0.owed += end.sale.amount
                    $0.billReasons[why, default: 0] += 1
                }
            }
            eachVisit(from: range.from, to: range.to) { index, visit in
                guard goals(visit) & 1 != 0, goals(visit) & 2 == 0, chance("gave up", index) < 0.06 else { return }
                let why = reason("first", index)
                add(Int32(index)) {
                    $0.first += 1
                    $0.firstReasons[why, default: 0] += 1
                }
            }
        }
        func most(_ counts: [String: Int]) -> String? { counts.max { ($0.value, $1.key) < ($1.value, $0.key) }?.key }
        let shown = rows.filter { $0.value.bills > 0 || $0.value.first > 0 || $0.value.refunds > 0 }
        return [
            "group": group.rawValue, "attribution": "last_non_direct", "total": total.json, "count": shown.count, "above_limit": 0,
            "data": shown.sorted { ($0.value.bills + $0.value.first, $0.value.refunds, $1.key) > ($1.value.bills + $1.value.first, $1.value.refunds, $0.key) }.map { value, tally -> JSON in
                let (bill, first) = (most(tally.billReasons), most(tally.firstReasons))
                return tally.json.merging([
                    "value": value, "meta": metas[value].flatMap { $0.isEmpty ? nil : $0 } ?? NSNull(), "bill_reason": bill ?? NSNull(),
                    "bill_reason_text": bill.flatMap { reasons[$0] } ?? NSNull(), "first_reason": first ?? NSNull(), "first_reason_text": first.flatMap { reasons[$0] } ?? NSNull(),
                ]) { a, _ in a }
            },
            "reasons": Set(total.billReasons.keys).union(total.firstReasons.keys).map { ($0, total.billReasons[$0] ?? 0, total.firstReasons[$0] ?? 0) }
                .sorted { ($0.1 + $0.2, $1.0) > ($1.1 + $1.2, $0.0) }
                .map { ["reason": $0.0, "text": reasons[$0.0] ?? $0.0, "bill_people": $0.1, "first_people": $0.2] as JSON },
        ]
    }

    private func passes(_ visit: Int32) -> Bool {
        let time = world.visits[Int(visit)].start
        var found = false
        eachVisit(from: time, to: time + 1) { index, _ in if index == Int(visit) { found = true } }
        return found
    }

    // MARK: App installs

    func installs(_ group: String) -> JSON {
        struct Kind {
            let json: JSON
            /// Installs on a normal day now.
            let daily: Double
            var views = 0.0
        }
        func play(_ adGroup: String, _ number: Int, _ daily: Double) -> Kind {
            var json: JSON = ["basis": "play", "source": "Google", "ad_platform": "google_ads", "campaign_id": "2001", "campaign": "brand-search"]
            if group != "campaign" { json.merge(["ad_group_id": "300\(number)", "ad_group": adGroup]) { a, _ in a } }
            return Kind(json: json, daily: daily)
        }
        let kinds: [Kind] =
            !isLumen
            ? []
            : (group == "campaign" ? [play("", 0, 3.1)] : [play("Name", 1, 2.1), play("Alternatives", 2, 1.0)]) + [
                Kind(json: ["basis": "apple_ads", "source": "Apple Ads", "ad_platform": "apple_ads", "campaign_id": "7001", "campaign": "Lumen in search"], daily: 2.2),
                Kind(json: ["basis": "website"], daily: 4.4), Kind(json: ["basis": "none"], daily: 5.2),
            ]
        let days = world.days(from: range.from, to: min(range.to, now + 1))
        var (all, again, unknown) = (0, 0, 0)
        let rows = kinds.enumerated().compactMap { number, kind -> JSON? in
            var (installs, back, revenue, customers) = (0, 0, 0.0, 0)
            for start in days {
                let today = Int(start / day)
                let growth = max(0.2, 1 - Double(world.horizon - start) / Double(day) / 500)
                let count = Int(kind.daily * growth * 2 * chance("installs\(kind.daily)", today) + 0.5)
                installs += count
                if chance("reinstalls\(kind.daily)", today) < 0.16 { back += 1 }
                for i in 0..<count where chance("app buyer\(kind.daily)\(i)", today) < 0.07 && start < now - 3 * day {
                    customers += 1
                    revenue += chance("app plan\(kind.daily)\(i)", today) < 0.7 ? 1900 : 4900
                }
            }
            guard installs > 0 || back > 0 else { return nil }
            all += installs
            again += back
            if kind.json["basis"] as? String == "none" { unknown = installs }
            return kind.json.merging(["installs": installs, "clicks": kind.json["campaign"] == nil ? 0 : installs, "views": 0, "reinstalls": back, "revenue": revenue, "customers": customers]) { a, _ in a }
        }
        return [
            "group": group, "installs": all, "unknown": unknown, "reinstalls": again, "apple_totals": [JSON](),
            "rows": rows.sorted { ($0["installs"] as? Int ?? 0) > ($1["installs"] as? Int ?? 0) },
        ]
    }

    // MARK: Forms

    private struct Response {
        let id: String
        let time: Int64
        let visit: Int
        let sale: DemoWorld.Sale?
        var option: Int?
        var score: Int?
        var text: String?
    }

    private struct DemoForm {
        struct Question {
            let id: String
            let type: String
            let title: String
            var options: [String] = []
            /// It asks where people heard of the business, so it can be compared with what was tracked.
            var asksSource = false
        }
        let id: String
        let name: String
        let trigger: String
        let status: String
        let questions: [Question]
        /// The share of people asked who answer.
        let answered: Double
    }

    private var forms: [DemoForm] {
        isLumen
            ? [
                .init(
                    id: "demo-form-heard", name: "How did you hear about us?", trigger: "sale", status: "live",
                    questions: [
                        .init(
                            id: "heard", type: "one", title: "How did you hear about us?",
                            options: ["A search engine", "ChatGPT or another AI", "A friend or colleague", "X or Reddit", "A newsletter", "Somewhere else"], asksSource: true),
                        .init(id: "almost", type: "long", title: "What almost stopped you from buying?"),
                    ], answered: 0.62),
                .init(
                    id: "demo-form-missing", name: "Two quick questions", trigger: "seconds", status: "live",
                    questions: [
                        .init(id: "likely", type: "score", title: "How likely are you to recommend Lumen?"), .init(id: "missing", type: "long", title: "What were you looking for?"),
                    ], answered: 0.11),
            ]
            : [
                .init(
                    id: "demo-form-found", name: "A question about your order", trigger: "sale", status: "live",
                    questions: [
                        .init(
                            id: "for", type: "one", title: "Who is it for?", options: ["For me", "A gift", "For a restaurant or shop"]), .init(id: "stars", type: "stars", title: "How was ordering?"),
                    ], answered: 0.48)
            ]
    }

    private static let texts: [String: [String]] = [
        "almost": [
            "I wasn't sure it works with two Stripe accounts. It does.", "Nothing really, the docs answered everything.", "The yearly price was hard to find.",
            "I thought I'd have to change my checkout.", "My co-founder wanted to see a demo first.", "Wanted to know where the data is stored.", "Comparing with our spreadsheet took a while.",
        ],
        "missing": [
            "A comparison with what I use now.", "Just looking around for now.", "Does it work without cookies?", "An example of a report.", "Pricing for a small team.",
            "How long it takes to set up.",
        ],
    ]

    private func responses(_ form: DemoForm, from: Int64, to: Int64) -> (shown: Int, responses: [Response]) {
        var shown = 0
        var all: [Response] = []
        func text(_ question: String, _ number: Int) -> String? {
            guard let texts = Self.texts[question], chance("writes \(question)", number) < 0.38 else { return nil }
            return texts[Int(chance("words \(question)", number) * Double(texts.count))]
        }
        if form.trigger == "sale" {
            unfiltered.eachSale(from: from, to: to) { number, sale in
                guard sale.kind == .new, sale.touchVisit >= 0, sale.time + 40_000 <= now else { return }
                shown += 1
                guard chance(form.id, number) < form.answered else { return }
                var response = Response(id: DemoWorld.id(form.id, catalog.id, number), time: sale.time + 40_000, visit: Int(sale.touchVisit), sale: sale)
                let options = form.questions[0].options.count
                if isLumen {
                    let source = catalog.sources[Int(world.visits[Int(sale.touchVisit)].source)]
                    let tracked = ["Organic Search": 0, "Paid Search": 0, "AI": 1, "Organic Social": 3, "Email": 4][source.channel]
                    // People who came directly heard of it somewhere, and some remember it differently.
                    let other = [2, 1, 2, 0, 3, 5, 2][Int(chance("heard", number) * 7)]
                    response.option = tracked.flatMap { chance("remembers", number) < 0.72 ? $0 : nil } ?? other
                    response.text = text("almost", number)
                } else {
                    response.option = min(options - 1, Int(pow(chance("for", number), 1.5) * Double(options)))
                    response.score = chance("stars", number) < 0.72 ? 5 : chance("fewer stars", number) < 0.7 ? 4 : 3
                }
                all.append(response)
            }
        } else {
            unfiltered.eachVisit(from: from, to: to) { index, visit in
                guard goals(visit) & 3 == 0, visit.end <= now, (0..<Int(visit.pageCount)).contains(where: { visit.page($0) == catalog.pricingPage }) else { return }
                shown += 1
                guard chance(form.id, index) < form.answered else { return }
                var response = Response(id: DemoWorld.id(form.id, catalog.id, index), time: visit.end, visit: index, sale: nil)
                response.score = [10, 9, 9, 8, 10, 7, 8, 9, 6, 4][Int(chance("score", index) * 10)]
                response.text = text("missing", index)
                all.append(response)
            }
        }
        return (shown, all)
    }

    func formList() -> [JSON] {
        forms.map { form in
            let (shown, responses) = responses(form, from: 0, to: now + 1)
            return [
                "id": form.id, "name": form.name, "status": form.status, "on": form.trigger, "questions": form.questions.count, "shown": shown, "responses": responses.count,
                "updated_at": now - 40 * day,
            ]
        }
    }

    func formResults(_ id: String) -> JSON? {
        guard let form = forms.first(where: { $0.id == id }) else { return nil }
        let (shown, responses) = responses(form, from: range.from, to: range.to)
        let isEarly = responses.count < 30
        func money(_ some: [Response]) -> (customers: Int, revenue: Double) { (some.count { $0.sale != nil }, some.reduce(0) { $0 + ($1.sale?.amount ?? 0) }) }
        func row(_ id: String, _ label: String, _ some: [Response], of count: Int) -> JSON {
            let money = money(some)
            return [
                "id": id, "label": label, "share": count > 0 ? Double(some.count) / Double(count) : 0, "gone": false, "people": some.count, "customers": money.customers, "revenue": money.revenue,
                "bought_after": 0,
            ]
        }
        let questions = form.questions.map { question -> JSON in
            var json: JSON = ["id": question.id, "type": question.type, "title": question.title, "gone": false]
            switch question.type {
            case "one":
                let answered = responses.filter { $0.option != nil }
                json["people"] = answered.count
                json["rows"] = question.options.enumerated().map { i, label in row("\(i)", label, answered.filter { $0.option == i }, of: answered.count) }
                if question.asksSource {
                    json["tracked"] = question.options.indices.flatMap { i -> [JSON] in
                        let some = answered.filter { $0.option == i && $0.sale != nil }
                        return Dictionary(grouping: some) { catalog.sources[Int(world.visits[$0.visit].source)].name }.sorted { ($0.value.count, $1.key) > ($1.value.count, $0.key) }.prefix(3)
                            .map { source, some in
                                ["id": "\(i)", "state": "traced", "source": source.isEmpty ? NSNull() : source, "customers": some.count, "revenue": money(some).revenue]
                            }
                    }
                }
            case "stars", "score":
                let answered = responses.filter { $0.score != nil }
                json["people"] = answered.count
                let scores = question.type == "stars" ? Array(1...5) : Array(0...10)
                json["rows"] = scores.reversed().map { score in row("\(score)", "\(score)", answered.filter { $0.score == score }, of: answered.count) }
                if !answered.isEmpty {
                    json["average"] = Double(answered.reduce(0) { $0 + ($1.score ?? 0) }) / Double(answered.count)
                    if question.type == "score" {
                        let count = Double(answered.count)
                        json["nps"] = Int(((Double(answered.count { ($0.score ?? 0) >= 9 }) - Double(answered.count { ($0.score ?? 0) <= 6 })) / count * 100).rounded())
                    }
                }
            default:
                let written = responses.count { $0.text != nil }
                json["people"] = written
                json["written"] = written
                json["rows"] = [JSON]()
            }
            return json
        }
        let money = money(responses)
        return [
            "form": ["id": form.id, "name": form.name, "status": form.status, "on": form.trigger, "updated_at": now - 40 * day], "questions": questions, "early": isEarly, "hidden": false,
            "totals": [
                "people": responses.count, "customers": money.customers, "revenue": money.revenue, "bought_after": 0, "shown": shown, "responses": responses.count, "completed": responses.count,
            ] as JSON,
        ]
    }

    func formAnswers(_ id: String, writtenOnly: Bool, before: String?, limit: Int) -> (data: [JSON], next: String?)? {
        guard let form = forms.first(where: { $0.id == id }) else { return nil }
        let all = responses(form, from: 0, to: now + 1).responses.reversed().filter { !writtenOnly || $0.text != nil }
        let start = before.flatMap { before in all.firstIndex { $0.id == before }.map { $0 + 1 } } ?? 0
        let page = all.dropFirst(start).prefix(limit)
        let data = page.map { response -> JSON in
            let visit = world.visits[response.visit]
            let source = catalog.sources[Int(visit.source)]
            let answers = form.questions.compactMap { question -> JSON? in
                var json: JSON = ["question": question.title, "picked": [String](), "score": NSNull(), "text": NSNull()]
                switch question.type {
                case "one":
                    guard let option = response.option else { return nil }
                    json["picked"] = [question.options[option]]
                case "stars", "score":
                    guard let score = response.score else { return nil }
                    json["score"] = score
                default:
                    guard let text = response.text else { return nil }
                    json["text"] = text
                }
                return json
            }
            return [
                "id": response.id, "ts": response.time, "completed": true, "path": catalog.pages[visit.page(Int(visit.pageCount) - 1)].path, "source": source.name.isEmpty ? NSNull() : source.name,
                "channel": source.channel, "visitor_id": DemoWorld.id("visitor", catalog.id, Int(visit.visitor)), "answers": answers,
            ]
        }
        return (data, all.count > start + page.count ? page.last?.id : nil)
    }
}
