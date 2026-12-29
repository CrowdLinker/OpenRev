package com.crowdlinker.openrev.device

import android.appwidget.AppWidgetHost
import android.appwidget.AppWidgetHostView
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import java.util.regex.Pattern
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Signing in by the dashboard's code, the camera, and the widget. */
@RunWith(AndroidJUnit4::class)
class ConnectingTest : DeviceTest() {
    /** The code is a link, which the phone's own camera opens in the app too. */
    @Test fun connectsByCode() {
        val code = checkNotNull(Regex("\"code\"\\s*:\\s*\"(\\w+)\"").find(dashboard("/api/account/pairing"))).groupValues[1]
        open("openrev://connect?url=${android.net.Uri.encode("http://$server")}&code=$code")
        wait("pair")
        shot("pair")
        tap("pair")
        wait("headline")
        // It works once.
        open("openrev://connect?url=${android.net.Uri.encode("http://$server")}&code=$code")
        tap("pair")
        wait("connection-problem")
        shot("pair-expired")
        assertFalse(has(tag("pair")))
    }

    @Test fun explainsAWrongToken() {
        signIn("ort_" + "0".repeat(48))
        wait("connection-problem")
        shot("wrong-token")
    }

    @Test fun formerMemberHasNoWebsites() {
        signIn(given("formerToken"))
        waitForText("no websites")
        shot("no-websites")
    }

    @Test fun asksForTheCamera() {
        val answer = { name: String -> By.res(Pattern.compile("com\\.(google\\.)?android\\.(permissioncontroller|packageinstaller):id/$name")) }
        open()
        tap("connect")
        wait("scan")
        shot("connect")
        tap("scan")
        val refuse = answer("permission_deny_button")
        // Android ignores a touch while its question is still coming in.
        for (attempt in 1..5) {
            wait(refuse).click()
            if (device.wait(Until.gone(refuse), 3_000)) break
        }
        waitForText("No access to the camera")
        shot("scanner-refused")
        shell("pm grant $APP android.permission.CAMERA")
        device.pressBack()
        tap("scan")
        waitForText("Point the camera")
        Thread.sleep(3_000)
        shot("scanner")
    }

    @Test fun widget() {
        start()

        shell("appwidget grantbind --package ${context.packageName} --user 0")
        val manager = AppWidgetManager.getInstance(context)
        val host = AppWidgetHost(context, 1)
        val home = instrumentation.startActivitySync(Intent(context, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)) as HomeActivity
        val density = home.resources.displayMetrics.density
        val ids = mutableListOf<Int>()
        try {
            instrumentation.runOnMainSync { host.startListening() }
            for ((name, width, height) in listOf(Triple("small", 160, 160), Triple("medium", 330, 160), Triple("large", 330, 330))) {
                val id = host.allocateAppWidgetId().also(ids::add)
                val size = Bundle().apply {
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, width)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, width)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, height)
                    putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, height)
                }
                assertTrue("Android lets this app show widgets", manager.bindAppWidgetIdIfAllowed(id, ComponentName(APP, "$APP.widget.TodayWidgetReceiver"), size))
                instrumentation.runOnMainSync {
                    val view: AppWidgetHostView = host.createView(home, id, manager.getAppWidgetInfo(id))
                    view.setPadding(0, 0, 0, 0)
                    home.place.removeAllViews()
                    home.place.addView(view, FrameLayout.LayoutParams((width * density).toInt(), (height * density).toInt(), Gravity.CENTER))
                }
                waitForText("Revenue today", 60)
                waitForText("$")
                Thread.sleep(1_000)
                shot("widget-$name")
            }
            wait(By.text("Revenue today")).click()
            wait("headline")
        } finally {
            ids.forEach(host::deleteAppWidgetId)
            instrumentation.runOnMainSync { host.stopListening() }
        }
    }
}
