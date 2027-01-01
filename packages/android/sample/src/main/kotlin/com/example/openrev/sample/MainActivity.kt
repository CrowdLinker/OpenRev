package com.example.openrev.sample

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import io.github.crowdlinker.openrev.OpenRev
import io.github.crowdlinker.openrev.trackScreens
import java.io.IOException
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

private val BOOKS = listOf("Moby-Dick", "Middlemarch", "Dracula")

class MainActivity : ComponentActivity() {
    private val app get() = application as SampleApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        readTestSettings()
        val demoUser = intent.getStringExtra("demoUser")
        // Only the first time: a turned phone would open a second one.
        if (savedInstanceState == null) intent.getStringExtra("form")?.let { OpenRev.showForm(this, it) }
        setContent { MaterialTheme { Surface(Modifier.fillMaxSize()) { Library(demoUser) } } }
    }

    // A link while the app is open. The SDK reads the one that starts an activity by itself.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        OpenRev.handleIntent(intent)
    }

    /** run-demo.sh passes the server's address in the intent. Not something your app needs. */
    private fun readTestSettings() {
        val host = intent.getStringExtra("host") ?: return
        app.settings.edit().putString("host", host).putString("websiteId", intent.getStringExtra("websiteId")).apply()
        app.startOpenRev()
        OpenRev.handleIntent(intent)
    }

    @Composable
    private fun Library(demoUser: String?) {
        var connected by rememberSaveable { mutableStateOf(app.settings.contains("host")) }
        if (!connected) return Connect { connected = true }
        val nav = rememberNavController()
        // Every screen, by its route.
        LaunchedEffect(nav) { nav.trackScreens() }
        val start = if (app.settings.contains("user")) "Library" else "Welcome"
        NavHost(nav, startDestination = start) {
            composable("Welcome") { Welcome(nav) }
            composable("Library") { Shelf(nav) }
            composable("Library/Book/{title}") { Book(nav, it.arguments?.getString("title").orEmpty()) }
            composable("Paywall") { Paywall() }
        }
        if (demoUser != null) LaunchedEffect(demoUser) { demo(nav, demoUser) }
    }

    @Composable
    private fun Connect(done: () -> Unit) = Page("Connect to OpenRev") {
        var host by rememberSaveable { mutableStateOf("http://10.0.2.2:3000") }
        var websiteId by rememberSaveable { mutableStateOf("") }
        OutlinedTextField(host, { host = it }, Modifier.fillMaxWidth(), label = { Text("Address") })
        OutlinedTextField(websiteId, { websiteId = it }, Modifier.fillMaxWidth(), label = { Text("Website id") })
        Text("Add the app id com.example.openrev.sample in Settings → Tracking code first.")
        Button(enabled = Regex("https?://.+").matches(host.trim()) && websiteId.isNotBlank(), onClick = {
            app.settings.edit().putString("host", host.trim()).putString("websiteId", websiteId.trim()).apply()
            app.startOpenRev()
            done()
        }) { Text("Connect") }
    }

    @Composable
    private fun Welcome(nav: NavHostController) = Page("Little Library") {
        Text("Three books, and nothing else.")
        Button(onClick = { signUp(nav, "usr-" + System.currentTimeMillis().toString(36)) }) { Text("Create an account") }
    }

    private fun signUp(nav: NavHostController, user: String) {
        app.settings.edit().putString("user", user).apply()
        OpenRev.identify(userId = user, email = "$user@example.com", properties = mapOf("plan" to "free"))
        OpenRev.track("signed_up")
        nav.navigate("Library") { popUpTo("Welcome") { inclusive = true } }
    }

    @Composable
    private fun Shelf(nav: NavHostController) = Page("Library") {
        for (title in BOOKS) OutlinedButton(onClick = { open(nav, title) }, Modifier.fillMaxWidth()) { Text(title) }
        Spacer(Modifier.height(16.dp))
        OutlinedButton(onClick = { OpenRev.optOut(true) }) { Text("Don't track me") }
    }

    private fun open(nav: NavHostController, title: String) {
        nav.navigate("Library/Book/$title")
        OpenRev.track("book_opened", mapOf("title" to title))
    }

    @Composable
    private fun Book(nav: NavHostController, title: String) = Page(title) {
        Text("The first chapter is free.")
        Button(onClick = { nav.navigate("Paywall") }) { Text("Read the rest") }
    }

    @Composable
    private fun Paywall() = Page("Pro") {
        var bought by rememberSaveable { mutableStateOf(false) }
        Text(if (bought) "Thank you. Enjoy the books." else "Every book, for $29.")
        // A real app buys with Play Billing, and its backend sends the payment to OpenRev: see the guide.
        Button(enabled = !bought, onClick = { bought = true; OpenRev.track("subscribed", mapOf("plan" to "pro")) }) { Text("Subscribe") }
    }

    /** Uses the app the way run-demo.sh expects, so the same events are made on every platform. */
    private suspend fun demo(nav: NavHostController, user: String) {
        if (app.settings.contains("user")) return
        delay(3000)
        signUp(nav, user)
        delay(2000)
        open(nav, BOOKS[0])
        delay(2000)
        nav.navigate("Paywall")
        delay(2000)
        OpenRev.track("subscribed", mapOf("plan" to "pro"))
        // Not a fixed pause: run-demo.sh cuts the network when it has seen "subscribed", however slow the machine is.
        while (testServer("demo")?.contains("\"down\"") != true) delay(1000)
        OpenRev.track("read_offline")
        while (testServer("demo?done=$user") == null) delay(1000)
    }

    /** Asks scripts/sdk-e2e.mjs, which answers this also while it cuts the connections to OpenRev. */
    private suspend fun testServer(path: String): String? = withContext(Dispatchers.IO) {
        try {
            URL("${app.settings.getString("host", null)}/e2e/$path").readText()
        } catch (_: IOException) {
            null
        }
    }
}

@Composable
private fun Page(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().padding(24.dp, 64.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(title, style = MaterialTheme.typography.headlineLarge)
        content()
    }
}
