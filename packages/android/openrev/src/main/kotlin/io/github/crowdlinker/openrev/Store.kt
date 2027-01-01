package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.Locale

/**
 * What there is to say about this install, for the server. [due]: it has yet to be told. [unanswered]: it was told, but
 * hasn't accepted it.
 */
internal class SavedInstall(val id: String, val facts: JSONObject, var due: Boolean = true, var unanswered: Boolean = false)

/** What the SDK remembers between launches. */
internal class SavedState(var visitorId: String, val createdAt: Long) {
    var sessionId: String? = null
    var sessionLast = 0L
    var optedOut = false
    var referrerRead = false

    /** Null for an app that had an older version of the SDK when it was installed. */
    var install: SavedInstall? = null

    /** Campaign parameters of the last link, until an event carries them. */
    var campaign: Parameters = emptyMap()

    fun toJson(): JSONObject = JSONObject()
        .put("visitor", JSONObject().put("id", visitorId).put("createdAt", createdAt))
        .put("session", sessionId?.let { JSONObject().put("id", it).put("last", sessionLast) })
        .put("optedOut", optedOut)
        .put("referrerRead", referrerRead)
        .put("install", install?.let { JSONObject().put("id", it.id).put("facts", it.facts).put("due", it.due).put("unanswered", it.unanswered) })
        .put("campaign", JSONArray(campaign.map { JSONArray(listOf(it.key, it.value)) }))

    companion object {
        fun fromJson(json: JSONObject): SavedState {
            val visitor = json.getJSONObject("visitor")
            return SavedState(visitor.getString("id"), visitor.getLong("createdAt")).apply {
                json.optJSONObject("session")?.let {
                    sessionId = it.getString("id")
                    sessionLast = it.getLong("last")
                }
                optedOut = json.optBoolean("optedOut")
                referrerRead = json.optBoolean("referrerRead")
                install = json.optJSONObject("install")?.let {
                    SavedInstall(it.getString("id"), it.getJSONObject("facts"), it.optBoolean("due"), it.optBoolean("unanswered"))
                }
                val pairs = json.optJSONArray("campaign") ?: JSONArray()
                campaign = (0 until pairs.length()).associate { i -> pairs.getJSONArray(i).let { it.getString(0) to it.getString(1) } }
            }
        }
    }
}

/**
 * Keeps the state and the events that are still to be sent, one file per event, so writing or removing one never
 * touches the others and a kill halfway can't damage them. The folder is in `noBackupFilesDir`: a visitor id belongs to
 * one install, and restoring a backup on a second device must not make two people the same visitor.
 *
 * Used on the client's thread only. Nothing here throws, except [loadState] while the file can't be read.
 */
internal class Store(folder: () -> File) {
    private val folder by lazy(LazyThreadSafetyMode.NONE, folder)
    private val state get() = File(folder, "state.json")
    private val tests get() = File(folder, "tests.json")
    private val forms get() = File(folder, "forms.json")
    private val events get() = File(folder, "events")

    fun prepare() {
        quietly { events.mkdirs() }
    }

    /** The saved state, or null on a new install. */
    @Throws(IOException::class)
    fun loadState(): SavedState? {
        if (!state.exists()) return null
        val text = state.readText()
        return try {
            SavedState.fromJson(JSONObject(text))
        } catch (_: JSONException) {
            null
        }
    }

    fun save(value: SavedState) = write(state, value.toJson().toString())

    /** What OpenRev last said about its A/B tests and flags. Names nobody. */
    fun loadTests(): String? = quietly { if (tests.exists()) tests.readText() else null }

    fun saveTests(answer: String) = write(tests, answer)

    /** Which forms were answered. */
    fun loadForms(): String? = quietly { if (forms.exists()) forms.readText() else null }

    fun saveForms(answered: String) = write(forms, answered)

    fun removeForms() {
        quietly { forms.delete() }
    }

    fun loadEvents(): List<Pair<String, JSONObject>> {
        val names = quietly { events.list() } ?: return emptyList()
        return names.sorted().mapNotNull { name ->
            val file = File(events, name)
            if (!name.endsWith(".json")) {
                quietly { file.delete() } // half-written when the app was killed
                return@mapNotNull null
            }
            val text = quietly { file.readText() } ?: return@mapNotNull null
            try {
                name.removeSuffix(".json") to JSONObject(text)
            } catch (_: JSONException) {
                quietly { file.delete() }
                null
            }
        }
    }

    fun saveEvent(key: String, payload: JSONObject) = write(File(events, "$key.json"), payload.toString())

    fun removeEvent(key: String) {
        quietly { File(events, "$key.json").delete() }
    }

    /** Readers see the old file or the new one, never half of it. */
    private fun write(file: File, text: String) {
        quietly {
            val draft = File(file.path + ".tmp")
            draft.writeText(text)
            if (!draft.renameTo(file)) draft.delete()
        }
    }

    private inline fun <T> quietly(block: () -> T): T? = try {
        block()
    } catch (_: IOException) {
        null
    } catch (_: SecurityException) {
        null
    }

    companion object {
        /** Sorts events in the order they were made. */
        fun key(number: Long, id: String): String = String.format(Locale.ROOT, "%012d-%s", number, id)

        fun numberOf(key: String): Long = key.take(12).toLongOrNull() ?: 0
    }
}
