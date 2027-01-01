package com.crowdlinker.openrev.kit

import java.time.Duration
import java.time.Instant
import kotlin.math.abs
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** Where a visit came from, and on what. */
data class Origin(
    val source: String? = null,
    val sourceDomain: String? = null,
    val channel: String? = null,
    val campaign: String? = null,
    val country: String? = null,
    val region: String? = null,
    val city: String? = null,
    val device: String? = null,
    val browser: String? = null,
    val os: String? = null,
) {
    /** Somebody paid for this visit. */
    val isAd: Boolean get() = Channels.isAd(channel)

    companion object {
        fun read(c: JsonObject) = Origin(
            c.text("source"), c.text("referrer_domain"), c.text("channel"), c.text("utm_campaign"), c.text("country"), c.text("region"), c.text("city"),
            c.text("device"), c.text("browser"), c.text("os"),
        )
    }
}

object Channels {
    private val paid = setOf("Paid Search", "Paid Social", "Paid Other", "Display")

    /** Whether visits of this channel were paid for. The same as in the dashboard. */
    fun isAd(channel: String?): Boolean = channel in paid
}

data class Visitor(
    val id: String,
    val name: String?,
    val email: String?,
    val image: String?,
    val userId: String?,
    val firstSeen: Instant?,
    val lastSeen: Instant?,
    val sessions: Long,
    val revenue: Double?,
    val payments: Long?,
    /** The first visit. */
    val origin: Origin,
    val entryPage: String?,
    /** Custom properties from `identify` (on a visitor's own page only). */
    val properties: Map<String, String>,
) {
    val displayName: String get() = VisitorName.of(id, name, email)

    companion object {
        fun read(c: JsonObject) = Visitor(
            id = c.required("id"), name = c.text("name"), email = c.text("email"), image = c.text("image"), userId = c.text("user_id"),
            firstSeen = c.time("first_seen"), lastSeen = c.time("last_seen"), sessions = c.count("sessions") ?: 0, revenue = c.number("revenue"),
            payments = c.count("payments"), origin = Origin.read(c), entryPage = c.text("entry_page"), properties = c.properties("props"),
        )
    }
}

/** Anonymous visitors get a friendly name, the same one as in the web dashboard. */
object VisitorName {
    private val adjectives = listOf(
        "Swift", "Calm", "Brave", "Clever", "Happy", "Lucky", "Bright", "Gentle", "Bold", "Witty", "Sunny", "Quiet", "Eager", "Jolly", "Mellow", "Noble",
    )
    private val animals = listOf(
        "Otter", "Falcon", "Panda", "Fox", "Koala", "Lynx", "Heron", "Badger", "Dolphin", "Owl", "Tiger", "Whale", "Rabbit", "Bison", "Gecko", "Moose",
    )

    fun of(id: String, name: String?, email: String?): String {
        if (!name.isNullOrEmpty()) return name
        if (!email.isNullOrEmpty()) return email
        // JavaScript's `h * 33 + charCode` runs in doubles before `>>> 0`, which stays exact for these sizes.
        val hash = id.fold(0u) { hash, unit -> hash * 33u + unit.code.toUInt() }
        return "${adjectives[(hash % 16u).toInt()]} ${animals[((hash shr 4) % 16u).toInt()]}"
    }
}

data class Session(val id: String, val startedAt: Instant, val duration: Duration, val pageviews: Long, val origin: Origin) {
    companion object {
        fun read(c: JsonObject) = Session(
            c.required("id"), c.time("started_at") ?: LONG_AGO, Duration.ofMillis((c.number("duration") ?: 0.0).toLong()), c.count("pageviews") ?: 0, Origin.read(c),
        )
    }
}

data class VisitorEvent(
    val id: String,
    val sessionId: String?,
    val visitorId: String?,
    val date: Instant,
    val kind: Kind,
    /** The goal's name, or where an outbound link goes. */
    val name: String?,
    val path: String?,
    val properties: Map<String, String>,
    val origin: Origin,
) {
    enum class Kind(val code: String) { PAGEVIEW("pageview"), GOAL("goal"), OUTBOUND("outbound"), OTHER("other") }

    companion object {
        fun read(c: JsonObject) = VisitorEvent(
            id = c.required("id"), sessionId = c.text("session_id"), visitorId = c.text("visitor_id"), date = c.time("ts") ?: LONG_AGO,
            kind = Kind.entries.firstOrNull { it.code == c.text("type") } ?: Kind.OTHER, name = c.text("name"), path = c.text("path"),
            properties = c.properties("props"), origin = Origin.read(c),
        )
    }
}

data class Payment(
    val id: String,
    val date: Instant,
    val kind: Kind,
    /** In the website's currency, negative for refunds. */
    val revenue: Double,
    val revenueCurrency: String?,
    /** What was charged, in the currency it was charged in. Never negative. */
    val amount: Double,
    val currency: String?,
    val provider: String?,
    val transactionId: String?,
    val summary: String?,
    val visitorId: String?,
    val visitorName: String?,
    val visitorImage: String?,
    val name: String?,
    val email: String?,
    /** The visit that gets the credit. */
    val origin: Origin,
) {
    enum class Kind(val code: String) { NEW("new"), RENEWAL("renewal"), REFUND("refund") }

    /** Who paid, or null when nothing says. */
    val customer: String? get() = visitorName ?: name ?: email ?: visitorId?.let { VisitorName.of(it, null, null) }

    companion object {
        fun read(c: JsonObject): Payment {
            val revenue = c.number("revenue") ?: 0.0
            return Payment(
                id = c.required("id"), date = c.time("ts") ?: LONG_AGO,
                // A kind from a newer server: money that came in, or went back.
                kind = Kind.entries.firstOrNull { it.code == c.text("type") } ?: if (revenue < 0) Kind.REFUND else Kind.NEW,
                revenue = revenue, revenueCurrency = c.text("revenue_currency"), amount = c.number("amount") ?: abs(revenue), currency = c.text("currency"),
                provider = c.text("provider"), transactionId = c.text("transaction_id"), summary = c.text("description"), visitorId = c.text("visitor_id"),
                visitorName = c.text("visitor_name"), visitorImage = c.text("visitor_image"), name = c.text("name"), email = c.text("email"), origin = Origin.read(c),
            )
        }
    }
}

data class VisitorProfile(
    val visitor: Visitor,
    val sessions: List<Session>,
    val events: List<VisitorEvent>,
    val payments: List<Payment>,
    /** Lifetime revenue. Null for people who can't see revenue. */
    val revenue: Double?,
    /** The day from which on their visits are there, if the server no longer has older ones. */
    val limitedFrom: String?,
) {
    /** Whole days between the first visit and the first payment. Null for people who haven't paid. */
    val daysToPay: Long?
        get() {
            val paid = payments.filter { it.kind != Payment.Kind.REFUND }.minOfOrNull { it.date } ?: return null
            val first = sessions.minOfOrNull { it.startedAt } ?: return null
            return if (paid < first) null else Duration.between(first, paid).toDays()
        }

    companion object {
        fun read(json: JsonElement): VisitorProfile {
            val c = json.asObject()
            return VisitorProfile(
                Visitor.read(c.child("visitor") ?: throw UnreadableAnswer("No visitor")), c.list("sessions", Session::read), c.list("events", VisitorEvent::read),
                c.list("payments", Payment::read), c.number("revenue"), c.text("limitedFrom"),
            )
        }
    }
}

// Right now

data class Realtime(
    val visitors: Long,
    val sessions: List<LiveSession>,
    val events: List<VisitorEvent>,
    /** The last 24 hours. Null for people who can't see revenue. */
    val payments: List<Payment>?,
) {
    companion object {
        fun read(json: JsonElement): Realtime {
            val c = json.asObject()
            return Realtime(
                c.count("visitors") ?: 0, c.list("sessions", LiveSession::read), c.list("recent_events", VisitorEvent::read),
                if ("recent_payments" in c) c.list("recent_payments", Payment::read) else null,
            )
        }
    }
}

data class LiveSession(
    val id: String,
    val visitorId: String,
    val name: String?,
    val email: String?,
    val image: String?,
    val page: String?,
    val startedAt: Instant,
    val lastSeen: Instant,
    val isNew: Boolean,
    val latitude: Double?,
    val longitude: Double?,
    /** 0 to 1: how likely this visitor is to buy, from what similar visitors did. */
    val buyerScore: Double,
    val origin: Origin,
) {
    val displayName: String get() = VisitorName.of(visitorId, name, email)

    companion object {
        fun read(c: JsonObject) = LiveSession(
            id = c.required("id"), visitorId = c.required("visitor_id"), name = c.text("name"), email = c.text("email"), image = c.text("image"), page = c.text("page"),
            startedAt = c.time("started_at") ?: LONG_AGO, lastSeen = c.time("last_seen_at") ?: LONG_AGO, isNew = c.number("is_new") == 1.0,
            latitude = c.number("latitude"), longitude = c.number("longitude"), buyerScore = (c.number("buyer_score") ?: 0.0).coerceIn(0.0, 1.0), origin = Origin.read(c),
        )
    }
}
