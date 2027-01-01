package com.crowdlinker.openrev.kit

import java.time.Instant
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// Forms that ask visitors something, and what they said.

data class FormSummary(
    val id: String,
    val name: String,
    /** Null for one this app doesn't know. */
    val status: Status?,
    val createdAt: Instant?,
    val updatedAt: Instant?,
    val questions: Long,
    val opensOn: Trigger?,
    /** Null when the form is about buyers and the person can't see revenue. */
    val shown: Long?,
    val responses: Long?,
) {
    enum class Status(val code: String) { DRAFT("draft"), LIVE("live"), PAUSED("paused") }

    enum class Trigger(val code: String) { SALE("sale"), SECONDS("seconds"), SCROLL("scroll"), CLICK("click"), LEAVE("leave"), CODE("code") }

    companion object {
        fun read(c: JsonObject) = FormSummary(
            c.required("id"), c.text("name") ?: "", Status.entries.firstOrNull { it.code == c.text("status") }, c.time("created_at"), c.time("updated_at"),
            c.count("questions") ?: 0, Trigger.entries.firstOrNull { it.code == c.text("on") }, c.count("shown"), c.count("responses"),
        )
    }
}

data class FormResults(
    val id: String,
    val name: String,
    /** Null when the person only gets percentages. */
    val totals: Totals?,
    /** Too few people to compare the answers. */
    val isEarly: Boolean,
    /** A form about buyers, and the person can't see revenue: whole percentages only, and no single answers. */
    val isHidden: Boolean,
    /** Whether the single answers may be read. Null on servers that only say so when they're asked for. */
    val canReadAnswers: Boolean?,
    val questions: List<Question>,
) {
    data class Totals(val shown: Long, val responses: Long, val completed: Long, val buyers: Buyers?)

    /** Null for people who can't see revenue. */
    data class Buyers(val customers: Long, val revenue: Double, val boughtAfter: Long) {
        companion object {
            fun read(c: JsonObject) = c.number("revenue")?.let { Buyers(c.count("customers") ?: 0, it, c.count("bought_after") ?: 0) }
        }
    }

    data class Question(
        val id: String,
        val type: Type?,
        val title: String,
        /** It isn't asked any more. */
        val isGone: Boolean,
        val people: Long?,
        /** How many wrote something that's still there. */
        val written: Long?,
        val average: Double?,
        /** Percent of 9 and 10, less percent of 0 to 6. */
        val netPromoterScore: Double?,
        val rows: List<Row>,
        /** Where OpenRev says the sales of these people came from, next to what they said. */
        val tracked: List<Tracked>,
    )

    enum class Type(val code: String) { ONE("one"), MANY("many"), STARS("stars"), SCORE("score"), SHORT("short"), LONG("long") }

    /** An option or a score. */
    data class Row(val id: String, val label: String, val share: Double, val people: Long?, val isGone: Boolean, val buyers: Buyers?)

    data class Tracked(val option: String, val state: State, val source: String?, val customers: Long, val revenue: Double) {
        enum class State(val code: String) { TRACED("traced"), BY_HAND("by_hand"), NONE("none") }
    }

    companion object {
        fun read(json: JsonElement): FormResults {
            val c = json.asObject()
            val form = c.child("form") ?: throw UnreadableAnswer("No form")
            return FormResults(
                id = form.required("id"), name = form.text("name") ?: "",
                totals = c.child("totals")?.let { Totals(it.count("shown") ?: 0, it.count("responses") ?: 0, it.count("completed") ?: 0, Buyers.read(it)) },
                isEarly = c.flag("early"), isHidden = c.flag("hidden"),
                canReadAnswers = if ("can_read_answers" in c) c.flag("can_read_answers") else null,
                questions = c.list("questions") { q ->
                    Question(
                        q.required("id"), Type.entries.firstOrNull { it.code == q.text("type") }, q.text("title") ?: "", q.flag("gone"), q.count("people"), q.count("written"),
                        q.number("average"), q.number("nps"),
                        q.list("rows") { Row(it.required("id"), it.text("label") ?: "", it.number("share") ?: 0.0, it.count("people"), it.flag("gone"), Buyers.read(it)) },
                        q.list("tracked") { t ->
                            Tracked(
                                t.required("id"), Tracked.State.entries.firstOrNull { it.code == t.text("state") } ?: throw UnreadableAnswer("No state"), t.text("source"),
                                t.count("customers") ?: 0, t.number("revenue") ?: 0.0,
                            )
                        },
                    )
                },
            )
        }
    }
}

/** What one person answered. */
data class FormResponse(
    val id: String,
    val date: Instant,
    val isComplete: Boolean,
    /** The page it was opened on. */
    val path: String?,
    val source: String?,
    val channel: String?,
    val visitorId: String?,
    val answers: List<Answer>,
) {
    data class Answer(val question: String, val picked: List<String>, val score: Double?, val text: String?)

    companion object {
        fun read(c: JsonObject) = FormResponse(
            c.required("id"), c.requiredTime("ts"), c.flag("completed"), c.text("path"), c.text("source"), c.text("channel"), c.text("visitor_id"),
            c.list("answers") { Answer(it.text("question") ?: "", it.texts("picked"), it.number("score"), it.text("text")) },
        )
    }
}

data class FormAnswers(
    val items: List<FormResponse>,
    /** For the page after these. Null on the last one. */
    val next: String?,
) {
    companion object {
        /** Reads the whole answer: where the next page begins is next to the data. */
        fun read(json: JsonElement): FormAnswers {
            val all = json.asObject()
            return FormAnswers(all.list("data", FormResponse::read), all.text("next"))
        }
    }
}
