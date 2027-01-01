package com.crowdlinker.openrev.model

import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.kit.Client
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Period
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.Website
import com.crowdlinker.openrev.kit.demo.DemoTransport
import com.crowdlinker.openrev.views.address
import java.time.ZoneId

/** A website, and how to read it. */
class Site(val account: Account, val website: Website, val client: Client) {
    val id: String get() = "${account.id}/${website.id}"

    /** A website key only knows its own website, and the server doesn't need to be told. */
    val websiteId: String? get() = if (account.kind == Account.Kind.WEBSITE) null else website.id
    val zone: ZoneId get() = website.timeZone
    val currency: String get() = website.currency
    val name: String get() = website.name

    /** Opens the app at this website. */
    val link: String get() = "openrev://site/$id"

    fun scope(period: Period, filters: List<Filter> = emptyList()) = Scope(websiteId, period, filters)

    override fun equals(other: Any?) = other is Site && other.account == account && other.website == website
    override fun hashCode() = id.hashCode()

    companion object {
        /** What views see before a website is chosen: never on screen. */
        val placeholder = Site(
            Account("none", DemoTransport.address, Account.Kind.DEMO, websites = emptyList()), Website("none", "", "", ZoneId.of("UTC"), "USD"),
            Client(DemoTransport.address, "", transport = DemoTransport.shared),
        )
    }
}

fun AccountStore.sites(of: List<Account> = load()): List<Site> =
    of.flatMap { account -> account.websites.map { Site(account, it, client(account, it)) } }

/** Until someone chooses one: the website they looked at last. */
fun AccountStore.usual(sites: List<Site>): Site? = lastSite.let { last -> sites.firstOrNull { it.id == last } } ?: sites.firstOrNull()

val Account.title: String get() = if (kind == Account.Kind.DEMO) "Demo" else address.displayName

object Phrase {
    /** `1 visitor`, `2 visitors`, `12.4K visitors`. */
    fun visitors(count: Long, formats: Formats, compact: Boolean = true) = if (count == 1L) "1 visitor" else "${formats.count(count, compact)} visitors"
    fun visits(count: Long, formats: Formats) = if (count == 1L) "1 visit" else "${formats.count(count)} visits"
    fun people(count: Long, formats: Formats) = if (count == 1L) "1 person" else "${formats.count(count)} people"
    fun customers(count: Long, formats: Formats) = if (count == 1L) "1 customer" else "${formats.count(count)} customers"
}
