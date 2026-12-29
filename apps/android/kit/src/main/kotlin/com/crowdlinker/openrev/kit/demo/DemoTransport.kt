package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.*

class DemoTransport : Transport {
    override suspend fun send(request: Request): Response = Response(404, ByteArray(0))

    companion object {
        val shared = DemoTransport()
        val address = ServerAddress("https://demo.example")
        val TOKEN = "ort_" + "0".repeat(48)
        val websites: List<Website> = emptyList()
    }
}
