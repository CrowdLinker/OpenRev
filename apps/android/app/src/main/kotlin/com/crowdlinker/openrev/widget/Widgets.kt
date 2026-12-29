package com.crowdlinker.openrev.widget

import android.content.Context
import androidx.annotation.DrawableRes
import androidx.core.content.edit
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.state.getAppWidgetState
import androidx.glance.appwidget.updateAll
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.NetworkTransport
import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.model.Site
import com.crowdlinker.openrev.model.accountStore
import com.crowdlinker.openrev.model.sites
import com.crowdlinker.openrev.model.usual
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext

enum class GlanceFigure(val title: String) { REVENUE("Revenue"), VISITORS("Visitors") }

/** What someone chose for one widget. Without a website, it's the one they looked at last in the app. */
data class WidgetSettings(val site: String? = null, val figure: GlanceFigure = GlanceFigure.REVENUE) {
    companion object {
        val SITE = stringPreferencesKey("site")
        val FIGURE = stringPreferencesKey("figure")

        fun of(preferences: Preferences) = WidgetSettings(preferences[SITE], GlanceFigure.entries.firstOrNull { it.name == preferences[FIGURE] } ?: GlanceFigure.REVENUE)
    }
}

/** What a widget has to show. */
sealed interface GlanceContent {
    val link: String?

    data class Figures(val glance: Glance, val name: String, val currency: String, override val link: String?) : GlanceContent
    data class Message(val text: String, @param:DrawableRes val icon: Int, override val link: String? = null) : GlanceContent
}

/** Why a website's figures couldn't be read the last time. */
private enum class Trouble { SIGNED_OUT, NOT_ALLOWED, NO_ANSWER }

object Widgets {
    /** Counts what widgets have to draw again. */
    val changes = MutableStateFlow(0)

    private const val PERIODIC = "widgets"
    private const val ONCE = "widgets now"
    private const val MIDNIGHT = "widgets at midnight"
    private fun Context.troubles() = getSharedPreferences("widgets", Context.MODE_PRIVATE)

    /** Android's shortest step is 15 minutes, and it often waits longer to save the battery. */
    fun start(context: Context) {
        WorkManager.getInstance(context)
            .enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, PeriodicWorkRequestBuilder<GlanceWorker>(Duration.ofMinutes(20)).build())
    }

    fun stop(context: Context) {
        val work = WorkManager.getInstance(context)
        for (name in listOf(PERIODIC, ONCE, MIDNIGHT)) work.cancelUniqueWork(name)
    }

    /** Draws all widgets with what's saved, and then with what the servers say. */
    suspend fun refresh(context: Context) {
        if (GlanceAppWidgetManager(context).getGlanceIds(TodayWidget::class.java).isEmpty()) return
        draw(context)
        loadNow(context)
    }

    fun loadNow(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(ONCE, ExistingWorkPolicy.REPLACE, OneTimeWorkRequestBuilder<GlanceWorker>().build())
    }

    private suspend fun draw(context: Context) {
        changes.update { it + 1 }
        TodayWidget().updateAll(context)
    }

    private fun site(settings: WidgetSettings, store: AccountStore, sites: List<Site>): Site? =
        // Never another one instead: it could belong to someone else.
        if (settings.site == null) store.usual(sites) else sites.firstOrNull { it.id == settings.site }

    /** Reads the figures of every website on the home screen. */
    suspend fun load(context: Context) {
        val store = context.accountStore(transport = NetworkTransport(timeoutSeconds = 15))
        val sites = withContext(Dispatchers.IO) { store.sites() }
        val chosen = GlanceAppWidgetManager(context).getGlanceIds(TodayWidget::class.java)
            .mapNotNullTo(HashSet()) { id -> site(WidgetSettings.of(TodayWidget().getAppWidgetState(context, id)), store, sites) }
        coroutineScope { chosen.map { site -> async { load(site, store, context) } }.awaitAll() }
        draw(context)
        // Once a website's day is over, its figures aren't today's any more.
        val now = Instant.now()
        val midnight = chosen.minOfOrNull { now.day(it.zone).plusDays(1).atStartOfDay(it.zone).toInstant() } ?: return
        val request = OneTimeWorkRequestBuilder<GlanceWorker>().setInitialDelay(Duration.between(now, midnight).plusSeconds(1)).build()
        WorkManager.getInstance(context).enqueueUniqueWork(MIDNIGHT, ExistingWorkPolicy.REPLACE, request)
    }

    private suspend fun load(site: Site, store: AccountStore, context: Context) {
        val trouble = try {
            store.save(Glance.load(site.client, site.websiteId), site.website, site.account)
            null
        } catch (problem: LoadProblem) {
            when (problem) {
                LoadProblem.SignedOut -> {
                    store.forgetAnswers(site.account)
                    Trouble.SIGNED_OUT
                }
                is LoadProblem.NotAllowed, is LoadProblem.NotFound -> {
                    store.forgetGlance(site.website, site.account)
                    Trouble.NOT_ALLOWED
                }
                else -> Trouble.NO_ANSWER
            }
        }
        // For this key: another one has a new chance.
        context.troubles().edit { if (trouble == null) remove(key(site)) else putString(key(site), trouble.name) }
    }

    private fun key(site: Site) = "${site.account.keyId}/${site.website.id}"

    /** What a widget shows now, without waiting for a server. */
    suspend fun content(context: Context, settings: WidgetSettings, now: Instant = Instant.now()): GlanceContent {
        val store = context.accountStore()
        val sites = withContext(Dispatchers.IO) { store.sites() }
        val site = site(settings, store, sites)
            ?: return if (sites.isEmpty()) {
                GlanceContent.Message("Open OpenRev to connect a website.", R.drawable.ic_reports)
            } else {
                GlanceContent.Message("This website is no longer connected. Edit the widget to choose another.", R.drawable.ic_missing)
            }
        val trouble = context.troubles().getString(key(site), null)
        val glance = store.glance(site.website, site.account)
        return when {
            trouble == Trouble.SIGNED_OUT.name -> GlanceContent.Message("Signed out. Open OpenRev to connect again.", R.drawable.ic_key_off, site.link)
            trouble == Trouble.NOT_ALLOWED.name -> GlanceContent.Message("You no longer have access to this website.", R.drawable.ic_lock, site.link)
            glance != null && glance.isToday(now, site.zone) -> GlanceContent.Figures(glance, site.name, glance.currency ?: site.currency, site.link)
            trouble == Trouble.NO_ANSWER.name && site.account.kind != Account.Kind.DEMO -> GlanceContent.Message("The server doesn't answer.", R.drawable.ic_cloud_off, site.link)
            glance != null -> GlanceContent.Message("A new day begins.", R.drawable.ic_today, site.link)
            else -> GlanceContent.Message("Loading…", R.drawable.ic_today, site.link)
        }
    }
}

class GlanceWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        Widgets.load(applicationContext)
        return Result.success()
    }
}
