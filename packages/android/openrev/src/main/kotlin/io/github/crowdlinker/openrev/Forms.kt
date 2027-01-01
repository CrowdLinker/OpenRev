package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import kotlin.random.Random

/** A form, as you made it in the dashboard. */
public class Form internal constructor(json: JSONObject) {
    public val id: String = json.getString("id")
    public val version: Int = json.getInt("version")
    public val questions: List<FormQuestion> = json.getJSONArray("questions").objects().map(::FormQuestion)

    /** What the buttons say, and the thank-you: `next`, `send`, `skip`, `other`, `close` and `thanks`. */
    public val words: Map<String, String> = json.getJSONObject("words").let { words -> words.keys().asSequence().associateWith { words.getString(it) } }

    /** "auto", "light" or "dark". */
    public val theme: String

    /** The color, as #rrggbb. */
    public val color: String
    internal val credit: Boolean

    /** The color on a light and a dark card: for lines, for areas, and to write on those. */
    internal val lightPaint: List<String>
    internal val darkPaint: List<String>
    internal val forApps = json.getJSONObject("when").optString("on") == "app"
    internal val everyVisit = json.optString("repeat") == "visit"

    init {
        val look = json.getJSONObject("look")
        theme = look.getString("theme")
        color = look.getString("color")
        credit = look.optBoolean("credit")
        val paint = json.getJSONObject("paint")
        fun colors(card: String) = paint.getJSONArray(card).let { list -> (0..2).map { list.getString(it) } }
        lightPaint = colors("light")
        darkPaint = colors("dark")
    }

    internal companion object {
        /**
         * The form with this id in the answer of /api/forms. One form that this version of the SDK can't read doesn't take
         * the others with it. OpenRev before 0.7.0 doesn't know forms for apps, and gives the website's.
         */
        fun find(id: String, answer: String?): Form? = try {
            JSONObject(answer.orEmpty()).getJSONArray("forms").objects().firstOrNull { it.optString("id") == id }?.let(::Form)?.takeIf { it.forApps }
        } catch (_: JSONException) {
            null
        } catch (_: IllegalArgumentException) {
            null // a kind of question that came later
        }
    }
}

/** A question of a [Form]. */
public class FormQuestion internal constructor(json: JSONObject) {
    public val id: String = json.getString("id")
    public val type: Type = requireNotNull(Type.values().find { it.name.equals(json.getString("type"), ignoreCase = true) })
    public val title: String = json.getString("title")
    public val hint: String = json.optString("hint")

    /** It can be skipped. */
    public val optional: Boolean = json.optBoolean("optional")
    public val options: List<FormOption> = (json.optJSONArray("options") ?: JSONArray()).objects().map { FormOption(it.getString("id"), it.getString("label")) }

    /** Offers "Other" too, with a line of text: the choice "other". */
    public val other: Boolean = json.optBoolean("other")

    /** The options come in another order each time. */
    public val shuffle: Boolean = json.optBoolean("shuffle")

    /** What the lowest and the highest score mean. */
    public val low: String = json.optString("low")
    public val high: String = json.optString("high")

    /** [ONE] and [MANY]: pick from the options. [STARS]: 1 to 5. [SCORE]: 0 to 10. [SHORT] and [LONG]: text. */
    public enum class Type { ONE, MANY, STARS, SCORE, SHORT, LONG }

    /** What can be picked: the options, mixed if the form says so, then "Other"; or the numbers of a scale. */
    internal fun offered(otherLabel: String, random: Random = Random): List<FormOption> = when (type) {
        Type.STARS -> (1..5).map { FormOption("$it", "$it") }
        Type.SCORE -> (0..10).map { FormOption("$it", "$it") }
        Type.SHORT, Type.LONG -> emptyList()
        Type.ONE, Type.MANY -> (if (shuffle) options.shuffled(random) else options) + if (other) listOf(FormOption(OTHER, otherLabel)) else emptyList()
    }

    /** What someone picked and wrote, as an answer. Null while there is none. */
    internal fun answer(picked: List<String>, text: String): FormAnswer? = when (type) {
        Type.SHORT, Type.LONG -> if (text.isBlank()) null else FormAnswer.text(id, text)
        Type.STARS, Type.SCORE -> picked.firstOrNull()?.let { FormAnswer.score(id, it.toInt()) }
        Type.ONE, Type.MANY -> if (picked.isEmpty()) null else FormAnswer.choices(id, picked, text.takeIf { it.isNotBlank() && OTHER in picked })
    }

    internal companion object {
        /** The id of the option "Other". */
        const val OTHER = "other"
    }
}

/** An option of a [FormQuestion]. */
public class FormOption internal constructor(public val id: String, public val label: String)

/** An answer to one question of a [Form]. */
public class FormAnswer private constructor(internal val json: JSONObject) {
    public companion object {
        /** The ids of the options they picked, or "other" with its text. */
        @JvmStatic
        @JvmOverloads
        public fun choices(question: String, options: List<String>, other: String? = null): FormAnswer =
            FormAnswer(JSONObject().put("q", question).put("choices", JSONArray(options)).put("text", other?.take(MAX_TEXT)))

        /** 1 to 5 stars, or a score from 0 to 10. */
        @JvmStatic
        public fun score(question: String, score: Int): FormAnswer = FormAnswer(JSONObject().put("q", question).put("score", score))

        @JvmStatic
        public fun text(question: String, text: String): FormAnswer = FormAnswer(JSONObject().put("q", question).put("text", text.take(MAX_TEXT)))

        internal const val MAX_TEXT = 2000
    }
}

/** What came of a form. */
public enum class FormResult {
    /** They got to the end. */
    ANSWERED,

    /** They closed it. What they answered until then is sent. */
    CLOSED,

    /** They answered it before, so nothing was shown. */
    ALREADY_ANSWERED,

    /** Nothing was shown: the form isn't live, there's no network, or they opted out. */
    UNAVAILABLE,
}

/** A [form] to show, or null: because they [answered] it, or there is none. */
internal class FormToShow(val form: Form?, val answered: Boolean = false)

/**
 * Which forms were answered, and in which visit. Nothing that was written. The Swift SDK's Forms.swift is the same, and
 * both run packages/sdk-cases/forms.json.
 */
internal class AnsweredForms(saved: String? = null) {
    private val forms: JSONObject = try {
        JSONObject(saved ?: "{}")
    } catch (_: JSONException) {
        JSONObject()
    }

    /** [done] is false for someone who closed it halfway. */
    fun add(id: String, visit: String, done: Boolean): String {
        forms.put(id, JSONObject().put("visit", visit).put("done", done))
        return forms.toString()
    }

    fun isDone(id: String) = forms.optJSONObject(id)?.optBoolean("done") == true

    fun remove(id: String): String {
        forms.remove(id)
        return forms.toString()
    }

    /** Whether OpenRev would refuse another answer. What was left halfway can be finished in the same visit. */
    fun isOver(form: Form, visit: String): Boolean {
        val last = forms.optJSONObject(form.id) ?: return false
        val same = last.optString("visit") == visit
        val done = last.optBoolean("done")
        return if (form.everyVisit) same && done else !same || done
    }
}

private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map(::getJSONObject)
