package com.example.openrev.sample

import android.app.Application
import android.content.Context
import io.github.crowdlinker.openrev.OpenRev

class SampleApp : Application() {
    override fun onCreate() {
        super.onCreate()
        startOpenRev()
    }

    /** In your app, write the address and the website id here. The sample asks for them on its first screen. */
    fun startOpenRev() {
        val host = settings.getString("host", null) ?: return
        val websiteId = settings.getString("websiteId", null) ?: return
        OpenRev.start(this, host, websiteId, debug = true)
    }

    val settings get() = getSharedPreferences("sample", Context.MODE_PRIVATE)!!
}
