package com.crowdlinker.openrev

import com.crowdlinker.openrev.model.PageFiles
import com.crowdlinker.openrev.kit.ServerAddress
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URL
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageFilesTest {
    /** Websites learn which browser asks, and nothing about the app or the person. */
    @Test fun tellsWebsitesLittle() {
        val headers = mapOf("User-Agent" to "b", "Accept" to "image/*", "Referer" to "https://a.example/", "Cookie" to "a=b", "X-Requested-With" to "com.crowdlinker.openrev", "Accept-Encoding" to "br")
        assertEquals(mapOf("User-Agent" to "b", "Accept" to "image/*"), PageFiles.asked(headers))
    }

    /** Recordings can be made up, and what's in them asks from inside the person's network. */
    @Test fun asksOnlyTheInternet() {
        val own = ServerAddress("https://stats.example/openrev")
        fun isAllowed(url: String, vararg addresses: String = arrayOf("93.184.215.14")) = PageFiles.isAllowed(URL(url), own) { addresses.map(InetAddress::getByName) }
        assertTrue(isAllowed("https://shop.example/a.png"))
        assertTrue(isAllowed("https://shop.example:8443/a.png", "93.184.215.14", "2606:2800:21f:cb07::1"))
        assertFalse(isAllowed("http://shop.example/a.png"))
        assertFalse(isAllowed("https://stats.example/api/v1/account"))
        assertFalse(isAllowed("https://STATS.example:443/"))
        for (host in listOf("192.168.1.1", "localhost", "printer.local", "router", "[::1]", "[fe80::1]", "[fd00::1]")) assertFalse(host, isAllowed("https://$host/"))
        // A name of the internet can lead home too.
        for (address in listOf("192.168.1.1", "10.0.0.1", "127.0.0.1", "0.0.0.0", "169.254.1.1", "::1", "fd00::1", "fe80::1")) assertFalse(address, isAllowed("https://shop.example/", "93.184.215.14", address))
    }

    /** A website that sends the app on to somewhere else, as `to` says. */
    private class Answering(url: URL, private val to: String?) : HttpURLConnection(url) {
        override fun connect() {}
        override fun disconnect() {}
        override fun usingProxy() = false
        override fun getResponseCode() = if (to == null) 200 else 302
        override fun getHeaderField(name: String?) = if (name == "Location") to else null
    }

    /** Every step is looked at before it's asked, not only the first. */
    @Test fun followsNobodyHome() {
        fun visited(vararg steps: Pair<String, String?>): Pair<List<String>, String?> {
            val asked = mutableListOf<String>()
            val found = PageFiles.open(
                URL(steps.first().first), {}, ServerAddress("https://stats.example"),
                { host -> listOf(InetAddress.getByName(if (host == "home.example") "192.168.1.1" else "93.184.215.14")) },
            ) { url -> Answering(url, steps.toMap()["$url"]).also { asked += "$url" } }
            if (found != null) assertFalse(found.instanceFollowRedirects)
            return asked to found?.url?.toString()
        }
        val first = "https://shop.example/a"
        assertEquals(listOf(first, "https://shop.example/b") to "https://shop.example/b", visited(first to "/b"))
        for (bad in listOf("https://192.168.1.1/", "https://home.example/", "https://stats.example/api/v1/account", "http://shop.example/b", "https://localhost/")) {
            assertEquals(bad, listOf(first) to null, visited(first to bad))
        }
        // In circles, and then not any more.
        assertEquals(6 to null, visited(first to first).let { it.first.size to it.second })
    }

    @Test fun leavesNothingBehind() {
        val headers = mapOf(null to listOf("HTTP/1.1 200 OK"), "Set-Cookie" to listOf("a=b"), "Content-Encoding" to listOf("gzip"), "Access-Control-Allow-Origin" to listOf("*"))
        assertEquals(mapOf("Access-Control-Allow-Origin" to "*"), PageFiles.answered(headers))
    }
}
