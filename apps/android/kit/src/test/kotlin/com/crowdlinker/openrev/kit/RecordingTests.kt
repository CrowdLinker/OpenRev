package com.crowdlinker.openrev.kit

import com.crowdlinker.openrev.kit.demo.DemoTransport
import java.nio.file.Files
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordingTests {
    private val folder = Files.createTempDirectory("openrev").toFile()
    private val asked = mutableListOf<Request>()
    private val demo = DemoTransport()
    private val client = Client(DemoTransport.address, "ort_x", "me", { request -> asked += request; demo.send(request) }, ResponseCache(folder))
    private val scope = Scope("demo-lumen", Period.Last7Days)

    /** What the privacy page says: nothing of a recording is ever on the device. */
    @Test
    fun savesNothing() = runBlocking {
        val list = client.load(Endpoints.recordings(scope))
        val one = list.value.items.first()
        client.load(Endpoints.recordingState("demo-lumen"))
        client.load(Endpoints.recordingsOf(one.visitorId!!, "demo-lumen"))
        client.load(Endpoints.recording(one.id, "demo-lumen"))
        client.file(RemoteFile.part(one.id, 1, "demo-lumen"))
        client.load(Endpoints.heatmapPages(scope))
        val map = client.load(Endpoints.heatmap(HeatmapPages.Address("/"), scope))
        client.file(RemoteFile.picture(map.value.pictureId!!, "demo-lumen"))
        assertEquals(emptyList<String>(), folder.walk().filter { it.isFile }.map { it.name }.toList())
        assertNull(client.saved(Endpoints.recordings(scope)))
        // Other answers are.
        client.load(Endpoints.forms("demo-lumen"))
        assertNotNull(client.saved(Endpoints.forms("demo-lumen")))
        assertTrue(folder.walk().any { it.isFile })
    }

    @Test
    fun demoHasThreeVisits() = runBlocking {
        suspend fun count(show: Recording.Show = Recording.Show.ALL, device: DeviceKind? = null, page: HeatmapPages.Address? = null) = client.load(Endpoints.recordings(scope, show, device, page)).value.items.size
        assertEquals(3, count())
        assertEquals(3, count(device = DeviceKind.MOBILE))
        assertEquals(0, count(device = DeviceKind.DESKTOP))
        assertEquals(1, count(Recording.Show.PAID))
        assertEquals(1, count(Recording.Show.LEFT))
        assertEquals(1, count(Recording.Show.TROUBLE))
        assertTrue(count(page = HeatmapPages.Address("/pricing")) in 1..3)
        val paid = client.load(Endpoints.recordings(scope, Recording.Show.PAID)).value.items.single()
        assertEquals(4900.0, paid.revenue)
        // Its person is somebody in this demo, who has the recording too.
        val person = client.load(Endpoints.visitor(paid.visitorId!!, "demo-lumen")).value
        assertTrue(person.payments.isNotEmpty())
        assertEquals(listOf(paid.id), client.load(Endpoints.recordingsOf(paid.visitorId!!, "demo-lumen")).value.items.map { it.id })
        val detail = client.load(Endpoints.recording(paid.id, "demo-lumen")).value
        assertEquals(4, detail.parts)
        assertEquals(4900.0, detail.recording.revenue)
        for (part in 1..detail.parts) assertEquals("gzip", 0x1f.toByte(), client.file(RemoteFile.part(paid.id, part, "demo-lumen"))[0])
    }

    /** Servers after 0.6.0 name a page by an id, as its address may have an email address in it. */
    @Test
    fun asksForAPageByItsId() = runBlocking {
        val pages = HeatmapPages.read(json("""{"data":{"on":true,"pages":[{"id":"aB-_9","path":"/bye/[email]","page_views":61},{"path":"/pricing","page_views":5}]}}""").asObject().getValue("data")).pages
        assertEquals(listOf(HeatmapPages.Address("/bye/[email]", "aB-_9"), HeatmapPages.Address("/pricing")), pages.map { it.address })
        for (page in pages) runCatching { client.load(Endpoints.heatmap(page.address, scope)) }
        val (byId, byPath) = asked.map { it.url.substringAfter('?').split('&') }
        assertTrue("$byId", "page=aB-_9" in byId && byId.none { it.startsWith("path=") })
        assertTrue("$byPath", byPath.any { it.startsWith("path=") } && byPath.none { it.startsWith("page=") })
        asked.clear()
        for (page in pages) client.load(Endpoints.recordings(scope, page = page.address))
        assertEquals(listOf("page=aB-_9", "page=%2Fpricing"), asked.map { it.url.substringAfter('?').split('&').single { item -> item.startsWith("page=") } })
    }

    @Test
    fun demoHasHeatmaps() = runBlocking {
        val pages = client.load(Endpoints.heatmapPages(scope)).value
        assertTrue(pages.isOn)
        assertEquals(listOf("/", "/pricing", "/features"), pages.pages.map { it.address.path })
        val phone = client.load(Endpoints.heatmap(HeatmapPages.Address("/pricing"), scope)).value
        assertEquals(DeviceKind.MOBILE, phone.device)
        assertEquals(860L, phone.views)
        assertEquals(1480L, phone.devices[DeviceKind.DESKTOP])
        assertNull(client.load(Endpoints.heatmap(HeatmapPages.Address("/features"), scope, DeviceKind.DESKTOP)).value.pictureId)
        assertFalse(client.load(Endpoints.heatmapPages(Scope("demo-fable", Period.Last7Days))).value.isOn)
        assertFalse(client.load(Endpoints.recordingState("demo-fable")).value.isOn)
    }
}
