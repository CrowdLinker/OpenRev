import Foundation

/// Date ranges and chart buckets, worked out as the server does (src/server/lib/time.ts).
struct DemoRange {
    let period: String
    let from: Int64
    let to: Int64
    let interval: Granularity
    let timeZone: TimeZone

    struct Bucket {
        let start: Int64
        let label: String
    }

    var length: Int64 { to - from }

    private static let day = DemoWorld.dayLength
    private static let hour: Int64 = 3_600_000

    init(query: [String: String], timeZone: TimeZone, now: Int64, first: Int64) {
        self.timeZone = timeZone
        let calendar = Calendar.gregorian(timeZone)
        let nowDate = Date(timeIntervalSince1970: Double(now) / 1000)
        let today = CalendarDay(nowDate, in: timeZone)
        func start(_ day: CalendarDay) -> Int64 { DemoWorld.milliseconds(day.date(in: timeZone)) }
        func days(_ offset: Int) -> Int64 { start(today.adding(days: offset)) }
        func month(_ offset: Int) -> Int64 {
            let months = today.year * 12 + today.month - 1 + offset
            return start(CalendarDay(year: months / 12, month: months % 12 + 1, day: 1))
        }

        var from = days(-6)
        var to = days(1)
        var period = query["period"] ?? "7d"
        if let a = query["from"].flatMap(CalendarDay.init), let b = query["to"].flatMap(CalendarDay.init) {
            period = "custom"
            (from, to) = (start(a), start(max(a, b).adding(days: 1)))
        } else {
            switch period {
            case "today": from = days(0)
            case "yesterday": (from, to) = (days(-1), days(0))
            case "24h":
                to = (now / Self.hour + 1) * Self.hour
                from = to - 24 * Self.hour
            case "30d": from = days(-29)
            case "90d": from = days(-89)
            case "wtd": from = days(-((calendar.component(.weekday, from: nowDate) + 5) % 7))
            case "mtd": from = month(0)
            case "ytd": from = start(CalendarDay(year: today.year, month: 1, day: 1))
            case "12m": from = month(-11)
            case "all": from = start(CalendarDay(Date(timeIntervalSince1970: Double(min(first, now)) / 1000), in: timeZone))
            default: period = "7d"
            }
        }

        let span = to - from
        var interval: Granularity =
            span <= 2 * Self.day + Self.hour ? .hour : span <= 120 * Self.day ? .day : span <= 400 * Self.day ? .week : .month
        if period == "12m" || (period == "all" && span > 400 * Self.day) { interval = .month }
        if let asked = query["interval"].flatMap(Granularity.init),
            !(asked == .hour && span > 31 * Self.day), !(asked == .day && span > 3 * 366 * Self.day)
        {
            interval = asked
        }
        self.period = period
        self.from = from
        self.to = to
        self.interval = interval
    }

    func buckets() -> [Bucket] {
        var buckets: [Bucket] = []
        let calendar = Calendar.gregorian(timeZone)
        if interval == .hour {
            var labels: Set<String> = []
            for time in stride(from: from, to: to, by: Int(Self.hour)) {
                let date = Date(timeIntervalSince1970: Double(time) / 1000)
                let hour = calendar.component(.hour, from: date)
                let label = "\(CalendarDay(date, in: timeZone))T\(hour < 10 ? "0" : "")\(hour):00"
                if labels.insert(label).inserted { buckets.append(Bucket(start: time, label: label)) }
            }
            return buckets
        }
        var day = CalendarDay(Date(timeIntervalSince1970: Double(from) / 1000), in: timeZone)
        while true {
            let start = DemoWorld.milliseconds(day.date(in: timeZone))
            guard start < to else { return buckets }
            let label: CalendarDay =
                switch interval {
                case .week: day.adding(days: -((Calendar.gregorian(.gmt).component(.weekday, from: day.date(in: .gmt)) + 5) % 7))
                case .month: CalendarDay(year: day.year, month: day.month, day: 1)
                default: day
                }
            if buckets.last?.label != label.description { buckets.append(Bucket(start: start, label: label.description)) }
            day = day.adding(days: 1)
        }
    }
}
