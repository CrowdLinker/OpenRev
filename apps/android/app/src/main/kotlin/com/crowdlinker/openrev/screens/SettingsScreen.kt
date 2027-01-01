package com.crowdlinker.openrev.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.BuildConfig
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.AppSheet
import com.crowdlinker.openrev.views.BarButton
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.FormAction
import com.crowdlinker.openrev.views.FormSection
import com.crowdlinker.openrev.views.FormValue
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.LocalApp
import com.crowdlinker.openrev.views.LocalFormats
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.SheetBar
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.palette
import kotlinx.coroutines.launch

@Composable
fun SettingsSheet(onClose: () -> Unit) {
    val app = LocalApp.current
    val window = LocalWindow.current
    val links = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    var leaving by remember { mutableStateOf<Account?>(null) }
    var showsLicenses by remember { mutableStateOf(false) }
    AppSheet(onClose) { close ->
        SheetBar("Settings", trailing = { BarButton("Done", close, isMain = true) })
        Form(Modifier.testTag("settings")) {
            for (account in app.accounts) AccountSection(account) { leaving = account }
            FormSection { FormAction("Connect another OpenRev", { window.sheet = Sheet.Connect }, icon = R.drawable.ic_plus) }
            if (app.accounts.none { it.kind == Account.Kind.DEMO }) {
                FormSection {
                    FormAction("Look around in the demo", {
                        scope.launch {
                            app.addDemo()?.let(window::open)
                            close()
                        }
                    }, icon = R.drawable.ic_sparkles)
                }
            }
            FormSection("About", "The app sends your data only to your OpenRev. When you watch a recording, the recorded page's pictures, styles and fonts load from that website and the services it uses. Keys are encrypted with this device's Keystore.") {
                FormValue("Version", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
                Line(start = 16.dp)
                FormAction("Privacy policy", { links.openUri("https://openrev.si/privacy/app") })
                Line(start = 16.dp)
                FormAction("Write to us", { runCatching { links.openUri("mailto:hello@crowdlinker.com?subject=OpenRev%20app") } })
                Line(start = 16.dp)
                FormAction("Licenses", { showsLicenses = true })
            }
        }
    }
    if (showsLicenses) LicensesSheet { showsLicenses = false }
    leaving?.let { account ->
        val isDemo = account.kind == Account.Kind.DEMO
        AlertDialog(
            { leaving = null },
            {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    BarButton("Cancel", { leaving = null })
                    BarButton(if (isDemo) "Leave the demo" else "Disconnect", {
                        leaving = null
                        scope.launch {
                            app.remove(account)
                            if (app.accounts.isEmpty()) onClose()
                        }
                    }, Modifier.testTag("leave"), isMain = true, color = palette.red)
                }
            },
            Modifier.semantics { testTagsAsResourceId = true },
            title = { Text("Disconnect ${account.title}?", style = Type.title3) },
            text = {
                Text(
                    if (isDemo) "You can come back to it any time." else "Its key and saved figures are deleted from this device. Your OpenRev keeps everything.", color = palette.secondary,
                    style = Type.subheadline,
                )
            },
        )
    }
}

@Composable
private fun AccountSection(account: Account, leave: () -> Unit) {
    val links = LocalUriHandler.current
    val isDemo = account.kind == Account.Kind.DEMO
    FormSection(account.title) {
        FormValue("Websites", LocalFormats.current.count(account.websites.size))
        Line(start = 16.dp)
        if (!isDemo) {
            FormValue("Signed in with", if (account.isPaired) "Code from the dashboard" else if (account.kind == Account.Kind.WEBSITE) "Website key" else "Account token")
            Line(start = 16.dp)
            FormAction("Open the dashboard", { links.openUri(account.address.url) })
            Line(start = 16.dp)
        }
        FormAction(if (isDemo) "Leave the demo" else "Disconnect", leave, Modifier.testTag("disconnect"), color = palette.red)
    }
}

/** What others made, and under which terms: the libraries, the font and the icons ask for it. */
@Composable
private fun LicensesSheet(onClose: () -> Unit) {
    val links = LocalUriHandler.current
    val parts = listOf(
        Triple("Jetpack Compose, Glance, WorkManager and CameraX", "Apache License 2.0", "https://source.android.com/license"),
        Triple("Kotlin, coroutines and serialization", "Apache License 2.0", "https://github.com/JetBrains/kotlin/tree/master/license"),
        Triple("rrweb, in the player for recordings", "MIT License, Copyright (c) 2018 Contributors", "https://github.com/rrweb-io/rrweb/blob/master/LICENSE"),
        Triple("ZXing", "Apache License 2.0", "https://github.com/zxing/zxing/blob/master/LICENSE"),
        Triple("Material Symbols", "Apache License 2.0", "https://github.com/google/material-design-icons/blob/master/LICENSE"),
        Triple("Inter", "SIL Open Font License 1.1", "https://github.com/rsms/inter/blob/master/LICENSE.txt"),
        Triple("Natural Earth", "Public domain", "https://www.naturalearthdata.com/about/terms-of-use/"),
    )
    AppSheet(onClose) { close ->
        SheetBar("Licenses", trailing = { BarButton("Done", close, isMain = true) })
        Form {
            for ((name, license, url) in parts) FormSection(name) { FormAction(license, { links.openUri(url) }) }
        }
    }
}
