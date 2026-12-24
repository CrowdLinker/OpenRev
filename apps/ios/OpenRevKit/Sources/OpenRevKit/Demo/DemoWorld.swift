import Foundation

/// SplitMix64: small, fast, and the same on every device.
struct DemoRandom {
    private var state: UInt64
    init(_ seed: UInt64) { state = seed }

    mutating func next() -> UInt64 {
        state &+= 0x9e37_79b9_7f4a_7c15
        var z = state
        z = (z ^ (z >> 30)) &* 0xbf58_476d_1ce4_e5b9
        z = (z ^ (z >> 27)) &* 0x94d0_49bb_1331_11eb
        return z ^ (z >> 31)
    }

    /// 0 up to 1.
    mutating func unit() -> Double { Double(next() >> 11) * 0x1p-53 }
    mutating func chance(_ p: Double) -> Bool { unit() < p }
    mutating func below(_ n: Int) -> Int { Int(next() % UInt64(max(1, n))) }
}

/// A cumulative table for picking by weight.
struct DemoWeights: Sendable {
    let sums: [Double]
    init(_ weights: [Double]) {
        var total = 0.0
        sums = weights.map { total += $0; return total }
    }
    func pick(_ random: inout DemoRandom) -> Int {
        let target = random.unit() * (sums.last ?? 0)
        return sums.firstIndex { target < $0 } ?? 0
    }
}

/// Every visit and payment of a made-up business, up to the end of today. The same day always has the same visits, so
/// figures don't change between launches, and today's grow as the day goes on.
struct DemoWorld: Sendable {
    /// Times are epoch milliseconds, as in OpenRev's database.
    struct Visit: Sendable {
        let start: Int64
        let visitor: Int32
        let duration: Int32
        /// Up to 8 page numbers, one per byte.
        let pages: UInt64
        let pageCount: UInt8
        /// One bit per goal.
        var goals: UInt8
        let source: UInt8
        let place: UInt8
        let machine: UInt8
        let isNew: Bool
        /// The outbound link that was clicked, or 255.
        let link: UInt8

        func page(_ i: Int) -> Int { Int((pages >> (UInt64(i) * 8)) & 0xff) }
        func pageTime(_ i: Int) -> Int64 { start + Int64(duration) * Int64(i) / Int64(pageCount) }
        /// Goals and links come shortly after the last page.
        var actionTime: Int64 { min(start + Int64(duration), pageTime(Int(pageCount) - 1) + 4000) }
        var end: Int64 { start + Int64(duration) }
    }

    struct Person: Sendable {
        let index: Int
        /// When they signed up: they have no name before.
        let since: Int64

        var name: String {
            DemoCatalog.firstNames[index % DemoCatalog.firstNames.count] + " "
                + DemoCatalog.lastNames[(index / 7 + index * 5) % DemoCatalog.lastNames.count]
        }
        var email: String {
            name.lowercased().replacingOccurrences(of: " ", with: ".").folding(options: .diacriticInsensitive, locale: nil) + "\(index)@mail.example"
        }
    }

    struct Sale: Sendable {
        enum Kind: String, Sendable { case new, renewal, refund }
        let time: Int64
        let kind: Kind
        let plan: Int
        /// Minor units, positive.
        let amount: Double
        /// Nil when the payment couldn't be linked to a visit.
        let visitor: Int32?
        let customer: Int
        let subscription: Int?
        var firstVisit: Int32 = -1
        var lastVisit: Int32 = -1
        /// The visit that gets the credit: the last one that wasn't direct.
        var touchVisit: Int32 = -1

        var revenue: Double { kind == .refund ? -amount : amount }
    }

    static let dayLength: Int64 = 86_400_000

    let catalog: DemoCatalog
    let visits: [Visit]
    let sales: [Sale]
    let people: [Int32: Person]
    /// The end of the last generated day.
    let horizon: Int64
    /// `visitsOf[offsets[v]..<offsets[v + 1]]` are visitor v's visits, oldest first.
    private let offsets: [Int32]
    private let visitsOf: [Int32]

    var visitorCount: Int { offsets.count - 1 }
    func visits(of visitor: Int32) -> ArraySlice<Int32> { visitsOf[Int(offsets[Int(visitor)])..<Int(offsets[Int(visitor) + 1])] }

    static func milliseconds(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded(.down)) }

    /// `months` of history before this one.
    init(_ catalog: DemoCatalog, now: Date, months: Int = 15) {
        self.catalog = catalog
        let calendar = Calendar.gregorian(catalog.timeZone)
        let today = calendar.startOfDay(for: now)
        // Starts on the first of a month, so history stays the same all month long.
        let firstOfMonth = calendar.date(from: calendar.dateComponents([.year, .month], from: now)) ?? today
        let start = calendar.date(byAdding: .month, value: -months, to: firstOfMonth) ?? today
        let dayCount = (calendar.dateComponents([.day], from: start, to: today).day ?? 0) + 1

        let sourcePick = DemoWeights(catalog.sources.map(\.weight))
        let placePick = DemoWeights(catalog.places.map(\.weight))
        let machinePick = DemoWeights(catalog.machines.map(\.weight))
        let entryPick = DemoWeights(catalog.pages.map(\.entry))
        let nextPick = DemoWeights(catalog.pages.map(\.next))
        let planPick = DemoWeights(catalog.plans.map(\.weight))
        let siteSeed = catalog.id.utf8.reduce(UInt64(17) &+ catalog.variant) { $0 &* 31 &+ UInt64($1) }

        struct Comeback {
            let visitor: Int32
            let source: Int
            let buys: Bool
        }
        struct Subscription {
            let id: Int
            let customer: Int
            let visitor: Int32?
            var plan: Int
        }

        var visits: [Visit] = []
        visits.reserveCapacity(dayCount * Int(catalog.visits.upperBound))
        var sales: [Sale] = []
        var people: [Int32: Person] = [:]
        // Where and on what each visitor browses: they keep it when they come back.
        var traits: [(place: UInt8, machine: UInt8)] = []
        var comebacks: [Int: [Comeback]] = [:]
        var renewals: [Int: [(time: Int64, subscription: Subscription)]] = [:]
        var refunds: [Int: [Sale]] = [:]
        var customers = 0
        var subscriptions = 0

        let spikes = Dictionary(uniqueKeysWithValues: catalog.spikes.map { (dayCount - 1 - $0.daysAgo, $0) })

        for day in 0..<dayCount {
            guard let dayDate = calendar.date(byAdding: .day, value: day, to: start) else { continue }
            let dayStart = Self.milliseconds(dayDate)
            // Seeded by the date, not by the position, so a day is the same whenever the history starts.
            var random = DemoRandom(siteSeed &+ UInt64(bitPattern: dayStart) &* 0x2545_f491_4f6c_dd1d)

            func buy(_ time: Int64, _ visitor: Int32?, _ random: inout DemoRandom) {
                customers += 1
                let planIndex = planPick.pick(&random)
                let plan = catalog.plans[planIndex]
                var subscription: Subscription?
                if let interval = plan.interval {
                    subscriptions += 1
                    subscription = Subscription(id: subscriptions, customer: customers, visitor: visitor, plan: planIndex)
                    schedule(subscription!, after: time, interval)
                }
                let sale = Sale(time: time, kind: .new, plan: planIndex, amount: plan.price, visitor: visitor, customer: customers, subscription: subscription?.id)
                sales.append(sale)
                if random.chance(0.03) {
                    let delay = 1 + random.below(3)
                    refunds[day + delay, default: []].append(
                        Sale(
                            time: time + Int64(delay) * Self.dayLength, kind: .refund, plan: planIndex, amount: plan.price, visitor: visitor, customer: customers,
                            subscription: subscription?.id))
                }
            }

            func schedule(_ subscription: Subscription, after time: Int64, _ interval: DemoCatalog.Plan.Interval) {
                let next = time + Int64((interval == .month ? 365.25 / 12 : 365.25) * Double(Self.dayLength))
                renewals[Int((next - Self.milliseconds(start)) / Self.dayLength), default: []].append((next, subscription))
            }

            // Visits: more on weekdays, more over time, with some noise.
            let weekday = calendar.component(.weekday, from: dayDate)
            let progress = Double(day) / Double(max(1, dayCount - 1))
            let growth = catalog.visits.lowerBound + (catalog.visits.upperBound - catalog.visits.lowerBound) * pow(progress, 1.25)
            let weekly = weekday == 1 || weekday == 7 ? 0.72 : 1.06
            let spike = spikes[day]
            let base = growth * weekly * (0.9 + random.unit() * 0.2)
            let count = Int(base * (1 + (spike?.size ?? 0)))

            // Times of day follow a soft curve that peaks in the afternoon.
            var arrivals: [(time: Int64, comeback: Comeback?)] = []
            func time(_ random: inout DemoRandom) -> Int64 {
                while true {
                    let hour = random.unit() * 24
                    if random.unit() < 0.68 + 0.32 * sin((hour - 8.5) / 24 * 2 * .pi) { return dayStart + Int64(hour * 3_600_000) }
                }
            }
            for _ in 0..<count { arrivals.append((time(&random), nil)) }
            for comeback in comebacks.removeValue(forKey: day) ?? [] { arrivals.append((time(&random), comeback)) }
            arrivals.sort { $0.time < $1.time }

            for (index, arrival) in arrivals.enumerated() {
                // Each visit has its own numbers, so adding one doesn't change the ones after it.
                var random = DemoRandom(siteSeed ^ (UInt64(bitPattern: dayStart) &+ UInt64(index) &* 0x9e37_79b9))
                let visitor: Int32
                let isNew: Bool
                let source: Int
                if let comeback = arrival.comeback {
                    (visitor, isNew, source) = (comeback.visitor, false, comeback.source)
                } else if traits.count > 400, random.chance(0.17) {
                    // Someone who came in the last weeks.
                    let recent = min(traits.count, 6000)
                    visitor = Int32(traits.count - 1 - Int(pow(random.unit(), 1.8) * Double(recent - 1)))
                    (isNew, source) = (false, random.chance(0.45) ? 0 : sourcePick.pick(&random))
                } else {
                    visitor = Int32(traits.count)
                    isNew = true
                    if let spike, random.chance(spike.size / (1 + spike.size)) { source = spike.source } else { source = sourcePick.pick(&random) }
                    traits.append((UInt8(placePick.pick(&random)), UInt8(machinePick.pick(&random))))
                }
                let intent = catalog.sources[source].intent

                var pages = [entryPick.pick(&random)]
                while pages.count < 5, random.chance(pages.count == 1 ? 0.52 : 0.6) { pages.append(nextPick.pick(&random)) }
                let interested = arrival.comeback?.buys == true || random.chance(0.17 * (0.5 + intent / 2))
                if interested, !pages.contains(catalog.pricingPage) { pages.append(catalog.pricingPage) }

                var goals: UInt8 = 0
                let known = people[visitor] != nil
                if interested, !known, arrival.comeback == nil, random.chance(min(0.9, catalog.signupRate / 0.15 * intent)) {
                    goals |= 1
                    people[visitor] = Person(index: people.count, since: 0)
                }
                if random.chance(0.045) { goals |= 4 }
                if catalog.goals.count > 3, random.chance(0.02) { goals |= 8 }

                let bounced = pages.count == 1 && goals == 0
                let seconds = bounced ? 4 + random.unit() * 50 : Double(pages.count) * (18 + 95 * random.unit()) + 12
                var buys = arrival.comeback?.buys == true
                if goals & 1 != 0, random.chance(catalog.purchaseRate) {
                    // Some pay right away, others come back for it in the next two weeks.
                    if random.chance(0.45) {
                        buys = true
                    } else {
                        comebacks[day + 1 + random.below(13), default: []].append(Comeback(visitor: visitor, source: random.chance(0.6) ? 0 : source, buys: true))
                    }
                }
                if buys { goals |= 2 }

                var packed: UInt64 = 0
                for (i, page) in pages.enumerated() { packed |= UInt64(page) << (UInt64(i) * 8) }
                let trait = traits[Int(visitor)]
                let visit = Visit(
                    start: arrival.time, visitor: visitor, duration: Int32(seconds * 1000), pages: packed, pageCount: UInt8(pages.count), goals: goals,
                    source: UInt8(source), place: trait.place, machine: trait.machine, isNew: isNew,
                    link: random.chance(0.03) ? UInt8(random.below(catalog.links.count)) : 255)
                visits.append(visit)
                if goals & 1 != 0, let person = people[visitor], person.since == 0 { people[visitor] = Person(index: person.index, since: visit.actionTime) }
                if buys { buy(visit.actionTime + 2000, visitor, &random) }
            }

            // Money that comes without a visit: renewals, refunds, and the odd payment nobody can link.
            for (time, subscription) in renewals.removeValue(forKey: day) ?? [] {
                guard !random.chance(0.055) else { continue }  // cancelled
                var subscription = subscription
                if random.chance(0.025), subscription.plan < 2 { subscription.plan += 1 }
                let plan = catalog.plans[subscription.plan]
                sales.append(
                    Sale(
                        time: time, kind: .renewal, plan: subscription.plan, amount: plan.price, visitor: subscription.visitor, customer: subscription.customer,
                        subscription: subscription.id))
                if let interval = plan.interval { schedule(subscription, after: time, interval) }
            }
            sales += refunds.removeValue(forKey: day) ?? []
            if random.chance(0.12) { buy(time(&random), nil, &random) }
        }

        // The busiest order in the app is by time.
        visits.sort { ($0.start, $0.visitor) < ($1.start, $1.visitor) }
        sales.sort { ($0.time, $0.customer) < ($1.time, $1.customer) }

        var offsets = [Int32](repeating: 0, count: traits.count + 1)
        for visit in visits { offsets[Int(visit.visitor) + 1] += 1 }
        for i in 1..<max(1, offsets.count) { offsets[i] += offsets[i - 1] }
        var next = offsets
        var visitsOf = [Int32](repeating: 0, count: visits.count)
        for (i, visit) in visits.enumerated() {
            visitsOf[Int(next[Int(visit.visitor)])] = Int32(i)
            next[Int(visit.visitor)] += 1
        }

        for i in sales.indices {
            guard let visitor = sales[i].visitor else { continue }
            let own = visitsOf[Int(offsets[Int(visitor)])..<Int(offsets[Int(visitor) + 1])].filter { visits[Int($0)].start <= sales[i].time + 3_600_000 }
            guard let first = own.first, let last = own.last else { continue }
            sales[i].firstVisit = first
            sales[i].lastVisit = last
            sales[i].touchVisit = own.last { catalog.sources[Int(visits[Int($0)].source)].channel != "Direct" } ?? last
        }

        self.visits = visits
        self.sales = sales
        self.people = people
        self.offsets = offsets
        self.visitsOf = visitsOf
        horizon = Self.milliseconds(calendar.date(byAdding: .day, value: 1, to: today) ?? now)
    }

    /// The first visit that starts at `time` or later.
    func firstVisit(from time: Int64) -> Int { Self.lowerBound(visits.count) { visits[$0].start < time } }
    func firstSale(from time: Int64) -> Int { Self.lowerBound(sales.count) { sales[$0].time < time } }

    private static func lowerBound(_ count: Int, _ before: (Int) -> Bool) -> Int {
        var (low, high) = (0, count)
        while low < high {
            let middle = (low + high) / 2
            if before(middle) { low = middle + 1 } else { high = middle }
        }
        return low
    }

    /// Ids shaped like the tracker's, made from a kind and a number.
    static func id(_ kind: String, _ site: String, _ number: Int) -> String {
        var random = DemoRandom((kind + site).utf8.reduce(UInt64(number) &+ 7) { $0 &* 131 &+ UInt64($1) })
        let halves = (random.next(), random.next())
        var text: [UInt8] = []
        text.reserveCapacity(36)
        for position in 0..<32 {
            if [8, 12, 16, 20].contains(position) { text.append(UInt8(ascii: "-")) }
            let half = position < 16 ? halves.0 : halves.1
            let digit = UInt8(truncatingIfNeeded: half >> UInt64(60 - position % 16 * 4)) & 15
            switch position {
            case 12: text.append(UInt8(ascii: "4"))
            case 16: text.append(UInt8(ascii: "a"))
            default: text.append(digit < 10 ? 48 + digit : 87 + digit)
            }
        }
        return String(decoding: text, as: UTF8.self)
    }
}
