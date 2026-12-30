package io.github.crowdlinker.openrev

import java.io.ByteArrayOutputStream

/** The parameters of a link, in order. A repeated one keeps its place and takes the last value. */
internal typealias Parameters = Map<String, String>

private val SOURCES = setOf(
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref", "via", "source", "gclid", "gbraid", "wbraid",
    "gad_campaignid", "msclkid", "fbclid", "ttclid", "li_fat_id", "twclid", "sccid", "epik", "rdt_cid", "oppref",
)
private val AD_IDS = setOf("utm_id", "campaign_id", "ad_group_id", "ad_id")

/**
 * Reads "utm_source=x&_or_vid=…". Never fails: what can't be decoded stays as it is, as in a browser's URLSearchParams.
 */
private fun queryParameters(query: String): Parameters {
    val out = LinkedHashMap<String, String>()
    for (part in query.split('&')) {
        if (part.isNotEmpty()) out[decode(part.substringBefore('='))] = decode(part.substringAfter('=', ""))
    }
    return out
}

/** The parameters in the query of a URL. */
internal fun parametersOf(url: String): Parameters {
    val input = url.substringBefore('#')
    return if ('?' in input || '=' in input) queryParameters(input.substringAfter('?')) else emptyMap()
}

/** A screen's name as part of an address: "What's new?" isn't the start of a query. */
internal fun encodedPath(path: String): String = path.replace("%", "%25").replace("?", "%3F").replace("#", "%23")

/** An install referrer's parameters. Some installs get it encoded a second time, so there's no "=" in it. */
internal fun installReferrerParameters(referrer: String): Parameters =
    queryParameters(if ('=' in referrer) referrer else decode(referrer))

/**
 * The parameters OpenRev reads: where someone came from, and beside that the ids of an ad. An id alone says nothing, and
 * could be the app's own.
 */
internal fun campaignOf(parameters: Parameters): Parameters =
    if (parameters.keys.none { it in SOURCES }) emptyMap() else parameters.filterKeys { it in SOURCES || it in AD_IDS }

/** "?utm_source=a%26b", or nothing without parameters. */
internal fun queryString(parameters: Parameters): String =
    if (parameters.isEmpty()) "" else parameters.entries.joinToString("&", "?") { "${encode(it.key)}=${encode(it.value)}" }

private fun decode(text: String): String {
    val bytes = text.toByteArray()
    val out = ByteArrayOutputStream(bytes.size)
    var i = 0
    while (i < bytes.size) {
        val high = if (bytes[i] == '%'.code.toByte() && i + 2 < bytes.size) hex(bytes[i + 1]) else -1
        val low = if (high >= 0) hex(bytes[i + 2]) else -1
        if (low >= 0) {
            out.write(high * 16 + low)
            i += 3
        } else {
            out.write(if (bytes[i] == '+'.code.toByte()) ' '.code else bytes[i].toInt())
            i += 1
        }
    }
    return String(out.toByteArray(), Charsets.UTF_8)
}

private fun hex(byte: Byte): Int = Character.digit(byte.toInt().toChar(), 16)

private fun encode(text: String): String = buildString {
    for (byte in text.toByteArray()) {
        val c = (byte.toInt() and 0xff).toChar()
        when {
            c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c in "-_.*" -> append(c)
            c == ' ' -> append('+')
            else -> append('%').append("0123456789ABCDEF"[c.code shr 4]).append("0123456789ABCDEF"[c.code and 15])
        }
    }
}
