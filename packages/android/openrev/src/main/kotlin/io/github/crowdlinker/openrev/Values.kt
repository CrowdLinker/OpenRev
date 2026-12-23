package io.github.crowdlinker.openrev

import org.json.JSONObject

/** The largest whole number JavaScript reads exactly. Longer ones (order numbers) are sent as text. */
private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

/** OpenRev keeps the first 255 characters of a value, so there's no point in storing and sending a novel. */
private const val MAX_LENGTH = 1000

internal fun text(value: String): String = value.take(MAX_LENGTH)

/** A property's value. Anything that isn't text, a number or a boolean is sent as its `toString()`. */
internal fun propertyValue(value: Any?): Any = when (value) {
    null -> JSONObject.NULL
    is String -> text(value)
    is Boolean -> value
    is Int, is Short, is Byte -> value
    is Long -> if (value in -MAX_SAFE_INTEGER..MAX_SAFE_INTEGER) value else value.toString()
    is Double -> if (value.isNaN() || value.isInfinite()) value.toString() else value
    is Float -> if (value.isNaN() || value.isInfinite()) value.toString() else value.toString().toDouble()
    else -> text(value.toString())
}

/** Null without properties. Copied when the SDK is called, so the app can change its map afterwards. */
internal fun properties(values: Map<String, Any?>): JSONObject? {
    if (values.isEmpty()) return null
    return JSONObject().apply { for ((name, value) in values) put(name, propertyValue(value)) }
}
