package com.crowdlinker.openrev.model

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.kit.ConnectionProblem
import com.crowdlinker.openrev.kit.Connector
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.Glance
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Metrics
import com.crowdlinker.openrev.kit.ServerAddress
import com.crowdlinker.openrev.kit.Website
import com.crowdlinker.openrev.kit.WebsiteTest
import com.crowdlinker.openrev.kit.demo.DemoTransport
import com.crowdlinker.openrev.views.address
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Everything the app shares: the accounts and what it learned about them. Used from the main thread.
 *
 * @param updateWidgets draws the home screen's widgets again.
 */
class AppModel(val store: AccountStore, private val preferences: SharedPreferences, private val scope: CoroutineScope, private val updateWidgets: suspend () -> Unit = {}) {
    var accounts by mutableStateOf(store.load())
        private set
    var sites by mutableStateOf(store.sites(accounts))
        private set

    /** Websites whose revenue this person can't see. Learned from answers, and kept so screens don't jump at the next start. */
    private var withoutRevenue by mutableStateOf(preferences.getStringSet(WITHOUT_REVENUE, null).orEmpty().toSet())

    /** Decided tests whose result someone has looked at here, each with its account's id in front. Today tells of the others. */
    private var openedTests by mutableStateOf(preferences.getStringSet(OPENED_TESTS, null).orEmpty().toSet())

    fun hasOpened(test: WebsiteTest, account: Account): Boolean = "${account.id}/${test.id}" in openedTests

    fun opened(test: WebsiteTest, account: Account) {
        if (test.isNews() && !hasOpened(test, account)) keepOpened(openedTests + "${account.id}/${test.id}")
    }

    private fun keepOpened(tests: Set<String>) {
        openedTests = tests
        preferences.edit { putStringSet(OPENED_TESTS, tests) }
    }

    /** Shows widgets what the app knows, so they have something when the server is slow. */
    suspend fun refreshWidgets() {
        for (site in sites) {
            // The demo has no saved answers.
            val glance = if (site.account.kind == Account.Kind.DEMO) {
                try {
                    Glance.load(site.client, site.websiteId)
                } catch (_: LoadProblem) {
                    null
                }
            } else {
                Glance.saved(site.client, site.websiteId)
            }
            if (glance == null) continue
            val known = store.glance(site.website, site.account)
            if (known == null || known.date < glance.date) store.save(glance, site.website, site.account)
        }
        updateWidgets()
    }

    private suspend fun changed(accounts: List<Account>) {
        this.accounts = accounts
        sites = store.sites(accounts)
        withContext(Dispatchers.IO) { store.save(accounts) }
        scope.launch { refreshWidgets() }
    }

    fun site(id: String?): Site? = sites.firstOrNull { it.id == id }

    fun remember(site: Site) {
        scope.launch(Dispatchers.IO) { store.lastSite = site.id }
    }

    // Accounts

    /** Adds an account, in the place of an older one if there is, and returns its first website. */
    suspend fun add(account: Account, token: String, replacing: Account? = null): Site? {
        val oldToken = replacing?.let(store::token)
        val isSameKey = oldToken == token
        val added = Account(
            id = replacing?.id ?: account.id, address = account.address, kind = account.kind, isPaired = account.isPaired || (isSameKey && replacing.isPaired),
            keyId = if (isSameKey) replacing.keyId else account.keyId, websites = account.websites,
        )
        withContext(Dispatchers.IO) { store.keep(token, added) }
        if (replacing != null && !isSameKey) {
            forgetRevenue(replacing)
            scope.launch {
                if (replacing.isPaired && oldToken != null) withContext(Dispatchers.IO) { store.signOutLater(oldToken, replacing.address) }
                store.forgetAnswers(replacing, forGood = true)
                store.finishSigningOut()
            }
        }
        changed(if (accounts.any { it.id == added.id }) accounts.map { if (it.id == added.id) added else it } else accounts + added)
        return sites.firstOrNull { it.account.id == added.id }
    }

    suspend fun addDemo(): Site? {
        if (accounts.none { it.kind == Account.Kind.DEMO }) {
            changed(accounts + Account(Account.DEMO_ID, DemoTransport.address, Account.Kind.DEMO, websites = DemoTransport.websites))
        }
        return sites.firstOrNull { it.account.kind == Account.Kind.DEMO }
    }

    /** Also goes on when the screen that asked is gone: a key must not stay behind. */
    suspend fun remove(account: Account) = scope.launch { leave(account) }.join()

    private suspend fun leave(account: Account) {
        val token = if (account.isPaired) store.token(account) else null
        changed(accounts.filter { it.id != account.id })
        forgetRevenue(account)
        keepOpened(openedTests.filterTo(HashSet()) { !it.startsWith(account.id + "/") })
        scope.launch {
            // The server may be out of reach now: the token is deleted there as soon as it isn't.
            if (token != null) withContext(Dispatchers.IO) { store.signOutLater(token, account.address) }
            store.forget(account)
            store.finishSigningOut()
        }
    }

    private fun forgetRevenue(account: Account) = keep(withoutRevenue.filterTo(HashSet()) { !it.startsWith(account.id + "/") })

    private fun keep(ids: Set<String>) {
        withoutRevenue = ids
        preferences.edit { putStringSet(WITHOUT_REVENUE, ids) }
    }

    /** The app goes to the background. */
    fun leave() {
        scope.launch { refreshWidgets() }
    }

    /** Someone opened the app again, perhaps after days. */
    suspend fun becameActive() {
        store.finishSigningOut()
        refreshWebsites()
    }

    /** Websites come and go on the server, and change their name, currency or time zone. */
    suspend fun refreshWebsites() {
        for (account in accounts.filter { it.kind != Account.Kind.DEMO }) {
            val answer = try {
                store.client(account).load(Endpoints.websites()).value
            } catch (_: LoadProblem) {
                continue
            }
            val current = accounts.firstOrNull { it.id == account.id && it.keyId == account.keyId } ?: continue
            val missing = current.websites.filter { known -> answer.items.none { it.id == known.id } }
            // One this version of the app can't read is still there.
            val websites = if (answer.isComplete) answer.items else answer.items + missing
            if (current.websites == websites) continue
            changed(accounts.map { if (it.id == current.id) it.copy(websites = websites) else it })
            if (answer.isComplete) store.forgetAnswers(missing, account)
        }
    }

    // Revenue

    fun seesRevenue(site: Site): Boolean = site.id !in withoutRevenue

    fun learned(metrics: Metrics, site: Site) {
        val hidden = metrics.revenue == null
        if (hidden == (site.id in withoutRevenue)) return
        keep(if (hidden) withoutRevenue + site.id else withoutRevenue - site.id)
        // Amounts someone may no longer see must not stay on their device.
        if (hidden) scope.launch {
            store.forgetAnswers(site.account)
            updateWidgets()
        }
    }

    // Connecting

    /** Checks a key and adds what it opens. */
    suspend fun connect(address: ServerAddress, token: String, isPaired: Boolean): Site? {
        val websites = try {
            Connector().websites(address, token).ifEmpty { throw ConnectionProblem.NoWebsites }
        } catch (@Suppress("TooGenericExceptionCaught") error: Exception) {
            // Nothing will use the token a code was just exchanged for.
            if (isPaired) scope.launch {
                withContext(Dispatchers.IO) { store.signOutLater(token, address) }
                store.finishSigningOut()
            }
            throw error
        }
        val account = Account(address = address, kind = if (token.startsWith("ort_")) Account.Kind.PERSON else Account.Kind.WEBSITE, isPaired = isPaired, websites = websites)
        return add(account, token, outdated(account, token))
    }

    /**
     * The account a new key takes the place of: the same websites on the same server, or a key that stopped working. Someone
     * else's working key on that server stays.
     */
    private suspend fun outdated(new: Account, token: String): Account? {
        val ids = new.websites.mapTo(HashSet(), Website::id)
        for (old in accounts.filter { it.address == new.address && it.kind == new.kind }) {
            if (old.websites.mapTo(HashSet(), Website::id) == ids) return old
            val key = store.token(old)
            if (new.kind != Account.Kind.PERSON || key == null) continue
            if (key == token) return old
            try {
                Connector().websites(old.address, key)
            } catch (problem: ConnectionProblem) {
                if (problem == ConnectionProblem.TokenRefused) return old
            }
        }
        return null
    }

    private companion object {
        const val WITHOUT_REVENUE = "withoutRevenue"
        const val OPENED_TESTS = "openedTests"
    }
}
