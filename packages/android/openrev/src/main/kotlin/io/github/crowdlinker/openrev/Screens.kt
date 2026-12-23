package io.github.crowdlinker.openrev

/** Recognises the screen an activity records again because Android recreated it. */
internal class ScreenGuard(private val now: () -> Long) {
    private var last: String? = null
    private var recreatedAt: Long? = null

    @Synchronized
    fun recreating() {
        recreatedAt = now()
    }

    @Synchronized
    fun isNew(name: String): Boolean {
        val again = name == last && recreatedAt?.let { now() - it < WINDOW } == true
        last = name
        return !again
    }

    private companion object {
        /** Recreating an activity takes a moment, more on slow phones. */
        const val WINDOW = 3000L
    }
}

/** "book/{id}?tab={tab}" → "book"; a type-safe route is a class name: "com.example.Book/{id}" → "Book". */
internal fun screenNameOfRoute(route: String): String {
    val parts = route.substringBefore('?').split('/').filter { it.isNotEmpty() && !it.startsWith("{") }
    return parts.mapIndexed { i, part -> if (i == 0) part.substringAfterLast('.') else part }.joinToString("/").ifEmpty { "/" }
}
