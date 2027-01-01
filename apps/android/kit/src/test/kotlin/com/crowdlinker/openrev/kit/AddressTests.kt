package com.crowdlinker.openrev.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressTests {
    private fun urls(input: String) = ServerAddress.candidates(input).map { it.url }

    @Test fun readsWhatPeopleType() {
        for ((input, expected) in listOf(
            "stats.example.com" to listOf("https://stats.example.com"),
            "  https://Stats.Example.com/  " to listOf("https://stats.example.com"),
            "http://stats.example.com" to listOf("https://stats.example.com"),
            "https://example.com/workspace/" to listOf("https://example.com/workspace", "https://example.com"),
            "https://example.com:8443/a/b?period=7d#x" to listOf("https://example.com:8443/a/b", "https://example.com:8443/a", "https://example.com:8443"),
            "localhost:3000" to listOf("http://localhost:3000", "https://localhost:3000"),
            "192.168.1.20:3000" to listOf("https://192.168.1.20:3000"),
            "127.0.0.1:3000" to listOf("http://127.0.0.1:3000", "https://127.0.0.1:3000"),
            "http://localhost" to listOf("http://localhost"),
            "https://localhost" to listOf("https://localhost"),
            "http://mac.local" to listOf("https://mac.local"),
        )) assertEquals(input, expected, urls(input))
    }

    /** Names and paths that `java.net.URI` refuses or changes. */
    @Test fun readsUnusualAddresses() {
        assertEquals(listOf("https://my_server.local:3000"), urls("http://my_server.local:3000"))
        assertEquals(listOf("https://open_rev"), urls("open_rev"))
        assertEquals(listOf("https://stats.example.1"), urls("stats.example.1"))
        assertEquals(listOf("https://xn--bcher-kva.example"), urls("bücher.example"))
        assertEquals("bücher.example", ServerAddress.candidates("bücher.example").first().displayName)
        assertEquals(listOf("https://example.com/~me/%C3%A4", "https://example.com/~me", "https://example.com"), urls("example.com/~me/ä"))
        assertEquals("example.com/~me/ä", ServerAddress.candidates("example.com/~me/%C3%A4").first().displayName)
        assertEquals(listOf("https://[fd00::1]:3000"), urls("[FD00::1]:3000"))
        assertEquals("[fd00::1]:3000", ServerAddress.candidates("[fd00::1]:3000").first().displayName)
        assertFalse(ServerAddress.candidates("http://my_server.local").first().isPlain)
        assertEquals("not an address", ServerAddress("not an address").displayName)
    }

    @Test fun refusesOtherThings() {
        for (input in listOf("ftp://example.com", "two words.com", "https://user:secret@example.com", "https://", "javascript://example.com", "@example.com", "example.com:http")) {
            assertEquals(input, ConnectionProblem.BadAddress, assertThrows(input, ConnectionProblem::class.java) { ServerAddress.candidates(input) })
        }
    }

    @Test fun asksForAnAddress() {
        assertEquals(ConnectionProblem.EmptyAddress, assertThrows(ConnectionProblem::class.java) { ServerAddress.candidates(" \n") })
    }

    /** A key never crosses a network in plain text: http is only for an OpenRev on the same device. */
    @Test fun noPlainHttp() {
        for (host in listOf("192.168.1.20", "10.0.2.2", "mac.local", "nas", "[fd00::1]", "127.0.0.1.example.com", "localhost.example.com", "app.localhost")) {
            assertFalse(host, ServerAddress.isThisDevice(host))
            assertTrue(host, urls("http://$host").all { it.startsWith("https://") })
        }
        for (input in listOf("http://stats.example.com", "HTTP://a.example", "192.168.1.20:3000", "nas")) assertTrue(input, ServerAddress.isPlain(input))
        for (input in listOf("stats.example.com", "https://nas", "https://192.168.1.20")) assertFalse(input, ServerAddress.isPlain(input))
        for (host in listOf("172.15.0.1", "8.8.8.8", "100.128.0.1", "local.example.com", "10.0.0.1.example.com", "192.168.1.1.nip.io")) {
            assertFalse(host, ServerAddress.isLocal(host))
            assertTrue(host, urls("http://$host").all { it.startsWith("https://") })
        }
    }

    @Test fun encodesQueries() {
        val address = ServerAddress.candidates("https://example.com/a").first()
        assertEquals(
            "https://example.com/a/api/v1/visitors?search=a%2Bb%26c%3Dd%20%C3%A9", address.appending("api/v1/visitors", listOf("search" to "a+b&c=d é")),
        )
        assertEquals("https://example.com/a/api/favicon/news.example.com", address.favicon("News.Example.com"))
        assertNull(address.favicon("../etc"))
        assertNull(address.favicon("a.b/c"))
    }

    @Test fun pairingLinks() {
        val code = "0af".repeat(13) + "1"
        val link = PairingLink.of(" openrev://connect?url=https%3A%2F%2Fexample.com%2Fworkspace&code=$code ")
        assertEquals("https://example.com/workspace", link?.address)
        assertEquals(code, link?.code)
        assertEquals(link, PairingLink.of("OpenRev://Connect/?url=https://example.com/workspace&code=${code.uppercase()}&url=other#x"))
        for (bad in listOf(
            "https://connect?url=a&code=$code", "openrev://connect?code=$code", "openrev://connect?url=a&code=short", "openrev://other?url=a&code=$code", "hello",
        )) assertNull(bad, PairingLink.of(bad))
    }

    @Test fun tokens() {
        val hex = "0123456789abcdef".repeat(3)
        assertEquals("ort_$hex", Connector.token("Bearer ort_$hex\n"))
        assertEquals("or_$hex", Connector.token("\"or_$hex\""))
        assertNull(Connector.token("ort_${hex}0"))
        assertNull(Connector.token("sk_$hex"))
    }

    @Test fun versions() {
        assertTrue(ServerVersion("0.10.0") > ServerVersion("0.9.9"))
        assertEquals(ServerVersion("v1.2"), ServerVersion("1.2.0-beta.1"))
        assertTrue(ServerVersion("0.1.9") < ServerVersion.oldestSupported)
        assertTrue(ServerVersion("20261229123456") > ServerVersion.oldestSupported)
    }
}
