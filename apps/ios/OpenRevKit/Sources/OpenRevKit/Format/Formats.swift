import Foundation

/// Every number, amount, date and place in the app, written the way the person's language writes it.
public struct Formats: Sendable, Hashable {
    public var locale: Locale

    public init(locale: Locale = .autoupdatingCurrent) { self.locale = locale }

    // MARK: Numbers

    /// `1,532`, and `15.3K` from ten thousand.
    public func count(_ value: Int, compact: Bool = true) -> String {
        if compact, value.magnitude >= 10_000 { return compactNumber(Double(value)) }
        return value.formatted(.number.locale(locale))
    }

    private func compactNumber(_ value: Double) -> String {
        value.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(locale))
    }

    /// `2.1%`, with two decimals below one percent, where they matter for conversion rates.
    public func percent(_ ratio: Double, decimals: Int? = nil) -> String {
        let size = abs(ratio)
        let decimals = decimals ?? (size > 0 && size < 0.01 ? 2 : size < 0.9995 ? 1 : 0)
        return ratio.formatted(.percent.precision(.fractionLength(0...decimals)).locale(locale))
    }

    // MARK: Money

    /// How many decimals a currency's amounts have, as OpenRev counts them: `USD` 2, `JPY` 0, `KWD` 3. The server stores
    /// amounts in that unit, so this must match it rather than what the phone would use to show the currency.
    public static func decimals(of currency: String) -> Int {
        switch currency.uppercased() {
        case "AFN", "ALL", "BIF", "CLP", "COP", "DJF", "GNF", "HUF", "IDR", "IQD", "IRR", "ISK", "JPY", "KMF", "KPW", "KRW", "LAK", "LBP", "MGA",
            "MMK", "PKR", "PYG", "RWF", "SLL", "SOS", "SYP", "UGX", "VND", "VUV", "XAF", "XOF", "XPF", "YER":
            0
        case "BHD", "JOD", "KWD", "LYD", "OMR", "TND": 3
        default: 2
        }
    }

    public static func major(_ minor: Double, _ currency: String) -> Double {
        minor / [1, 10, 100, 1000][decimals(of: currency)]
    }

    /// The same without a binary fraction's rounding, for amounts that other apps go on with.
    public static func majorDecimal(_ minor: Double, _ currency: String) -> Decimal {
        Decimal(Int64(minor.rounded())) / [1, 10, 100, 1000][decimals(of: currency)]
    }

    public enum MoneyStyle: Sendable {
        /// `$4,123`, and `$412K` from ten thousand: for figures.
        case short
        /// `$29`, `$29.50`, `$4,123`: decimals when there are any, and none from a thousand.
        case regular
        /// `$4,123.50`: for a payment.
        case exact
    }

    /// An amount in the currency's minor unit.
    public func money(_ minor: Double, _ currency: String, _ style: MoneyStyle = .short) -> String {
        let value = Self.major(minor, currency)
        let size = abs(value)
        if style == .short, size >= 10_000 { return compactMoney(value, currency) }
        let digits = Self.decimals(of: currency)
        let decimals: Int =
            switch style {
            case .exact: digits
            case .short, .regular: size >= 1000 || value == value.rounded() ? 0 : digits
            }
        return value.formatted(.currency(code: currency).presentation(.narrow).precision(.fractionLength(decimals)).locale(locale))
    }

    /// Foundation only shortens amounts from iOS 18, so this puts a shortened number where the language puts the amount.
    private func compactMoney(_ value: Double, _ currency: String) -> String {
        let one = 1.formatted(.number.locale(locale))
        let pattern = (value < 0 ? -1.0 : 1.0).formatted(.currency(code: currency).presentation(.narrow).precision(.fractionLength(0)).locale(locale))
        guard let digit = pattern.range(of: one) else { return "\(compactNumber(value)) \(currency)" }
        return pattern.replacingCharacters(in: digit, with: compactNumber(abs(value)))
    }

    // MARK: Change

    /// `+12%`. Nil when there's nothing to compare with.
    public func change(_ change: Double?) -> String? {
        guard let change, change.isFinite else { return nil }
        if change > 9.995 { return ">" + percent(9.99) }
        let decimals = abs(change) < 0.0995 ? 1 : 0
        return change.formatted(.percent.precision(.fractionLength(0...decimals)).sign(strategy: .always(includingZero: false)).locale(locale))
    }

    // MARK: Time

    /// `1m 14s`, `2h 5m`.
    public func duration(_ seconds: Double) -> String {
        let seconds = Duration.seconds(max(0, seconds.rounded()))
        let units: Set<Duration.UnitsFormatStyle.Unit> = seconds < .seconds(60) ? [.seconds] : seconds < .seconds(3600) ? [.minutes, .seconds] : [.hours, .minutes]
        return seconds.formatted(.units(allowed: units, width: .narrow).locale(locale))
    }

    /// The label of a chart's bucket. `long` is for the bucket that's selected.
    public func bucket(_ label: String, _ granularity: Granularity, long: Bool = false) -> String {
        guard let day = CalendarDay(label) else { return label }
        let hour = granularity == .hour ? Int(label.dropFirst(11).prefix(2)) ?? 0 : 0
        // The label is already on the website's calendar, so it's read and written in one fixed zone.
        let date = day.date(in: .gmt).addingTimeInterval(Double(hour) * 3600)
        var style = Date.FormatStyle(locale: locale, timeZone: .gmt)
        switch (granularity, long) {
        case (.hour, false): style = style.hour()
        case (.hour, true): style = style.weekday(.abbreviated).day().month(.abbreviated).hour().minute()
        case (.day, false), (.week, false): style = style.day().month(.abbreviated)
        case (.day, true): style = style.weekday(.abbreviated).day().month(.abbreviated).year()
        case (.week, true):
            let end = day.adding(days: 6).date(in: .gmt)
            return (date..<end).formatted(Date.IntervalFormatStyle(locale: locale, timeZone: .gmt).day().month(.abbreviated).year())
        case (.month, false): style = style.month(.abbreviated)
        case (.month, true): style = style.month(.wide).year()
        }
        return date.formatted(style)
    }

    /// `Nov 23 – Dec 22, 2026`: a range of days, both included.
    public func days(from: CalendarDay, to: CalendarDay) -> String {
        let style = Date.IntervalFormatStyle(locale: locale, timeZone: .gmt).day().month(.abbreviated).year()
        if from == to { return from.date(in: .gmt).formatted(Date.FormatStyle(locale: locale, timeZone: .gmt).day().month(.abbreviated).year()) }
        return (from.date(in: .gmt)..<to.date(in: .gmt)).formatted(style)
    }

    /// `3:42 PM` in the website's time zone.
    public func time(_ date: Date, in timeZone: TimeZone) -> String {
        date.formatted(Date.FormatStyle(locale: locale, timeZone: timeZone).hour().minute())
    }

    public func day(_ date: Date, in timeZone: TimeZone) -> String {
        date.formatted(Date.FormatStyle(locale: locale, timeZone: timeZone).weekday(.wide).day().month(.wide))
    }

    /// `Dec 22`.
    public func shortDay(_ date: Date, in timeZone: TimeZone) -> String {
        date.formatted(Date.FormatStyle(locale: locale, timeZone: timeZone).day().month(.abbreviated))
    }

    /// For "2 min. ago": something that happened is never still to come. A server's clock can be ahead of this device's.
    /// A second, because the words for no time at all begin with "in".
    public static func past(_ date: Date, at now: Date = .now) -> Date { min(date, now.addingTimeInterval(-1)) }

    public func dateAndTime(_ date: Date, in timeZone: TimeZone) -> String {
        date.formatted(Date.FormatStyle(locale: locale, timeZone: timeZone).day().month(.abbreviated).year().hour().minute())
    }

    // MARK: Places

    public func country(_ code: String?) -> String? {
        guard let code, code.count == 2 else { return code }
        return locale.localizedString(forRegionCode: code.uppercased()) ?? code
    }

    public static func flag(_ code: String?) -> String {
        guard let code, code.count == 2 else { return "🌐" }
        let letters = code.uppercased().unicodeScalars.compactMap { (65...90).contains($0.value) ? UnicodeScalar(0x1F1E6 + $0.value - 65) : nil }
        guard letters.count == 2 else { return "🌐" }
        return String(String.UnicodeScalarView(letters))
    }

    /// `Berlin, Germany`.
    public func place(city: String?, country: String?) -> String? {
        let parts = [city, self.country(country)].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }
}

/// How a figure compares with the period before.
public struct Trend: Hashable, Sendable {
    public enum Direction: Sendable { case up, down, flat }
    /// `0.12` for 12% more. Nil when there was nothing before.
    public let change: Double?

    public init(_ current: Double?, _ previous: Double?) {
        guard let current, let previous else { change = nil; return }
        if previous == 0 { change = nil } else { change = (current - previous) / abs(previous) }
    }

    public var direction: Direction? {
        change.map { abs($0) < 0.0005 ? .flat : $0 > 0 ? .up : .down }
    }
}

/// The payment systems whose name isn't just their id with a capital.
public enum ProviderName {
    public static func of(_ id: String) -> String {
        switch id.lowercased() {
        case "lemonsqueezy": "Lemon Squeezy"
        case "woocommerce": "WooCommerce"
        case "dodo": "Dodo Payments"
        case "api": "API"
        default: id.prefix(1).uppercased() + id.dropFirst()
        }
    }
}
