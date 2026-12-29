package com.crowdlinker.openrev.kit.demo

/** Writes text, numbers, null, and lists and maps of them. Without a tree of objects in between, which 100,000 rows would need. */
internal fun StringBuilder.json(value: Any?): StringBuilder {
    when (value) {
        null -> append("null")
        is String -> quoted(value)
        is Double -> if (value == Math.rint(value) && Math.abs(value) < 1e15) append(value.toLong()) else append(value)
        is Map<*, *> -> {
            append('{')
            var isFirst = true
            for ((key, item) in value) {
                if (!isFirst) append(',')
                isFirst = false
                quoted(key as String).append(':').json(item)
            }
            append('}')
        }
        is Iterable<*> -> {
            append('[')
            value.forEachIndexed { index, item -> (if (index > 0) append(',') else this).json(item) }
            append(']')
        }
        else -> append(value)
    }
    return this
}

private fun StringBuilder.quoted(text: String): StringBuilder {
    append('"')
    for (character in text) when {
        character == '"' || character == '\\' -> append('\\').append(character)
        character < ' ' -> append("\\u00").append(character.code.toString(16).padStart(2, '0'))
        else -> append(character)
    }
    return append('"')
}
