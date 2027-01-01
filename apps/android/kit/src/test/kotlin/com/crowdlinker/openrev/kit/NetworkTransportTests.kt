package com.crowdlinker.openrev.kit

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import com.sun.net.httpserver.HttpsConfigurator
import com.sun.net.httpserver.HttpsServer
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.nio.channels.SocketChannel
import java.security.KeyStore
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import kotlin.concurrent.thread
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class NetworkTransportTests {
    private val local = InetAddress.getLoopbackAddress()
    private val threads = Executors.newCachedThreadPool()
    private val server = HttpServer.create(InetSocketAddress(local, 0), 0)
    private val end = CountDownLatch(1)
    private val url get() = "http://127.0.0.1:${server.address.port}"

    @Before fun start() {
        server.executor = threads
        server.start()
    }

    @After fun stop() {
        end.countDown()
        server.stop(0)
        threads.shutdownNow()
    }

    private fun serve(path: String, handler: (HttpExchange) -> Unit) = server.createContext(path) { exchange -> exchange.use(handler) }

    private fun HttpExchange.answer(status: Int, body: String, vararg headers: Pair<String, String>) {
        for ((name, value) in headers) responseHeaders.add(name, value)
        val data = body.encodeToByteArray()
        sendResponseHeaders(status, if (data.isEmpty()) -1 else data.size.toLong())
        responseBody.write(data)
    }

    private suspend fun reason(url: String, transport: NetworkTransport = NetworkTransport(5)): NoAnswer.Reason = try {
        throw AssertionError("An answer: ${transport.send(Request(url)).status}")
    } catch (error: NoAnswer) {
        error.reason
    }

    private inline fun seconds(work: () -> Unit): Double {
        val start = System.nanoTime()
        work()
        return (System.nanoTime() - start) / 1e9
    }

    /** Following one could hand the key to another server. */
    @Test fun doesNotFollowRedirects() = test {
        val followed = CopyOnWriteArrayList<String>()
        serve("/elsewhere") {
            followed.add(it.requestURI.path)
            it.answer(200, "Hello")
        }
        for (status in listOf(301, 302, 303, 307, 308)) {
            serve("/from$status") { it.answer(status, "Moved", "Location" to "$url/elsewhere") }
            val response = NetworkTransport(5).send(Request("$url/from$status", headers = mapOf("Authorization" to "Bearer secret")))
            assertEquals(status, response.status)
            assertEquals("$url/elsewhere", response.header("location"))
        }
        assertEquals(emptyList<String>(), followed)
    }

    @Test fun sendsPlainHttpOnlyToTheLocalNetwork() = test {
        // Offline, so trying would say "offline".
        val transport = NetworkTransport(2, isOnline = { false })
        for (address in listOf("http://stats.example.com/", "http://93.184.216.34/", "http://10.0.0.1.example.com/", "http://192.168.1.20/", "http://nas/", "http://127.0.0.1.example.com/")) {
            val refusal = runCatching { transport.send(Request(address, headers = mapOf("Authorization" to "Bearer secret"))) }.exceptionOrNull() as NoAnswer
            assertEquals(address, NoAnswer.Reason.UNREACHABLE, refusal.reason)
        }
    }

    @Test fun passesOnWhatWasSentAndAnswered() = test {
        val seen = CompletableFuture<List<String?>>()
        serve("/api/v1/pair") {
            seen.complete(listOf(it.requestMethod, it.requestURI.toString(), it.requestHeaders.getFirst("Content-Type"), it.requestBody.readBytes().decodeToString()))
            it.answer(201, """{"é":1}""", "X-Version" to "0.3.2")
        }
        val response = NetworkTransport(5).send(
            Request("$url/api/v1/pair?a=%2Bb", "POST", mapOf("Content-Type" to "application/json"), """{"code":"ü"}""".encodeToByteArray()),
        )
        assertEquals(listOf("POST", "/api/v1/pair?a=%2Bb", "application/json", """{"code":"ü"}"""), seen.get(5, TimeUnit.SECONDS))
        assertEquals(201, response.status)
        assertArrayEquals("""{"é":1}""".encodeToByteArray(), response.body)
        assertEquals("0.3.2", response.header("x-version"))
        assertNull(response.header("Retry-After"))
    }

    @Test fun passesOnErrors() = test {
        for (status in listOf(400, 401, 403, 404, 500, 503)) {
            serve("/error$status") { it.answer(status, """{"error":{"message":"No $status"}}""", "Retry-After" to "3") }
            val response = NetworkTransport(5).send(Request("$url/error$status", headers = mapOf("Authorization" to "Bearer secret")))
            assertEquals(status, response.status)
            assertEquals("No $status", errorMessage(response.body))
            assertEquals("3", response.header("Retry-After"))
        }
        serve("/empty") { it.answer(404, "") }
        assertEquals(0, NetworkTransport(5).send(Request("$url/empty")).body.size)
        // An OpenRev from before codes existed.
        serve("/old/api/v1/pair") { it.answer(401, "{}") }
        expect(ConnectionProblem.PairingUnknown) { Connector(NetworkTransport(5)).pair(ServerAddress("$url/old"), "abc", "Phone") }
    }

    @Test fun signsOutWithDelete() = test {
        val methods = CopyOnWriteArrayList<String>()
        serve("/api/v1/pair") {
            methods.add(it.requestMethod + " " + it.requestHeaders.getFirst("Authorization"))
            it.answer(200, "{}")
        }
        Client(ServerAddress(url), "secret", transport = NetworkTransport(5)).signOut()
        assertEquals(listOf("DELETE Bearer secret"), methods)
    }

    @Test fun saysWhenNoAnswerCameInTime() = test {
        serve("/slow") { end.await() }
        assertEquals(NoAnswer.Reason.TIMED_OUT, reason("$url/slow", NetworkTransport(1)))
        assertEquals(NoAnswer.Reason.OFFLINE, reason("$url/slow", NetworkTransport(1) { false }))
    }

    /** Every byte comes in time, but the answer never ends. */
    @Test fun givesUpOnAnAnswerThatNeverEnds() = test {
        serve("/drops") {
            it.sendResponseHeaders(200, 0)
            try {
                while (!end.await(100, TimeUnit.MILLISECONDS)) {
                    it.responseBody.write(32)
                    it.responseBody.flush()
                }
            } catch (_: IOException) {
            }
        }
        val time = seconds { assertEquals(NoAnswer.Reason.TIMED_OUT, reason("$url/drops", NetworkTransport(1))) }
        assertTrue("$time", time in 1.5..10.0)
    }

    @Test fun saysWhenNothingListens() = test {
        val port = ServerSocket(0, 1, local).use { it.localPort }
        assertEquals(NoAnswer.Reason.UNREACHABLE, reason("http://127.0.0.1:$port/"))
        assertEquals(NoAnswer.Reason.OFFLINE, reason("http://127.0.0.1:$port/", NetworkTransport(5) { false }))
    }

    /** Something that doesn't speak HTTP, or no encryption, isn't an OpenRev whose certificate is wrong. */
    @Test fun saysWhenSomethingElseAnswers() = test {
        ServerSocket(0, 5, local).use { socket ->
            thread(isDaemon = true) {
                try {
                    while (true) socket.accept().use {
                        it.getInputStream().read(ByteArray(4096))
                        it.getOutputStream().write("Hello\r\n\r\n".encodeToByteArray())
                    }
                } catch (_: IOException) {
                }
            }
            assertEquals(NoAnswer.Reason.UNREACHABLE, reason("http://127.0.0.1:${socket.localPort}/"))
            assertEquals(NoAnswer.Reason.UNREACHABLE, reason("https://127.0.0.1:${socket.localPort}/"))
        }
    }

    @Test fun saysWhenACertificateIsWrong() = test {
        inFolder { folder ->
            val file = folder.resolve("keys.p12")
            val password = "password"
            val made = ProcessBuilder(
                System.getProperty("java.home") + "/bin/keytool", "-genkeypair", "-keyalg", "RSA", "-dname", "CN=localhost", "-ext", "san=ip:127.0.0.1", "-storetype", "PKCS12",
                "-keystore", file.path, "-storepass", password,
            ).redirectErrorStream(true).start()
            val output = made.inputStream.readBytes().decodeToString()
            assertEquals(output, 0, made.waitFor())
            val keys = KeyStore.getInstance("PKCS12").apply { file.inputStream().use { load(it, password.toCharArray()) } }
            val managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(keys, password.toCharArray()) }.keyManagers
            val secure = HttpsServer.create(InetSocketAddress(local, 0), 0)
            secure.httpsConfigurator = HttpsConfigurator(SSLContext.getInstance("TLS").apply { init(managers, null, null) })
            secure.executor = threads
            secure.start()
            try {
                assertEquals(NoAnswer.Reason.BAD_CERTIFICATE, reason("https://127.0.0.1:${secure.address.port}/"))
            } finally {
                secure.stop(0)
            }
        }
    }

    @Test fun endsWhenNobodyWaitsAnyMore() = test {
        ServerSocket(0, 5, local).use { socket ->
            val asked = CompletableFuture<Unit>()
            val hungUp = CompletableFuture<Boolean>()
            thread(isDaemon = true) {
                socket.accept().use {
                    it.getInputStream().read(ByteArray(4096))
                    asked.complete(Unit)
                    it.soTimeout = 15_000
                    hungUp.complete(try { it.getInputStream().read() < 0 } catch (error: IOException) { error !is SocketTimeoutException })
                }
            }
            val request = launch(Dispatchers.Default) { NetworkTransport(60).send(Request("http://127.0.0.1:${socket.localPort}/")) }
            withContext(Dispatchers.IO) { asked.get(10, TimeUnit.SECONDS) }
            val time = seconds { request.cancelAndJoin() }
            assertTrue("$time", time < 2)
            assertTrue("The connection is closed, too", withContext(Dispatchers.IO) { hungUp.get(20, TimeUnit.SECONDS) })
        }
    }

    /** Also before there is a connection, when Java can't be interrupted. */
    @Test fun endsWhileItConnects() = test {
        // Nobody accepts, and the one place in the queue is taken: the next connection waits.
        ServerSocket(0, 1, local).use { socket ->
            val queue = List(4) { SocketChannel.open().apply { configureBlocking(false); connect(InetSocketAddress(local, socket.localPort)) } }
            try {
                val request = async(Dispatchers.Default) { NetworkTransport(60).send(Request("http://127.0.0.1:${socket.localPort}/")) }
                delay(300)
                assertTrue(request.isActive)
                val time = seconds { request.cancelAndJoin() }
                assertTrue("$time", time < 2)
            } finally {
                queue.forEach { it.close() }
            }
        }
    }

    @Test fun answersManyAtOnce() = test {
        serve("/n") { it.answer(200, it.requestURI.query) }
        val transport = NetworkTransport(10)
        val answers = (0 until 40).map { async { transport.send(Request("$url/n?$it")).body.decodeToString() } }.map { it.await() }
        assertEquals((0 until 40).map { "$it" }, answers)
    }
}
