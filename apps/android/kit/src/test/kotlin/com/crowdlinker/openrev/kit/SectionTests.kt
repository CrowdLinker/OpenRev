package com.crowdlinker.openrev.kit

import java.nio.file.Files
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SectionTests {
    /** The key goes to the connected server, and only below its sections. */
    @Test
    fun pathsStayOnTheServer() {
        for (bad in listOf("", "/", "x", "https://a.example/b", "//a.example/b", "/a//b", "/a/../b", "/a/%2e%2e/b", "/a/%2E/b", "/./a", "/a?b=c", "/a#b", "/a\\b", "/a%2Fb", "/a%5Cb", "/a%0Ab", "/a/")) {
            assertNull(bad, SectionPath.of(bad))
        }
        assertEquals("sections/one/two%20three", SectionPath.of("/one/two%20three")?.apiPath)
        assertEquals("sections/a%40b", SectionPath.of("/a@b")?.apiPath)
    }

    @Test
    fun readsAListLeniently() {
        val rows = Rows.read(
            json("""[{"id":"a","title":"Example","to":"/a","icon":"unheard","badge":"3","today":{"type":"card","title":"One","tone":"odd"}},{"id":"b","title":"No way there"},{"id":"c","title":"Away","to":"https://a.example"}]"""),
            ServerSection::read,
        )
        val one = rows.items.single()
        assertNull(one.icon)
        assertEquals(3, one.badge)
        assertEquals(SectionTone.QUIET, one.today?.tone)
    }

    @Test
    fun leavesOutWhatItDoesntKnow() {
        val page = SectionPage.read(
            json(
                """{"title":"T","blocks":[{"type":"card","title":"C","tone":"needs"},{"type":"hologram","text":"x"},
                {"type":"actions","items":[{"to":"/go","label":"Go","style":"shiny"},{"to":"/go","label":"Odd","fields":[{"name":"a","type":"dial"}]},{"to":"/go","label":"No","send":{"a":1}}]},
                {"type":"text","text":"Words"},{"type":"heading","text":"H"},{"type":"list","items":["a"],"numbered":true},{"type":"picture","src":"/p","width":0,"height":10}]}""",
            ),
        )
        assertEquals(listOf(null, null, "H"), page.groups.map { it.title })
        assertEquals(listOf(2, 1, 1), page.groups.map { it.blocks.size })
        // A button that would leave something out isn't shown.
        val action = (page.groups[0].blocks[1] as SectionBlock.Actions).items.single()
        assertEquals("Go", action.label)
        assertEquals(SectionAction.Style.PLAIN, action.style)
    }

    @Test
    fun asksBeforeDanger() {
        val action = SectionAction.read(item("""{"to":"/a","label":"Remove","style":"danger"}"""))
        assertTrue(action.asks)
        assertNull(action.ask)
    }

    @Test
    fun startsFieldsWithSense() {
        val action = SectionAction.read(
            item(
                """{"to":"/a","label":"Go","fields":[{"name":"t","type":"text","max":5},{"name":"d","type":"date","max":"2026-05-01"},
                {"name":"c","type":"choice","options":[{"value":"x","label":"X"},{"value":"y","label":"Y"}],"value":"y"},{"name":"s","type":"switch","value":"on"}]}""",
            ),
        )
        assertEquals(mapOf("t" to "", "d" to "2026-05-01", "c" to "y", "s" to "on"), action.startingValues(LocalDate.of(2026, 6, 1)))
    }

    @Test
    fun sendsAndKeepsNothing() = test {
        val asked = mutableListOf<Request>()
        val folder = Files.createTempDirectory("openrev").toFile()
        val client = Client(ServerAddress("https://a.example"), "ort_x", "me", { request ->
            asked += request
            Response(200, (if (request.method == "POST") """{"data":{"message":"Thanks"}}""" else """{"data":{"title":"T","blocks":[{"type":"text","text":"x"}]}}""").encodeToByteArray())
        }, ResponseCache(folder))
        val path = checkNotNull(SectionPath.of("/one"))
        client.load(Endpoints.sectionPage(path, "w"))
        assertEquals("https://a.example/api/v1/sections/one?websiteId=w", asked[0].url)
        val action = SectionAction.read(item("""{"to":"/one/go","label":"Go","send":{"a":"1","b":"2"},"fields":[{"name":"b","type":"text"}]}"""))
        assertEquals("Thanks", client.change(Changes.press(action, mapOf("b" to "3"), "w")))
        assertEquals("""{"a":"1","b":"3"}""", asked[1].body?.decodeToString())
        assertTrue(folder.walk().none { it.isFile })
    }
}
