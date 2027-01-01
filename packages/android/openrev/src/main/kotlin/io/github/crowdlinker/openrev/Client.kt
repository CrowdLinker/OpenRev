package io.github.crowdlinker.openrev

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.FutureTask
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal class AppInfo(
    val websiteId: String,
    val appId: String,
    val version: String?,
    val os: String,
    val osVersion: String?,
    /** "phone" or "tablet". */
    val device: String,
    val language: String?,
)

/** The thread the client works on, and its clock, so tests can move time. */
internal interface Loop {
    /** Milliseconds since 1970. */
    fun now(): Long

    /** Runs blocks one after the other, in order. */
    fun post(block: () -> Unit)

    fun postDelayed(ms: Long, block: () -> Unit)

    /** Runs [block] after what was posted before, and waits for its answer, or [otherwise] when that takes too long. */
    fun <T> ask(otherwise: T, block: () -> T): T
}

internal class ThreadLoop(private val onError: (Throwable) -> Unit) : Loop {
    @Volatile private var thread: Thread? = null
    private val executor = ScheduledThreadPoolExecutor(1) { task ->
        Thread(task, "OpenRev").apply {
            isDaemon = true
            priority = 3
            thread = this
        }
    }

    override fun now(): Long = System.currentTimeMillis()

    override fun post(block: () -> Unit) = executor.execute(guarded(block))

    override fun postDelayed(ms: Long, block: () -> Unit) {
        executor.schedule(guarded(block), ms, TimeUnit.MILLISECONDS)
    }

    override fun <T> ask(otherwise: T, block: () -> T): T = try {
        if (Thread.currentThread() === thread) {
            block()
        } else {
            val task = FutureTask(block)
            executor.execute(task)
            task.get(MAX_WAIT, TimeUnit.MILLISECONDS)
        }
    } catch (e: InterruptedException) {
        // For the app's own code, which was interrupted.
        Thread.currentThread().interrupt()
        otherwise
    } catch (e: Exception) {
        onError(e)
        otherwise
    }

    /** Analytics must never crash the app, whatever goes wrong in here. */
    private fun guarded(block: () -> Unit) = Runnable {
        try {
            block()
        } catch (e: Throwable) {
            onError(e)
        }
    }

    private companion object {
        /** It takes a few milliseconds, also right after the start, when the last launch's files are read. */
        const val MAX_WAIT = 500L
    }
}

/** What Google Play says about the link that led to the install. */
internal class Referrer(val text: String, /** Milliseconds since 1970, or null without a click. */ val clickedAt: Long? = null)

/** Reads Google Play's install referrer, and calls back once: the referrer or null, and whether to ask again next time. */
internal fun interface ReferrerSource {
    fun read(done: (referrer: Referrer?, askAgain: Boolean) -> Unit)
}

/** When the device installed the app and last updated it, in milliseconds since 1970. */
internal class InstallTimes(val installedAt: Long, val updatedAt: Long)

/**
 * The platform-independent part of the SDK. The Swift SDK's Client.swift is the same, step by step, and both run
 * packages/sdk-cases/cases.json.
 *
 * The public methods can be called on any thread: they note the time and return, and the work happens on [loop], in the
 * order of the calls. Every property is used there only.
 */
internal class Client(
    private val info: AppInfo,
    private val store: Store,
    private val transport: Transport,
    private val loop: Loop,
    private val log: ((String) -> Unit)? = null,
    /** Called on the loop when a flag or a test may have another answer. */
    private val testsChanged: () -> Unit = {},
) {
    private class Event(val key: String, val payload: JSONObject) {
        val type: String get() = payload.optString("type")
        val visit: String get() = payload.optString("sessionId")

        /** The server can't tell one that it gets twice from another one: better lost than doubled. */
        val atMostOnce get() = type == "engagement" || type == "shown"
    }

    /** An event made while a link may still arrive, with what's needed to make it again. */
    private class Draft(val key: String, val type: String, val path: String, val time: Long)

    /** A test that somebody saw before OpenRev knew their visit. */
    private class SeenTest(val key: String, val version: String, val unit: String, val time: Long)

    private var state: SavedState? = null

    /** Opted out or in while the storage couldn't be read. */
    private var wantedOptOut: Boolean? = null
    private var events = mutableListOf<Event>()
    private var lastNumber = 0L
    private var path = "/"

    private var holding = false
    private var drafts = mutableListOf<Draft>()

    /** The campaign one of the drafts carries, for when they're addressed again. */
    private var heldCampaign: Parameters = emptyMap()
    private var whenReady = mutableListOf<() -> Unit>()

    /** Google Play still has to answer. The install's event waits for it, however long it takes. */
    private var askingPlay = false
    private var installTimes: InstallTimes? = null

    private var sending: String? = null

    /** Events the server failed on while it took others, in this round and over several. */
    private val skipped = mutableSetOf<String>()
    private val failedRounds = mutableMapOf<String, Int>()
    private val countedRound = mutableSetOf<String>()
    private var failures = 0
    private var notBefore = 0L
    private var timer = 0

    private var foregroundAt: Long? = null
    private var seenForeground = false
    private var engaged = 0L

    private val tests = Tests(Host())
    private var seenTests = mutableListOf<SeenTest>()

    /** The visit that OpenRev knows, from a screen or a goal. */
    private var begun: String? = null

    /** The forms somebody has open, or had, and since when. */
    private val openForms = mutableMapOf<String, Pair<Form, Long>>()
    private var answeredForms = AnsweredForms()

    /** The latest visit that OpenRev took a screen or a goal of. */
    private var knownVisit: String? = null

    // Calls, from any thread

    /**
     * Loads what the last launch left. On a new install, events wait for [referrer], up to [REFERRER_WAIT], so it can
     * still say which visitor they belong to. With [times], a new install is reported too.
     */
    fun start(referrer: ReferrerSource? = null, times: InstallTimes? = null) = loop.post {
        installTimes = times
        if (load() && referrer != null && state?.referrerRead == false) {
            holding = true
            askingPlay = true
            loop.postDelayed(REFERRER_WAIT) { release() }
            referrer.read { found, askAgain ->
                loop.post {
                    askingPlay = false
                    if (found != null) applyInstallReferrer(found) else if (!askAgain) markReferrerRead()
                    release()
                    reportInstall()
                }
            }
        }
        reportInstall()
        pump()
    }

    fun screen(name: String) {
        val time = loop.now()
        loop.post {
            val trimmed = name.trim()
            path = encodedPath((if (trimmed.startsWith("/")) trimmed else "/$trimmed").take(300))
            // The SDK was started after the app came to the foreground.
            if (!seenForeground) enterForeground(time)
            record("pageview", JSONObject(), time)
        }
    }

    fun track(name: String, props: JSONObject?) = send("goal", JSONObject().put("name", text(name)).put("props", props))

    fun identify(userId: String?, email: String?, name: String?, image: String?, props: JSONObject?) {
        if (userId.isNullOrBlank() && email.isNullOrEmpty()) {
            log?.invoke("identify needs a userId or an email: ignored")
            return
        }
        val all = props ?: JSONObject()
        if (name != null) all.put("name", text(name))
        if (image != null) all.put("image", text(image))
        val user = JSONObject()
            .put("userId", userId?.let(::text))
            .put("email", email?.let(::text))
            .put("name", name?.let(::text))
            .put("image", image?.let(::text))
            .put("props", all)
        send("identify", user)
    }

    fun payment(email: String?, ref: String?, provider: String?) = send(
        "payment",
        JSONObject().put("email", email?.let(::text)).put("ref", ref?.let(::text)).put("provider", provider?.let(::text)),
    )

    fun handleUrl(url: String) = loop.post {
        if (!load()) return@post
        val link = parametersOf(url)
        apply(link, "a link")
        tests.preview(link["openrev_test"])
    }

    fun setInstallReferrer(referrer: String) = loop.post { applyInstallReferrer(Referrer(referrer)) }

    fun setOptOut(value: Boolean) {
        val time = loop.now()
        loop.post {
            if (!load()) {
                wantedOptOut = value
                return@post
            }
            if (state?.optedOut != value) {
                // Time from before the choice doesn't count after it.
                engaged = 0
                if (foregroundAt != null) foregroundAt = time
            }
            state?.optedOut = value
            save()
            tests.forget()
            if (value) {
                seenTests.clear()
                openForms.clear()
                answeredForms = AnsweredForms()
                store.removeForms()
                // An install that wasn't sent yet counts if they opt in later.
                if (events.any { it.payload.optString("type") == "install" }) state?.install?.due = true
                save()
                for (event in events) store.removeEvent(event.key)
                events.clear()
                drafts.clear()
                heldCampaign = emptyMap()
            } else {
                reportInstall()
            }
        }
    }

    /** The visitor id, once the install referrer can't change it any more. Null while the storage can't be read. */
    fun visitorId(done: (String?) -> Unit) = ready { done(if (load()) state?.visitorId else null) }

    fun sessionId(done: (String?) -> Unit) {
        val time = loop.now()
        ready {
            if (load()) {
                done(session(time))
                save()
            } else {
                done(null)
            }
        }
    }

    /** The version of a test, or "on" or "off" for a flag. Doesn't wait for the network. */
    fun version(key: String): String =
        tests.known(key) ?: loop.ask("original") { if (load()) tests.version(key) else "original" }

    fun isOn(key: String): Boolean = version(key).let { it == "new" || it == "on" }

    fun seen(key: String) = loop.post { if (load()) tests.seen(key) }

    fun testsReady(wait: Long, done: () -> Unit) = loop.post { if (load()) tests.ready(wait, done) else done() }

    fun foreground() {
        val time = loop.now()
        loop.post {
            enterForeground(time)
            tests.foreground()
            pump()
        }
    }

    fun background() {
        val time = loop.now()
        loop.post {
            foregroundAt?.let { engaged += maxOf(0, time - it) }
            foregroundAt = null
            seenForeground = true
            tests.background()
            val current = state?.takeIf { load() && it.sessionId != null && time - it.sessionLast <= SESSION_TIMEOUT }
            if (current == null) {
                // The server ignores engaged time for a session that is over.
                engaged = 0
            } else if (engaged > MIN_ENGAGED) {
                record("engagement", JSONObject().put("engagedMs", minOf(engaged, SESSION_TIMEOUT)), time)
                engaged = 0
            }
        }
    }

    // State, on the loop

    private fun ready(block: () -> Unit) = loop.post {
        if (holding) whenReady.add(block) else block()
    }

    private fun load(): Boolean {
        if (state != null) return true
        val saved = try {
            store.loadState()
        } catch (_: IOException) {
            log?.invoke("the storage can't be read: not tracking yet")
            return false
        }
        store.prepare()
        if (saved != null && isId(saved.visitorId)) {
            state = saved
        } else {
            state = SavedState(newId(), loop.now()).apply {
                install = installTimes?.let { SavedInstall(newId(), JSONObject().put("installedAt", it.installedAt).put("updatedAt", it.updatedAt)) }
            }
            save()
        }
        wantedOptOut?.let {
            wantedOptOut = null
            state?.optedOut = it
            save()
        }
        val left = store.loadEvents()
        lastNumber = left.lastOrNull()?.let { Store.numberOf(it.first) } ?: 0
        if (state?.optedOut == true) {
            // An install that wasn't sent yet counts if they opt in later.
            if (left.any { (_, payload) -> payload.optString("type") == "install" }) state?.install?.due = true
            save()
            for ((key) in left) store.removeEvent(key)
        } else {
            for ((key, payload) in left) {
                // An update of the app moved it to another website: what's left belongs to the old one.
                if (payload.optString("websiteId") == info.websiteId) events.add(Event(key, payload)) else store.removeEvent(key)
            }
        }
        // Version 0.1.0 never dropped the referrer, and didn't say whether a report was accepted.
        state?.install?.let {
            if (!it.due && !it.unanswered && it.facts.has("referrer") && events.none { e -> e.payload.optString("type") == "install" }) forgetReferrer(it)
        }
        tests.restore(store.loadTests())
        answeredForms = AnsweredForms(store.loadForms())
        return true
    }

    private fun save() {
        state?.let(store::save)
    }

    private fun session(time: Long): String {
        val state = state!!
        val current = state.sessionId?.takeIf { isId(it) && time - state.sessionLast <= SESSION_TIMEOUT }
        state.sessionLast = time
        return current ?: newId().also {
            state.sessionId = it
            tests.forget()
        }
    }

    private fun applyInstallReferrer(referrer: Referrer) {
        if (!load() || state?.referrerRead != false || referrer.text.isEmpty()) return
        state?.referrerRead = true
        state?.install?.let {
            it.facts.put("referrer", referrer.text.take(MAX_REFERRER)).put("clickedAt", referrer.clickedAt)
            it.due = true
        }
        apply(installReferrerParameters(referrer.text), "the install referrer")
        save()
    }

    /**
     * Tells the server about the install, once, and again when more is known: Google Play's answer, or a link that says
     * who the visitor is. The server counts an install's id once, whatever arrives.
     */
    private fun reportInstall() {
        val install = state?.install?.takeIf { it.due } ?: return
        if (holding || askingPlay || state?.optedOut != false) return
        val facts = JSONObject(install.facts.toString()).put("id", install.id)
        install.due = !record("install", JSONObject().put("install", facts), loop.now())
        if (!install.due) install.unanswered = true
        save()
    }

    /** Google Play's referrer can have a click's ids in it, so it stays only until OpenRev has it. */
    private fun forgetReferrer(install: SavedInstall) {
        install.facts.remove("referrer")
        install.facts.remove("clickedAt")
        save()
    }

    /** OpenRev has this report. One from before the referrer was known says nothing about the referrer. */
    private fun installAccepted(sent: JSONObject) {
        val install = state?.install ?: return
        if (sent.optString("id") != install.id || sent.optString("referrer") != install.facts.optString("referrer")) return
        install.unanswered = false
        forgetReferrer(install)
    }

    private fun markReferrerRead() {
        state?.referrerRead = true
        save()
    }

    private fun apply(link: Parameters, source: String) {
        val state = state?.takeIf { !it.optedOut } ?: return
        var changed = false
        val id = link["_or_vid"] ?: link["_df_vid"]
        if (id != null && isId(id) && id != state.visitorId && loop.now() - state.createdAt < ADOPT_WINDOW) {
            // The visitor from the website: the app continues their journey (funnels and first-touch revenue).
            state.visitorId = id
            state.install?.due = true
            log?.invoke("visitor id from $source: $id")
            changed = true
        }
        val campaign = campaignOf(link)
        if (campaign.isNotEmpty()) {
            state.campaign = campaign
            changed = true
        }
        if (!changed) return
        // A campaign starts a new visit, as landing on a website from one does.
        state.sessionId = null
        tests.forget()
        if (drafts.isNotEmpty() && campaign.isEmpty()) state.campaign = heldCampaign
        // What was recorded while the link was on its way belongs after it.
        for (draft in drafts) {
            val event = events.find { it.key == draft.key } ?: continue
            address(event.payload, draft.type, draft.path, draft.time)
            if (beginsVisit(draft.type)) begun = state.sessionId
            store.saveEvent(event.key, event.payload)
        }
        save()
        reportInstall()
    }

    private fun release() {
        if (!holding) return
        holding = false
        drafts.clear()
        heldCampaign = emptyMap()
        val blocks = whenReady
        whenReady = mutableListOf()
        for (block in blocks) block()
        reportInstall()
        tellSeenTests()
        pump()
    }

    private fun enterForeground(time: Long) {
        seenForeground = true
        if (foregroundAt == null) foregroundAt = time
    }

    // Events, on the loop

    private fun send(type: String, data: JSONObject) {
        val time = loop.now()
        loop.post { record(type, data, time) }
    }

    /** Whether the event is on its way. */
    private fun record(type: String, payload: JSONObject, time: Long): Boolean {
        if (!load() || state?.optedOut != false) return false
        if (events.size >= if (waiting && type != "answer") MAX_QUEUED else MAX_PENDING) {
            log?.invoke("the queue is full: $type dropped")
            return false
        }
        val id = newId()
        payload.put("id", id)
            .put("type", type)
            .put("websiteId", info.websiteId)
        if (!isAboutForm(type)) {
            payload.put("referrer", JSONObject.NULL)
                .put("language", info.language)
                .put(
                    "app",
                    JSONObject().put("version", info.version).put("os", info.os).put("osVersion", info.osVersion).put("device", info.device),
                )
        }
        address(payload, type, path, time)
        lastNumber += 1
        val key = Store.key(lastNumber, id)
        if (holding) drafts.add(Draft(key, type, path, time))
        store.saveEvent(key, payload)
        events.add(Event(key, payload))
        save()
        if (beginsVisit(type)) {
            begun = state?.sessionId
            tellSeenTests()
        }
        pump()
        return true
    }

    /** Who did it, in which session and where. The first event of a session carries the campaign. */
    private fun address(payload: JSONObject, type: String, path: String, time: Long) {
        val state = state!!
        payload.put("sessionId", session(time)).put("visitorId", state.visitorId)
        var query = ""
        if (type != "engagement" && !isAboutForm(type)) {
            query = queryString(state.campaign)
            if (holding && state.campaign.isNotEmpty()) heldCampaign = state.campaign
            // The server ignores an install it knows already, so the next event carries the campaign too.
            if (type != "install") state.campaign = emptyMap()
        }
        payload.put("href", "app://${info.appId}$path$query")
    }

    // Sending, on the loop: one event at a time, in order

    /** The server said when to come back. A longer wait than it can ask for means the device's clock was moved. */
    private val waiting: Boolean get() = (notBefore - loop.now()) in 1..MAX_RETRY_AFTER

    private fun pump() {
        if (sending != null || holding || waiting) return
        val event = events.find { it.key !in skipped && !waits(it, skipped) } ?: return endRound()
        sending = event.key
        if (event.atMostOnce) store.removeEvent(event.key)
        log?.invoke("sending ${event.payload.optString("type")} ${event.payload.optString("href")} ${event.payload.optString("name")}")
        val done = { answer: Answer -> loop.post { received(answer, event) } }
        if (isAboutForm(event.payload.optString("type"))) transport.sendForm(bodyOf(event.payload), done) else transport.send(bodyOf(event.payload), done)
    }

    /** OpenRev refuses a form in a visit it doesn't know yet, so it comes after what begins that visit. */
    private fun waits(event: Event, failed: Set<String>): Boolean = isAboutForm(event.type) && event.visit != knownVisit &&
        events.any { it.key in failed && it.visit == event.visit && beginsVisit(it.type) }

    /** How long ago a test was seen, by the device's own clock: the server's may differ, and the event may have waited. */
    private fun bodyOf(payload: JSONObject): String {
        if (!payload.has("seenAt")) return payload.toString()
        val body = JSONObject(payload.toString())
        return body.put("ago", maxOf(0, loop.now() - (body.remove("seenAt") as Number).toLong())).toString()
    }

    private fun received(answer: Answer, event: Event) {
        if (sending != event.key) return
        sending = null
        var delay = 0L
        when {
            answer is Answer.Response && failsAlone(answer) && skipped.size < 3 && events.any { it !== event && it.key !in skipped && !waits(it, skipped + event.key) } -> {
                // One event the server fails on must not hold back the others. See `endRound`.
                log?.invoke("the server answered ${answer.status} to an event, trying the next one")
                keep(event)
                skipped.add(event.key)
                return pump()
            }
            answer is Answer.Response && answer.status < 500 && answer.status != 429 && answer.status != 408 && jsonOf(answer.body) != null -> {
                val body = jsonOf(answer.body)!!
                if (!body.optBoolean("ok", true)) {
                    log?.invoke("ignored by the server: ${body.optString("reason")}")
                    if (body.optString("reason") != "answered") notTaken(event)
                } else if (answer.status < 300) {
                    event.payload.optJSONObject("install")?.let(::installAccepted)
                }
                remove(event)
                if (beginsVisit(event.type)) knownVisit = event.visit
                failures = 0
                for (other in skipped.toList()) {
                    if (!countedRound.add(other)) continue
                    val rounds = (failedRounds[other] ?: 0) + 1
                    failedRounds[other] = rounds
                    // Three rounds in which the server took other events, but not this one.
                    if (rounds >= 3) {
                        events.find { it.key == other }?.let {
                            remove(it)
                            notTaken(it)
                        }
                    }
                }
                return pump()
            }
            answer is Answer.Response -> {
                log?.invoke("the server answered ${answer.status}, will retry")
                delay = ((answer.retryAfterSeconds ?: 0.0) * 1000).toLong().coerceIn(0, MAX_RETRY_AFTER)
                keep(event)
            }
            answer is Answer.Offline -> {
                log?.invoke("offline, will retry")
                keep(event)
            }
            else -> {
                log?.invoke("no answer, will retry")
                if (event.atMostOnce) remove(event)
            }
        }
        failures += 1
        // An idle connection the server had closed looks the same: worth another try right away.
        val soon = failures == 1 && answer is Answer.Lost
        // What someone wrote is never what's dropped.
        for (extra in events.drop(MAX_QUEUED)) if (extra.type != "answer") remove(extra)
        if (delay > 0) notBefore = loop.now() + delay
        retry(if (soon) 1000 else maxOf(delay, RETRY_DELAYS[minOf(failures, RETRY_DELAYS.size) - 1]))
        endRound()
    }

    private fun endRound() {
        // Only events the server failed on are left.
        if (skipped.isNotEmpty() && failures == 0) retry(RETRY_DELAYS[0])
        skipped.clear()
        countedRound.clear()
    }

    private fun retry(delay: Long) {
        if (events.isEmpty()) return
        timer += 1
        val id = timer
        loop.postDelayed(delay) { if (timer == id) pump() }
    }

    private fun keep(event: Event) {
        if (event.atMostOnce && event in events) store.saveEvent(event.key, event.payload)
    }

    private fun remove(event: Event) {
        events.remove(event)
        skipped.remove(event.key)
        failedRounds.remove(event.key)
        store.removeEvent(event.key)
    }

    // Tests, on the loop

    private inner class Host : TestsHost {
        override fun ask(query: String, done: (String?) -> Unit) = transport.tests(query) { answer -> loop.post { done(answer) } }
        override fun unit(visits: Boolean): String? = state?.takeIf { !it.optedOut }?.let { if (visits) session(loop.now()) else it.visitorId }
        override fun report(key: String, version: String, unit: String) {
            seenTests.add(SeenTest(key, version, unit, loop.now()))
            tellSeenTests()
        }
        override fun save(answer: String) = store.saveTests(answer)
        override fun now() = loop.now()
        override fun after(ms: Long, block: () -> Unit) = loop.postDelayed(ms, block)
        override fun changed() = testsChanged()
        override fun log(message: String) {
            log?.invoke(message)
        }
    }

    /**
     * OpenRev counts who saw a test only in a visit it knows, so these come after its first screen or goal. And not
     * while the install referrer may still say who the visitor is: then they get a version of their own.
     */
    private fun tellSeenTests() {
        if (seenTests.isEmpty() || holding || begun == null || begun != session(loop.now())) return
        val waiting = seenTests
        seenTests = mutableListOf()
        for (test in waiting) {
            if (test.unit != state?.visitorId && test.unit != begun) continue
            record("tests", JSONObject().put("tests", JSONObject().put(test.key, test.version)).put("seenAt", test.time), loop.now())
        }
    }

    // Forms

    /** What an app may show. It counts once it's open: countForm. */
    fun findForm(id: String, done: (FormToShow) -> Unit) = ready {
        if (!load() || state?.optedOut != false) return@ready done(FormToShow(null))
        transport.forms { answer ->
            loop.post {
                val form = Form.find(id, answer)
                when {
                    state?.optedOut != false || form == null -> done(FormToShow(null))
                    answeredForms.isOver(form, session(loop.now())) -> done(FormToShow(null, answered = true))
                    else -> done(FormToShow(form))
                }
            }
        }
    }

    fun countForm(form: Form) {
        val time = loop.now()
        loop.post {
            if (!load() || state?.optedOut != false) return@post
            openForms[form.id] = form to time
            recordForm("shown", form, JSONObject(), time)
        }
    }

    fun answer(id: String, answers: List<FormAnswer>, completed: Boolean, done: (Boolean) -> Unit = {}) {
        val time = loop.now()
        val list = JSONArray(answers.map { it.json })
        loop.post {
            // The one that's open now: the app may show a newer one while this waits.
            val shown = openForms[id] ?: return@post done(false)
            val early = MIN_ANSWER - maxOf(0, time - shown.second)
            if (early <= 0 || list.length() == 0) return@post take(shown, list, completed, time, done)
            loop.postDelayed(early) { take(shown, list, completed, loop.now(), done) }
        }
    }

    private fun take(shown: Pair<Form, Long>, answers: JSONArray, completed: Boolean, time: Long, done: (Boolean) -> Unit) {
        val (form, since) = shown
        if (!load() || state?.optedOut != false || answers.length() == 0 || answeredForms.isOver(form, session(time))) return done(false)
        val data = JSONObject().put("ms", maxOf(MIN_ANSWER, time - since)).put("completed", completed).put("answers", answers)
        if (!recordForm("answer", form, data, time)) return done(false)
        store.saveForms(answeredForms.add(form.id, session(time), completed))
        done(true)
    }

    /** An answer that OpenRev never takes doesn't count, so they can be asked again. Unless they answered more since. */
    private fun notTaken(event: Event) {
        val id = event.payload.optString("formId")
        if (event.type != "answer" || events.any { it !== event && it.type == "answer" && it.payload.optString("formId") == id }) return
        if (answeredForms.isDone(id) && !event.payload.optBoolean("completed")) return
        store.saveForms(answeredForms.remove(id))
    }

    private fun recordForm(type: String, form: Form, data: JSONObject, time: Long): Boolean {
        // OpenRev takes an answer only in a visit it knows, and back after half an hour, none has begun yet.
        if (begun != session(time)) record("pageview", JSONObject(), time)
        return record(type, data.put("formId", form.id).put("version", form.version), time)
    }

    private fun isAboutForm(type: String) = type == "shown" || type == "answer"

    private fun beginsVisit(type: String) = type == "pageview" || type == "goal"

    companion object {
        const val SESSION_TIMEOUT = 30 * 60_000L

        /** A link can hand its visitor id to an install this young, as cross-domain links do for new browsers. */
        const val ADOPT_WINDOW = 24 * 3_600_000L

        /** How long a new install's first events wait for Google Play's referrer. */
        const val REFERRER_WAIT = 5000L
        const val MIN_ENGAGED = 1000L

        /** Google Play's referrers are shorter; Meta's encrypted ones are the longest. */
        const val MAX_REFERRER = 8000

        /** Events kept while they can't be sent. */
        const val MAX_QUEUED = 50

        /** Events kept while they're being sent: only a runaway loop gets here. */
        const val MAX_PENDING = 1000
        const val MAX_RETRY_AFTER = 600_000L

        /** OpenRev takes nothing faster, as programs fill in forms at once. One tap can be faster too, so that answer waits. */
        const val MIN_ANSWER = 700L
        val RETRY_DELAYS = longArrayOf(10_000, 20_000, 40_000, 60_000, 120_000, 300_000)

        private val ID = Regex("[A-Za-z0-9_-]{8,64}")

        /** The same as the server accepts. */
        fun isId(id: String): Boolean = ID.matches(id)

        /** The server failed on this event, or something in front of it (a firewall) blocks it. */
        private fun failsAlone(answer: Answer.Response): Boolean =
            answer.status == 500 || (answer.status in 400..499 && answer.status != 408 && answer.status != 429 && jsonOf(answer.body) == null)

        private fun newId(): String = UUID.randomUUID().toString()

        /** OpenRev answers with a JSON object. A Wi-Fi sign-in page answers 200 too, but with HTML. */
        private fun jsonOf(body: String): JSONObject? = try {
            JSONObject(body)
        } catch (_: JSONException) {
            null
        }
    }
}
