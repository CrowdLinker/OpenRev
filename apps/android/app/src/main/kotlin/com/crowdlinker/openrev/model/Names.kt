package com.crowdlinker.openrev.model

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.AcquisitionGroup
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.Channels
import com.crowdlinker.openrev.kit.ConnectionProblem
import com.crowdlinker.openrev.kit.CrawlerCategory
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.Origin
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Point
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.SocialPost
import com.crowdlinker.openrev.views.channel
import kotlin.math.abs

fun Period.title(formats: Formats): String = when (this) {
    Period.Today -> "Today"
    Period.Yesterday -> "Yesterday"
    Period.Last24Hours -> "Last 24 hours"
    Period.Last7Days -> "Last 7 days"
    Period.Last30Days -> "Last 30 days"
    Period.Last90Days -> "Last 90 days"
    Period.WeekToDate -> "Week to date"
    Period.MonthToDate -> "Month to date"
    Period.YearToDate -> "Year to date"
    Period.Last12Months -> "Last 12 months"
    Period.AllTime -> "All time"
    is Period.Custom -> formats.days(from, to)
}

/** What happened, in words. They say that money went back, so the amount has no minus. */
fun Payment.title(formats: Formats, currency: String): String {
    val amount = formats.money(abs(revenue), revenueCurrency ?: currency, Formats.MoneyStyle.REGULAR)
    return when (kind) {
        Payment.Kind.NEW -> "Paid $amount"
        Payment.Kind.RENEWAL -> "Renewed for $amount"
        Payment.Kind.REFUND -> "Refunded $amount"
    }
}

val Granularity.title: String
    get() = when (this) {
        Granularity.HOUR -> "By hour"
        Granularity.DAY -> "By day"
        Granularity.WEEK -> "By week"
        Granularity.MONTH -> "By month"
    }

val ReportDimension.title: String
    get() = when (this) {
        ReportDimension.CHANNEL -> "Channels"
        ReportDimension.SOURCE -> "Sources"
        ReportDimension.REFERRER -> "Referrer domains"
        ReportDimension.CAMPAIGN -> "Campaigns"
        ReportDimension.UTM_SOURCE -> "UTM sources"
        ReportDimension.UTM_MEDIUM -> "UTM mediums"
        ReportDimension.UTM_TERM -> "UTM terms"
        ReportDimension.UTM_CONTENT -> "UTM contents"
        ReportDimension.REF -> "Ref tags"
        ReportDimension.PAGE -> "Pages"
        ReportDimension.ENTRY_PAGE -> "Entry pages"
        ReportDimension.EXIT_PAGE -> "Exit pages"
        ReportDimension.HOSTNAME -> "Hostnames"
        ReportDimension.OUTBOUND -> "Exit links"
        ReportDimension.COUNTRY -> "Countries"
        ReportDimension.REGION -> "Regions"
        ReportDimension.CITY -> "Cities"
        ReportDimension.DEVICE -> "Devices"
        ReportDimension.BROWSER -> "Browsers"
        ReportDimension.OS -> "Systems"
        ReportDimension.GOAL -> "Goals"
    }

/** One of them, for filters. */
val ReportDimension.singular: String
    get() = when (this) {
        ReportDimension.CHANNEL -> "Channel"
        ReportDimension.SOURCE -> "Source"
        ReportDimension.REFERRER -> "Referrer domain"
        ReportDimension.CAMPAIGN -> "Campaign"
        ReportDimension.UTM_SOURCE -> "UTM source"
        ReportDimension.UTM_MEDIUM -> "UTM medium"
        ReportDimension.UTM_TERM -> "UTM term"
        ReportDimension.UTM_CONTENT -> "UTM content"
        ReportDimension.REF -> "Ref tag"
        ReportDimension.PAGE -> "Page"
        ReportDimension.ENTRY_PAGE -> "Entry page"
        ReportDimension.EXIT_PAGE -> "Exit page"
        ReportDimension.HOSTNAME -> "Hostname"
        ReportDimension.OUTBOUND -> "Exit link"
        ReportDimension.COUNTRY -> "Country"
        ReportDimension.REGION -> "Region"
        ReportDimension.CITY -> "City"
        ReportDimension.DEVICE -> "Device"
        ReportDimension.BROWSER -> "Browser"
        ReportDimension.OS -> "System"
        ReportDimension.GOAL -> "Goal"
    }

@get:DrawableRes
val ReportDimension.icon: Int
    get() = when (this) {
        ReportDimension.CHANNEL -> R.drawable.ic_branch
        ReportDimension.SOURCE, ReportDimension.REFERRER -> R.drawable.ic_link
        ReportDimension.CAMPAIGN, ReportDimension.UTM_SOURCE, ReportDimension.UTM_MEDIUM, ReportDimension.UTM_TERM, ReportDimension.UTM_CONTENT, ReportDimension.REF ->
            R.drawable.ic_campaign
        ReportDimension.PAGE -> R.drawable.ic_page
        ReportDimension.ENTRY_PAGE -> R.drawable.ic_entry
        ReportDimension.EXIT_PAGE, ReportDimension.OUTBOUND -> R.drawable.ic_up_right
        ReportDimension.HOSTNAME -> R.drawable.ic_globe
        ReportDimension.COUNTRY, ReportDimension.REGION, ReportDimension.CITY -> R.drawable.ic_place
        ReportDimension.DEVICE -> R.drawable.ic_phone
        ReportDimension.BROWSER -> R.drawable.ic_browser
        ReportDimension.OS -> R.drawable.ic_settings
        ReportDimension.GOAL -> R.drawable.ic_goal
    }

/** A row's value as people read it. */
fun ReportDimension.display(value: String, formats: Formats): String = when {
    value == BreakdownRow.UNATTRIBUTED -> "Not linked to a visit"
    value.isEmpty() -> if (this == ReportDimension.CHANNEL || this == ReportDimension.SOURCE || this == ReportDimension.REFERRER) DIRECT else "None"
    this == ReportDimension.COUNTRY -> formats.country(value) ?: value
    this == ReportDimension.DEVICE -> DeviceName.of(value)
    else -> value
}

const val DIRECT = "Direct / None"

object SourceName {
    /** `Google · ad`: paid visits must never look like free ones. */
    fun of(source: String, channel: String?): String = if (Channels.isAd(channel)) "$source · ad" else source
}

/** Null without a source, and for a channel's own name. */
val Origin.sourceName: String? get() = source?.let { SourceName.of(it, channel) }

object DeviceName {
    fun of(value: String): String = when (value.lowercase()) {
        "mobile" -> "Phone"
        "desktop" -> "Computer"
        "tablet" -> "Tablet"
        else -> value.replaceFirstChar { it.uppercase() }
    }

    @DrawableRes
    fun icon(value: String?): Int = when (value?.lowercase()) {
        "mobile" -> R.drawable.ic_phone
        "tablet" -> R.drawable.ic_tablet
        "desktop" -> R.drawable.ic_computer
        else -> R.drawable.ic_device
    }
}

val Filter.Match.title: String
    get() = when (this) {
        Filter.Match.IS -> "is"
        Filter.Match.IS_NOT -> "is not"
        Filter.Match.CONTAINS -> "contains"
        Filter.Match.DOES_NOT_CONTAIN -> "doesn't contain"
    }

fun Filter.summary(formats: Formats): String {
    val names = values.map { dimension.display(it, formats) }
    val list = when (names.size) {
        0, 1 -> names.joinToString("")
        2 -> "${names[0]} or ${names[1]}"
        else -> names.dropLast(1).joinToString(", ") + ", or " + names.last()
    }
    return if (match == Filter.Match.IS) list else "${dimension.singular} ${match.title} $list"
}

val AcquisitionGroup.title: String get() = dimension.title

/** A figure of the reports. */
enum class Metric(val title: String) {
    VISITORS("Visitors"), REVENUE("Revenue"), CONVERSION_RATE("Conversion"), REVENUE_PER_VISITOR("Revenue per visitor"),

    /** The website's "#1 KPI": the goal its owner chose to follow, if any. */
    GOAL("Goal"),
    VISITS("Visits"), PAGEVIEWS("Page views"), BOUNCE_RATE("Bounce rate"), VISIT_DURATION("Visit duration");

    /** The goal goes by its own name. */
    fun name(metrics: Metrics?): String = if (this == GOAL) metrics?.kpi?.goal ?: title else title

    val isMoney: Boolean get() = this == REVENUE || this == REVENUE_PER_VISITOR || this == CONVERSION_RATE
    val isBetterWhenLower: Boolean get() = this == BOUNCE_RATE

    /** Totals are drawn from zero as bars; rates as a line. */
    val isTotal: Boolean get() = this == VISITORS || this == REVENUE || this == VISITS || this == PAGEVIEWS

    fun value(metrics: Metrics): Double? = when (this) {
        VISITORS -> metrics.visitors.toDouble()
        REVENUE -> metrics.revenue
        CONVERSION_RATE -> metrics.conversionRate
        REVENUE_PER_VISITOR -> metrics.revenuePerVisitor
        GOAL -> metrics.kpi?.conversionRate
        VISITS -> metrics.sessions.toDouble()
        PAGEVIEWS -> metrics.pageviews.toDouble()
        BOUNCE_RATE -> metrics.bounceRate
        VISIT_DURATION -> metrics.sessionDuration
    }

    fun value(point: Point): Double? {
        fun share(count: Long?) = count?.let { if (point.visitors > 0) minOf(1.0, it.toDouble() / point.visitors) else 0.0 }
        return when (this) {
            VISITORS -> point.visitors.toDouble()
            REVENUE -> point.revenue
            CONVERSION_RATE -> share(point.customers)
            REVENUE_PER_VISITOR -> point.revenue?.let { if (point.visitors > 0) it / point.visitors else 0.0 }
            GOAL -> share(point.conversions)
            VISITS -> point.sessions.toDouble()
            PAGEVIEWS -> point.pageviews.toDouble()
            BOUNCE_RATE -> point.bounceRate
            VISIT_DURATION -> point.sessionDuration
        }
    }

    fun text(value: Double?, currency: String, formats: Formats): String {
        if (value == null) return "–"
        return when (this) {
            VISITORS, VISITS, PAGEVIEWS -> formats.count(value.toLong())
            REVENUE -> formats.money(value, currency)
            REVENUE_PER_VISITOR -> formats.money(value, currency, Formats.MoneyStyle.REGULAR)
            CONVERSION_RATE, GOAL, BOUNCE_RATE -> formats.percent(value)
            VISIT_DURATION -> formats.duration(value)
        }
    }
}

val SocialPost.Platform.title: String get() = if (this == SocialPost.Platform.X) "X" else "Hacker News"

val CrawlerCategory.title: String
    get() = when (this) {
        CrawlerCategory.TRAINING -> "AI training"
        CrawlerCategory.SEARCH -> "AI search"
        CrawlerCategory.ASSISTANT -> "AI assistants"
        CrawlerCategory.SEARCH_ENGINE -> "Search engines"
    }

/** What they come for. */
val CrawlerCategory.purpose: String
    get() = when (this) {
        CrawlerCategory.TRAINING -> "to train models"
        CrawlerCategory.SEARCH -> "for AI answers"
        CrawlerCategory.ASSISTANT -> "because someone asked"
        CrawlerCategory.SEARCH_ENGINE -> "for comparison"
    }

val LoadProblem.title: String
    get() = when (this) {
        LoadProblem.Offline -> "You're offline"
        LoadProblem.Unreachable -> "The server doesn't answer"
        LoadProblem.TimedOut -> "The server took too long"
        LoadProblem.SignedOut -> "Signed out"
        is LoadProblem.NotAllowed -> "No access"
        is LoadProblem.NotFound -> "Not found"
        LoadProblem.Missing -> "Your OpenRev doesn't have this yet"
        LoadProblem.Busy -> "The server is busy"
        is LoadProblem.Server -> "The server had a problem"
        LoadProblem.Unreadable -> "Unexpected answer"
    }

/** The server's own words for what went wrong. */
val LoadProblem.words: String?
    get() = when (this) {
        is LoadProblem.NotAllowed -> text
        is LoadProblem.NotFound -> text
        is LoadProblem.Server -> text
        else -> null
    }

val LoadProblem.advice: String
    get() = when (this) {
        LoadProblem.Offline -> "Check your connection and try again."
        LoadProblem.Unreachable -> "It may be down, or only reachable from your own network."
        LoadProblem.TimedOut -> "Large websites can take a while. Try again, or look at a shorter period."
        LoadProblem.SignedOut -> "This token no longer works. Connect the server again to go on."
        is LoadProblem.NotAllowed -> "Your account can't see this. The website's owner can change that."
        is LoadProblem.NotFound -> "It may have been deleted."
        LoadProblem.Missing -> "It comes with a newer version of OpenRev."
        LoadProblem.Busy -> "Try again in a moment."
        is LoadProblem.Server -> text
        LoadProblem.Unreadable -> "This app may be older or newer than your OpenRev. Update both."
    }

@get:DrawableRes
val LoadProblem.icon: Int
    get() = when (this) {
        LoadProblem.Offline -> R.drawable.ic_offline
        LoadProblem.SignedOut -> R.drawable.ic_key_off
        is LoadProblem.NotAllowed -> R.drawable.ic_lock
        is LoadProblem.NotFound, LoadProblem.Missing -> R.drawable.ic_missing
        LoadProblem.Busy, LoadProblem.TimedOut -> R.drawable.ic_wait
        else -> R.drawable.ic_cloud_off
    }

val ConnectionProblem.text: String
    get() = when (this) {
        ConnectionProblem.EmptyAddress -> "Enter the address of your OpenRev."
        ConnectionProblem.BadAddress -> "That doesn't look like a web address. It's what you open in the browser, like stats.example.com."
        is ConnectionProblem.NotOpenRev -> "$host answered, but it isn't an OpenRev. Check the address, with its path if it has one."
        is ConnectionProblem.BehindSignIn -> "$host asks for a sign-in before OpenRev. Let /api through without it, then try again."
        is ConnectionProblem.TooOld -> "This OpenRev is version $version. The app needs $needed or later."
        is ConnectionProblem.Unreachable -> "Couldn't reach $host. Check the address, and that this device can open it."
        is ConnectionProblem.NeedsHttps -> "$host needs https. The app doesn't use plain http, because anyone on the same network could read your numbers and your key."
        ConnectionProblem.Offline -> "You're offline."
        is ConnectionProblem.BadCertificate -> "The certificate of $host isn't valid, so the connection isn't safe."
        ConnectionProblem.NotAToken -> "That isn't a token. Account tokens start with ort_ and website keys with or_."
        ConnectionProblem.NoWebsites -> "This account has no websites yet. Add one in your OpenRev, then connect again."
        ConnectionProblem.TokenRefused -> "OpenRev doesn't know this token. It may have been deleted."
        ConnectionProblem.PairingUnknown -> "This OpenRev is too old for codes. Update it, or connect with its address and a token."
        is ConnectionProblem.PairingFailed -> text.ifEmpty { "This code didn't work. Codes work once, for 10 minutes. Show a new one and scan it." }
    }
