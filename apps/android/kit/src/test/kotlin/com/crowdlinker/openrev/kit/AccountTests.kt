package com.crowdlinker.openrev.kit

import java.io.File
import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountTests {
    private val address = ServerAddress.candidates("https://example.com").first()

    @Test fun survivesARestart() = test {
        inFolder { folder ->
            val secrets = MemorySecrets()
            val server = Script(Script.Answer(200, "{}"))
            fun store() = AccountStore(folder, File(folder, "cache"), secrets, server)
            assertTrue(store().load().isEmpty())

            val website = Website("a", "a.example", "A", ZoneId.of("Asia/Tokyo"), "JPY", seconds(1000L))
            val account = Account(address = ServerAddress.candidates("https://example.com/w").first(), kind = Account.Kind.PERSON, isPaired = true, websites = listOf(website))
            store().keep("secret", account)
            store().save(listOf(account))
            assertEquals(listOf(account), store().load())
            store().client(account).signOut()
            assertEquals("Bearer secret", server.requests.single().headers["Authorization"])
            assertFalse("Keys only go in the secret store", "secret" in File(folder, "accounts.json").readText())

            store().forget(account)
            assertNull(store().token(account))
        }
    }

    /** Answers sign-outs, or not, and remembers which tokens asked. */
    private class Server(var status: Int?) : Transport {
        val signedOut = mutableListOf<String>()

        override suspend fun send(request: Request): Response {
            val status = status ?: throw NoAnswer(NoAnswer.Reason.OFFLINE)
            assertEquals("DELETE", request.method)
            signedOut.add(request.headers["Authorization"] ?: "")
            return Response(status, (if (status == 200) "{}" else if (status == 404) "Not found" else """{"error":{"message":"No"}}""").encodeToByteArray())
        }
    }

    @Test fun signsOutOnceTheServerIsBack() = test {
        inFolder { folder ->
            val server = Server(null)
            val secrets = MemorySecrets()
            fun store() = AccountStore(folder, File(folder, "cache"), secrets, server)

            store().signOutLater("one", address)
            store().finishSigningOut()
            assertTrue(server.signedOut.isEmpty())
            assertFalse("Keys only go in the secret store", "one" in File(folder, "goodbyes.json").readText())

            // The next start, with a connection. Someone may have deleted the other token in the dashboard.
            server.status = 200
            store().finishSigningOut()
            server.status = 401
            store().signOutLater("two", address)
            store().finishSigningOut()
            store().finishSigningOut()
            assertEquals(listOf("Bearer one", "Bearer two"), server.signedOut)
        }
    }

    /** A server that's gone for good answers with someone else's error page, or never. */
    @Test fun givesUpSigningOutAfterAMonth() = test {
        inFolder { folder ->
            val server = Server(404)
            val secrets = MemorySecrets()
            val store = AccountStore(folder, File(folder, "cache"), secrets, server)
            store.signOutLater("one", address)
            store.finishSigningOut()
            store.finishSigningOut(later(days = 29))
            assertEquals(2, server.signedOut.size)
            store.finishSigningOut(later(days = 31))
            store.finishSigningOut()
            assertEquals(3, server.signedOut.size)
            assertTrue(secrets.isEmpty)
        }
    }

    /** Answers hold names and emails: they go with their website, and an answer that comes late doesn't bring them back. */
    @Test fun forgetsOneWebsite() = test {
        inFolder { folder ->
            val store = AccountStore(folder, File(folder, "cache"), MemorySecrets()) { ok("""{"data":{"visitors":5}}""") }
            val sites = listOf("a", "b").map { Website(it, "$it.example", it, utc, "USD") }
            val before = Account(address = address, kind = Account.Kind.PERSON, websites = sites)
            store.save(listOf(before))
            val read = Endpoints.overview(Scope(null, Period.Today))
            val (a, b) = sites.map { store.client(before, it) }
            for (client in listOf(a, b)) client.load(read)
            for (site in sites) store.save(Glance(Instant.now(), visitors = 1), site, before)
            assertNotNull(store.glance(sites[0], before))

            val account = before.copy(websites = listOf(sites[1]))
            store.save(listOf(account))
            store.forgetAnswers(listOf(sites[0]), account)
            assertNull(a.saved(read))
            assertNotNull(b.saved(read))
            store.save(Glance(Instant.now(), visitors = 1), sites[0], account)
            assertNull(store.glance(sites[0], account))
            assertNotNull(store.glance(sites[1], account))

            store.forget(account)
            b.load(read)
            assertNull("Disconnected while it was loading", b.saved(read))
            // The folder that all answers are in stays, empty.
            assertEquals(emptyList<File>(), File(folder, "cache/answers").walk().drop(1).toList())
        }
    }

    @Test fun anotherKeyDoesNotSeeSavedAnswers() = test {
        inFolder { folder ->
            val store = AccountStore(folder, folder, MemorySecrets())
            val before = Account(id = "same", address = address, kind = Account.Kind.PERSON, websites = emptyList())
            val after = Account(id = "same", address = address, kind = Account.Kind.PERSON, websites = emptyList())
            assertNotEquals(store.client(before).cacheId, store.client(after).cacheId)
        }
    }

    @Test fun remembersTheLastWebsite() = test {
        inFolder { folder ->
            fun store() = AccountStore(folder, folder, MemorySecrets())
            assertNull(store().lastSite)
            store().lastSite = "a/é"
            assertEquals("a/é", store().lastSite)
            store().lastSite = null
            assertNull(store().lastSite)
        }
    }
}
