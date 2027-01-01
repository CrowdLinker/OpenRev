package com.crowdlinker.openrev.kit

import com.crowdlinker.openrev.kit.Script.Answer
import com.crowdlinker.openrev.kit.Script.Failure
import java.time.Instant
import kotlinx.coroutines.CancellationException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test

class ClientTests {
    private val address = ServerAddress.of("https", "example.com", null, "/w")!!
    private val websites =
        """{"status":"success","data":[{"id":"a","domain":"a.example","name":"A","timezone":"Europe/Paris","currency":"EUR"},{"odd":1}]}"""
    private val refused = """{"status":"error","error":{"code":401,"message":"No"}}"""

    private fun client(script: Script, cache: ResponseCache? = null) = Client(address, "secret", "one", script, cache, retryDelay = {})

    @Test fun sendsTheKeyOnlyInAHeader() = test {
        val script = Script(Answer(200, websites))
        val rows = client(script).load(Endpoints.websites()).value
        assertEquals("An unreadable website is skipped", listOf("a"), rows.items.map { it.id })
        assertEquals(false, rows.isComplete)
        val request = script.requests.first()
        assertEquals("Bearer secret", request.headers["Authorization"])
        assertEquals("https://example.com/w/api/v1/websites", request.url)
    }

    @Test fun waitsWhenTheServerIsBusy() = test {
        val script = Script(Answer(503, "", mapOf("Retry-After" to "1")), Answer(429, ""), Answer(200, websites))
        assertEquals(1, client(script).load(Endpoints.websites()).value.items.size)
        assertEquals(3, script.requests.size)
        for (wait in listOf("600", "NaN")) {
            expect(LoadProblem.Busy) { client(Script(Answer(503, "", mapOf("Retry-After" to wait)))).load(Endpoints.websites()) }
        }
        expect(LoadProblem.Busy) { client(Script(Answer(503, ""), Answer(503, ""), Answer(503, ""))).load(Endpoints.websites()) }
    }

    @Test fun waitsAsLongAsTheServerSays() = test {
        val waits = mutableListOf<Double>()
        val script = Script(Answer(503, "", mapOf("retry-after" to "0")), Answer(429, ""), Answer(200, websites))
        Client(address, "secret", transport = script, retryDelay = { waits.add(it) }).load(Endpoints.websites())
        assertEquals(listOf(0.5, 2.0), waits)
    }

    @Test fun problems() = test {
        for ((step, problem) in listOf(
            Answer(401, refused) to LoadProblem.SignedOut, Answer(401, "<html>") to LoadProblem.Unreachable, Answer(403, refused) to LoadProblem.NotAllowed("No"),
            Answer(404, refused) to LoadProblem.NotFound("No"), Answer(403, "<html>") to LoadProblem.Unreachable, Answer(404, "Not found") to LoadProblem.Unreachable,
            Answer(404, """{"error":"Not found"}""") to LoadProblem.Missing, Answer(404, """{"error":"No such route"}""") to LoadProblem.Unreachable, Answer(500, refused) to LoadProblem.Server("No"),
            Answer(200, "<html>") to LoadProblem.Unreadable, Answer(302, "") to LoadProblem.Server("HTTP 302"), Answer(502, refused) to LoadProblem.Unreachable,
            Answer(524, "") to LoadProblem.Unreachable, Failure(NoAnswer.Reason.OFFLINE) to LoadProblem.Offline, Failure(NoAnswer.Reason.TIMED_OUT) to LoadProblem.TimedOut,
            Failure(NoAnswer.Reason.BAD_CERTIFICATE) to LoadProblem.Unreachable,
        )) expect(problem) { client(Script(step)).load(Endpoints.websites()) }
        try {
            client(Script(Failure(CancellationException()))).load(Endpoints.websites())
            fail("Not cancelled")
        } catch (_: CancellationException) {
        }
    }

    @Test fun forgetsWhatSomeoneMayNoLongerSee() = test {
        inFolder { folder ->
            val totals = """{"data":{"visitors":5,"revenue":100}}"""
            val today = Endpoints.overview(Scope("a", Period.Today))
            val week = Endpoints.overview(Scope("a", Period.Last7Days))
            val forbidden = """{"status":"error","error":{"code":403,"message":"No"}}"""
            val script = Script(
                Answer(200, totals), Answer(200, totals), Failure(NoAnswer.Reason.TIMED_OUT), Answer(404, "Not found"), Answer(403, forbidden), Answer(401, refused),
            )
            val client = client(script, ResponseCache(folder))
            client.load(today)
            client.load(week)
            // A server that's away takes nothing away, and neither does a proxy's error page.
            expect(LoadProblem.TimedOut) { client.load(today) }
            expect(LoadProblem.Unreachable) { client.load(today) }
            assertNotNull(client.saved(today))
            expect(LoadProblem.NotAllowed("No")) { client.load(today) }
            assertNull(client.saved(today))
            assertNotNull(client.saved(week))
            expect(LoadProblem.SignedOut) { client.load(today) }
            assertNull(client.saved(week))
        }
    }

    @Test fun savesAnswersPerOwner() = test {
        inFolder { folder ->
            val cache = ResponseCache(folder, limit = 3)
            client(Script(Answer(200, websites)), cache).load(Endpoints.websites())
            assertEquals(1, client(Script(), cache).saved(Endpoints.websites())?.value?.items?.size)
            assertNull(Client(address, "x", "two", Script(), cache).saved(Endpoints.websites()))
            cache.removeAll("one")
            // An answer that was asked for before that comes too late.
            cache.write("{}".encodeToByteArray(), ResponseCache.Key("one", "late"), Instant.now().minusSeconds(2))
            assertNull(cache.read(ResponseCache.Key("one", "late")))
            assertNull(client(Script(), cache).saved(Endpoints.websites()))

            for (i in 0 until 6) cache.write(ByteArray(0), ResponseCache.Key("three", "$i"), seconds((i + 1) * 1000L))
            cache.prune("three")
            assertNull(cache.read(ResponseCache.Key("three", "2")))
            assertEquals(seconds(4000L), cache.read(ResponseCache.Key("three", "3"))?.date)
        }
    }

    // Finding a server

    private val healthy = """{"ok":true,"version":"0.2.3","platform":"node"}"""

    @Test fun looksUpThePath() = test {
        assertEquals(address, Connector(Script(Answer(404, ""), Answer(200, healthy))).find("https://example.com/w/overview").address)
    }

    @Test fun explainsWhatItFound() = test {
        val host = "example.com"
        for ((steps, problem) in listOf(
            listOf(Answer(200, "<html>")) to ConnectionProblem.NotOpenRev(host), listOf(Answer(403, "")) to ConnectionProblem.BehindSignIn(host),
            listOf(Answer(302, "", mapOf("Location" to "https://login.example.com/?to=x"))) to ConnectionProblem.BehindSignIn(host),
            listOf(Answer(302, "", mapOf("Location" to "/login?to=https://example.com/api/health"))) to ConnectionProblem.BehindSignIn(host),
            listOf(Answer(302, "", mapOf("Location" to "http://example.com/api/health"))) to ConnectionProblem.BehindSignIn(host),
            listOf(Answer(302, "")) to ConnectionProblem.BehindSignIn(host),
            listOf(Answer(200, """{"ok":true,"version":"0.1.4"}""")) to ConnectionProblem.TooOld("0.1.4", "0.2.0"),
            listOf(Failure(NoAnswer.Reason.OFFLINE)) to ConnectionProblem.Offline, listOf(Failure(NoAnswer.Reason.BAD_CERTIFICATE)) to ConnectionProblem.BadCertificate(host),
            emptyList<Script.Step>() to ConnectionProblem.Unreachable(host),
        )) expect(problem) { Connector(Script(*steps.toTypedArray())).find(host) }
    }

    /** An OpenRev at home without a certificate: "doesn't answer" would send people looking for the wrong thing. */
    @Test fun saysThatItNeedsHttps() = test {
        for (input in listOf("http://nas:3000", "nas:3000", "http://stats.example.com")) {
            val script = Script(Script.Failure(NoAnswer.Reason.UNREACHABLE))
            expect(ConnectionProblem.NeedsHttps(input.removePrefix("http://")), input) { Connector(script).find(input) }
            assertTrue(script.requests.all { it.url.startsWith("https://") })
        }
        expect(ConnectionProblem.Unreachable("stats.example.com")) { Connector(Script(Script.Failure(NoAnswer.Reason.UNREACHABLE))).find("stats.example.com") }
        expect(ConnectionProblem.BadCertificate("nas")) { Connector(Script(Script.Failure(NoAnswer.Reason.BAD_CERTIFICATE))).find("http://nas") }
    }

    @Test fun saysWhenAnOpenRevIsOlderThanCodes() = test {
        val old = """{"status":"error","error":{"code":401,"message":"Missing or invalid API key (Authorization: Bearer <key>)"}}"""
        val used = """{"status":"error","error":{"code":400,"message":"This code has expired."}}"""
        for ((step, problem) in listOf(
            Answer(401, old) to ConnectionProblem.PairingUnknown, Answer(404, "") to ConnectionProblem.PairingUnknown,
            Answer(400, used) to ConnectionProblem.PairingFailed("This code has expired."), Answer(500, "") to ConnectionProblem.PairingFailed(""),
        )) expect(problem) { Connector(Script(step)).pair(address, "abc", "Phone") }
    }

    @Test fun exchangesACode() = test {
        val token = "ort_" + "0123456789abcdef".repeat(3)
        val script = Script(Answer(201, """{"status":"success","data":{"token":"$token"}}"""))
        assertEquals(token, Connector(script).pair(address, "abc", "Phone \"1\""))
        val request = script.requests.single()
        assertEquals("POST https://example.com/w/api/v1/pair", "${request.method} ${request.url}")
        assertEquals("""{"code":"abc","device":"Phone \"1\""}""", request.body?.decodeToString())
        assertNull(request.headers["Authorization"])
    }

    @Test fun followsAMove() = test {
        for ((location, expected) in listOf(
            "https://www.example.com/w/api/health" to "https://www.example.com/w", "/stats/api/health" to "https://example.com/stats",
            "//new.example.com/api/health" to "https://new.example.com", "../../stats/./api/health" to "https://example.com/stats",
            "https://user:x@new.example.com/api/health?a=b" to "https://new.example.com",
        )) {
            val script = Script(Answer(301, "", mapOf("Location" to location)), Answer(200, healthy))
            assertEquals(expected, Connector(script).find("https://example.com/w").address.url)
        }
    }
}
