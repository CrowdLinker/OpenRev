package com.crowdlinker.openrev.device

import android.app.Activity
import android.os.Bundle
import android.widget.FrameLayout

/** Stands in for the home screen: a place for widgets. */
class HomeActivity : Activity() {
    lateinit var place: FrameLayout
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        place = FrameLayout(this).apply { setBackgroundColor(0xFF6B7FA3.toInt()) }
        setContentView(place)
    }
}
