package com.crowdlinker.openrev.kit

import java.net.IDN
import java.net.URLDecoder
import java.net.URLEncoder

/** Escapes everything but letters, digits and `-_.`, as one part of a path or a query. */
internal fun escaped(text: String): String = URLEncoder.encode(text, "UTF-8").replace("+", "%20").replace("*", "%2A")

internal fun unescaped(text: String): String = runCatching { URLDecoder.decode(text.replace("+", "%2B"), "UTF-8") }.getOrDefault(text)

/** Escapes only what can't be in an address as it is. What's escaped already stays. */
internal fun repaired(text: String, allowed: String = "-._~!$&'()*+,;=:@"): String = buildString {
    var index = 0
    while (index < text.length) {
        val char = text[index]
        val length = if (char.isHighSurrogate() && index + 1 < text.length) 2 else 1
        val isEscape = char == '%' && index + 2 < text.length && text.substring(index + 1, index + 3).all { it.digitToIntOrNull(16) != null && it < '\u0080' }
        if (isEscape || char in 'a'..'z' || char in 'A'..'Z' || char in '0'..'9' || char in allowed) append(char) else append(escaped(text.substring(index, index + length)))
        index += length
    }
}

/**
 * The parts of an address on the web. `java.net.URI` would refuse names that people's own networks have (`my_server.local`), and
 * addresses that every browser opens.
 */
internal class WebAddress private constructor(val scheme: String, val host: String, val port: Int?, val path: String) {
    companion object {
        private val parts = Regex("""(https?)://(?:[^/?#@]*@)?(\[[0-9a-f:.]+(?:%[\w.~-]+)?]|[^/?#:@\[\]]+)(?::(\d*))?(/[^?#]*)?(?:[?#][\s\S]*)?""", RegexOption.IGNORE_CASE)
        private val name = Regex("[A-Za-z0-9._~-]+")

        /** International names (bücher.example) come back in their ASCII form. */
        fun of(text: String): WebAddress? {
            val (scheme, typedHost, portText, path) = parts.matchEntire(text)?.destructured ?: return null
            val host = if (typedHost.startsWith("[")) typedHost else runCatching { IDN.toASCII(typedHost) }.getOrNull()?.takeIf(name::matches) ?: return null
            val port = if (portText.isEmpty()) null else portText.toIntOrNull()?.takeIf { it in 1..65535 } ?: return null
            return WebAddress(scheme.lowercase(), host, port, path.split('/').joinToString("/") { repaired(it) })
        }
    }
}

/** The base address of an OpenRev, path included and without a trailing slash: `https://example.com/analytics`. */
data class ServerAddress(val url: String) {
    private val parts: WebAddress? get() = WebAddress.of(url)

    /** `example.com/analytics`: what people call it. */
    val displayName: String
        get() = parts?.run { runCatching { IDN.toUnicode(host) }.getOrDefault(host) + (port?.let { ":$it" } ?: "") + unescaped(path) } ?: url

    val isPlain: Boolean get() = parts?.scheme == "http"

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
            return if (WebAddress.of(url) == null) null else ServerAddress(url)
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
            if ('@' in rest.substringBefore('#').substringBefore('?').substringBefore('/')) throw ConnectionProblem.BadAddress
            val parts = WebAddress.of("https://$rest") ?: throw ConnectionProblem.BadAddress
            val host = parts.host.lowercase()
            if (!(isLocal(host) || '.' in host)) throw ConnectionProblem.BadAddress

            // A key and what it opens never cross a network unencrypted, also not one at home.
            val schemes = when {
                !isThisDevice(host) || typedScheme == "https" -> listOf("https")
                typedScheme == "http" -> listOf("http")
                else -> listOf("http", "https")
            }
            val segments = parts.path.split('/').filter { it.isNotEmpty() }.take(6)
            val found = schemes.flatMap { scheme ->
                (segments.size downTo 0).mapNotNull { count -> of(scheme, host, parts.port, segments.take(count).joinToString("") { "/$it" }) }
            }
            if (found.isEmpty()) throw ConnectionProblem.BadAddress
            return found
        }

        /** Whether someone meant plain http: they typed it, or the address is on their own network, where many have no certificate. */
        fun isPlain(input: String): Boolean {
            val text = input.trim()
            if (text.startsWith("http://", ignoreCase = true)) return true
            return "://" !in text && WebAddress.of("https://$text")?.let { isLocal(it.host) } == true
        }

        /** The device the app runs on: what goes there never leaves it. The app sends plain http only to this. */
        fun isThisDevice(host: String): Boolean {
            val name = host.trim('[', ']').lowercase()
            return name == "localhost" || name == "::1" || (isLocal(name) && name.startsWith("127."))
        }

        /** Addresses that stay on the network the phone is on. */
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
            val head = link.substringBefore('#').substringBefore('?')
            val host = head.substringAfter("://", "").substringBefore('/')
            if (!head.substringBefore("://").equals(SCHEME, ignoreCase = true) || !host.equals("connect", ignoreCase = true)) return null
            // The first of each name counts.
            val query = link.substringBefore('#').substringAfter('?', "").split('&').reversed()
                .associate { it.substringBefore('=') to unescaped(it.substringAfter('=', "")) }
            val address = query["url"]?.ifEmpty { null } ?: return null
            val code = query["code"]?.lowercase() ?: return null
            if (code.length != 40 || !code.all { it in '0'..'9' || it in 'a'..'f' }) return null
            return PairingLink(address, code)
        }
    }
}
