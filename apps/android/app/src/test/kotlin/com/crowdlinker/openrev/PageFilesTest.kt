package com.crowdlinker.openrev

import com.crowdlinker.openrev.model.PageFiles
import org.junit.Assert.assertEquals
import org.junit.Test

class PageFilesTest {
    /** Websites learn which browser asks, and nothing about the app or the person. */
    @Test fun tellsWebsitesLittle() {
        val headers = mapOf("User-Agent" to "b", "Accept" to "image/*", "Referer" to "https://a.example/", "Cookie" to "a=b", "X-Requested-With" to "com.crowdlinker.openrev", "Accept-Encoding" to "br")
        assertEquals(mapOf("User-Agent" to "b", "Accept" to "image/*"), PageFiles.asked(headers))
    }

    @Test fun leavesNothingBehind() {
        val headers = mapOf(null to listOf("HTTP/1.1 200 OK"), "Set-Cookie" to listOf("a=b"), "Content-Encoding" to listOf("gzip"), "Access-Control-Allow-Origin" to listOf("*"))
        assertEquals(mapOf("Access-Control-Allow-Origin" to "*"), PageFiles.answered(headers))
    }
}
