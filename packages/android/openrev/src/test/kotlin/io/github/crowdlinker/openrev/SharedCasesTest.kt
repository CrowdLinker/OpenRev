package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File

/** Runs packages/sdk-cases/cases.json, tests.json for A/B tests and flags, and forms.json, as the React Native and Swift SDKs do. */
@RunWith(Parameterized::class)
internal class SharedCasesTest(@Suppress("unused") private val name: String, private val case: JSONObject) {
    @Test
    fun check() {
        val server = FakeApp().use { run(it, case.getJSONArray("steps")) }
        val events = server.events
        if (case.has("asked")) assertEquals("asked", case.getInt("asked"), server.asked)
        if (case.has("versionOf")) {
            val version = if (LiveTest.place("pricing-headline", events.last().getString("sessionId")) < 5000) "original" else "new"
            assertEquals(version, events.last().getJSONObject("tests").getString("pricing-headline"))
        }
        for (event in events) assertTrue("the id is a UUID", isUuid(event.getString("id")))
        case.optJSONObject("expectCounts")?.let { counts ->
            for (goal in counts.keys()) assertEquals(goal, counts.getInt(goal), events.count { it.optString("name").ifEmpty { it.getString("type") } == goal })
            return
        }
        val visitors = mutableListOf<String>()
        val sessions = mutableListOf<String>()
        fun label(id: String, seen: MutableList<String>, prefix: String): String {
            if (!isUuid(id)) return id
            if (id !in seen) seen.add(id)
            return prefix + (seen.indexOf(id) + 1)
        }
        val lines = events.map {
            val href = it.getString("href").removePrefix("app://com.example.app")
            "${label(it.getString("visitorId"), visitors, "v")} ${label(it.getString("sessionId"), sessions, "s")} ${it.getString("type")} $href"
        }
        val expected = case.getJSONArray("expect").items()
        assertEquals(expected.map { if (it is JSONArray) it.getString(0) else it }, lines)
        expected.forEachIndexed { i, wanted ->
            if (wanted is JSONArray) assertTrue("${events[i]} should have ${wanted[1]}", matches(events[i], wanted[1]))
        }
    }

    private fun run(app: FakeApp, steps: JSONArray): FakeServer {
        for (step in steps.items().map { it as JSONArray }) {
            val value = step.opt(1)
            when (step.getString(0)) {
                "network" -> app.server.mode = value as String
                "poison" -> {
                    app.server.poison = value as String
                    app.server.poisonStatus = step.optInt(2, 500)
                }
                "tests" -> {
                    app.server.visits = step.length() > 2
                    app.server.tests = JSONArray((value as JSONArray).toString())
                    for (test in app.server.tests.items().filterIsInstance<JSONObject>()) if (test.has("endsIn")) test.put("until", app.loop.time + test.getLong("endsIn"))
                }
                "forms" -> app.server.forms = value as JSONArray
                "draft" -> app.server.drafts[value as String] = step.getJSONObject(2)
                "restart" -> app.kill()
                "launchURL" -> app.launch(url = value as String)
                else -> call(app, app.client ?: app.launch(), step, value)
            }
        }
        return app.server
    }

    private fun call(app: FakeApp, client: Client, step: JSONArray, value: Any?) {
        when (val name = step.getString(0)) {
            "wait" -> app.loop.advance((value as Number).toLong())
            "screen" -> client.screen(value as String)
            "track" -> repeat(step.optInt(3, 1)) { client.track(value as String, step.optJSONObject(2)?.let { JSONObject(it.toString()) }) }
            "identify" -> {
                val user = value as JSONObject
                val rest = JSONObject(user.toString()).apply { listOf("user_id", "email", "name", "image").forEach(::remove) }
                client.identify(user.text("user_id"), user.text("email"), user.text("name"), user.text("image"), rest)
            }
            "payment" -> (value as JSONObject).let { client.payment(it.text("email"), it.text("ref"), it.text("provider")) }
            "optOut" -> client.setOptOut(value as Boolean)
            "link" -> client.handleUrl(value as String)
            "installReferrer" -> client.setInstallReferrer(value as String)
            "testsReady" -> {
                var ready = false
                client.testsReady(1000) { ready = true }
                app.loop.advance(1000)
                assertTrue("ready", ready)
            }
            "dropForm" -> client.findForm(value as String) {}
            "showForm" -> {
                var shown: FormToShow? = null
                client.findForm(value as String) { shown = it }
                shown!!.form?.let(client::countForm)
                val word = if (shown!!.form != null) "shown" else if (shown!!.answered) "answered" else "unavailable"
                assertEquals("showForm $value", step.getString(2), word)
            }
            "answer" -> {
                var taken: Boolean? = null
                client.answer(value as String, step.getJSONArray(2).items().map { answerOf(it as JSONObject) }, step.optString(3) != "halfway") { taken = it }
                if (step.optString(3) == "fast") app.loop.advance(1000)
                assertEquals("answer $value", step.optString(3) != "refused", taken)
            }
            "version" -> assertEquals("version $value", step.getString(2), client.version(value as String))
            "on" -> assertEquals("on $value", step.getBoolean(2), client.isOn(value as String))
            "seen" -> client.seen(value as String)
            "background" -> client.background()
            "foreground" -> client.foreground()
            else -> error("Unknown step $name")
        }
    }

    private fun answerOf(json: JSONObject): FormAnswer {
        val q = json.getString("q")
        val choices = json.optJSONArray("choices")
        return if (choices != null) FormAnswer.choices(q, choices.items().map { it as String }, json.text("text"))
        else if (json.has("score")) FormAnswer.score(q, json.getInt("score")) else FormAnswer.text(q, json.getString("text"))
    }

    /** Whether [actual] has everything in [expected]: objects may have more fields. */
    private fun matches(actual: Any?, expected: Any?): Boolean = when (expected) {
        is JSONObject -> actual is JSONObject && expected.keys().asSequence().all { matches(actual.opt(it), expected.get(it)) }
        is JSONArray -> actual is JSONArray && actual.length() == expected.length() && (0 until expected.length()).all { matches(actual.opt(it), expected.get(it)) }
        is Number -> actual is Number && actual.toDouble() == expected.toDouble()
        else -> actual == expected
    }

    private fun JSONObject.text(key: String): String? = if (has(key)) getString(key) else null

    companion object {
        private fun JSONArray.items(): List<Any> = (0 until length()).map { get(it) }

        /** Checks what a question offers and which answer comes of it, and gives the cases. */
        private fun forms(folder: File?): List<Any> {
            val all = JSONObject(File(folder, "sdk-cases/forms.json").readText())
            fun question(one: JSONObject) = FormQuestion(JSONObject(one.getJSONObject("question").toString()).put("id", "q1").put("title", ""))
            for (one in all.getJSONArray("answers").items().map { it as JSONObject }) {
                val answer = question(one).answer(one.getJSONArray("picked").items().map { "$it" }, one.getString("text"))
                if (one.isNull("answer")) assertEquals(null, answer) else assertTrue("$one: ${answer?.json}", one.getJSONObject("answer").similar(answer?.json))
            }
            for (one in all.getJSONArray("options").items().map { it as JSONObject }) {
                val labels = one.getJSONArray("options").items().map { if (it is JSONObject) it.getString("label") else "$it" }
                assertEquals(labels, question(one).offered("Other").map { it.label })
            }
            return all.getJSONArray("cases").items()
        }

        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun cases(): List<Array<Any>> {
            var folder: File? = File("").absoluteFile
            while (folder != null && !File(folder, "sdk-cases/cases.json").exists()) folder = folder.parentFile
            val tests = JSONObject(File(folder, "sdk-cases/tests.json").readText())
            check(tests.getJSONArray("places").length() > 20 && tests.getJSONArray("cases").length() > 15)
            for (one in tests.getJSONArray("places").items().map { it as JSONObject }) {
                val (key, unit) = listOf(one.getString("key"), one.getString("unit"))
                assertEquals("$key:$unit", one.getLong("hash"), LiveTest.murmur3("$key:$unit"))
                assertEquals("$key:$unit", one.getInt("place"), LiveTest.place(key, unit))
            }
            val all = (JSONArray(File(folder, "sdk-cases/cases.json").readText()).items() + tests.getJSONArray("cases").items() + forms(folder)).map { it as JSONObject }
            check(all.size > 60)
            return all.filter { it.optJSONObject("skip")?.has("kotlin") != true }.map { arrayOf(it.getString("name"), it) }
        }
    }
}
