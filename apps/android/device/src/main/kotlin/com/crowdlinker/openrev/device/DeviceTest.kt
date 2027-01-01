package com.crowdlinker.openrev.device

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.rules.TestWatcher
import org.junit.runner.Description

const val APP = "com.crowdlinker.openrev"

/** Uses the installed app like a person: by what's on the screen. */
abstract class DeviceTest {
    protected val instrumentation = InstrumentationRegistry.getInstrumentation()
    protected val context: Context = instrumentation.context
    protected val device: UiDevice = UiDevice.getInstance(instrumentation)
    protected val folder = File(context.getExternalFilesDir(null), "screens").apply { mkdirs() }

    /** What `scripts/test-server.mjs` wrote to server.json, handed over by whoever starts the tests. */
    protected fun given(name: String): String = requireNotNull(InstrumentationRegistry.getArguments().getString(name)) { "Start the tests with -e $name …" }

    /** What the server's address is on this device. */
    protected var server = given("server")

    @get:Rule val picture = object : TestWatcher() {
        override fun failed(e: Throwable, description: Description) {
            shot("failed-${description.methodName}")
            device.dumpWindowHierarchy(File(folder, "failed-${description.methodName}.xml"))
        }
    }

    @Before fun startFresh() {
        device.setOrientationNatural()
        shell("pm clear $APP")
        // Android stops the app once more after this has answered, and would close it again when it's opened right away.
        Thread.sleep(2_000)
    }

    @After fun turnBack() {
        look(isDark = false)
        shell("settings put system font_scale 1.0")
        connect(true)
        device.unfreezeRotation()
    }

    protected fun shell(command: String): String = device.executeShellCommand(command)

    protected fun look(isDark: Boolean) {
        if (Build.VERSION.SDK_INT >= 29) shell("cmd uimode night ${if (isDark) "yes" else "no"}")
    }

    protected fun connect(isOnline: Boolean) {
        val switch = if (isOnline) "enable" else "disable"
        shell("svc wifi $switch")
        shell("svc data $switch")
        val manager = context.getSystemService(ConnectivityManager::class.java)
        repeat(60) {
            if ((manager.activeNetwork != null) == isOnline) return
            Thread.sleep(500)
        }
        error("The network doesn't ${if (isOnline) "come back" else "go away"}")
    }

    protected fun open(link: String? = null) {
        val intent = if (link == null) checkNotNull(context.packageManager.getLaunchIntentForPackage(APP)) else Intent(Intent.ACTION_VIEW, Uri.parse(link)).setPackage(APP)
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        assertTrue("The app opens", device.wait(Until.hasObject(By.pkg(APP).depth(0)), 30_000))
    }

    /** An emulator that has just started can lose the first tap. */
    protected fun openDemo() {
        open()
        for (attempt in 1..3) {
            tap("demo")
            if (until(15) { device.wait(Until.findObject(tag("headline")), 5_000) } != null) return
            if (!has(tag("demo"))) break
            say("The demo's button is still there, tap $attempt of 3")
        }
        wait("headline")
    }

    protected fun shot(name: String) {
        device.waitForIdle(3_000)
        device.takeScreenshot(File(folder, "$name.png"))
    }

    /** What the player shows above its buttons has to be a page: a blank one has one color, and a few around it. */
    protected fun showsAPage(name: String) {
        var colors = 0
        until(20) {
            val player = wait("player").visibleBounds
            val screen = instrumentation.uiAutomation.takeScreenshot() ?: return@until null
            val screenshot = screen.copy(Bitmap.Config.ARGB_8888, false)
            val seen = HashSet<Int>()
            for (y in player.top until player.top + player.height() / 2 step 3) for (x in player.left until player.right step 3) seen += screenshot.getPixel(x, y)
            colors = seen.size
            (colors >= 24).takeIf { it } ?: run { Thread.sleep(1_000); null }
        }
        shot(name)
        assertTrue("The player of $name is blank: $colors colors", colors >= 24)
    }

    /** Where the page isn't, the player is grey. White there is a part of the page that wasn't drawn. The demo's page has a color. */
    protected fun isNotBlank(below: String) {
        val (player, end) = wait("player").visibleBounds to wait(By.textContains(below)).visibleBounds.top
        val screen = checkNotNull(instrumentation.uiAutomation.takeScreenshot()).copy(Bitmap.Config.ARGB_8888, false)
        var (all, white) = 0 to 0
        for (y in player.top until end step 4) for (x in player.left until player.right step 4) {
            all += 1
            if (screen.getPixel(x, y) == Color.WHITE) white += 1
        }
        assertTrue("$white of $all are white", all > 0 && white < all * 0.3)
    }

    /** For the job's log, also when the test is fine. */
    protected fun say(what: String) = instrumentation.sendStatus(0, Bundle().apply { putString("stream", "\n$what\n") })

    /** Opens a heatmap and waits for its text. A silent one is opened again, twice at most: `readsEveryHeatmap` counts those. */
    protected fun waitInHeatmap(text: String, open: (isAgain: Boolean) -> Unit) {
        for (attempt in 0..2) {
            open(attempt > 0)
            if (until(20) { device.wait(Until.findObject(By.textContains(text)), 5_000) } != null) return
            say("This heatmap had no text, try ${attempt + 1} of 3: $text")
            shot("heatmap-without-text-$attempt")
        }
        error("\"$text\" wasn't in the list of what's on the screen, three times in a row")
    }

    /** The player's last row isn't cut off. What is ends exactly where the player does. */
    protected fun fits(text: String) {
        lookAnew()
        val (button, player) = wait(By.textContains(text)).visibleBounds to wait("player").visibleBounds
        assertTrue("$text is cut off: it ends at ${button.bottom}, and the player at ${player.bottom}", button.bottom <= player.bottom - 4)
    }

    // What's on the screen

    protected fun tag(name: String): BySelector = By.res(name)
    protected fun has(selector: BySelector) = device.hasObject(selector)
    protected fun wait(selector: BySelector, seconds: Long = 40): UiObject2 =
        checkNotNull(until(seconds) { device.wait(Until.findObject(selector), 5_000) }) { "$selector didn't come" }

    /** Tries again. What this app knows of the screen can be older than the screen: after the first try it's told to forget it. */
    protected fun <T : Any> until(seconds: Long, attempt: () -> T?): T? {
        val end = SystemClock.uptimeMillis() + seconds * 1000
        var isLate = false
        while (true) {
            attempt()?.let {
                if (isLate) Log.w("OpenRevTests", "Came after looking anew")
                return it
            }
            if (SystemClock.uptimeMillis() > end) return null
            isLate = lookAnew()
        }
    }

    /** Forgets what's known of the screen, where Android can. */
    private fun lookAnew(): Boolean = Build.VERSION.SDK_INT >= 34 && instrumentation.uiAutomation.clearCache()

    protected fun wait(tag: String, seconds: Long = 40) = wait(tag(tag), seconds)
    protected fun waitForText(text: String, seconds: Long = 40) = wait(By.textContains(text), seconds)
    protected fun tap(tag: String) = wait(tag).click()

    /** Until everything on the screen has its answer. */
    protected fun settle() {
        for (tag in listOf("spinner", "loading")) checkNotNull(until(60) { device.wait(Until.gone(tag(tag)), 5_000).takeIf { it } }) { "Still $tag" }
        device.waitForIdle(3_000)
        Thread.sleep(700)
    }

    protected fun go(section: String) {
        // A tablet's sidebar is longer than its screen, and stays where choosing a website left it.
        if (isTablet) repeat(5) { if (!has(tag("section-$section"))) device.findObject(tag("sidebar"))?.scroll(Direction.UP, 0.8f) }
        tap("section-$section")
        wait(section)
        settle()
    }

    protected val isTablet get() = device.displayWidth > device.displayHeight

    /** Opens a screen that's behind "More" on a phone, and in the sidebar on a tablet. */
    protected fun goTo(place: String, screen: String = place) {
        if (!isTablet) {
            tap("section-more")
            wait("more")
        }
        scrollTo(tag("place-$place"), within = "sidebar").click()
        wait(screen)
        settle()
    }

    protected fun swipeUp(part: Float = 0.45f) {
        val (x, height) = device.displayWidth / 2 to device.displayHeight
        device.swipe(x, (height * 0.72f).toInt(), x, (height * (0.72f - part)).toInt(), 40)
        device.waitForIdle(2_000)
        Thread.sleep(300)
    }

    /** Scrolls until this is where nothing covers it. */
    protected fun scrollTo(selector: BySelector, within: String? = null): UiObject2 {
        repeat(25) { attempt ->
            // What's at the end of its list stays below the middle of the screen, however far one scrolls.
            val end = if (isTablet) (if (attempt < 6) 0.95f else 0.985f) else if (attempt < 6) 0.72f else 0.86f
            val room = Rect(0, (device.displayHeight * 0.1f).toInt(), device.displayWidth, (device.displayHeight * end).toInt())
            lookAnew()
            device.findObjects(selector).firstOrNull { it.visibleCenter.let { spot -> room.contains(spot.x, spot.y) } }?.let { return it }
            val part = within?.let { device.findObject(tag(it)) }
            if (part != null) part.scroll(Direction.DOWN, 0.4f) else swipeUp(0.3f)
        }
        error("$selector isn't on this screen")
    }

    protected fun signIn(token: String) {
        open()
        tap("connect")
        wait("address").text = server
        tap("continue")
        wait("found")
        // Visible although the keyboard is open, whose own button goes on.
        wait("token").text = token
        device.pressEnter()
    }

    /** Signs in and opens the website with most in it. */
    protected fun start(token: String = given("ownerToken"), website: String = "demo-lumen", name: String = "Lumen") {
        signIn(token)
        wait("today", 60)
        settle()
        // Right after the device has started, a tap can get lost.
        if (!isTablet) checkNotNull(until(60) {
            if (!has(tag("website-list"))) device.findObject(tag("websites"))?.click()
            device.wait(Until.findObject(tag("website-list")), 5_000)
        }) { "The list of websites didn't open" }
        scrollTo(tag("website-$website"), within = "sidebar").click()
        // On a phone the website's name is what the button above says, on a tablet it's a row that's chosen.
        if (!isTablet) wait(By.desc("Website: $name"))
        wait("headline")
        settle()
    }

    /** What someone does in the dashboard, in a browser. */
    protected fun dashboard(path: String): String {
        val connection = URL("http://$server$path").openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.setRequestProperty("Cookie", given("ownerCookie"))
        connection.setRequestProperty("Content-Type", "application/json")
        connection.doOutput = true
        connection.outputStream.use { it.write("{}".encodeToByteArray()) }
        return connection.inputStream.use { it.readBytes().decodeToString() }
    }
}
