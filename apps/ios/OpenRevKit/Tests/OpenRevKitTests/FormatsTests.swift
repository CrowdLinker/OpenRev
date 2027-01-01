import Foundation
import Testing

@testable import OpenRevKit

/// ICU separates with no-break and thin spaces, which look the same in a failure message.
private func plain(_ text: String?) -> String? {
    text.map { String($0.map { $0.isWhitespace ? " " : $0 }).filter { $0 != "\u{200E}" && $0 != "\u{200F}" && $0 != "\u{061C}" } }
}

private let us = Formats(locale: Locale(identifier: "en_US"))
private let germany = Formats(locale: Locale(identifier: "de_DE"))
private let france = Formats(locale: Locale(identifier: "fr_FR"))
private let japan = Formats(locale: Locale(identifier: "ja_JP"))
private let india = Formats(locale: Locale(identifier: "hi_IN"))
private let egypt = Formats(locale: Locale(identifier: "ar_EG"))

@Suite struct FormatsTests {
    @Test func counts() {
        #expect(us.count(0) == "0")
        #expect(us.count(1532) == "1,532")
        #expect(us.count(9999) == "9,999")
        #expect(us.count(15_320) == "15.3K")
        #expect(us.count(1_250_000) == "1.2M" || us.count(1_250_000) == "1.3M")
        #expect(us.count(4_200_000_000) == "4.2B")
        #expect(us.count(15_320, compact: false) == "15,320")
        #expect(germany.count(1532) == "1.532")
        #expect(plain(japan.count(15_320)) == "1.5万")
    }

    @Test func money() {
        #expect(us.money(2900, "USD") == "$29")
        #expect(us.money(2950, "USD") == "$29.50")
        #expect(us.money(412_350, "USD") == "$4,124" || us.money(412_350, "USD") == "$4,123" || us.money(412_350, "USD") == "$4,124")
        #expect(us.money(412_350, "USD", .exact) == "$4,123.50")
        #expect(us.money(41_235_000, "USD") == "$412.4K" || us.money(41_235_000, "USD") == "$412.3K")
        #expect(us.money(41_235_000, "USD", .regular) == "$412,350")
        #expect(us.money(-4900, "USD") == "-$49")
        #expect(us.money(-2_500_000, "USD") == "-$25K")
        #expect(us.money(0, "USD") == "$0")
        #expect(us.money(99_999_999_999_900, "USD") == "$1T")
        #expect(us.money(269.1, "USD") == "$2.69")
    }

    @Test func moneyInOtherCurrenciesAndLanguages() {
        #expect(us.money(1200, "JPY") == "¥1,200")
        #expect(us.money(1500, "KWD", .exact).contains("1.500"))
        #expect(plain(germany.money(2950, "EUR")) == "29,50 €")
        #expect(plain(germany.money(1_234_500, "EUR")) == "12.345 €")
        #expect(plain(germany.money(123_450_000, "EUR")) == "1,2 Mio. €")
        #expect(plain(france.money(1_530_000, "EUR")) == "15,3 k €")
        #expect(plain(japan.money(1_500_000, "JPY")) == "¥150万" || plain(japan.money(1_500_000, "JPY")) == "￥150万")
        #expect(plain(india.money(15_000_000, "INR"))?.hasPrefix("₹1.5") == true)
        #expect(!egypt.money(1_500_000, "EGP").contains("15,000"))
        // A currency nobody knows still shows, with its code.
        #expect(us.money(2900, "ZZZ").contains("29"))
    }

    @Test func percentagesAndChange() {
        #expect(us.percent(0.021) == "2.1%")
        #expect(us.percent(0.0042) == "0.42%")
        #expect(us.percent(0) == "0%")
        #expect(us.percent(1) == "100%")
        #expect(us.change(0.124) == "+12%")
        #expect(us.change(-0.031) == "-3.1%")
        #expect(us.change(0) == "0%")
        #expect(us.change(25) == ">999%")
        #expect(us.change(nil) == nil)
        #expect(Trend(12, 10).change == 0.2)
        #expect(Trend(-5, -10).direction == .up)
        #expect(Trend(5, 0).change == nil)
        #expect(Trend(0, 0).direction == nil)
        #expect(Trend(5, 5).direction == .flat)
        #expect(Trend(nil, 5).change == nil)
    }

    @Test func time() {
        #expect(us.duration(0) == "0s")
        #expect(us.duration(73.6) == "1m 14s")
        #expect(us.duration(7500) == "2h 5m")
        #expect(us.bucket("2026-12-22", .day) == "Dec 22")
        #expect(us.bucket("2026-12-22", .day, long: true) == "Tue, Dec 22, 2026")
        #expect(plain(us.bucket("2026-12-22T15:00", .hour)) == "3 PM")
        #expect(germany.bucket("2026-12-22T15:00", .hour) == "15 Uhr")
        #expect(us.bucket("2026-12-01", .month, long: true) == "December 2026")
        #expect(plain(us.bucket("2026-12-21", .week, long: true)) == "Dec 21 – 27, 2026")
        #expect(us.bucket("odd", .day) == "odd")
        let tokyo = TimeZone(identifier: "Asia/Tokyo")!
        #expect(plain(us.time(Date(timeIntervalSince1970: 0), in: tokyo)) == "9:00 AM")
        #expect(plain(us.days(from: .init(year: 2026, month: 11, day: 23), to: .init(year: 2026, month: 12, day: 22))) == "Nov 23 – Dec 22, 2026")
    }

    @Test func whatHappenedIsNeverStillToCome() {
        let now = Date(timeIntervalSince1970: 1_798_000_000)
        #expect(Formats.past(now.addingTimeInterval(120), at: now) == now.addingTimeInterval(-1))
        #expect(Formats.past(now, at: now) == now.addingTimeInterval(-1))
        #expect(Formats.past(now.addingTimeInterval(-120), at: now) == now.addingTimeInterval(-120))
    }

    @Test func places() {
        #expect(us.country("DE") == "Germany")
        #expect(germany.country("DE") == "Deutschland")
        #expect(us.place(city: "Berlin", country: "DE") == "Berlin, Germany")
        #expect(us.place(city: nil, country: nil) == nil)
        #expect(Formats.flag("de") == "🇩🇪")
        #expect(Formats.flag("") == "🌐")
        #expect(Formats.flag("1x") == "🌐")
    }

    @Test func exactAmounts() {
        #expect(Formats.majorDecimal(1999, "USD") == Decimal(string: "19.99"))
        #expect(Formats.majorDecimal(987_654_321_012, "JPY") == Decimal(987_654_321_012))
        #expect(Formats.majorDecimal(-1005, "KWD") == Decimal(string: "-1.005"))
    }
}
