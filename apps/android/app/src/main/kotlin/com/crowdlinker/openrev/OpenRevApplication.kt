package com.crowdlinker.openrev

import android.app.Application
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.model.AppModel
import com.crowdlinker.openrev.model.accountStore
import com.crowdlinker.openrev.model.showShortcuts
import com.crowdlinker.openrev.model.watchNetwork
import com.crowdlinker.openrev.views.forgetPlayed
import com.crowdlinker.openrev.widget.Widgets
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class OpenRevApplication : Application() {
    /** What must finish even when the window that started it is gone. */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val store: AccountStore by lazy { accountStore() }
    val model: AppModel by lazy {
        AppModel(store, getSharedPreferences("app", MODE_PRIVATE), scope) {
            showShortcuts(model.sites)
            Widgets.refresh(this)
        }
    }

    override fun onCreate() {
        super.onCreate()
        watchNetwork()
        scope.launch(Dispatchers.IO) { forgetPlayed(this@OpenRevApplication) }
    }
}
