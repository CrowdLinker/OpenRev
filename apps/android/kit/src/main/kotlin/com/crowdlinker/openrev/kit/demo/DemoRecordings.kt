package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.Response
import com.crowdlinker.openrev.kit.child
import com.crowdlinker.openrev.kit.number
import com.crowdlinker.openrev.kit.text
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The demo's recordings and heatmaps: files that come with the player. Their times are milliseconds from now. */
internal class DemoRecordings(private val website: String, private val now: Long, /** Who a recording is about, in this demo. */ private val visitor: (recording: JsonObject) -> String?) {
    private fun file(name: String): ByteArray? = javaClass.classLoader?.getResourceAsStream("openrev-player-demo/$website/$name")?.use { it.readBytes() }
    private fun json(name: String): JsonObject? = file(name)?.let { kotlinx.serialization.json.Json.parseToJsonElement(it.decodeToString()) as? JsonObject }

    private val times = setOf("started_at", "ended_at", "ts", "taken_at")

    private fun current(json: JsonElement): JsonElement = when (json) {
        is JsonObject -> {
            val known = json.text("visitor_id")?.startsWith("demo-") == true
            JsonObject(json.mapValues { (key, value) ->
                when {
                    key in times && value is JsonPrimitive -> JsonPrimitive(now + (json.number(key) ?: 0.0).toLong())
                    key == "visitor_id" && known -> JsonPrimitive(visitor(json))
                    else -> current(value)
                }
            })
        }
        is JsonArray -> JsonArray(json.map(::current))
        else -> json
    }

    private fun ok(json: JsonElement) = Response(200, json.toString().encodeToByteArray(), mapOf("Content-Type" to "application/json"))
    private val missing = Response(404, """{"status":"error","error":{"code":404,"message":"This recording was deleted"}}""".encodeToByteArray())
    private fun bytes(name: String) = file(name)?.let { Response(200, it, mapOf("Content-Type" to "application/octet-stream")) } ?: missing

    /** Only letters, digits and `-`: these become names of files. */
    private fun safe(name: String): String = name.filter { it.isLetterOrDigit() || it == '-' }

    fun answer(path: List<String>, query: Map<String, String>): Response = when {
        path == listOf("recordings") -> list(query)
        path.size == 2 && path[0] == "recordings" -> json("recordings/${safe(path[1])}.json")?.let { ok(current(it)) } ?: missing
        path.size == 4 && path[0] == "recordings" && path[2] == "parts" -> bytes("recordings/${safe(path[1])}-${safe(path[3])}.gz")
        path == listOf("heatmaps") -> ok(json("heatmaps.json") ?: buildJsonObject { put("status", "success"); put("data", buildJsonObject { put("on", false); put("pages", JsonArray(emptyList())) }) })
        path == listOf("heatmaps", "page") -> heatmap(query)
        path.size == 3 && path[0] == "heatmaps" && path[1] == "pictures" -> bytes("pictures/${safe(path[2])}.gz")
        else -> missing
    }

    private fun list(query: Map<String, String>): Response {
        val all = json("recordings.json")
            ?: return ok(buildJsonObject { put("status", "success"); put("on", false); put("more", false); put("data", JsonArray(emptyList())) })
        fun JsonObject.has(key: String) = this[key]?.toString().let { it == "true" || (it?.toDoubleOrNull() ?: 0.0) > 0 }
        val from = when (query["period"]) {
            // Every one is from the last few hours: only "yesterday" can leave them out.
            "yesterday" -> Long.MAX_VALUE
            else -> Long.MIN_VALUE
        }
        val found = (all["data"] as JsonArray).map { current(it) as JsonObject }.filter { item ->
            val page = query["page"]
            (query["visitor"] == null || item.text("visitor_id") == query["visitor"]) && (query["device"] == null || item.text("device") == query["device"]) &&
                (page == null || pages(item.text("id").orEmpty()).contains(page)) && (query["visitor"] != null || (item.number("started_at") ?: 0.0) >= from) &&
                when (query["show"]) {
                    "paid" -> item.has("paid")
                    "left" -> item.has("checkout") && !item.has("paid")
                    "checkout" -> item.has("checkout")
                    "goal" -> item.has("goals")
                    "errors" -> item.has("errors")
                    "trouble" -> item.has("errors") || item.has("rage_clicks") || item.has("dead_clicks")
                    else -> true
                }
        }
        val offset = query["offset"]?.toIntOrNull() ?: 0
        val limit = query["limit"]?.toIntOrNull() ?: 30
        return ok(JsonObject(all + mapOf("data" to JsonArray(found.drop(offset).take(limit)), "more" to JsonPrimitive(found.size > offset + limit))))
    }

    private fun pages(id: String): List<String> = ((json("recordings/${safe(id)}.json")?.child("data")?.get("events") as? JsonArray).orEmpty()).mapNotNull { (it as? JsonObject)?.text("path") }

    private fun heatmap(query: Map<String, String>): Response {
        val path = query["path"].orEmpty()
        val page = if (path == "/") "home" else safe(path.trim('/').replace('/', '-'))
        fun of(device: String) = json("heatmaps/$page-$device.json")
        query["device"]?.let { device ->
            of(device)?.let { return ok(current(it)) }
            // A page nobody saw on this device.
            val other = (of("mobile") ?: of("desktop"))?.child("data") ?: return missing
            val none = mapOf("device" to JsonPrimitive(device), "page_views" to buildJsonObject { put("all", 0) }, "places" to JsonArray(emptyList()), "picture" to kotlinx.serialization.json.JsonNull)
            return ok(buildJsonObject { put("status", "success"); put("data", JsonObject(other + none)) })
        }
        return (of("mobile") ?: of("desktop"))?.let { ok(current(it)) } ?: missing
    }
}
