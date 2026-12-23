package io.github.crowdlinker.openrev

import android.app.Application
import com.android.installreferrer.api.InstallReferrerClient
import com.android.installreferrer.api.InstallReferrerClient.InstallReferrerResponse
import com.android.installreferrer.api.InstallReferrerStateListener
import kotlin.concurrent.thread

/** Asks Google Play which link led to the install. Without Google Play, there is none. */
internal class PlayInstallReferrer(private val app: Application) : ReferrerSource {
    override fun read(done: (referrer: String?, askAgain: Boolean) -> Unit) {
        try {
            // An update that adds the SDK to an app people already have: the referrer is from back then.
            val installedAt = app.packageManager.getPackageInfo(app.packageName, 0).firstInstallTime
            if (System.currentTimeMillis() - installedAt > Client.ADOPT_WINDOW) return done(null, false)

            val play = InstallReferrerClient.newBuilder(app).build()
            play.startConnection(object : InstallReferrerStateListener {
                override fun onInstallReferrerSetupFinished(code: Int) {
                    // Called on the main thread; reading the referrer asks another process.
                    thread(name = "OpenRev referrer", isDaemon = true) {
                        var askAgain = code == InstallReferrerResponse.SERVICE_UNAVAILABLE || code == InstallReferrerResponse.SERVICE_DISCONNECTED
                        val referrer = try {
                            if (code == InstallReferrerResponse.OK) play.installReferrer.installReferrer else null
                        } catch (_: Exception) {
                            askAgain = true
                            null
                        }
                        try {
                            play.endConnection()
                        } catch (_: Exception) {
                            // Google Play went away meanwhile.
                        }
                        done(referrer, askAgain)
                    }
                }

                override fun onInstallReferrerServiceDisconnected() = done(null, true)
            })
        } catch (_: Throwable) {
            // Also a device whose Google Play refuses the connection, and an app that excluded the library.
            done(null, false)
        }
    }
}
