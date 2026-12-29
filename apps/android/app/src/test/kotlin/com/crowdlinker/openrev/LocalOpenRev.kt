package com.crowdlinker.openrev

import com.crowdlinker.openrev.kit.Request
import com.crowdlinker.openrev.kit.demo.DemoTransport
import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** A server on this computer with the demo's figures and with keys, for signing in to over a real connection. */
class LocalOpenRev : Closeable {
    private val socket = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    val address = "localhost:${socket.localPort}"

    /** `POST /api/v1/pair`, and so on, as they came in. */
    val requests = CopyOnWriteArrayList<String>()

    @Volatile var codes = setOf<String>()

    /** Like someone who may not see revenue. */
    @Volatile var hidesRevenue = false
    @Volatile var isRefusing = false

    init {
        thread(isDaemon = true) {
            while (!socket.isClosed) {
                val connection = runCatching { socket.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    try {
                        connection.use(::answer)
                    } catch (_: java.io.IOException) {
                        // Nobody waits for this answer any more.
                    }
                }
            }
        }
    }

    private fun answer(connection: Socket) {
        val input = connection.getInputStream().buffered()
        fun line(): String = buildString {
            while (true) {
                val byte = input.read()
                if (byte < 0 || byte == '\n'.code) break
                if (byte != '\r'.code) append(byte.toChar())
            }
        }
        val (method, path) = line().split(' ')
        val headers = generateSequence { line().ifEmpty { null } }.associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
        val body = ByteArray(headers["content-length"]?.toInt() ?: 0).also { var read = 0; while (read < it.size) read += input.read(it, read, it.size - read) }.decodeToString()
        requests.add("$method ${path.substringBefore('?')}")
        val (status, text) = when {
            path == "/api/health" -> 200 to """{"ok":true,"version":"9.9.9"}"""
            path == "/api/v1/pair" && method == "POST" -> {
                val code = codes.firstOrNull { it in body }
                codes = codes - setOfNotNull(code)
                if (code != null) 201 to """{"status":"success","data":{"token":"$PAIRED"}}""" else 400 to """{"status":"error","error":{"code":400,"message":"This code has expired. Make a new one."}}"""
            }
            isRefusing || headers["authorization"] !in setOf("Bearer $TOKEN", "Bearer $PAIRED") -> 401 to """{"status":"error","error":{"code":401,"message":"Unauthorized"}}"""
            method == "DELETE" -> 200 to "{}"
            else -> runBlocking { demo.send(Request("http://demo.example$path")) }.let { it.status to it.body.decodeToString() }
        }
        val answer = (if (hidesRevenue) Json.parseToJsonElement(text).withoutMoney().toString() else text).encodeToByteArray()
        connection.getOutputStream().run {
            write("HTTP/1.1 $status Answer\r\nContent-Type: application/json\r\nContent-Length: ${answer.size}\r\nConnection: close\r\n\r\n".encodeToByteArray())
            write(answer)
            flush()
        }
    }

    private fun JsonElement.withoutMoney(): JsonElement = when (this) {
        is JsonObject -> JsonObject(filterKeys { key -> MONEY.none { it in key } }.mapValues { it.value.withoutMoney() })
        is JsonArray -> JsonArray(map { it.withoutMoney() })
        else -> this
    }

    override fun close() = socket.close()

    companion object {
        val TOKEN = "ort_" + "a".repeat(48)
        val PAIRED = "ort_" + "b".repeat(48)
        private val MONEY = listOf("revenue", "customers", "conversion", "refund", "payment")
        private val demo = DemoTransport()
    }
}
