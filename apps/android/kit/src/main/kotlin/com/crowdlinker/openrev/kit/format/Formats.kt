package com.crowdlinker.openrev.kit

import java.math.BigDecimal
import java.text.DecimalFormat
import java.text.DecimalFormatSymbols
import java.text.NumberFormat
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.TemporalAccessor
import java.util.Currency
import java.util.Locale
import kotlin.math.abs

/** How a language writes dates and short numbers. Android knows this for every language; this knows English. */
interface Writing {
    /** A date pattern with these fields, in the language's order. `j` is the hour. */
    fun pattern(fields: String): String
    fun days(from: LocalDate, to: LocalDate): String

    /** `15.3K`. */
    fun compact(value: Double): String
}

open class EnglishWriting(private val is24Hour: Boolean = false) : Writing {
    override fun pattern(fields: String): String = when (fields) {
        "j" -> if (is24Hour) "HH" else "h\u202Fa"
        "jmm" -> if (is24Hour) "HH:mm" else "h:mm\u202Fa"
        "EEEMMMdjmm" -> "EEE, MMM d 'at' " + pattern("jmm")
        "yMMMdjmm" -> "MMM d, y 'at' " + pattern("jmm")
        "MMMd" -> "MMM d"
        "yMMMd" -> "MMM d, y"
        "yMMMEEEd" -> "EEE, MMM d, y"
        "MMM" -> "MMM"
        "yMMMM" -> "MMMM y"
        "MMMMEEEEd" -> "EEEE, MMMM d"
        else -> throw IllegalArgumentException(fields)
    }

    override fun days(from: LocalDate, to: LocalDate): String {
        fun text(day: LocalDate, pattern: String) = DateTimeFormatter.ofPattern(pattern, Locale.US).format(day)
        val space = "\u2009–\u2009"
        return when {
            from == to -> text(from, "MMM d, y")
            from.year != to.year -> text(from, "MMM d, y") + space + text(to, "MMM d, y")
            from.month != to.month -> text(from, "MMM d") + space + text(to, "MMM d, y")
            else -> text(from, "MMM d") + space + text(to, "d, y")
        }
    }

    override fun compact(value: Double): String {
        val format = NumberFormat.getNumberInstance(Locale.US).apply { maximumFractionDigits = 1 }
        val units = listOf("" to 1.0, "K" to 1e3, "M" to 1e6, "B" to 1e9, "T" to 1e12)
        // 999,960 is 1M, not 1000K.
        val index = units.indices.lastOrNull { index -> abs(value) / units[index].second >= 1 && (index == 0 || abs(value) >= units[index].second) } ?: 0
        val next = if (index < units.lastIndex && abs(value) / units[index].second >= 999.95) index + 1 else index
        return format.format(value / units[next].second) + units[next].first
    }
}

/** Every number, amount, date and place in the app, written the way the person's language writes it. */
class Formats(val locale: Locale = Locale.US, private val writing: Writing = EnglishWriting()) {
    // Numbers

    /** `1,532`, and `15.3K` from ten thousand. */
    fun count(value: Long, compact: Boolean = true): String =
        if (compact && abs(value) >= 10_000) writing.compact(value.toDouble()) else NumberFormat.getIntegerInstance(locale).format(value)

    fun count(value: Int): String = count(value.toLong())

    /** One decimal at most, and at least: a position in search results. */
    fun decimal(value: Double): String = NumberFormat.getNumberInstance(locale).apply {
        minimumFractionDigits = 1
        maximumFractionDigits = 1
    }.format(value)

    /** `2.1%`, with two decimals below one percent, where they matter for conversion rates. */
    fun percent(ratio: Double, decimals: Int? = null): String {
        val size = abs(ratio)
        return NumberFormat.getPercentInstance(locale).apply {
            minimumFractionDigits = 0
            maximumFractionDigits = decimals ?: if (size > 0 && size < 0.01) 2 else if (size < 0.9995) 1 else 0
        }.format(ratio)
    }

    // Money

    enum class MoneyStyle {
        /** `$4,123`, and `$412K` from ten thousand: for figures. */
        SHORT,

        /** `$29`, `$29.50`, `$4,123`: decimals when there are any, and none from a thousand. */
        REGULAR,

        /** `$4,123.50`: for a payment. */
        EXACT,
    }

    /** An amount in the currency's minor unit. */
    fun money(minor: Double, currency: String, style: MoneyStyle = MoneyStyle.SHORT): String {
        val value = major(minor, currency)
        val size = abs(value)
        if (style == MoneyStyle.SHORT && size >= 10_000) return compactMoney(value, currency)
        val digits = decimals(currency)
        return amount(value, currency, if (style != MoneyStyle.EXACT && (size >= 1000 || value == value.rounded())) 0 else digits)
    }

    private fun amount(value: Double, currency: String, decimals: Int): String {
        val format = NumberFormat.getCurrencyInstance(locale)
        // The symbol goes in last: letters need a space next to digits (CHF 29), and signs don't ($29). Until then a sign keeps
        // its place, because Android puts a space next to anything else.
        (format as? DecimalFormat)?.apply { decimalFormatSymbols = decimalFormatSymbols.apply { currencySymbol = PLACE.toString() } }
        // After the symbols: with new ones, Android 8 goes back to the currency's own decimals.
        format.minimumFractionDigits = decimals
        format.maximumFractionDigits = decimals
        val text = format.format(value)
        val place = text.indexOf(PLACE)
        if (place < 0) return "$text $currency"
        val symbol = symbol(currency)
        val before = if (place > 0 && text[place - 1].isDigit() && symbol.first().isLetter()) NBSP else ""
        val after = if (place + 1 < text.length && text[place + 1].isDigit() && symbol.last().isLetter()) NBSP else ""
        return text.substring(0, place) + before + symbol + after + text.substring(place + 1)
    }

    private fun symbol(currency: String): String {
        val code = currency.uppercase()
        return SYMBOLS[code] ?: runCatching { Currency.getInstance(code).getSymbol(locale) }.getOrNull()?.ifEmpty { null } ?: code
    }

    /** Puts a shortened number where the language puts the amount. */
    private fun compactMoney(value: Double, currency: String): String {
        val one = NumberFormat.getIntegerInstance(locale).format(1)
        return amount(if (value < 0) -1.0 else 1.0, currency, 0).replaceFirst(one, writing.compact(abs(value)))
    }

    // Change

    /** `+12%`. Null when there's nothing to compare with. */
    fun change(change: Double?): String? {
        if (change == null || !change.isFinite()) return null
        if (change > 9.995) return ">" + percent(9.99)
        val size = abs(change)
        val decimals = if (size < 0.0995) 1 else 0
        // What rounds to nothing has no sign.
        if (percent(size, decimals) == percent(0.0)) return percent(0.0)
        // The language decides where a sign goes and how a minus looks. A plus takes its place.
        val less = percent(-size, decimals)
        if (change < 0) return less
        val minus = DecimalFormatSymbols.getInstance(locale).minusSign
        val place = less.indexOfFirst { it == minus || it == '-' || it == '\u2212' }
        return if (place < 0) "+" + percent(size, decimals) else less.replaceRange(place, place + 1, "+")
    }

    // Time

    /** `1m 14s`, `2h 5m`. */
    fun duration(seconds: Double): String {
        val total = maxOf(0.0, seconds).rounded().toLong()
        fun join(first: Long, a: String, second: Long, b: String) = listOfNotNull(if (first > 0) "$first$a" else null, if (second > 0) "$second$b" else null).joinToString(" ")
        return when {
            total < 60 -> "${total}s"
            total < 3600 -> join(total / 60, "m", total % 60, "s")
            else -> {
                val minutes = Math.rint(total / 60.0).toLong()
                join(minutes / 60, "h", minutes % 60, "m")
            }
        }
    }

    fun duration(duration: Duration): String = duration(duration.toMillis() / 1000.0)

    private fun write(date: TemporalAccessor, fields: String): String = DateTimeFormatter.ofPattern(writing.pattern(fields), locale).format(date)

    /** The label of a chart's bucket. `long` is for the bucket that's selected. */
    fun bucket(label: String, granularity: Granularity, long: Boolean = false): String {
        val day = day(label) ?: return label
        val hour = if (granularity == Granularity.HOUR) label.drop(11).take(2).toIntOrNull()?.takeIf { it in 0..23 } ?: 0 else 0
        // The label is already on the website's calendar.
        val time: LocalDateTime = day.atTime(hour, 0)
        return when (granularity) {
            Granularity.HOUR -> write(time, if (long) "EEEMMMdjmm" else "j")
            Granularity.DAY -> write(time, if (long) "yMMMEEEd" else "MMMd")
            Granularity.WEEK -> if (long) writing.days(day, day.plusDays(6)) else write(time, "MMMd")
            Granularity.MONTH -> write(time, if (long) "yMMMM" else "MMM")
        }
    }

    /** `Nov 23 – Dec 22, 2026`: a range of days, both included. */
    fun days(from: LocalDate, to: LocalDate): String = writing.days(minOf(from, to), maxOf(from, to))

    fun date(day: LocalDate): String = write(day, "yMMMd")

    /** `3:42 PM` in the website's time zone. */
    fun time(date: Instant, zone: ZoneId): String = write(date.atZone(zone), "jmm")

    fun day(date: Instant, zone: ZoneId): String = write(date.atZone(zone), "MMMMEEEEd")

    /** `Dec 22`. */
    fun shortDay(date: Instant, zone: ZoneId): String = write(date.atZone(zone), "MMMd")

    fun dateAndTime(date: Instant, zone: ZoneId): String = write(date.atZone(zone), "yMMMdjmm")

    enum class AgoStyle {
        /** `2m ago`. */
        NARROW,

        /** `2 min. ago`, `yesterday`. */
        SHORT,

        /** `2 minutes ago`, `yesterday`. */
        WIDE,
    }

    /**
     * How long ago something was. What happened is never still to come: a server's clock can be ahead of this device's.
     */
    fun ago(date: Instant, style: AgoStyle, now: Instant = Instant.now()): String {
        val seconds = maxOf(1, Duration.between(date, now).seconds)
        val (count, unit) = when {
            seconds < 60 -> seconds to 0
            seconds < 3600 -> seconds / 60 to 1
            seconds < 86_400 -> seconds / 3600 to 2
            seconds < 7 * 86_400 -> seconds / 86_400 to 3
            seconds < 30 * 86_400 -> seconds / (7 * 86_400) to 4
            seconds < 365 * 86_400 -> seconds / (30 * 86_400) to 5
            else -> seconds / (365 * 86_400) to 6
        }
        if (style == AgoStyle.NARROW) return "$count${listOf("s", "m", "h", "d", "w", "mo", "y")[unit]} ago"
        if (count == 1L && unit == 3) return "yesterday"
        if (style == AgoStyle.SHORT) {
            if (count == 1L && unit > 3) return "last " + listOf("wk.", "mo.", "yr.")[unit - 4]
            return "$count ${listOf("sec.", "min.", "hr.", "days", "wk.", "mo.", "yr.")[unit]} ago"
        }
        val name = listOf("second", "minute", "hour", "day", "week", "month", "year")[unit]
        if (count == 1L && unit > 3) return "last $name"
        return "$count $name${if (count == 1L) "" else "s"} ago"
    }

    // Places

    fun country(code: String?): String? {
        if (code == null || code.length != 2) return code
        return Locale.Builder().runCatching { setRegion(code).build() }.getOrNull()?.getDisplayCountry(locale)?.ifEmpty { null } ?: code
    }

    /** `Berlin, Germany`. */
    fun place(city: String?, country: String?): String? = listOfNotNull(city, country(country)).ifEmpty { null }?.joinToString(", ")

    companion object {
        private const val PLACE = '$'
        private const val NBSP = "\u00A0"

        /** Short signs, as people of the currency write them: a dollar is `$` everywhere. */
        private val SYMBOLS = listOf(
            "ARS", "AUD", "BBD", "BMD", "BND", "BSD", "BZD", "CAD", "CLP", "COP", "CUC", "CUP", "DOP", "FJD", "GYD", "HKD", "JMD", "KYD", "LRD", "MXN", "NAD", "NZD",
            "SBD", "SGD", "SRD", "TTD", "TWD", "USD", "UYU", "XCD",
        ).associateWith { "$" } + mapOf(
            "AFN" to "؋", "AMD" to "֏", "AOA" to "Kz", "AZN" to "₼", "BAM" to "KM", "BDT" to "৳", "BOB" to "Bs", "BRL" to "R$", "BWP" to "P", "CNY" to "¥",
            "JPY" to "¥", "CRC" to "₡", "CZK" to "Kč", "DKK" to "kr", "ISK" to "kr", "NOK" to "kr", "SEK" to "kr", "EGP" to "E£", "EUR" to "€", "FKP" to "£",
            "GBP" to "£", "GIP" to "£", "SHP" to "£", "SSP" to "£", "SYP" to "£", "GEL" to "₾", "GHS" to "GH₵", "GNF" to "FG", "GTQ" to "Q", "HNL" to "L",
            "HUF" to "Ft", "IDR" to "Rp", "ILS" to "₪", "INR" to "₹", "KHR" to "៛", "KMF" to "CF", "KPW" to "₩", "KRW" to "₩", "KZT" to "₸", "LAK" to "₭",
            "LBP" to "L£", "LKR" to "Rs", "MUR" to "Rs", "NPR" to "Rs", "PKR" to "Rs", "MGA" to "Ar", "MMK" to "K", "MNT" to "₮", "MYR" to "RM", "NGN" to "₦",
            "NIO" to "C$", "PHP" to "₱", "PLN" to "zł", "PYG" to "₲", "RON" to "lei", "RUB" to "₽", "RWF" to "RF", "STN" to "Db", "THB" to "฿", "TOP" to "T$",
            "TRY" to "₺", "UAH" to "₴", "VND" to "₫", "XAF" to "FCFA", "XOF" to "F CFA", "XPF" to "CFPF", "ZAR" to "R", "ZMW" to "ZK",
        )

        private val whole = setOf(
            "AFN", "ALL", "BIF", "CLP", "COP", "DJF", "GNF", "HUF", "IDR", "IQD", "IRR", "ISK", "JPY", "KMF", "KPW", "KRW", "LAK", "LBP", "MGA", "MMK", "PKR", "PYG",
            "RWF", "SLL", "SOS", "SYP", "UGX", "VND", "VUV", "XAF", "XOF", "XPF", "YER",
        )
        private val thousandths = setOf("BHD", "JOD", "KWD", "LYD", "OMR", "TND")

        /**
         * How many decimals a currency's amounts have, as OpenRev counts them: `USD` 2, `JPY` 0, `KWD` 3. The server stores
         * amounts in that unit, so this must match it rather than what the phone would use to show the currency.
         */
        fun decimals(currency: String): Int = when (currency.uppercase()) {
            in whole -> 0
            in thousandths -> 3
            else -> 2
        }

        fun major(minor: Double, currency: String): Double = minor / listOf(1.0, 10.0, 100.0, 1000.0)[decimals(currency)]

        /** The same without a binary fraction's rounding. */
        fun majorDecimal(minor: Double, currency: String): BigDecimal = BigDecimal(minor.rounded().toLong()).movePointLeft(decimals(currency))

        fun flag(code: String?): String {
            val letters = code?.uppercase()?.takeIf { it.length == 2 && it.all { letter -> letter in 'A'..'Z' } } ?: return "🌐"
            return letters.map { String(Character.toChars(0x1F1E6 + (it - 'A'))) }.joinToString("")
        }
    }
}

/** How a figure compares with the period before. */
data class Trend(
    /** `0.12` for 12% more. Null when there was nothing before. */
    val change: Double?,
) {
    enum class Direction { UP, DOWN, FLAT }

    constructor(current: Double?, previous: Double?) : this(
        if (current == null || previous == null || previous == 0.0) null else (current - previous) / abs(previous),
    )

    val direction: Direction?
        get() = change?.let { if (abs(it) < 0.0005) Direction.FLAT else if (it > 0) Direction.UP else Direction.DOWN }

    companion object {
        val none = Trend(null)
    }
}

/** The payment systems whose name isn't just their id with a capital. */
object ProviderName {
    fun of(id: String): String = when (id.lowercase()) {
        "lemonsqueezy" -> "Lemon Squeezy"
        "woocommerce" -> "WooCommerce"
        "dodo" -> "Dodo Payments"
        "api" -> "API"
        else -> id.replaceFirstChar { it.uppercase() }
    }
}
