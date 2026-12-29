package com.crowdlinker.openrev.kit

import java.time.Instant
import java.time.ZoneId
import kotlin.math.abs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// OpenRev runs on SQLite, D1 and PostgreSQL, whose drivers don't agree on how a big number or a flag looks in JSON
// (`12`, `12.0`, `"12"`, `true`). These read any of them.

/** An answer that isn't what the app expects. */
class UnreadableAnswer(what: String) : Exception(what)

internal fun JsonElement.asObject(): JsonObject = this as? JsonObject ?: throw UnreadableAnswer("Not an object")

private fun JsonObject.primitive(key: String): JsonPrimitive? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }

internal fun JsonObject.number(key: String): Double? {
    val value = primitive(key) ?: return null
    if (!value.isString && value.content == "true") return 1.0
    if (!value.isString && value.content == "false") return 0.0
    return value.content.toDoubleOrNull()?.takeIf { it.isFinite() }
}

/** Halves go away from zero. */
internal fun Double.rounded(): Double = if (this < 0) -Math.floor(-this + 0.5) else Math.floor(this + 0.5)

internal fun JsonObject.count(key: String): Long? = number(key)?.rounded()?.toLong()

/** Text, or null when it's missing, null or empty. */
internal fun JsonObject.text(key: String): String? {
    val value = primitive(key) ?: return null
    if (value.isString) return value.content.ifEmpty { null }
    val number = value.content.toDoubleOrNull() ?: return null
    return if (number == number.rounded() && abs(number) < 1e15) number.toLong().toString() else number.toString()
}

internal fun JsonObject.flag(key: String): Boolean = primitive(key)?.let { !it.isString && it.content == "true" } ?: false

internal fun JsonObject.required(key: String): String =
    primitive(key)?.takeIf { it.isString }?.content ?: throw UnreadableAnswer("No $key")

internal fun JsonObject.requiredTime(key: String): Instant = time(key) ?: throw UnreadableAnswer("No $key")

/** Epoch milliseconds. */
internal fun JsonObject.time(key: String): Instant? = number(key)?.let { Instant.ofEpochMilli(it.toLong()) }

internal fun JsonObject.child(key: String): JsonObject? = this[key] as? JsonObject

/** A web address that a browser can open. Anything else, such as another app's, isn't one. */
internal fun JsonObject.link(key: String): String? {
    val text = text(key) ?: return null
    val url = runCatching { java.net.URI(text) }.getOrNull() ?: return null
    return text.takeIf { url.scheme?.lowercase() in setOf("https", "http") && !url.host.isNullOrEmpty() }
}

internal fun <T> attempt(read: () -> T): T? = try {
    read()
} catch (_: UnreadableAnswer) {
    null
}

/** A list whose unreadable items are skipped, so one odd row doesn't hide a whole report. */
internal fun <T : Any> JsonObject.list(key: String, item: (JsonObject) -> T): List<T> =
    (this[key] as? JsonArray).orEmpty().mapNotNull { element -> (element as? JsonObject)?.let { attempt { item(it) } } }

internal fun JsonObject.texts(key: String): List<String> =
    (this[key] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf { text -> text.isString }?.content }

/** Custom properties: any JSON object, read as text. */
internal fun JsonObject.properties(key: String): Map<String, String> {
    val all = child(key) ?: return emptyMap()
    return all.keys.mapNotNull { name ->
        val value = all.primitive(name) ?: return@mapNotNull null
        val text = if (!value.isString && value.content in setOf("true", "false")) value.content else all.text(name)
        text?.let { name to it }
    }.toMap()
}

internal fun zone(id: String?): ZoneId? = id?.let { runCatching { ZoneId.of(it) }.getOrNull() }
internal val UTC: ZoneId = ZoneId.of("UTC")

/** For a moment nobody knows. */
internal val LONG_AGO: Instant = Instant.EPOCH
