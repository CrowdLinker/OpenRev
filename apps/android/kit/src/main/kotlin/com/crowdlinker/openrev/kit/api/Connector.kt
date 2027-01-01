package com.crowdlinker.openrev.kit

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** `0.2.13`. Anything after the numbers (`-beta.1`) is ignored. */
class ServerVersion(private val text: String) : Comparable<ServerVersion> {
    private val parts: List<Long> =
        (text.trimStart('v').takeWhile { it.isDigit() || it == '.' }.split('.').filter { it.isNotEmpty() }.map { it.toLongOrNull() ?: 0 } + listOf(0L, 0L, 0L)).take(3)

    override fun compareTo(other: ServerVersion): Int = parts.zip(other.parts).map { (a, b) -> a.compareTo(b) }.firstOrNull { it != 0 } ?: 0
    override fun equals(other: Any?) = other is ServerVersion && other.parts == parts
    override fun hashCode() = parts.hashCode()
    override fun toString() = text

    companion object {
        /** The first release whose API has everything the app reads. */
        val oldestSupported = ServerVersion("0.2.0")
    }
}

/** An OpenRev that answered. */
data class ServerInfo(val address: ServerAddress, val version: ServerVersion)

/** Finds an OpenRev and signs in to it. */
class Connector(private val transport: Transport = NetworkTransport(12)) {
    /** Looks for OpenRev at each address that what was typed could mean. */
    suspend fun find(input: String): ServerInfo {
        var problem: ConnectionProblem? = null
        for (candidate in ServerAddress.candidates(input)) {
            try {
                val info = check(candidate)
                if (info.version < ServerVersion.oldestSupported) throw ConnectionProblem.TooOld(info.version.toString(), ServerVersion.oldestSupported.toString())
                return info
            } catch (found: ConnectionProblem) {
                if (found is ConnectionProblem.TooOld || found == ConnectionProblem.Offline) throw found
                // Something that answered says more than something that didn't, and the first answer more than later ones.
                val known = problem
                if (known == null || known is ConnectionProblem.Unreachable || (known is ConnectionProblem.NotOpenRev && found is ConnectionProblem.BehindSignIn)) problem = found
            }
        }
        val why = problem ?: ConnectionProblem.BadAddress
        throw if (why is ConnectionProblem.Unreachable && ServerAddress.isPlain(input) && !ServerAddress.candidates(input).first().isPlain) ConnectionProblem.NeedsHttps(why.host) else why
    }

    private suspend fun check(address: ServerAddress, redirects: Int = 0): ServerInfo {
        val host = address.displayName
        val url = address.appending("api/health")
        val response = try {
            transport.send(Request(url, headers = mapOf("Accept" to "application/json")))
        } catch (error: NoAnswer) {
            throw when (error.reason) {
                NoAnswer.Reason.OFFLINE -> ConnectionProblem.Offline
                NoAnswer.Reason.BAD_CERTIFICATE -> ConnectionProblem.BadCertificate(host)
                else -> ConnectionProblem.Unreachable(host)
            }
        }
        if (response.status in 300..399) {
            // http to https, or a domain that moved: use the new address if it still ends in /api/health.
            val moved = if (redirects < 3) response.header("Location")?.let { moved(url, it) } else null
            return check(moved ?: throw ConnectionProblem.BehindSignIn(host), redirects + 1)
        }
        if (response.status == 200) {
            val health = parse(response.body) as? JsonObject
            val version = health?.text("version")
            if (health != null && health.flag("ok") && version != null) return ServerInfo(address, ServerVersion(version))
        }
        throw if (response.status == 401 || response.status == 403) ConnectionProblem.BehindSignIn(host) else ConnectionProblem.NotOpenRev(host)
    }

    private fun moved(from: String, location: String): ServerAddress? {
        val origin = from.substring(0, from.indexOf('/', from.indexOf("://") + 3))
        val target = when {
            "://" in location.substringBefore('?') -> location
            location.startsWith("//") -> from.substringBefore("//") + location
            location.startsWith("/") -> origin + location
            else -> from.substringBeforeLast('/') + "/" + location
        }
        val parts = WebAddress.of(target) ?: return null
        val segments = mutableListOf<String>()
        for (segment in parts.path.split('/').drop(1)) when (segment) {
            "." -> {}
            ".." -> segments.removeLastOrNull()
            else -> segments.add(segment)
        }
        val path = segments.joinToString("") { "/$it" }
        if (!path.endsWith("/api/health") || !(parts.scheme == "https" || ServerAddress.isThisDevice(parts.host))) return null
        return ServerAddress.of(parts.scheme, parts.host, parts.port, path.removeSuffix("/api/health"))
    }

    /** The websites a key can see. Also how a key is checked. */
    suspend fun websites(address: ServerAddress, token: String): List<Website> = try {
        Client(address, token, transport = transport).load(Endpoints.websites()).value.items
    } catch (problem: LoadProblem) {
        throw when (problem) {
            LoadProblem.SignedOut -> ConnectionProblem.TokenRefused
            LoadProblem.Offline -> ConnectionProblem.Offline
            else -> ConnectionProblem.Unreachable(address.displayName)
        }
    }

    /** Exchanges a one-time code from the dashboard for this phone's own account token. */
    suspend fun pair(address: ServerAddress, code: String, device: String): String {
        val body = buildJsonObject {
            put("code", code)
            put("device", device)
        }.toString().encodeToByteArray()
        val response = try {
            transport.send(Request(address.appending("api/v1/pair"), "POST", mapOf("Content-Type" to "application/json"), body))
        } catch (error: NoAnswer) {
            throw if (error.reason == NoAnswer.Reason.OFFLINE) ConnectionProblem.Offline else ConnectionProblem.Unreachable(address.displayName)
        }
        if (response.status == 201) {
            (parse(response.body) as? JsonObject)?.child("data")?.text("token")?.let(::token)?.let { return it }
        }
        // Exchanging a code needs no key: a server that asks for one, or doesn't know the address, is older than codes.
        if (response.status == 401 || response.status == 404) throw ConnectionProblem.PairingUnknown
        throw ConnectionProblem.PairingFailed(errorMessage(response.body) ?: "")
    }

    companion object {
        private val token = Regex("ort?_[a-f0-9]{48}(?![a-f0-9])")

        /** A key as someone pasted it: without the spaces, quotes or `Bearer` around it. Null if it isn't one. */
        fun token(input: String): String? = token.find(input)?.value
    }
}
