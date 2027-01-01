package io.github.crowdlinker.openrev

import android.content.Intent
import android.net.Uri
import android.os.StrictMode
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URL
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * Runs the SDK on a device against a real OpenRev, and reads the events back from its reports. Needs the instrumentation
 * argument `openrevUrl`: see scripts/sdk-e2e.mjs.
 */
@RunWith(AndroidJUnit4::class)
class IntegrationTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private var base = ""

    @Before
    fun setUp() {
        base = InstrumentationRegistry.getArguments().getString("openrevUrl").orEmpty()
        assumeTrue("the argument openrevUrl isn't set", base.isNotEmpty())
        get("network?mode=ok")
    }

    @Test
    fun thePublicFunctionsReachTheReports() {
        val user = "usr-" + UUID.randomUUID().toString().take(8)
        val site = JSONObject(get("site")).getString("websiteId")
        get("web-visit?visitor=web-$user")

        OpenRev.track("too_early") // before start: ignored
        var broken: Throwable? = null
        val before = Thread.getDefaultUncaughtExceptionHandler()
        instrumentation.runOnMainSync {
            // Touching the disk or the network on the main thread would crash here.
            StrictMode.setThreadPolicy(StrictMode.ThreadPolicy.Builder().detectDiskReads().detectDiskWrites().detectNetwork().penaltyDeath().build())
            try {
                OpenRev.start(app, base, site, appId = APP_ID, appVersion = "3.2.1", debug = true)
                OpenRev.start(app, "https://other.example.com", "other") // twice: ignored
            } catch (e: Throwable) {
                broken = e
            }
            StrictMode.setThreadPolicy(StrictMode.ThreadPolicy.LAX)
        }
        assertEquals(null, broken)
        assertEquals("the app's crash handler is left alone", before, Thread.getDefaultUncaughtExceptionHandler())

        val link = Uri.parse("https://example.com/open?_or_vid=web-$user&utm_source=website&utm_campaign=download-page")
        val first = Intent(app, FirstActivity::class.java).setAction(Intent.ACTION_VIEW).setData(link)
        ActivityScenario.launch<FirstActivity>(first).use { activity ->
            OpenRev.identify(userId = user, email = "$user@example.com", name = "Ada", properties = mapOf("plan" to "free"))
            activity.recreate() // a rotation: the screen and the link must not count twice
            ActivityScenario.launch(SecondActivity::class.java).use { second ->
                OpenRev.track("subscribed", mapOf("plan" to "pro", "seats" to 3, "none" to null))
                Thread.sleep(1500)
                second.moveToState(Lifecycle.State.CREATED) // the home button
            }
        }
        val latch = CountDownLatch(1)
        var id: String? = null
        OpenRev.visitorId { id = it; latch.countDown() }
        assertTrue(latch.await(10, TimeUnit.SECONDS))
        assertEquals("a new install takes the website's visitor", "web-$user", id)

        eventually(user) { it.strings("goals") == listOf("subscribed") }
        get("pay?user=$user")
        val seen = eventually(user) { it.getJSONArray("payments").length() == 1 }
        assertEquals("$user@example.com", seen.getString("email"))
        assertEquals(listOf("/", "/download", "/First", "/Second"), seen.strings("pages").take(4))
        val session = seen.getJSONArray("sessions").objects().filter { it.getString("hostname") == APP_ID }.also { assertEquals(1, it.size) }.single()
        assertEquals("download-page", session.getString("campaign"))
        assertEquals("Android", session.getString("os"))
        assertEquals("App", session.getString("browser"))
        assertEquals("3.2.1", session.getString("version"))
        assertTrue(session.getString("device") in listOf("mobile", "tablet"))
        eventually(user) { it.getJSONArray("sessions").objects().any { s -> s.getString("hostname") == APP_ID && s.getDouble("duration") > 1000 } }
    }

    /** OpenRev calculates the same versions, and counts everyone who saw the test, once. */
    @Test
    fun versionsAreTheServersAndCount() {
        val site = JSONObject(get("site")).getString("websiteId")
        val before = JSONObject(get("tests"))
        val shown = mutableMapOf("original" to before.getInt("original"), "new" to before.getInt("new"))
        val http = HttpTransport(endpointOf(base)!!, site, "openrev-android/test")
        repeat(12) {
            val folder = app.noBackupFilesDir.resolve("openrev-" + UUID.randomUUID())
            val client = Client(AppInfo(site, APP_ID, "1.0", "android", "14", "phone", "en"), Store { folder }, http, ThreadLoop { e -> throw e })
            client.start()
            val ready = CountDownLatch(1)
            client.testsReady(10_000) { ready.countDown() }
            assertTrue(ready.await(20, TimeUnit.SECONDS))
            assertTrue("the flag is on for everybody", client.isOn("new-books"))
            client.seen("paywall")
            client.seen("paywall")
            val version = client.version("paywall")
            shown[version] = shown.getValue(version) + 1
            client.screen("Paywall")
        }
        val expected = mapOf("original" to shown["original"], "new" to shown["new"], "wrong" to before.getInt("wrong"))
        var counted = mapOf<String, Int?>()
        for (i in 0 until 50) {
            counted = JSONObject(get("tests")).let { now -> expected.keys.associateWith { now.getInt(it) } }
            if (counted == expected) break
            Thread.sleep(200)
        }
        assertEquals(expected, counted)
    }

    /** A form opens, its answers reach the results, and the next start of the app doesn't ask again. */
    @Test
    fun aFormIsAnsweredOnce() {
        val site = JSONObject(get("site")).getString("websiteId")
        val before = JSONObject(get("form"))
        val id = before.getString("id")
        val folder = app.noBackupFilesDir.resolve("openrev-" + UUID.randomUUID())
        val http = HttpTransport(endpointOf(base)!!, site, "openrev-android/test")
        fun launch() = Client(AppInfo(site, APP_ID, "1.0", "android", "14", "phone", "en"), Store { folder }, http, ThreadLoop { e -> throw e }).also { it.start() }
        // Android 6 has no CompletableFuture.
        fun <T : Any> answerOf(call: ((T) -> Unit) -> Unit): T {
            val answer = ArrayBlockingQueue<T>(1)
            call { answer.offer(it) }
            return checkNotNull(answer.poll(20, TimeUnit.SECONDS)) { "no answer in 20 seconds" }
        }
        fun find(client: Client): FormToShow = answerOf { done -> client.findForm(id) { done(it) } }
        val client = launch()
        find(client) // never opened: it must not count
        val form = find(client).form!!
        client.countForm(form)
        assertEquals(listOf(FormQuestion.Type.ONE, FormQuestion.Type.STARS), form.questions.map { it.type })
        Thread.sleep(1000) // OpenRev refuses what no person can do
        val answers = listOf(FormAnswer.choices(form.questions[0].id, listOf("other"), "A bus"), FormAnswer.score(form.questions[1].id, 4))
        assertTrue(answerOf { done -> client.answer(id, answers, true) { done(it) } })
        var after = before
        for (i in 0 until 50) {
            after = JSONObject(get("form"))
            if (after.getInt("responses") > before.getInt("responses")) break
            Thread.sleep(200)
        }
        for (count in listOf("shown", "responses", "completed")) assertEquals(count, before.getInt(count) + 1, after.getInt(count))
        assertTrue(find(launch()).answered)
        folder.deleteRecursively()
    }

    /** The network goes away, comes back without answers, and the app is killed in between: every event counts once. */
    @Test
    fun aBadNetworkAndAKilledAppLoseAndDoubleNothing() {
        val user = "usr-" + UUID.randomUUID().toString().take(8)
        val site = JSONObject(get("site")).getString("websiteId")
        val folder = app.noBackupFilesDir.resolve("openrev-$user")

        /** A process: after `kill`, nothing more happens in it. */
        class Process {
            private val loop = ThreadLoop { throw it }
            @Volatile private var dead = false
            private val waiting = AtomicInteger()
            private val sent = AtomicInteger()
            private val http = HttpTransport(endpointOf(base)!!, site, "openrev-android/test")
            val client = Client(
                AppInfo(site, APP_ID, "1.0", "android", "14", "phone", "en"),
                Store { folder },
                { body, done -> sent.incrementAndGet(); waiting.incrementAndGet(); http.send(body) { if (!dead) done(it); waiting.decrementAndGet() } },
                object : Loop by loop {
                    override fun post(block: () -> Unit) = loop.post { if (!dead) block() }
                    override fun postDelayed(ms: Long, block: () -> Unit) = loop.postDelayed(ms) { if (!dead) block() }
                },
            )

            /** Waits until it has handled every call and answer, however slow the device, and sends nothing more for now. */
            fun settle() {
                do {
                    while (waiting.get() > 0) Thread.sleep(20)
                    val before = sent.get()
                    val handled = CountDownLatch(1)
                    loop.post { handled.countDown() }
                    assertTrue("the SDK's thread is stuck", handled.await(30, TimeUnit.SECONDS))
                } while (sent.get() != before)
            }

            fun kill() {
                settle()
                dead = true
            }
        }

        var process = Process()
        process.client.start()
        process.client.identify(user, null, null, null, null)
        process.client.screen("One")
        process.settle()
        get("network?mode=down")
        process.client.screen("Two")
        process.client.track("offline", null)
        process.kill()
        process = Process()
        get("network?mode=lose")
        process.client.start()
        process.client.screen("Three")
        process.kill()
        get("network?mode=ok")
        process = Process()
        process.client.start()
        process.client.screen("Four")

        val seen = eventually(user) { it.strings("pages").lastOrNull() == "/Four" }
        assertEquals(listOf("/One", "/Two", "/Three", "/Four"), seen.strings("pages"))
        assertEquals(listOf("offline"), seen.strings("goals"))
        assertEquals(1, seen.getJSONArray("sessions").length())
        folder.deleteRecursively()
    }

    private fun eventually(user: String, ready: (JSONObject) -> Boolean): JSONObject {
        var last: JSONObject? = null
        repeat(75) {
            last = get("visitor?user=$user").takeIf { it != "null" }?.let(::JSONObject)
            last?.let { if (ready(it)) return it }
            Thread.sleep(200)
        }
        assertNotNull("OpenRev has no visitor $user", last)
        throw AssertionError("The reports never showed what was expected: $last")
    }

    /** Not on the test's thread, which some Android versions treat as the main one. */
    private fun get(path: String): String {
        var text = ""
        thread { text = URL("$base/e2e/$path").readText() }.join()
        return text
    }

    private fun JSONObject.strings(key: String): List<String> = getJSONArray(key).let { a -> (0 until a.length()).map { a.getString(it) } }

    private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

    private companion object {
        const val APP_ID = "io.github.crowdlinker.openrev.test"
    }
}
