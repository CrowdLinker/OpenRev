package com.crowdlinker.openrev.kit

import com.crowdlinker.openrev.kit.demo.DemoTransport
import java.io.File
import java.io.IOException
import java.time.Duration
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A key to an OpenRev, and the websites it opens. The key itself is in the [SecretStore]. */
data class Account(
    val id: String = UUID.randomUUID().toString(),
    val address: ServerAddress,
    val kind: Kind,
    /** The app got this token by pairing, so nothing else uses it and it goes away with the account. */
    val isPaired: Boolean = false,
    /** Another key is another person, perhaps: what was saved with the one before must not show up. */
    val keyId: String = UUID.randomUUID().toString(),
    val websites: List<Website>,
) {
    enum class Kind(val code: String) {
        /** An account token: every website the person can see. */
        PERSON("person"),

        /** A website's own key. */
        WEBSITE("website"),
        DEMO("demo"),
    }

    internal fun toJson() = buildJsonObject {
        put("id", id)
        put("address", address.url)
        put("kind", kind.code)
        put("isPaired", isPaired)
        put("keyId", keyId)
        put("websites", buildJsonArray { websites.forEach { add(it.toJson()) } })
    }

    companion object {
        const val DEMO_ID = "demo"

        internal fun read(c: JsonObject) = Account(
            c.required("id"), ServerAddress(c.required("address")), Kind.entries.firstOrNull { it.code == c.text("kind") } ?: throw UnreadableAnswer("Another kind"),
            c.flag("isPaired"), c.required("keyId"), c.list("websites", Website::read),
        )
    }
}

/** Where keys are: encrypted on a device, in memory for tests. */
interface SecretStore {
    fun read(id: String): String?

    @Throws(IOException::class)
    fun write(secret: String, id: String)
    fun remove(id: String)
}

/** Keeps keys in memory, for tests. */
class MemorySecrets : SecretStore {
    private val values = java.util.concurrent.ConcurrentHashMap<String, String>()
    override fun read(id: String) = values[id]
    override fun write(secret: String, id: String) { values[id] = secret }
    override fun remove(id: String) { values.remove(id) }
    val isEmpty: Boolean get() = values.isEmpty()
}

/** The accounts on this device, shared by the app and its widgets. */
class AccountStore(private val folder: File, cacheFolder: File, private val secrets: SecretStore, private val transport: Transport = NetworkTransport()) {
    private val file = File(folder, "accounts.json")
    private val goodbyesFile = File(folder, "goodbyes.json")
    private val lastSiteFile = File(folder, "last-site.txt")
    private val cache = ResponseCache(File(cacheFolder, "answers"))

    /** The figures last seen for each website, which widgets show. Not cleared with the answers, whose place Android can take back. */
    private val glances = ResponseCache(File(folder, "glances"))

    fun load(): List<Account> = readList(file).mapNotNull { attempt { Account.read(it) } }

    private fun readList(file: File): List<JsonObject> = try {
        if (file.isFile) (parse(file.readBytes()) as? JsonArray)?.filterIsInstance<JsonObject>().orEmpty() else emptyList()
    } catch (_: IOException) {
        emptyList()
    }

    fun save(accounts: List<Account>) {
        try {
            file.writeWhole(buildJsonArray { accounts.forEach { add(it.toJson()) } }.toString().encodeToByteArray())
        } catch (_: IOException) {
            // A full disk: the accounts stay until the app is closed.
        }
    }

    @Throws(IOException::class)
    fun keep(token: String, account: Account) = secrets.write(token, account.id)

    fun token(account: Account): String? = secrets.read(account.id)

    suspend fun forget(account: Account) {
        withContext(Dispatchers.IO) { secrets.remove(account.id) }
        forgetAnswers(account, forGood = true)
    }

    /** `forGood` when the key isn't used any more, so that an answer still on its way isn't saved either. */
    suspend fun forgetAnswers(account: Account, forGood: Boolean = false) {
        cache.removeAll(account.keyId, forGood)
        glances.removeAll(account.keyId, forGood)
    }

    /** For websites that are gone from the server, or that this person no longer sees: their answers hold names and emails. */
    suspend fun forgetAnswers(websites: List<Website>, account: Account) {
        for (website in websites) {
            cache.removeAll(owner(account, website))
            forgetGlance(website, account)
        }
    }

    private fun owner(account: Account, website: Website?) = if (website == null) account.keyId else "${account.keyId}/${website.id}"

    /** The figures last seen for a website: what a widget shows when the server doesn't answer. */
    suspend fun glance(website: Website, account: Account): Glance? {
        val entry = glances.read(ResponseCache.Key(account.keyId, website.id)) ?: return null
        return (parse(entry.data) as? JsonObject)?.let { attempt { Glance.read(it) } }
    }

    suspend fun forgetGlance(website: Website, account: Account) = glances.remove(ResponseCache.Key(account.keyId, website.id))

    suspend fun save(glance: Glance, website: Website, account: Account) {
        // A widget can finish reading after the app was told to forget the website.
        if (withContext(Dispatchers.IO) { load() }.none { known -> known.keyId == account.keyId && known.websites.any { it.id == website.id } }) return
        glances.write(glance.toJson().toString().encodeToByteArray(), ResponseCache.Key(account.keyId, website.id))
    }

    /** The website that was open last: what a widget or shortcut shows until someone chooses. */
    var lastSite: String?
        get() = try {
            if (lastSiteFile.isFile) lastSiteFile.readText() else null
        } catch (_: IOException) {
            null
        }
        set(value) {
            try {
                if (value == null) lastSiteFile.delete() else lastSiteFile.writeWhole(value.encodeToByteArray())
            } catch (_: IOException) {
                // Only a convenience.
            }
        }

    // Signing out

    /** A paired token this device no longer uses, but which still works on its server. */
    private data class Goodbye(val id: String, val address: ServerAddress, val since: Instant)

    private val goodbyes: List<Goodbye>
        get() = readList(goodbyesFile).mapNotNull { attempt { Goodbye(it.required("id"), ServerAddress(it.required("address")), it.requiredTime("since")) } }

    private fun changeGoodbyes(change: (List<Goodbye>) -> List<Goodbye>) = synchronized(goodbyesLock) {
        val all = change(goodbyes)
        try {
            goodbyesFile.writeWhole(
                buildJsonArray {
                    for (goodbye in all) add(buildJsonObject {
                        put("id", goodbye.id)
                        put("address", goodbye.address.url)
                        put("since", goodbye.since.toEpochMilli())
                    })
                }.toString().encodeToByteArray(),
            )
        } catch (_: IOException) {
            // Tried again with the next one.
        }
    }

    /** Remembers to delete a paired token on its server, which may not be reachable now. */
    fun signOutLater(token: String, address: ServerAddress, now: Instant = Instant.now()) {
        val goodbye = Goodbye("goodbye-" + UUID.randomUUID(), address, now)
        try {
            secrets.write(token, goodbye.id)
        } catch (_: IOException) {
            return
        }
        changeGoodbyes { it + goodbye }
    }

    /**
     * Deletes what [signOutLater] remembered. What can't be reached stays for the next time, for 30 days: a server that's gone for
     * good never answers, and its token must not stay on the device forever.
     */
    suspend fun finishSigningOut(now: Instant = Instant.now()) = withContext(Dispatchers.IO) {
        for (goodbye in goodbyes) {
            val token = secrets.read(goodbye.id)
            if (token != null) {
                try {
                    Client(goodbye.address, token, transport = transport).signOut()
                } catch (problem: LoadProblem) {
                    // A server that no longer knows the token has nothing left to delete.
                    if (problem.isTemporary && Duration.between(goodbye.since, now) <= Duration.ofDays(30)) continue
                }
            }
            secrets.remove(goodbye.id)
            changeGoodbyes { all -> all.filter { it.id != goodbye.id } }
        }
    }

    /** Reads one of the account's websites, or what belongs to the account itself. */
    fun client(account: Account, website: Website? = null): Client {
        val owner = owner(account, website)
        if (account.kind == Account.Kind.DEMO) return Client(DemoTransport.address, DemoTransport.TOKEN, owner, DemoTransport.shared)
        // Without a key the server says it's signed out, which the app knows how to show.
        return Client(account.address, token(account) ?: "", owner, transport, cache, Turns.shared)
    }

    private companion object {
        val goodbyesLock = Any()
    }
}
