package com.crowdlinker.openrev.device

import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/**
 * Passes everything on to the server until it's closed. The tests' server is reached through the cable, which works without a
 * network too: only with this in between can it go away.
 */
class Relay(server: String) : AutoCloseable {
    private val host = server.substringBeforeLast(':')
    private val port = server.substringAfterLast(':').toInt()
    private val door = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val open = CopyOnWriteArrayList<Socket>()
    val address = "127.0.0.1:${door.localPort}"

    init {
        thread(isDaemon = true) {
            while (!door.isClosed) {
                val app = try { door.accept() } catch (_: IOException) { break }
                val there = try {
                    Socket(host, port)
                } catch (_: IOException) {
                    app.close()
                    continue
                }
                open += listOf(app, there)
                pass(app, there)
                pass(there, app)
            }
        }
    }

    private fun pass(from: Socket, to: Socket) = thread(isDaemon = true) {
        try {
            from.getInputStream().copyTo(to.getOutputStream())
        } catch (_: IOException) {
            // One side is gone.
        }
        from.close()
        to.close()
    }

    override fun close() {
        door.close()
        open.forEach(Socket::close)
    }
}
