package io.github.crowdlinker.openrev

import android.app.Activity

/** Record their screen the way the guide says, so a rotation runs it again. */
class FirstActivity : Activity() {
    override fun onResume() {
        super.onResume()
        OpenRev.screen("First")
    }
}

class SecondActivity : Activity() {
    override fun onResume() {
        super.onResume()
        OpenRev.screen("Second")
    }
}
