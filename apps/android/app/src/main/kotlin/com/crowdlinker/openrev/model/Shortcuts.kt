package com.crowdlinker.openrev.model

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import androidx.core.net.toUri
import com.crowdlinker.openrev.MainActivity
import com.crowdlinker.openrev.R

const val FIND_VISITOR = "openrev://visitors"

/** What a long press on the app's icon offers: its websites, and finding a visitor. */
fun Context.showShortcuts(sites: List<Site>) {
    val manager = getSystemService(ShortcutManager::class.java) ?: return
    fun shortcut(rank: Int, id: String, title: String, icon: Int, link: String) = ShortcutInfo.Builder(this, id).setRank(rank).setShortLabel(title).setIcon(Icon.createWithResource(this, icon))
        .setIntent(Intent(Intent.ACTION_VIEW, link.toUri(), this, MainActivity::class.java)).build()
    try {
        manager.dynamicShortcuts = if (sites.isEmpty()) {
            emptyList()
        } else {
            sites.take(3).mapIndexed { rank, it -> shortcut(rank, it.id, it.name.ifBlank { it.website.domain }, R.drawable.shortcut_site, it.link) } +
                shortcut(3, "find", "Find a visitor", R.drawable.shortcut_find, FIND_VISITOR)
        }
        // One someone put on their home screen must not open another website.
        val known = sites.mapTo(HashSet()) { it.id } + "find"
        val gone = manager.pinnedShortcuts.map { it.id }.filter { it !in known }
        if (gone.isNotEmpty()) manager.disableShortcuts(gone, "This website is no longer connected.")
        manager.enableShortcuts(known.toList())
    } catch (_: IllegalStateException) {
        // The device is still locked, or the app changed them too often: the ones there are stay.
    } catch (_: IllegalArgumentException) {
        // A name Android can't show.
    }
}
