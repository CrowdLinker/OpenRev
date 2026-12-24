package io.github.crowdlinker.openrev

import android.app.Application
import com.android.installreferrer.api.InstallReferrerClient
import com.android.installreferrer.api.InstallReferrerClient.InstallReferrerResponse
import com.android.installreferrer.api.InstallReferrerStateListener
import com.android.installreferrer.api.ReferrerDetails
import kotlin.concurrent.thread

/** Asks Google Play which link led to the install. Without Google Play, there is none. */
internal class PlayInstallReferrer(private val app: Application) : ReferrerSource {
    override fun read(done: (referrer: Referrer?, askAgain: Boolean) -> Unit) {
        try {
            // An update that adds the SDK to an app people already have: the referrer is from back then.
            // Not judged by the install's age: people also open an app for the first time days after they got it.
            val times = Device.installTimes(app)
            if (times.updatedAt - times.installedAt > UPDATE_GAP) return done(null, false)

            val play = InstallReferrerClient.newBuilder(app).build()
            play.startConnection(object : InstallReferrerStateListener {
                override fun onInstallReferrerSetupFinished(code: Int) {
                    // Called on the main thread; reading the referrer asks another process.
                    thread(name = "OpenRev referrer", isDaemon = true) {
                        var askAgain = code == InstallReferrerResponse.SERVICE_UNAVAILABLE || code == InstallReferrerResponse.SERVICE_DISCONNECTED
                        val referrer = try {
                            if (code == InstallReferrerResponse.OK) referrerOf(play.installReferrer) else null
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

    /** The time by Google's clock: the device's can be wrong. Zero without a click. */
    private fun referrerOf(details: ReferrerDetails): Referrer? {
        val clicked = details.referrerClickTimestampServerSeconds.takeIf { it > 0 } ?: details.referrerClickTimestampSeconds
        return details.installReferrer?.let { Referrer(it, if (clicked > 0) clicked * 1000 else null) }
    }

    private companion object {
        /** The server's too: an update this soon is part of the install. */
        const val UPDATE_GAP = 10 * 60_000L
    }
}
