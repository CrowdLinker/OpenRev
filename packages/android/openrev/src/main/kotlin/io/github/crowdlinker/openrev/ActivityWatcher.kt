package io.github.crowdlinker.openrev

import android.app.Activity
import android.app.Application
import android.os.Bundle

/** Tells the client when the app is in front, and reads the links that open it. Called on the main thread. */
internal class ActivityWatcher(private val client: Client, private val screens: ScreenGuard) : Application.ActivityLifecycleCallbacks {
    private val visible = mutableSetOf<Int>()

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = OpenRev.safely {
        // With a saved state, Android is recreating the activity: its link was read the first time.
        if (savedInstanceState == null) activity.intent?.let { OpenRev.read(it, client) }
    }

    override fun onActivityStarted(activity: Activity) = OpenRev.safely {
        visible.add(System.identityHashCode(activity))
        client.foreground()
    }

    override fun onActivityStopped(activity: Activity) = OpenRev.safely {
        visible.remove(System.identityHashCode(activity))
        // A rotation stops the activity and starts another: the app doesn't leave the screen.
        if (activity.isChangingConfigurations) screens.recreating() else if (visible.isEmpty()) client.background()
    }

    override fun onActivityResumed(activity: Activity) = Unit

    override fun onActivityPaused(activity: Activity) = Unit

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

    override fun onActivityDestroyed(activity: Activity) = Unit
}
