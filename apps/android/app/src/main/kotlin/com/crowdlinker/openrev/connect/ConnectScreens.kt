package com.crowdlinker.openrev.connect

import android.content.res.Resources
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.ConnectionProblem
import com.crowdlinker.openrev.kit.Connector
import com.crowdlinker.openrev.kit.PairingLink
import com.crowdlinker.openrev.kit.ServerAddress
import com.crowdlinker.openrev.kit.ServerInfo
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.text
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.AppSheet
import com.crowdlinker.openrev.views.BarButton
import com.crowdlinker.openrev.views.ButtonLook
import com.crowdlinker.openrev.views.CapsuleButton
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.FormAction
import com.crowdlinker.openrev.views.FormRow
import com.crowdlinker.openrev.views.FormSection
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.PlainField
import com.crowdlinker.openrev.views.SheetBar
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.palette
import java.io.IOException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The first screen, for people without a server on this device. */
@Composable
fun WelcomeScreen() {
    val app = LocalApp.current
    val window = LocalWindow.current
    val scope = rememberCoroutineScope()
    BoxWithConstraints(Modifier.fillMaxSize().systemBarsPadding().testTag("welcome")) {
        Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).heightIn(min = maxHeight), Alignment.Center) {
            Column(Modifier.widthIn(max = 460.dp).padding(28.dp), Arrangement.spacedBy(28.dp), Alignment.CenterHorizontally) {
                Image(painterResource(R.drawable.logo), null, Modifier.size(92.dp))
                Column(verticalArrangement = Arrangement.spacedBy(10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("OpenRev", Modifier.semantics { heading() }, palette.primary, style = Type.largeTitle)
                    Text("See how today is going, and where that sale came from.", color = palette.secondary, style = Type.title3.copy(fontWeight = null), textAlign = TextAlign.Center)
                }
                // Connected, but its last website was deleted, or this person was taken out of it.
                app.accounts.firstOrNull { it.kind != Account.Kind.DEMO }?.let { account ->
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("${account.title} is connected, but has no websites that you can see.", color = palette.primary, style = Type.subheadline, textAlign = TextAlign.Center)
                        TextAction("Settings", { window.sheet = Sheet.Settings })
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    CapsuleButton("Connect your OpenRev", { window.sheet = Sheet.Connect }, Modifier.fillMaxWidth().testTag("connect"))
                    CapsuleButton("Look around in the demo", { scope.launch { app.addDemo()?.let(window::open) } }, Modifier.fillMaxWidth().testTag("demo"), ButtonLook.TINTED)
                }
                Text("The app sends your data only to your OpenRev. When you watch a recording, the recorded page's pictures, styles and fonts load from that website and the services it uses.", color = palette.secondary, style = Type.footnote, textAlign = TextAlign.Center)
            }
        }
    }
}

/** Connects by code, or by address and token. */
@Composable
fun ConnectSheet(onClose: () -> Unit) {
    val app = LocalApp.current
    val window = LocalWindow.current
    val links = LocalUriHandler.current
    // Ends with the sheet: "Cancel" must not leave something connected.
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    var address by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var server by remember { mutableStateOf<ServerInfo?>(null) }
    var problem by remember { mutableStateOf<ConnectionProblem?>(null) }
    var isWorking by remember { mutableStateOf(false) }
    var isScanning by remember { mutableStateOf(false) }
    val found = server

    fun work(task: suspend () -> Unit) {
        if (isWorking) return
        isWorking = true
        scope.launch {
            try {
                task()
            } catch (new: ConnectionProblem) {
                problem = new
            } catch (_: IOException) {
                problem = ConnectionProblem.Unreachable(server?.address?.displayName ?: address)
            } finally {
                isWorking = false
            }
        }
    }

    fun find() {
        // The dashboard's "Copy link" can be pasted here too.
        val link = PairingLink.of(address)
        if (link != null) window.sheet = Sheet.Pair(link) else work {
            server = Connector().find(address)
            problem = null
        }
    }

    fun connect(server: ServerInfo) {
        val key = Connector.token(token)
        if (key == null) problem = ConnectionProblem.NotAToken else work {
            app.connect(server.address, key, isPaired = false)?.let(window::open)
            onClose()
        }
    }

    AppSheet(onClose, mayClose = !isWorking) { close ->
        val keyboard = WindowInsets.ime.getBottom(LocalDensity.current)
        SheetBar("Connect your OpenRev", { BarButton("Cancel", close) })
        Form {
            FormSection(footer = "In your OpenRev on a computer, open /\u2060account#phone-app and scan the code there. If there is none, update OpenRev or type its address here.") {
                FormAction("Scan a code", { isScanning = true }, Modifier.testTag("scan"), R.drawable.ic_scan)
            }
            FormSection("Or type its address") {
                FormRow {
                    PlainField(
                        address,
                        {
                            address = it
                            server = null
                            problem = null
                        },
                        "stats.example.com", Modifier.testTag("address"), "Address", KeyboardType.Uri, ImeAction.Next, submit = ::find,
                    )
                }
                if (found != null) {
                    Line(start = 16.dp)
                    FormRow {
                        Row(Modifier.testTag("found"), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                            Symbol(R.drawable.ic_checked, tint = palette.money)
                            Text("OpenRev ${found.version} at ${found.address.displayName}", color = palette.money, style = Type.subheadline)
                        }
                    }
                }
            }
            if (found != null) {
                val place = remember { BringIntoViewRequester() }
                FormSection("Token", "An account token shows all your websites. A website's own key (or_…) works too.") {
                    FormRow(Modifier.bringIntoViewRequester(place)) {
                        PlainField(
                            token,
                            {
                                token = it
                                problem = null
                            },
                            "ort_…", Modifier.focusRequester(focus).testTag("token"), "Token", KeyboardType.Password, ImeAction.Go, isSecret = true,
                        ) { connect(found) }
                    }
                    Line(start = 16.dp)
                    FormAction("Make a token in the dashboard", { links.openUri(found.address.appending("account")) })
                }
                LaunchedEffect(found) { focus.requestFocus() }
                // Some keyboards close and open again for a password, and would then cover it.
                if (problem == null) KeepInView(place, found, keyboard)
            }
            problem?.let {
                // Below the keyboard nobody would know that something is wrong.
                val place = remember { BringIntoViewRequester() }
                Box(Modifier.bringIntoViewRequester(place)) { FormSection { ProblemRow(it) } }
                KeepInView(place, it, keyboard)
            }
            FormSection {
                val isReady = !isWorking && (if (found == null) address.isNotEmpty() else token.isNotEmpty())
                FormRow(Modifier.testTag("continue"), { if (found == null) find() else connect(found) }, isReady || isWorking) {
                    Box(Modifier.fillMaxWidth(), Alignment.Center) {
                        if (isWorking) Spinner(size = 22.dp) else Text(if (found == null) "Continue" else "Connect", color = palette.brand, style = Type.headline)
                    }
                }
            }
        }
    }
    if (isScanning) ScannerSheet({ isScanning = false }) { window.sheet = Sheet.Pair(it) }
}

/** Scrolls to a place in a form, now and whenever the keyboard gets another height. */
@Composable
private fun KeepInView(place: BringIntoViewRequester, what: Any, keyboard: Int) = LaunchedEffect(what, keyboard) {
    delay(100)
    place.bringIntoView()
}

@Composable
private fun ProblemRow(problem: ConnectionProblem) {
    FormRow {
        Row(Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag("connection-problem"), Arrangement.spacedBy(12.dp)) {
            Symbol(R.drawable.ic_warning, size = 22.dp, tint = palette.red)
            Text(problem.text, color = palette.red, style = Type.subheadline)
        }
    }
}

/** Asks before connecting to what a code or link says. */
@Composable
fun PairSheet(link: PairingLink, onClose: () -> Unit) {
    val app = LocalApp.current
    val window = LocalWindow.current
    val scope = rememberCoroutineScope()
    val resources = LocalResources.current
    var problem by remember(link) { mutableStateOf<ConnectionProblem?>(null) }
    var isWorking by remember(link) { mutableStateOf(false) }
    val host = remember(link) {
        try {
            ServerAddress.candidates(link.address).first().displayName
        } catch (_: ConnectionProblem) {
            link.address
        }
    }

    fun pair() {
        isWorking = true
        scope.launch {
            try {
                val connector = Connector()
                val server = connector.find(link.address)
                val token = connector.pair(server.address, link.code, deviceName(resources))
                app.connect(server.address, token, isPaired = true)?.let(window::open)
                onClose()
            } catch (found: ConnectionProblem) {
                problem = found
            } catch (_: IOException) {
                problem = ConnectionProblem.PairingFailed("")
            } finally {
                isWorking = false
            }
        }
    }

    AppSheet(onClose, isTall = false) { close ->
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).widthIn(max = 460.dp).padding(28.dp).navigationBarsPadding().testTag("pairing"), Arrangement.spacedBy(20.dp),
            Alignment.CenterHorizontally,
        ) {
            // What went wrong needs the room on a small phone.
            if (problem == null) Image(painterResource(R.drawable.logo), null, Modifier.size(68.dp))
            Text("Connect to $host?", Modifier.semantics { heading() }, palette.primary, style = Type.title2, textAlign = TextAlign.Center)
            Text("Only go on if this is your OpenRev.", color = palette.secondary, style = Type.body, textAlign = TextAlign.Center)
            problem?.let {
                Text(it.text, Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag("connection-problem"), palette.red, style = Type.subheadline, textAlign = TextAlign.Center)
            }
            Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(10.dp), Alignment.CenterHorizontally) {
                when (problem) {
                    // The code is still good.
                    null, ConnectionProblem.Offline, is ConnectionProblem.Unreachable -> CapsuleButton("Connect", ::pair, Modifier.fillMaxWidth().testTag("pair"), isWorking = isWorking)
                    ConnectionProblem.PairingUnknown -> CapsuleButton("Use an address and a token", { window.sheet = Sheet.Connect }, Modifier.fillMaxWidth())
                    is ConnectionProblem.PairingFailed, ConnectionProblem.TokenRefused ->
                        CapsuleButton("Scan a new code", { window.sheet = Sheet.Scan }, Modifier.fillMaxWidth().testTag("scan-again"))
                    else -> {}
                }
                BarButton("Cancel", close)
            }
        }
    }
}

/** What the dashboard lists this device as. Its model is nobody's business. */
private fun deviceName(resources: Resources) = if (resources.configuration.smallestScreenWidthDp >= 600) "Android tablet" else "Android phone"
