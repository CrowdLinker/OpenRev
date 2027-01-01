package io.github.crowdlinker.openrev

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

/**
 * OpenRev for Android apps: screens, goals and users on the same dashboard as your website.
 *
 * ```
 * OpenRev.start(this, "https://analytics.example.com", "your-website-id") // in Application.onCreate
 * OpenRev.screen("Home")
 * OpenRev.track("subscribed", mapOf("plan" to "pro"))
 * ```
 *
 * Every function can be called on any thread, returns at once and never throws. Before [start], they do nothing.
 *
 * Guide: https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/android.md
 */
public object OpenRev {
    /** The SDK's version. */
    public const val VERSION: String = "0.3.0"

    private const val TAG = "OpenRev"

    @Volatile
    private var client: Client? = null
    private var debug = false
    private val listeners = CopyOnWriteArrayList<Runnable>()
    private val screens = ScreenGuard(SystemClock::elapsedRealtime)

    /**
     * Starts tracking. Call it once, in `Application.onCreate`; later calls do nothing.
     *
     * An app with several processes is tracked in its main one.
     *
     * @param host your OpenRev address, like `https://analytics.example.com`
     * @param websiteId the website's id (Settings → General)
     * @param appId the id listed in Settings → Tracking code → Mobile apps; the app's package name if you leave it out
     * @param appVersion shown in the Browsers report; the app's version name if you leave it out
     * @param debug logs what the SDK does, with the tag `OpenRev`
     */
    @JvmStatic
    @JvmOverloads
    public fun start(
        context: Context,
        host: String,
        websiteId: String,
        appId: String? = null,
        appVersion: String? = null,
        debug: Boolean = false,
    ): Unit = safely {
        val app = context.applicationContext as? Application
        val endpoint = endpointOf(host)
        when {
            app == null -> warn("Not started: call OpenRev.start in Application.onCreate or later.")
            endpoint == null -> warn("Not started: \"$host\" isn't an address like https://analytics.example.com.")
            websiteId.isEmpty() -> warn("Not started: websiteId is empty.")
            !Device.isMainProcess(app) -> if (debug) Log.d(TAG, "Not started in this process: only the main one is tracked.")
            !Device.isUnlocked(app) -> if (debug) Log.d(TAG, "Not started: the device hasn't been unlocked since it restarted.")
            else -> synchronized(this) {
                if (client != null) {
                    if (debug) Log.d(TAG, "start was called again: ignored.")
                    return@synchronized
                }
                this.debug = debug
                val started = create(app, endpoint, websiteId, appId ?: app.packageName, appVersion)
                // Before the watcher, whose first link would otherwise come before what start says about the install.
                started.start(PlayInstallReferrer(app), Device.installTimes(app))
                app.registerActivityLifecycleCallbacks(ActivityWatcher(started, screens))
                // From here on, other threads can use it.
                client = started
                // Started by an activity rather than the application: its intent came before the watcher.
                (context as? Activity)?.intent?.let { read(it, started) }
            }
        }
    }

    /**
     * Records a screen, like a pageview: "Home", "Settings/Billing" or "/pricing". Use names, not ids or titles, so the
     * Pages report stays readable. When Android recreates an activity, for example after a rotation, the same screen
     * isn't recorded again.
     */
    @JvmStatic
    public fun screen(name: String): Unit = withClient { if (screens.isNew(name)) it.screen(name) }

    /** Records a goal, with up to 10 properties. */
    @JvmStatic
    @JvmOverloads
    public fun track(name: String, properties: Map<String, Any?> = emptyMap()): Unit = withClient { it.track(name, properties(properties)) }

    /** Attaches a user to this visitor. OpenRev needs a [userId] or an [email]. */
    @JvmStatic
    @JvmOverloads
    public fun identify(
        userId: String? = null,
        email: String? = null,
        name: String? = null,
        image: String? = null,
        properties: Map<String, Any?> = emptyMap(),
    ): Unit = withClient { it.identify(userId, email, name, image, properties(properties)) }

    /**
     * Tells OpenRev that this visitor just paid, with this email or checkout reference, so the payment your provider
     * reports can be matched. It doesn't record a payment itself.
     */
    @JvmStatic
    @JvmOverloads
    public fun payment(email: String? = null, ref: String? = null, provider: String? = null): Unit =
        withClient { it.payment(email, ref, provider) }

    /**
     * Reads the link in an intent: the website visitor it carries, and its campaign parameters. The intent an activity
     * is created with is read by itself; call this from `onNewIntent`.
     */
    @JvmStatic
    public fun handleIntent(intent: Intent?): Unit = withClient { if (intent != null) read(intent, it) }

    /** Reads a link your app received another way, like [handleIntent]. */
    @JvmStatic
    public fun handleUrl(url: Uri): Unit = withClient { it.handleUrl(url.toString()) }

    /**
     * Stops (`true`) or resumes (`false`) tracking on this device. Remembered between launches. Stopping also drops the
     * events that weren't sent yet.
     */
    @JvmStatic
    @JvmOverloads
    public fun optOut(value: Boolean = true): Unit = withClient { it.setOptOut(value) }

    /** The visitor id, to pass to your backend or checkout. Null before [start]. */
    public suspend fun visitorId(): String? = suspendCoroutine { done ->
        val client = client
        if (client == null) done.resume(null) else client.visitorId { done.resume(it) }
    }

    /** The id of the current session. Null before [start]. */
    public suspend fun sessionId(): String? = suspendCoroutine { done ->
        val client = client
        if (client == null) done.resume(null) else client.sessionId { done.resume(it) }
    }

    /** The visitor id without coroutines. [callback] runs on the main thread. */
    @JvmStatic
    public fun visitorId(callback: IdCallback) {
        val onMain = { id: String? -> Unit.also { Handler(Looper.getMainLooper()).post { callback.onId(id) } } }
        val client = client
        if (client == null) onMain(null) else client.visitorId(onMain)
    }

    /** Receives an id from [OpenRev.visitorId]. */
    public fun interface IdCallback {
        public fun onId(id: String?)
    }

    /**
     * Whether a flag is on, or this visitor gets the new version of an A/B test. Answers at once, from what OpenRev
     * last said.
     */
    @JvmStatic
    public fun isOn(key: String): Boolean = client?.isOn(key) ?: false

    /** The visitor's version of an A/B test, "original" or "new". It stays the same while the app is open. */
    @JvmStatic
    public fun version(key: String): String = client?.version(key) ?: "original"

    /**
     * The visitor sees an A/B test now, whichever version. That's how they count, once. Call it where the part that
     * differs is shown.
     */
    @JvmStatic
    public fun seen(key: String): Unit = withClient { it.seen(key) }

    /**
     * Waits until OpenRev has said which tests and flags are on, [maxMillis] at most. Hardly waits when the app was used
     * before: the last answer is on the device.
     */
    public suspend fun testsReady(maxMillis: Long = 1000): Unit = suspendCoroutine { done ->
        val client = client
        if (client == null) done.resume(Unit) else client.testsReady(maxMillis) { done.resume(Unit) }
    }

    /** The same without coroutines. [callback] runs on the main thread. */
    @JvmStatic
    public fun testsReady(maxMillis: Long, callback: Runnable) {
        val onMain: () -> Unit = { Handler(Looper.getMainLooper()).post(callback) }
        val client = client
        if (client == null) onMain() else client.testsReady(maxMillis, onMain)
    }

    /** Calls [listener] on the main thread when a flag or test may have another answer, until the result is closed. */
    @JvmStatic
    public fun onTestsChange(listener: Runnable): AutoCloseable {
        listeners.add(listener)
        return AutoCloseable { listeners.remove(listener) }
    }

    /**
     * Shows a form from your dashboard in a sheet over an activity, when you call it. Nothing opens if they answered it
     * before, if the form isn't live, without a network, or after opting out. [onDone] runs on the main thread and says
     * what happened.
     */
    @JvmStatic
    @JvmOverloads
    public fun showForm(activity: Activity, id: String, onDone: FormCallback = FormCallback {}): Unit = safely {
        val main = Handler(Looper.getMainLooper())
        val client = client
        if (client == null) {
            warn("Call OpenRev.start() first.")
            main.post { safely { onDone.onDone(FormResult.UNAVAILABLE) } }
            return
        }
        client.findForm(id) { answer ->
            main.post {
                safely {
                    val form = answer.form
                    when {
                        answer.answered -> onDone.onDone(FormResult.ALREADY_ANSWERED)
                        // Nobody is there any more to see it.
                        form == null || activity.isFinishing || activity.isDestroyed -> onDone.onDone(FormResult.UNAVAILABLE)
                        else -> {
                            FormSheet(activity, form, { answers, completed -> client.answer(id, answers, completed) }, onDone::onDone).show()
                            client.countForm(form)
                        }
                    }
                }
            }
        }
    }

    /** Receives what came of a form from [OpenRev.showForm]. */
    public fun interface FormCallback {
        public fun onDone(result: FormResult)
    }

    /** A live form to draw yourself, or null if there is nothing to ask. It counts as shown. */
    public suspend fun getForm(id: String): Form? = suspendCoroutine { done ->
        val client = client
        if (client == null) done.resume(null)
        else client.findForm(id) { answer ->
            answer.form?.let(client::countForm)
            done.resume(answer.form)
        }
    }

    /**
     * The answers to a form from [getForm]. False if they weren't taken, for example because they answered before.
     * [completed] is false for someone who stopped halfway.
     */
    public suspend fun sendAnswers(id: String, answers: List<FormAnswer>, completed: Boolean = true): Boolean = suspendCoroutine { done ->
        val client = client
        if (client == null) done.resume(false) else client.answer(id, answers, completed) { done.resume(it) }
    }

    private fun create(app: Application, endpoint: URL, websiteId: String, appId: String, appVersion: String?): Client {
        val info = Device.info(app, websiteId, appId.lowercase(), appVersion)
        val log: ((String) -> Unit)? = if (debug) { message -> Log.d(TAG, message) } else null
        return Client(
            info = info,
            store = Store { app.noBackupFilesDir.resolve("openrev") },
            transport = HttpTransport(endpoint, websiteId, Device.userAgent(info), Device::tagTraffic),
            loop = ThreadLoop { e -> Log.w(TAG, "Tracking failed", e) },
            log = log,
            testsChanged = { Handler(Looper.getMainLooper()).post { for (listener in listeners) safely(listener::run) } },
        )
    }

    internal fun read(intent: Intent, client: Client) {
        // Reopened from the recent apps: the link was for the first time.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        if (intent.action == Intent.ACTION_VIEW) intent.data?.let { client.handleUrl(it.toString()) }
    }

    private inline fun withClient(block: (Client) -> Unit) = safely {
        val client = client
        if (client == null) warn("Call OpenRev.start() first.") else block(client)
    }

    internal inline fun safely(block: () -> Unit) {
        try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "Tracking failed", e)
        }
    }

    private fun warn(message: String) {
        Log.w(TAG, message)
    }
}
