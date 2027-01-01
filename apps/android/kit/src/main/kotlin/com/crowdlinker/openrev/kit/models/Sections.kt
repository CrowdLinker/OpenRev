package com.crowdlinker.openrev.kit

import java.net.URLDecoder
import java.time.LocalDate
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Sections that a server brings along. The app doesn't know what they're about: it shows what the server sends, as text, and leaves
// out what it can't read. Nothing of them is kept on the device.

/**
 * Where a page, picture or button of a section is, below the connected server's own `/api/v1/sections`. Anything that could lead
 * elsewhere isn't one, so the key never goes to another address.
 */
@ConsistentCopyVisibility
data class SectionPath private constructor(private val escaped: String) {
    internal val apiPath: String get() = "sections$escaped"

    companion object {
        fun of(text: String): SectionPath? {
            if (!text.startsWith("/") || text.length > 1000 || text.any { it in "?#\\" }) return null
            val names = text.drop(1).split('/').map { part ->
                val name = runCatching { URLDecoder.decode(part.replace("+", "%2B"), "UTF-8") }.getOrNull() ?: return null
                if (name.isEmpty() || name == "." || name == ".." || name.any { it == '/' || it == '\\' || it.code < 32 || it.code == 127 || it == '\uFFFD' }) return null
                escaped(name)
            }
            return SectionPath(names.joinToString("") { "/$it" })
        }
    }
}

private fun JsonObject.path(key: String): SectionPath? = text(key)?.let(SectionPath::of)
private fun JsonObject.requiredPath(key: String): SectionPath = path(key) ?: throw UnreadableAnswer("No path")
private fun <T : Any> JsonObject.part(key: String, read: (JsonObject) -> T): T? = child(key)?.let { attempt { read(it) } }

/** A section, as it's listed. */
data class ServerSection(val id: String, val title: String, val to: SectionPath, val icon: Icon?, /** How many things are there to do. */ val badge: Int, /** What Today says about it. */ val today: SectionCard?) {
    enum class Icon(val code: String) {
        STAR("star"), CHAT("chat"), CHECK("check"), CHART("chart"), SEARCH("search"), PERSON("person"), GLOBE("globe"), BELL("bell"), LIST("list"), BULB("bulb"),
    }

    companion object {
        fun read(c: JsonObject) = ServerSection(
            id = c.required("id"), title = c.required("title"), to = c.requiredPath("to"), icon = Icon.entries.firstOrNull { it.code == c.text("icon") },
            badge = (c.count("badge") ?: 0).coerceIn(0, 999).toInt(), today = c.part("today", SectionCard::read),
        )
    }
}

enum class SectionTone(val code: String) {
    NEEDS("needs"), GOOD("good"), BAD("bad"), QUIET("quiet");

    companion object {
        fun of(code: String?): SectionTone = entries.firstOrNull { it.code == code } ?: QUIET
    }
}

data class SectionCard(
    val tone: SectionTone, val label: String?, val title: String, val text: String?, val to: SectionPath?,
    /** What the way there says. */
    val button: String?,
    /** The website it's about, when there are several. */
    val about: String?,
) : SectionBlock {
    companion object {
        fun read(c: JsonObject) = SectionCard(SectionTone.of(c.text("tone")), c.text("label"), c.required("title"), c.text("text"), c.path("to"), c.text("button"), c.text("about"))
    }
}

/** A button, and what it asks for. */
data class SectionAction(val to: SectionPath, val label: String, val style: Style, val send: Map<String, String>, val fields: List<Field>, val ask: Question?) {
    enum class Style(val code: String) { MAIN("main"), PLAIN("plain"), DANGER("danger") }
    data class Question(val title: String, val text: String?, /** What the button that does it says. */ val yes: String?)
    data class Option(val value: String, val label: String, val hint: String?)
    data class Field(
        val name: String, val kind: Kind, val label: String, /** What it starts with. */ val value: String?, /** The longest text, in characters. */ val longest: Int?,
        /** The last day. */ val latest: LocalDate?, val options: List<Option>,
    ) {
        enum class Kind(val code: String) { TEXT("text"), DATE("date"), CHOICE("choice"), SWITCH("switch") }
    }

    /** Nothing that's marked as dangerous happens with one tap, even when the server forgot to ask. */
    val asks: Boolean get() = ask != null || style == Style.DANGER

    /** What the fields start with. */
    fun startingValues(today: LocalDate): Map<String, String> = fields.associate { field ->
        field.name to when (field.kind) {
            Field.Kind.TEXT -> field.value.orEmpty()
            Field.Kind.DATE -> (field.value?.let(::day) ?: minOf(today, field.latest ?: today)).toString()
            Field.Kind.CHOICE -> (field.options.firstOrNull { it.value == field.value } ?: field.options[0]).value
            Field.Kind.SWITCH -> if (field.value == "on") "on" else "off"
        }
    }

    companion object {
        private fun day(text: String): LocalDate? = runCatching { LocalDate.parse(text) }.getOrNull()

        /** All of it or nothing: a button that leaves something out would do something else than it says. */
        fun read(c: JsonObject): SectionAction {
            fun objects(from: JsonObject, key: String) = when (val items = from[key]) {
                null, kotlinx.serialization.json.JsonNull -> emptyList()
                is JsonArray -> items.map { it.asObject() }
                else -> throw UnreadableAnswer("Not a list")
            }
            val send = when (val given = c["send"]) {
                null, kotlinx.serialization.json.JsonNull -> emptyMap()
                else -> given.asObject().mapValues { (_, value) -> (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: throw UnreadableAnswer("Not a text") }
            }
            val fields = objects(c, "fields").map { field ->
                val kind = Field.Kind.entries.firstOrNull { it.code == field.text("type") } ?: throw UnreadableAnswer("A field this app doesn't know")
                val options = if (kind == Field.Kind.CHOICE) objects(field, "options").map { Option(it.required("value"), it.required("label"), it.text("hint")) } else emptyList()
                if (kind == Field.Kind.CHOICE && options.isEmpty()) throw UnreadableAnswer("Nothing to choose from")
                Field(
                    field.required("name"), kind, field.text("label").orEmpty(), field.text("value"), if (kind == Field.Kind.TEXT) field.count("max")?.takeIf { it in 1..1_000_000 }?.toInt() else null,
                    if (kind == Field.Kind.DATE) field.text("max")?.let(::day) else null, options,
                )
            }
            val ask = when (val given = c["ask"]) {
                null, kotlinx.serialization.json.JsonNull -> null
                else -> given.asObject().let { Question(it.required("title"), it.text("text"), it.text("yes")) }
            }
            return SectionAction(c.requiredPath("to"), c.required("label"), Style.entries.firstOrNull { it.code == c.text("style") } ?: Style.PLAIN, send, fields, ask)
        }
    }
}

/** A picture of the server's, and which part of it matters. */
data class SectionPicture(
    val source: SectionPath, val width: Double, val height: Double, /** What it shows, in words. */ val label: String?,
    /** The part to show: all of it, or a part that's inside. */ val shown: Area, /** What to draw a frame around. */ val mark: Area?,
) : SectionBlock {
    /** Measured like the picture's width and height, whatever the file's own size is. */
    data class Area(val x: Double, val y: Double, val width: Double, val height: Double)

    companion object {
        private const val LARGEST = 100_000.0

        private fun area(c: JsonObject): Area {
            fun side(key: String) = c.number(key)?.takeIf { it in -LARGEST..LARGEST } ?: throw UnreadableAnswer("Not an area")
            return Area(side("x"), side("y"), side("width"), side("height")).also { if (it.width < 1 || it.height < 1) throw UnreadableAnswer("Not an area") }
        }

        fun read(c: JsonObject): SectionPicture {
            val width = c.number("width") ?: 0.0
            val height = c.number("height") ?: 0.0
            if (width !in 1.0..LARGEST || height !in 1.0..LARGEST) throw UnreadableAnswer("No size")
            val shown = c.part("show", ::area)?.takeIf { it.x >= 0 && it.y >= 0 && it.x + it.width <= width + 1 && it.y + it.height <= height + 1 }
            return SectionPicture(c.requiredPath("src"), width, height, c.text("label"), shown ?: Area(0.0, 0.0, width, height), c.part("mark", ::area))
        }
    }
}

data class SectionRow(val title: String, val text: String?, val label: Label?, val to: SectionPath?) {
    data class Label(val text: String, val tone: SectionTone)

    companion object {
        fun read(c: JsonObject) = SectionRow(c.required("title"), c.text("text"), c.part("label") { Label(it.required("text"), SectionTone.of(it.text("tone"))) }, c.path("to"))
    }
}

/** A part of a page. Others that a newer server sends are left out. */
sealed interface SectionBlock {
    enum class TextStyle(val code: String) { NORMAL("normal"), STRONG("strong"), QUIET("quiet") }

    data class Heading(val text: String) : SectionBlock
    data class Numbers(val items: List<Pair<String, String>>) : SectionBlock
    data class Words(val text: String, val style: TextStyle) : SectionBlock
    data class Points(val items: List<String>, val isNumbered: Boolean) : SectionBlock
    data class Copy(val label: String?, val text: String) : SectionBlock
    data class Lines(val rows: List<SectionRow>) : SectionBlock
    data class Actions(val items: List<SectionAction>) : SectionBlock

    companion object {
        private fun <T> some(items: List<T>): List<T> = items.ifEmpty { throw UnreadableAnswer("Nothing to show") }

        fun read(c: JsonObject): SectionBlock = when (c.text("type")) {
            "card" -> SectionCard.read(c)
            "heading" -> Heading(c.required("text"))
            "numbers" -> Numbers(some(c.list("items") { it.required("label") to it.required("value") }))
            "text" -> Words(c.required("text"), TextStyle.entries.firstOrNull { it.code == c.text("style") } ?: TextStyle.NORMAL)
            "list" -> Points(some(c.texts("items")), c.flag("numbered"))
            "copy" -> Copy(c.text("label"), c.required("text"))
            "rows" -> Lines(some(c.list("items", SectionRow::read)))
            "picture" -> SectionPicture.read(c)
            "actions" -> Actions(some(c.list("items", SectionAction::read)))
            else -> throw UnreadableAnswer("A block this app doesn't know")
        }
    }
}

data class SectionPage(val title: String?, val blocks: List<SectionBlock>) {
    /** What goes together on one card of the app. */
    data class Group(val title: String?, val blocks: List<SectionBlock>)

    /** A heading starts a group, and a card is one of its own, with its buttons. */
    val groups: List<Group> = buildList {
        var isOpen = false
        fun add(block: SectionBlock) = set(lastIndex, last().copy(blocks = last().blocks + block))
        for (block in blocks) {
            when {
                block is SectionBlock.Heading -> {
                    add(Group(block.text, emptyList()))
                    isOpen = true
                }
                block is SectionCard -> {
                    add(Group(null, listOf(block)))
                    isOpen = false
                }
                block is SectionBlock.Actions && !isOpen && isNotEmpty() -> add(block)
                else -> {
                    if (!isOpen) add(Group(null, emptyList()))
                    add(block)
                    isOpen = true
                }
            }
        }
    }

    companion object {
        fun read(json: JsonElement): SectionPage = json.asObject().let { c -> SectionPage(c.text("title"), c.list("blocks", SectionBlock::read).take(200)) }
    }
}
