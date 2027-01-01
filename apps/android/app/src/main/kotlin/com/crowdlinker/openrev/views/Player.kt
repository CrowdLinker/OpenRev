package com.crowdlinker.openrev.views

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color as Paint
import android.os.Build
import android.os.Bundle
import android.os.Message
import android.util.Base64
import android.util.Log
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeProvider
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.Client
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Playable
import com.crowdlinker.openrev.kit.RemoteFile
import com.crowdlinker.openrev.model.PageFiles
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** What the player shows. */
class Playing(val kind: String, val data: Playable, val currency: String?, val file: (name: String) -> RemoteFile?)

/** The web view's own files. Nothing of a recording should be there (see `PageFiles`). This makes sure, also after the app was stopped. */
fun forgetPlayed(context: Context) {
    File(context.cacheDir, "WebView").deleteRecursively()
}

/**
 * OpenRev's player for recordings and heatmaps (docs/api/player.md): a page that comes with the app. It never gets the key, and asks
 * no OpenRev for anything. What it needs is loaded here and handed over.
 */
@Composable
fun Player(playing: Playing, modifier: Modifier = Modifier) {
    val site = LocalSite.current
    HiddenInRecents()
    val isDark = palette.isDark
    val scope = rememberCoroutineScope()
    // A page shows one thing. Another one, or a page that broke, needs a new one.
    var round by remember { mutableIntStateOf(0) }
    var isOpenedAgain by remember(playing.data) { mutableStateOf(false) }
    key(playing.data, round) {
        var state by remember { mutableStateOf(PlayerState.STARTING) }
        val stage = remember { Stage() }
        Box(modifier.testTag("player").semantics { stateDescription = state.name.lowercase() }, Alignment.Center) {
            if (state != PlayerState.BROKEN && state != PlayerState.TOO_OLD) {
                AndroidView(
                    { context ->
                        stage.build(context, scope, playing, site.client, isDark, silent = {
                            // Once is enough: nobody should see it start over and over.
                            if (!isOpenedAgain) {
                                Log.w("OpenRev", "A page without text: opened again")
                                isOpenedAgain = true
                                round += 1
                            }
                        }) { state = it } ?: run {
                            state = PlayerState.TOO_OLD
                            android.view.View(context)
                        }
                    },
                    Modifier.fillMaxSize(), onRelease = { stage.close() },
                )
            }
            when (state) {
                PlayerState.STARTING -> Spinner()
                PlayerState.PLAYING -> {}
                PlayerState.TOO_OLD -> Unavailable(
                    R.drawable.ic_browser, "This device needs an update", text = "Recordings and heatmaps need a newer Android System WebView. Update it, or Chrome, in Google Play.",
                )
                PlayerState.BROKEN -> Unavailable(R.drawable.ic_warning, "The player stopped", text = "The page may be too large for this device.") {
                    CapsuleButton("Try again", { round += 1 }, look = ButtonLook.TINTED)
                }
            }
        }
        LaunchedEffect(Unit) {
            // An old web view never says that it's ready.
            delay(12_000)
            if (state == PlayerState.STARTING) state = PlayerState.TOO_OLD
        }
        LaunchedEffect(isDark) { stage.say("openrevPlayer.theme(\"${if (isDark) "dark" else "light"}\")") }
        LifecycleStartEffect(stage) {
            stage.resume()
            onStopOrDispose { stage.pause() }
        }
    }
}

private enum class PlayerState { STARTING, PLAYING, TOO_OLD, BROKEN }

/** The web view of one player. */
private class Stage {
    private var view: Page? = null
    private var isOpen = false

    /** The app was left, perhaps before the page was there to hear it. */
    private var isAway = false

    fun say(script: String) {
        if (isOpen) view?.evaluateJavascript(script, null)
    }

    fun pause() {
        isAway = true
        say("openrevPlayer.pause()")
        view?.onPause()
    }

    fun resume() {
        isAway = false
        view?.onResume()
    }

    fun close() {
        val view = view ?: return
        this.view = null
        isOpen = false
        view.stopLoading()
        view.clearCache(true)
        view.destroy()
    }

    /** Null where the web view is too old, or there's none. */
    @SuppressLint("SetJavaScriptEnabled")
    fun build(context: Context, scope: CoroutineScope, playing: Playing, client: Client, isDark: Boolean, silent: () -> Unit, tell: (PlayerState) -> Unit): WebView? {
        val view = try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return null
            Page(context).also { it.silent = silent }
        } catch (_: Exception) {
            // Some devices have none, or it's being updated right now.
            return null
        }
        this.view = view
        // As high as its content, which is the default here, means for a web view that the page's window has no height at all. The
        // player fills its window, so nothing of it would be seen.
        view.layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        view.setBackgroundColor(Paint.TRANSPARENT)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            setGeolocationEnabled(false)
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            mediaPlaybackRequiresUserGesture = true
            // The page has sizes of its own. Someone's large text would push its buttons out.
            textZoom = 100
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(false)
            setAcceptThirdPartyCookies(view, false)
        }
        view.webViewClient = object : WebViewClient() {
            // Nothing leads anywhere from here, whatever a recorded page says.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = PageFiles.load(request, client.address)

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                tell(PlayerState.BROKEN)
                return true
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message) = false
        }
        WebViewCompat.addWebMessageListener(view, "openrevApp", setOf("*")) { _, message, _, isMainFrame, _ ->
            val text = message.data
            if (!isMainFrame || text == null || this.view !== view) return@addWebMessageListener
            val said = runCatching { Json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return@addWebMessageListener
            when ((said["type"] as? JsonPrimitive)?.contentOrNull) {
                "ready" -> if (!isOpen) {
                    isOpen = true
                    val extras = ""","currency":${JsonPrimitive(playing.currency)},"theme":"${if (isDark) "dark" else "light"}","address":${JsonPrimitive(client.address.url)}"""
                    say("""openrevPlayer.open({"kind":"${playing.kind}","data":${playing.data.json}$extras})""")
                    if (isAway) say("openrevPlayer.pause()")
                    tell(PlayerState.PLAYING)
                }
                "file" -> (said["name"] as? JsonPrimitive)?.contentOrNull?.let { name ->
                    scope.launch {
                        val bytes = playing.file(name)?.let { file ->
                            try {
                                client.file(file)
                            } catch (stopped: CancellationException) {
                                throw stopped
                            } catch (_: LoadProblem) {
                                null
                            }
                        }
                        say("openrevPlayer.file(${JsonPrimitive(name)}, ${if (bytes == null) "null" else "\"${Base64.encodeToString(bytes, Base64.NO_WRAP)}\""})")
                    }
                }
                // Newer players may say more.
                else -> {}
            }
        }
        // Without an address of its own, the page has nothing in common with any website.
        val page = context.assets.open("openrev-player.html").use { it.readBytes().decodeToString() }
        view.loadDataWithBaseURL(null, page, "text/html", "utf-8", null)
        return view
    }
}

/**
 * A web view whose page TalkBack can read. Some of them show a page and tell Android forever that it's empty: one in 25 with versions
 * 124 and 133, whatever is done with it, until it's opened again. Why isn't known. So this looks at what Android gets, and says so
 * when it stays empty.
 */
private class Page(context: Context) : WebView(context) {
    var silent: () -> Unit = {}
    private var isTouched = false
    private var reader: Reader? = null

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        isTouched = true
        return super.dispatchTouchEvent(event)
    }

    override fun getAccessibilityNodeProvider(): AccessibilityNodeProvider? {
        val provider = super.getAccessibilityNodeProvider() ?: return null
        return reader?.takeIf { it.provider === provider } ?: Reader(provider).also { reader = it }
    }

    /** Passes everything on. What's asked for right after the web view itself is the page in it, and a page always has something in it. */
    private inner class Reader(val provider: AccessibilityNodeProvider) : AccessibilityNodeProvider() {
        private var page: Int? = null
        private var isPageNext = false

        override fun createAccessibilityNodeInfo(id: Int): AccessibilityNodeInfo? {
            val info = provider.createAccessibilityNodeInfo(id)
            if (id == View.NO_ID) {
                isPageNext = true
            } else if (isPageNext && info != null) {
                isPageNext = false
                // Another one when the web view has loaded something else. The one before is gone then.
                if (page != id) postDelayed({ if (page == id && isAttachedToWindow && !isTouched && provider.createAccessibilityNodeInfo(id)?.childCount == 0) silent() }, 3_000)
                page = id
            }
            return info
        }

        override fun performAction(id: Int, action: Int, arguments: Bundle?) = provider.performAction(id, action, arguments)
        override fun findAccessibilityNodeInfosByText(text: String, id: Int): List<AccessibilityNodeInfo>? = provider.findAccessibilityNodeInfosByText(text, id)
        override fun findFocus(focus: Int): AccessibilityNodeInfo? = provider.findFocus(focus)
        override fun addExtraDataToAccessibilityNodeInfo(id: Int, info: AccessibilityNodeInfo, key: String, arguments: Bundle?) =
            provider.addExtraDataToAccessibilityNodeInfo(id, info, key, arguments)
    }
}

/** How many such screens there are: one comes before the other goes. */
private var hidden = 0

/**
 * For screens of which nothing may be kept on the device: not even the picture Android makes of an app for its list of recent ones.
 * Before Android 13 only a window that can't be photographed at all does that. The demo has nothing to hide.
 */
@Composable
fun HiddenInRecents() {
    val activity = LocalActivity.current ?: return
    if (LocalSite.current.account.kind == Account.Kind.DEMO) return
    DisposableEffect(activity) {
        fun hide(isHidden: Boolean) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) activity.setRecentsScreenshotEnabled(!isHidden)
            else if (isHidden) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        hidden += 1
        hide(true)
        onDispose {
            hidden -= 1
            if (hidden == 0) hide(false)
        }
    }
}
