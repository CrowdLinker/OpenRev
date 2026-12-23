package io.github.crowdlinker.openrev

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.net.TrafficStats
import android.os.Build
import android.os.Process
import android.os.UserManager
import java.util.Locale

/** What the SDK tells OpenRev about the device: the system, its version, the kind of device and the language. */
internal object Device {
    fun info(app: Application, websiteId: String, appId: String, version: String?): AppInfo = AppInfo(
        websiteId = websiteId,
        appId = appId,
        version = version ?: app.packageManager.getPackageInfo(app.packageName, 0).versionName,
        os = "android",
        osVersion = Build.VERSION.RELEASE,
        device = if (app.resources.configuration.smallestScreenWidthDp >= 600) "tablet" else "phone",
        language = Locale.getDefault().toLanguageTag(),
    )

    fun installTimes(app: Application): InstallTimes =
        app.packageManager.getPackageInfo(app.packageName, 0).let { InstallTimes(it.firstInstallTime, it.lastUpdateTime) }

    /** Cookieless mode tells visitors apart by IP address and user agent, so the user agent names the device too. */
    fun userAgent(info: AppInfo): String {
        val agent = "openrev-android/${OpenRev.VERSION} (Android ${info.osVersion}; ${Build.MANUFACTURER} ${Build.MODEL}; ${info.language})"
        // Headers are ASCII; some models aren't.
        return agent.map { if (it in ' '..'~') it else '?' }.joinToString("")
    }

    /** Libraries and services can run in processes of their own, and each of them creates the Application. */
    fun isMainProcess(app: Application): Boolean {
        val name = if (Build.VERSION.SDK_INT >= 28) {
            Application.getProcessName()
        } else {
            val manager = app.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            manager.runningAppProcesses?.find { it.pid == Process.myPid() }?.processName
        }
        // The main process can be renamed in the manifest.
        return name == null || name == app.applicationInfo.processName
    }

    /** Before the first unlock after a restart, an app's files can't be read. */
    fun isUnlocked(app: Application): Boolean =
        Build.VERSION.SDK_INT < 24 || app.getSystemService(UserManager::class.java)?.isUserUnlocked != false

    /** Strict mode reports traffic without a tag. */
    fun tagTraffic() = TrafficStats.setThreadStatsTag(0x4F52)
}
