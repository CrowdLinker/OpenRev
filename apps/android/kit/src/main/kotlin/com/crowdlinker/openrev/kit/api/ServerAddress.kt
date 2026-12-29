package com.crowdlinker.openrev.kit

import java.net.IDN
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/** Escapes everything but letters, digits and `-_.`, as one part of a path or a query. */
internal fun escaped(text: String): String = URLEncoder.encode(text, "UTF-8").replace("+", "%20").replace("*", "%2A")

internal fun unescaped(text: String): String = runCatching { URLDecoder.decode(text.replace("+", "%2B"), "UTF-8") }.getOrDefault(text)

/** The base address of an OpenRev, path included and without a trailing slash: `https://example.com/analytics`. */
data class ServerAddress(val url: String) {
    private val uri: URI get() = URI(url)
    private val host: String get() = uri.host.orEmpty()

    /** `example.com/analytics`: what people call it. */
    val displayName: String
        get() = runCatching { IDN.toUnicode(host) }.getOrDefault(host) + (if (uri.port >= 0) ":${uri.port}" else "") + unescaped(uri.rawPath.orEmpty())

    val isLocal: Boolean get() = isLocal(host)

    /** `path` is escaped already. */
    fun appending(path: String, query: List<Pair<String, String>> = emptyList()): String =
        "$url/$path" + if (query.isEmpty()) "" else query.joinToString("&", "?") { (name, value) -> "${escaped(name)}=${escaped(value)}" }

    /** The icon of a referrer, through OpenRev, so the phone doesn't tell anyone else which sites link to you. */
    fun favicon(domain: String): String? {
        if ('.' !in domain || !domain.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '.' || it == '-' }) return null
        return appending("api/favicon/${domain.lowercase()}")
    }

    companion object {
        fun of(scheme: String, host: String, port: Int?, path: String): ServerAddress? {
            if (host.isEmpty()) return null
            val url = "$scheme://$host" + (port?.let { ":$it" } ?: "") + path
            return runCatching { URI(url) }.getOrNull()?.takeIf { !it.host.isNullOrEmpty() }?.let { ServerAddress(url) }
        }

        // Reading what people type

        /**
         * Where OpenRev could be, given what someone typed or pasted: a bare domain, an address with a path, or the address of
         * any page of the dashboard. The most specific address comes first.
         */
        fun candidates(input: String): List<ServerAddress> {
            val text = input.trim()
            if (text.isEmpty()) throw ConnectionProblem.EmptyAddress
            if (text.any { it.isWhitespace() }) throw ConnectionProblem.BadAddress
            var typedScheme: String? = null
            var rest = text
            val separator = text.indexOf("://")
            if (separator >= 0) {
                typedScheme = text.substring(0, separator).lowercase()
                if (typedScheme != "https" && typedScheme != "http") throw ConnectionProblem.BadAddress
                rest = text.substring(separator + 3)
            }
            rest = rest.substringBefore('#').substringBefore('?')
            val authority = rest.substringBefore('/')
            if ('@' in authority) throw ConnectionProblem.BadAddress
            // An IPv6 address has colons of its own.
            val end = if (authority.startsWith("[")) authority.indexOf(']') + 1 else authority.indexOf(':').let { if (it < 0) authority.length else it }
            val typedHost = authority.substring(0, end)
            val portText = authority.substring(end).removePrefix(":")
            val port = if (portText.isEmpty()) null else portText.toIntOrNull()?.takeIf { it in 1..65535 } ?: throw ConnectionProblem.BadAddress
            // Reads international names (bücher.example) too, in their ASCII form.
            val host = (if (typedHost.startsWith("[")) typedHost else runCatching { IDN.toASCII(typedHost) }.getOrNull() ?: throw ConnectionProblem.BadAddress).lowercase()
            val local = isLocal(host)
            if (host.isEmpty() || !(local || '.' in host)) throw ConnectionProblem.BadAddress

            // A key must never cross the internet unencrypted, so plain http is only for people's own networks.
            val schemes = when (typedScheme) {
                "http" -> listOf(if (local) "http" else "https")
                "https" -> listOf("https")
                else -> if (local) listOf("http", "https") else listOf("https")
            }
            val segments = rest.substring(authority.length).split('/').filter { it.isNotEmpty() }.take(6).map { escaped(unescaped(it)) }
            val found = schemes.flatMap { scheme -> (segments.size downTo 0).mapNotNull { count -> of(scheme, host, port, segments.take(count).joinToString("") { "/$it" }) } }
            if (found.isEmpty()) throw ConnectionProblem.BadAddress
            return found
        }

        /** Addresses that stay on the network the phone is on. The app sends plain http only to these. */
        fun isLocal(host: String): Boolean {
            val name = host.trim('[', ']').lowercase()
            if (name.isEmpty()) return false
            if (name == "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name == "::1") return true
            if (name.startsWith("fe80:") || (':' in name && (name.startsWith("fc") || name.startsWith("fd")))) return true
            if ('.' !in name && ':' !in name) return true
            val octets = name.split('.').map { part -> part.toIntOrNull()?.takeIf { it in 0..255 && part.all(Char::isDigit) } ?: return false }
            if (octets.size != 4) return false
            val (a, b) = octets
            return a == 127 || a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 169 && b == 254) || (a == 100 && b in 64..127)
        }
    }
}

/** `openrev://connect?url=…&code=…`: what the dashboard's QR code says. */
data class PairingLink(val address: String, val code: String) {
    companion object {
        const val SCHEME = "openrev"

        fun of(text: String): PairingLink? {
            val link = text.trim()
            val head = link.substringBefore('?')
            if (!head.trimEnd('/').equals("$SCHEME://connect", ignoreCase = true)) return null
            val query = link.substringAfter('?', "").substringBefore('#').split('&').associate { it.substringBefore('=') to unescaped(it.substringAfter('=', "")) }
            val address = query["url"]?.ifEmpty { null } ?: return null
            val code = query["code"]?.lowercase() ?: return null
            if (code.length != 40 || !code.all { it in '0'..'9' || it in 'a'..'f' }) return null
            return PairingLink(address, code)
        }
    }
}
