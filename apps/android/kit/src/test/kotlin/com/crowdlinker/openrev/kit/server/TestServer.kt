package com.crowdlinker.openrev.kit.server

import com.crowdlinker.openrev.kit.Client
import com.crowdlinker.openrev.kit.NetworkTransport
import com.crowdlinker.openrev.kit.Request
import com.crowdlinker.openrev.kit.ResponseCache
import com.crowdlinker.openrev.kit.ServerAddress
import com.crowdlinker.openrev.kit.parse
import com.crowdlinker.openrev.kit.required
import com.crowdlinker.openrev.kit.requiredTime
import java.io.File
import java.time.Instant
import kotlinx.serialization.json.JsonObject
import org.junit.Assume.assumeTrue

/** The OpenRev that scripts/test-server.mjs started. */
class TestServer private constructor(json: JsonObject) {
    val url = json.required("url")
    val ownerToken = json.required("ownerToken")
    val viewerToken = json.required("viewerToken")
    val websiteKey = json.required("websiteKey")
    val phoneToken = json.required("phoneToken")
    val watchingToken = json.required("watchingToken")
    val lookingToken = json.required("lookingToken")
    private val ownerCookie = json.required("ownerCookie")

    /** When the demo data was written. */
    val written: Instant = json.requiredTime("writtenAt")

    fun address(path: String = ""): ServerAddress = ServerAddress.candidates(url + path).first()

    fun client(token: String = ownerToken, path: String = "", cache: ResponseCache? = null) = Client(address(path), token, cache = cache)

    /** Calls the dashboard's own API as the owner. */
    suspend fun dashboard(method: String, path: String, cookie: String = ownerCookie): JsonObject {
        val response = NetworkTransport().send(Request(url + path, method, mapOf("Cookie" to cookie, "Origin" to url)))
        check(response.status in 200..299) { "$method $path: ${response.status} ${response.body.decodeToString()}" }
        return parse(response.body) as JsonObject
    }

    companion object {
        private val file = System.getenv("OPENREV_TEST_SERVER")?.ifEmpty { null }

        /** Skips the test when no server was started. */
        fun read(): TestServer {
            assumeTrue("OPENREV_TEST_SERVER isn't set: start one with scripts/test-server.mjs", file != null)
            return TestServer(parse(File(file!!).readBytes()) as? JsonObject ?: error("$file can't be read"))
        }
    }
}
