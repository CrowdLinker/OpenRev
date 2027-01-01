package com.crowdlinker.openrev.kit

import java.time.Duration
import java.time.Instant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** A recorded visit. It never has the visitor's name or email address. */
data class Recording(
    val id: String,
    val startedAt: Instant,
    val endedAt: Instant,
    val entryPage: String?,
    val pages: Long,
    val errors: Long,
    val rageClicks: Long,
    val deadClicks: Long,
    val goals: Long,
    val reachedCheckout: Boolean,
    /** Null for people who can't see revenue. */
    val paid: Boolean?,
    val revenue: Double?,
    val visitorId: String?,
    val origin: Origin,
) {
    val length: Duration get() = maxOf(Duration.ofSeconds(1), Duration.between(startedAt, endedAt))

    /** Which ones to list. */
    enum class Show(val code: String, val isAboutMoney: Boolean = false) {
        ALL("all"), PAID("paid", true), LEFT("left", true), CHECKOUT("checkout"), GOAL("goal"), TROUBLE("trouble"),
    }

    companion object {
        fun read(c: JsonObject): Recording {
            val started = c.requiredTime("started_at")
            return Recording(
                id = c.required("id"), startedAt = started, endedAt = c.time("ended_at") ?: started, entryPage = c.text("entry_page"), pages = c.count("pages") ?: 0,
                errors = c.count("errors") ?: 0, rageClicks = c.count("rage_clicks") ?: 0, deadClicks = c.count("dead_clicks") ?: 0, goals = c.count("goals") ?: 0, reachedCheckout = c.flag("checkout"),
                paid = if ("paid" in c) c.flag("paid") else null, revenue = c.number("revenue"), visitorId = c.text("visitor_id"), origin = Origin.read(c),
            )
        }
    }
}

/** What the player gets, as the server wrote it: the app doesn't look into it. */
class Playable(val json: String) {
    override fun equals(other: Any?) = other is Playable && other.json == json
    override fun hashCode() = json.hashCode()
}

data class RecordingDetail(val recording: Recording, /** The same visitor's other ones. */ val others: List<Recording>, val parts: Int, val playable: Playable) {
    companion object {
        fun read(json: JsonElement): RecordingDetail {
            val c = json.asObject()
            val one = c.child("recording") ?: throw UnreadableAnswer("No recording")
            // Here the amounts are with the payments.
            val recording = Recording.read(one).let { it.copy(revenue = it.revenue ?: if (it.paid == true) c.list("payments") { paid -> paid.number("revenue") ?: 0.0 }.sum() else null) }
            return RecordingDetail(recording, c.list("others", Recording::read), one.count("parts")?.toInt() ?: 0, Playable(json.toString()))
        }
    }
}

/** Whether recordings are on, and whether there are any. */
data class RecordingState(val isOn: Boolean, val hasAny: Boolean) {
    companion object {
        fun read(json: JsonElement): RecordingState = json.asObject().let { c -> RecordingState(c.flag("on"), (c["data"] as? JsonArray).orEmpty().isNotEmpty()) }
    }
}

/** Pages that have a heatmap. */
data class HeatmapPages(val isOn: Boolean, val pages: List<Page>) {
    data class Page(val address: Address, val views: Long, /** Too few views to tell much. */ val isFew: Boolean)

    /**
     * @param path to show. Two pages can have the same one, as an email address in it reads `[email]`.
     * @param id to ask for the page by. Servers up to 0.6.0 have none, and are asked by the path.
     */
    data class Address(val path: String, val id: String? = null)

    companion object {
        fun read(json: JsonElement): HeatmapPages =
            json.asObject().let { c -> HeatmapPages(c.flag("on"), c.list("pages") { Page(Address(it.required("path"), it.text("id")), it.count("page_views") ?: 0, it.flag("few")) }) }
    }
}

data class Heatmap(
    val path: String,
    val device: DeviceKind?,
    /** Page views by device, for the choice between them. */
    val devices: Map<DeviceKind, Long>,
    val views: Long,
    val isFew: Boolean,
    /** Null until a visitor's browser has made one. */
    val pictureId: String?,
    val playable: Playable,
) {
    companion object {
        fun read(json: JsonElement): Heatmap {
            val c = json.asObject()
            val devices = c.child("devices")
            return Heatmap(
                path = c.required("path"), device = DeviceKind.entries.firstOrNull { it.code == c.text("device") }, devices = DeviceKind.entries.associateWith { devices?.count(it.code) ?: 0 },
                views = c.child("page_views")?.count("all") ?: c.count("page_views") ?: 0, isFew = c.flag("few"), pictureId = c.child("picture")?.text("id"), playable = Playable(json.toString()),
            )
        }
    }
}
