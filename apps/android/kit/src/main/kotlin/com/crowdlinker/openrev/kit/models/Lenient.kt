package com.crowdlinker.openrev.kit

import java.math.BigDecimal
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.sign
import kotlin.math.truncate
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

/** Java also takes `12f` and ` 12 ` for numbers. */
private fun double(text: String): Double? = text.takeIf { it.none { char -> char.isWhitespace() || char in "dDfF" } }?.toDoubleOrNull()

internal fun JsonObject.number(key: String): Double? {
    val value = primitive(key) ?: return null
    if (!value.isString && value.content == "true") return 1.0
    if (!value.isString && value.content == "false") return 0.0
    return double(value.content)?.takeIf { it.isFinite() }
}

/** Halves go away from zero. */
internal fun Double.rounded(): Double {
    val whole = truncate(this)
    return if (abs(this - whole) >= 0.5) whole + sign(this) else whole
}

internal fun JsonObject.count(key: String): Long? = number(key)?.rounded()?.toLong()

/** Text, or null when it's missing, null or empty. */
internal fun JsonObject.text(key: String): String? {
    val value = primitive(key) ?: return null
    if (value.isString) return value.content.ifEmpty { null }
    val number = double(value.content)?.takeIf { it.isFinite() } ?: return null
    return if (number == number.rounded() && abs(number) < 1e15) number.toLong().toString() else plain(number)
}

/** Java writes 12345678.5 as `1.23456785E7`. */
private fun plain(number: Double): String {
    if (abs(number) in 1e-4..1e16) return BigDecimal(number.toString()).stripTrailingZeros().toPlainString()
    val (digits, exponent) = number.toString().split('E')
    return digits.removeSuffix(".0") + "e" + (if (exponent.startsWith("-")) "-" else "+") + exponent.removePrefix("-").padStart(2, '0')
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
    if (WebAddress.of(text) == null) return null
    val path = text.indexOfAny(charArrayOf('/', '?', '#'), text.indexOf("://") + 3)
    return if (path < 0) text else text.substring(0, path) + repaired(text.substring(path), "-._~!$&'()*+,;=:@/?#[]")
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

/** Java knows these three only by another name. */
private val shortZones = mapOf("EST" to "-05:00", "MST" to "-07:00", "HST" to "-10:00")

internal fun zone(id: String?): ZoneId? = id?.let { runCatching { ZoneId.of(it, shortZones) }.getOrNull() }
internal val UTC: ZoneId = ZoneId.of("UTC")

/** For a moment nobody knows. */
internal val LONG_AGO: Instant = Instant.EPOCH
internal val FAR_AHEAD: Instant = Instant.parse("4001-01-01T00:00:00Z")

/** `Duration.toMillis` fails for the times that broken answers can have. */
internal fun secondsBetween(from: Instant, to: Instant): Double = Duration.between(from, to).let { it.seconds + it.nano / 1e9 }
