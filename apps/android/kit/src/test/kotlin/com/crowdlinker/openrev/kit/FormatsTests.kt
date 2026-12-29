package com.crowdlinker.openrev.kit

import java.math.BigDecimal
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Languages separate with no-break and thin spaces, which look the same in a failure message. */
private fun plain(text: String?): String? =
    text?.map { if (it.isWhitespace()) ' ' else it }?.filter { it != '\u200E' && it != '\u200F' && it != '\u061C' }?.joinToString("")

class FormatsTests {
    private val us = Formats()
    private val germany = Formats(Locale.GERMANY, JavaWriting(Locale.GERMANY, mapOf("j" to "HH 'Uhr'")))
    private val france = Formats(Locale.FRANCE, JavaWriting(Locale.FRANCE))
    private val japan = Formats(Locale.JAPAN, JavaWriting(Locale.JAPAN))
    private val india = Locale.forLanguageTag("hi-IN").let { Formats(it, JavaWriting(it)) }
    private val egypt = Locale.forLanguageTag("ar-EG").let { Formats(it, JavaWriting(it)) }

    @Test fun counts() {
        assertEquals("0", us.count(0))
        assertEquals("1,532", us.count(1532))
        assertEquals("9,999", us.count(9999))
        assertEquals("15.3K", us.count(15_320))
        assertEquals("1.2M", us.count(1_250_000))
        assertEquals("4.2B", us.count(4_200_000_000))
        assertEquals("1M", us.count(999_960))
        assertEquals("-15.3K", us.count(-15_320))
        assertEquals("15,320", us.count(15_320, compact = false))
        assertEquals("1.532", germany.count(1532))
        assertEquals("1.5万", plain(japan.count(15_320)))
    }

    @Test fun money() {
        assertEquals("$29", us.money(2900.0, "USD"))
        assertEquals("$29.50", us.money(2950.0, "USD"))
        assertEquals("$4,124", us.money(412_350.0, "USD"))
        assertEquals("$4,123.50", us.money(412_350.0, "USD", Formats.MoneyStyle.EXACT))
        assertEquals("$412.4K", us.money(41_235_000.0, "USD"))
        assertEquals("$412,350", us.money(41_235_000.0, "USD", Formats.MoneyStyle.REGULAR))
        assertEquals("-$49", us.money(-4900.0, "USD"))
        assertEquals("-$25K", us.money(-2_500_000.0, "USD"))
        assertEquals("$0", us.money(0.0, "USD"))
        assertEquals("$1T", us.money(99_999_999_999_900.0, "USD"))
        assertEquals("$2.69", us.money(269.1, "USD"))
    }

    @Test fun moneyInOtherCurrenciesAndLanguages() {
        assertEquals("¥1,200", us.money(1200.0, "JPY"))
        assertTrue("1.500" in us.money(1500.0, "KWD", Formats.MoneyStyle.EXACT))
        assertEquals("29,50 €", plain(germany.money(2950.0, "EUR")))
        assertEquals("12.345 €", plain(germany.money(1_234_500.0, "EUR")))
        assertEquals("1,2 Mio. €", plain(germany.money(123_450_000.0, "EUR")))
        assertEquals("15,3 k €", plain(france.money(1_530_000.0, "EUR")))
        assertTrue(plain(japan.money(1_500_000.0, "JPY")) in listOf("¥150万", "￥150万"))
        assertTrue(plain(india.money(15_000_000.0, "INR"))!!.startsWith("₹1.5"))
        assertFalse("15,000" in egypt.money(1_500_000.0, "EGP"))
        // A currency nobody knows still shows, with its code.
        assertTrue("29" in us.money(2900.0, "ZZZ"))
    }

    /** Short signs, also of currencies whose sign Java doesn't know in English. Letters keep their distance. */
    @Test fun signsOfCurrencies() {
        assertEquals("RM 29", plain(us.money(2900.0, "MYR")))
        assertEquals("kr 29", plain(us.money(2900.0, "SEK")))
        assertEquals("R$29", us.money(2900.0, "BRL"))
        assertEquals("$29", us.money(2900.0, "UYU"))
        assertEquals("-CHF 29", plain(us.money(-2900.0, "CHF")))
        assertEquals("29 kr", plain(Formats(Locale.forLanguageTag("sv-SE")).money(2900.0, "SEK")))
    }

    @Test fun percentagesAndChange() {
        assertEquals("2.1%", us.percent(0.021))
        assertEquals("0.42%", us.percent(0.0042))
        assertEquals("0%", us.percent(0.0))
        assertEquals("100%", us.percent(1.0))
        assertEquals("+12%", us.change(0.124))
        assertEquals("-3.1%", us.change(-0.031))
        assertEquals("0%", us.change(0.0))
        assertEquals("0%", us.change(-0.0001))
        assertEquals(">999%", us.change(25.0))
        assertNull(us.change(null))
        assertEquals(0.2, Trend(12.0, 10.0).change!!, 0.0)
        assertEquals(Trend.Direction.UP, Trend(-5.0, -10.0).direction)
        assertNull(Trend(5.0, 0.0).change)
        assertNull(Trend(0.0, 0.0).direction)
        assertEquals(Trend.Direction.FLAT, Trend(5.0, 5.0).direction)
        assertNull(Trend(null, 5.0).change)
    }

    /** A minus isn't the same everywhere, and neither is its place. */
    @Test fun changeInOtherLanguages() {
        assertEquals("+12 %", plain(germany.change(0.124)))
        assertEquals("-12 %", plain(germany.change(-0.124)))
        assertEquals("\u221212 %", plain(Formats(Locale.forLanguageTag("sv-SE")).change(-0.124)))
        assertEquals("+12 %", plain(Formats(Locale.forLanguageTag("sv-SE")).change(0.124)))
        assertEquals("+١٢٪", plain(egypt.change(0.124)))
    }

    @Test fun time() {
        assertEquals("0s", us.duration(0.0))
        assertEquals("1m 14s", us.duration(73.6))
        assertEquals("2h 5m", us.duration(7500.0))
        assertEquals("1m", us.duration(60.0))
        // To the nearest minute.
        assertEquals("2h 1m", us.duration(7259.0))
        assertEquals("2h", us.duration(7175.0))
        assertEquals("Dec 22", us.bucket("2026-12-22", Granularity.DAY))
        assertEquals("Tue, Dec 22, 2026", us.bucket("2026-12-22", Granularity.DAY, long = true))
        assertEquals("3 PM", plain(us.bucket("2026-12-22T15:00", Granularity.HOUR)))
        assertEquals("15 Uhr", germany.bucket("2026-12-22T15:00", Granularity.HOUR))
        assertEquals("December 2026", us.bucket("2026-12-01", Granularity.MONTH, long = true))
        assertEquals("Dec 21 – 27, 2026", plain(us.bucket("2026-12-21", Granularity.WEEK, long = true)))
        assertEquals("odd", us.bucket("odd", Granularity.DAY))
        assertEquals("9:00 AM", plain(us.time(Instant.EPOCH, ZoneId.of("Asia/Tokyo"))))
        assertEquals("Nov 23 – Dec 22, 2026", plain(us.days(date("2026-11-23"), date("2026-12-22"))))
    }

    @Test fun whatHappenedIsNeverStillToCome() {
        val now = seconds(1_798_000_000L)
        assertEquals("1 second ago", us.ago(now.plusSeconds(120), Formats.AgoStyle.WIDE, now))
        assertEquals("1 second ago", us.ago(now, Formats.AgoStyle.WIDE, now))
        assertEquals("2 minutes ago", us.ago(now.minusSeconds(120), Formats.AgoStyle.WIDE, now))
        assertEquals("2 min. ago", us.ago(now.minusSeconds(120), Formats.AgoStyle.SHORT, now))
        assertEquals("2m ago", us.ago(now.minusSeconds(120), Formats.AgoStyle.NARROW, now))
    }

    @Test fun places() {
        assertEquals("Germany", us.country("DE"))
        assertEquals("Deutschland", germany.country("DE"))
        assertEquals("Berlin, Germany", us.place("Berlin", "DE"))
        assertNull(us.place(null, null))
        assertEquals("🇩🇪", Formats.flag("de"))
        assertEquals("🌐", Formats.flag(""))
        assertEquals("🌐", Formats.flag("1x"))
    }

    @Test fun exactAmounts() {
        assertEquals(BigDecimal("19.99"), Formats.majorDecimal(1999.0, "USD"))
        assertEquals(BigDecimal(987_654_321_012), Formats.majorDecimal(987_654_321_012.0, "JPY"))
        assertEquals(BigDecimal("-1.005"), Formats.majorDecimal(-1005.0, "KWD"))
    }
}
