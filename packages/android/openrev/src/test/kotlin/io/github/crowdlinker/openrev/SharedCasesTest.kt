package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File

/** Runs packages/sdk-cases/cases.json, and tests.json for A/B tests and flags, as the React Native and Swift SDKs do. */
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
            for (goal in counts.keys()) assertEquals(goal, counts.getInt(goal), events.count { it.optString("name") == goal })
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
            "version" -> assertEquals("version $value", step.getString(2), client.version(value as String))
            "on" -> assertEquals("on $value", step.getBoolean(2), client.isOn(value as String))
            "seen" -> client.seen(value as String)
            "background" -> client.background()
            "foreground" -> client.foreground()
            else -> error("Unknown step $name")
        }
    }

    /** Whether [actual] has everything in [expected]: objects may have more fields. */
    private fun matches(actual: Any?, expected: Any?): Boolean = when (expected) {
        is JSONObject -> actual is JSONObject && expected.keys().asSequence().all { matches(actual.opt(it), expected.get(it)) }
        is Number -> actual is Number && actual.toDouble() == expected.toDouble()
        else -> actual == expected
    }

    private fun JSONObject.text(key: String): String? = if (has(key)) getString(key) else null

    companion object {
        private fun JSONArray.items(): List<Any> = (0 until length()).map { get(it) }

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
            val all = (JSONArray(File(folder, "sdk-cases/cases.json").readText()).items() + tests.getJSONArray("cases").items()).map { it as JSONObject }
            check(all.size > 40)
            return all.filter { it.optJSONObject("skip")?.has("kotlin") != true }.map { arrayOf(it.getString("name"), it) }
        }
    }
}
