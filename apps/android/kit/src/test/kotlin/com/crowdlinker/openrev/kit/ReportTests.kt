package com.crowdlinker.openrev.kit

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ReportTests {
    private fun metrics(text: String) = Metrics.read(json(text))

    @Test fun numbersFromEveryDatabase() {
        val metrics = metrics("""{"visitors":"12","sessions":13.0,"pageviews":14,"bounce_rate":"0.5","revenue":"4200","refunds":800,"payments":5}""")
        assertEquals(12L, metrics.visitors)
        assertEquals(13L, metrics.sessions)
        assertEquals(0.5, metrics.bounceRate, 0.0)
        assertEquals(1000.0, metrics.averageOrder!!, 0.0)
    }

    /** What isn't a number in Swift isn't one here: Java also reads `12f` and ` 12 `. */
    @Test fun numbersThatArent() {
        for (text in listOf("\"12f\"", "\"12d\"", "\" 12 \"", "\"NaN\"", "\"Infinity\"", "\"\"", "null", "[1]")) assertNull(text, item("""{"n":$text}""").number("n"))
        assertEquals(1.0, item("""{"n":true}""").number("n")!!, 0.0)
        assertEquals(-3L, item("""{"n":-2.5}""").count("n"))
        assertEquals(0L, item("""{"n":0.49999999999999994}""").count("n"))
        assertEquals(4503599627370497, item("""{"n":4503599627370497}""").count("n"))
    }

    /** Numbers in custom properties look the way the server wrote them. */
    @Test fun numbersAsText() {
        val properties = item("""{"p":{"a":12,"b":12345678.5,"c":0.0005,"d":true,"e":"","f":null,"g":[1],"h":1e20,"i":1.5e-7,"j":"text"}}""").properties("p")
        assertEquals(mapOf("a" to "12", "b" to "12345678.5", "c" to "0.0005", "d" to "true", "h" to "1e+20", "i" to "1.5e-07", "j" to "text"), properties)
    }

    @Test fun missingRevenueIsNotZero() {
        val metrics = metrics("""{"visitors":3}""")
        assertNull(metrics.revenue)
        assertNull(metrics.conversionRate)
        assertNull(metrics.averageOrder)
        assertThrows(UnreadableAnswer::class.java) { metrics("{}") }
    }

    @Test fun enormousNumbers() {
        assertEquals(Long.MAX_VALUE, metrics("""{"visitors":1e300}""").visitors)
    }

    @Test fun anonymousNamesMatchTheDashboard() {
        // What visitorName() in src/dashboard/lib/format.ts returns for them.
        assertEquals("Lucky Koala", VisitorName.of("9381c42b-b95a-4d8d-af03-9652c89b9c8b", null, null))
        assertEquals("Eager Tiger", VisitorName.of("ecc28322-fc58-4afc-a947-7a4ca2c877bf", null, null))
        assertEquals("Bright Tiger", VisitorName.of("visitor-é", null, null))
        assertEquals("Ada", VisitorName.of("x", "Ada", "a@example.com"))
        assertEquals("a@example.com", VisitorName.of("x", null, "a@example.com"))
    }

    @Test fun queries() {
        val filter = Filter(ReportDimension.PAGE, Filter.Match.CONTAINS, listOf("/a+b"))
        val scope = Scope("a", Period.Custom(date("2026-02-10"), date("2026-02-01"))).filtered(filter).filtered(filter)
        assertEquals(1, scope.filters.size)
        val query = Endpoints.overview(scope).query
        assertEquals(
            mapOf(
                "websiteId" to "a", "from" to "2026-02-01", "to" to "2026-02-10", "filters" to """[{"dim":"page","op":"contains","values":["/a+b"]}]""", "compare" to "elapsed",
            ),
            query.toMap(),
        )
        assertEquals(5, query.size)
        var full = Scope(null, Period.Today)
        for (i in 0 until 20) full = full.filtered(Filter(ReportDimension.PAGE, "$i"))
        assertEquals(Scope.MAXIMUM_FILTERS, full.filters.size)
    }

    @Test fun days() {
        assertEquals("2027-01-01", date("2026-12-31").plusDays(1).toString())
        assertEquals(LocalDate.of(2026, 12, 22), day("2026-12-22T15:00"))
        assertEquals(LocalDate.of(2026, 1, 5), day("2026-1-5"))
        assertNull(day("nonsense"))
        assertNull(day("2026-13-01"))
        assertNull(day("2026-12"))
        assertTrue(Granularity.HOUR in Period.Custom(date("2026-01-01"), date("2026-01-31")).granularities)
        assertFalse(Granularity.HOUR in Period.Custom(date("2026-01-01"), date("2026-02-01")).granularities)
    }

    /** A server without `compare=elapsed` compares a morning with all of yesterday. */
    @Test fun comparesOnlyWhatCanBeCompared() {
        fun report(hours: Long, elapsed: Boolean): Report<Metrics> {
            val range = """"range":{"period":"x","from":0,"to":${hours * 3_600_000},"interval":"hour","timezone":"UTC"}"""
            val previous = """"previous":{"visitors":100}""" + if (elapsed) ""","previous_range":{"from":-86400000,"to":-50000000}""" else ""
            return overview("""{"data":{"visitors":10},$range,$previous}""")
        }
        val morning = seconds(10L * 3600)
        val after = seconds(24L * 3600)
        assertNull(report(24, false).comparable(morning))
        assertEquals(100L, report(24, true).comparable(morning)?.visitors)
        assertEquals(100L, report(24, false).comparable(after)?.visitors)
        // A few hours of a month hardly matter, half a week does.
        assertEquals(100L, report(24 * 30, false).comparable(seconds(29.4 * 86400))?.visitors)
        assertNull(report(24 * 7, false).comparable(seconds(3L * 86400)))
    }

    /** A range without its end is still one that isn't over. */
    @Test fun rangesWithoutTheirTimes() {
        val report = overview("""{"data":{"visitors":1},"range":{},"previous":{"visitors":100}}""")
        assertNotNull(report.range)
        assertNull(report.comparable(Instant.now()))
        for (zone in listOf("Pacific/Kiritimati", "America/Los_Angeles")) report.range!!.to.day(ZoneId.of(zone))
        val odd = overview("""{"data":{"visitors":1},"range":{"from":-1e300,"to":1e300},"previous":{"visitors":100}}""")
        assertNull(odd.comparable(Instant.now()))
    }

    @Test fun todayFromLastNightIsYesterday() {
        val zone = ZoneId.of("Asia/Tokyo")
        val morning = seconds(1_790_120_000L)
        val lastNight = morning.minusSeconds(14 * 3600)
        for (period in listOf(Period.Today, Period.Yesterday)) {
            val endpoint = Endpoints.overview(Scope("a", period))
            assertTrue(endpoint.isCurrent(morning.minusSeconds(60), morning, zone))
            assertFalse(endpoint.isCurrent(lastNight, morning, zone))
        }
        assertTrue(Endpoints.overview(Scope("a", Period.Last30Days)).isCurrent(lastNight, morning, zone))
    }

    /** "This month" from the 31st is last month, and so on. */
    @Test fun periodsBeginAnew() {
        fun check(period: Period, then: String, now: String, isCurrent: Boolean) = assertEquals(
            "$period, $then, $now", isCurrent, Endpoints.overview(Scope("a", period)).isCurrent(date(then).start(utc), date(now).start(utc), utc),
        )
        check(Period.WeekToDate, "2026-12-20", "2026-12-21", false)
        check(Period.WeekToDate, "2026-12-21", "2026-12-27", true)
        check(Period.WeekToDate, "2026-12-31", "2027-01-03", true)
        check(Period.MonthToDate, "2026-11-30", "2026-12-01", false)
        check(Period.MonthToDate, "2026-12-01", "2026-12-31", true)
        check(Period.MonthToDate, "2025-12-05", "2026-12-05", false)
        check(Period.YearToDate, "2026-12-31", "2027-01-01", false)
        check(Period.YearToDate, "2026-01-01", "2026-12-31", true)
    }

    /** The overview has its currency among the figures. */
    @Test fun findsTheCurrency() {
        assertEquals("EUR", overview("""{"data":{"visitors":1,"currency":"EUR"}}""").currency)
        assertEquals("JPY", Report.read(json("""{"data":[],"currency":"JPY"}""")) { Rows.read(it, Point::read) }.currency)
    }

    /** A goal's name can have a colon, and an address has to survive it. */
    @Test fun goalsInPaths() {
        val germany = Filter(ReportDimension.COUNTRY, "DE")
        val trial = Filter(ReportDimension.GOAL, "trial:pro")
        val scope = Scope("a", Period.Today, listOf(germany, trial))
        assertEquals("goals/trial%3Apro%2F%C3%A4/properties", Endpoints.goalProperties("trial:pro/ä", scope).path)
        assertEquals(listOf(germany), scope.without(trial).filters)
        assertEquals(listOf(germany), scope.copy(filters = listOf(trial, germany, trial)).without(trial).filters)
        assertFalse(Endpoints.notes(scope).query.any { it.first == "filters" })
    }

    /** A newer server may know platforms and crawlers this app doesn't. */
    @Test fun discoveryFromAnotherVersion() {
        val social = SocialReport.read(
            json(
                """
                {"summary":{"mentions":2,"x":{"mentions":1,"visits":"9","credited_visits":4,"revenue":100,"credited_revenue":50}},
                 "posts":[{"platform":"myspace","id":"1"},{"platform":"x","id":2,"url":"javascript:alert(1)","created_at":1700000000000,"links":["/"],"views":null}],"profiles":[]}
                """,
            ),
        )
        val post = social.posts.single()
        assertNull(post.url)
        assertEquals("x:2", post.id)
        assertEquals(listOf("/"), post.links)
        assertNull(post.views)
        assertNull(post.revenue)
        assertEquals(9L, social.summary.x?.visits)
        assertNull(social.summary.hackerNews)
        assertEquals(50.0, social.summary.creditedRevenue!!, 0.0)
        assertNull(SocialReport.read(json("""{"summary":{"x":{"visits":1}}}""")).summary.creditedRevenue)
        val crawlers = CrawlerReport.read(
            json("""{"summary":{"hits":3,"ai_training":3},"timeseries":[],"crawlers":[{"name":"NewBot","category":"ai_shopping","hits":3}],"pages":[]}"""),
        )
        assertNull(crawlers.crawlers[0].category)
        assertEquals(3L, crawlers.summary.byCategory[CrawlerCategory.TRAINING])
        assertNull(crawlers.summary.revenueFromAI)
        assertEquals("https://example.com/post", Note.read(item("""{"id":"n","ts":1700000000000,"text":"Hi","url":"https://example.com/post"}""")).url)
    }

    /** Links that Java's own reader refuses, but browsers open. */
    @Test fun links() {
        fun link(text: String) = item("""{"url":"$text"}""").link("url")
        assertEquals("https://my_blog.example.com/a%20b%7Cc?q=%7B1%7D#top", link("https://my_blog.example.com/a b|c?q={1}#top"))
        assertEquals("HTTP://example.com", link("HTTP://example.com"))
        assertEquals("https://example.com/%C3%A9?a=b%20c", link("https://example.com/é?a=b%20c"))
        for (bad in listOf("ftp://example.com", "https://", "https:///path", "example.com", "intent://x#Intent;end", "https://two words.com", "")) assertNull(bad, link(bad))
    }

    @Test fun daysToPay() {
        fun days(payments: String) = VisitorProfile.read(
            json("""{"visitor":{"id":"v"},"sessions":[{"id":"b","started_at":200000000},{"id":"a","started_at":100000000}],"payments":[$payments],"events":[]}"""),
        ).daysToPay
        assertNull(days(""))
        assertEquals(2L, days("""{"id":"r","ts":390000000,"kind":"renewal","revenue":1},{"id":"p","ts":300000000,"kind":"new","revenue":1}"""))
        assertEquals(0L, days("""{"id":"p","ts":100000001,"kind":"new","revenue":1}"""))
    }

    @Test fun notesOnTheChart() {
        val points = Rows.read(json("""[{"date":"2026-01-01","start":1000,"visitors":1},{"date":"2026-01-02","start":2000,"visitors":1}]"""), Point::read).items
        fun index(time: Double) = points.indexOf(seconds(time), seconds(3L))
        assertNull(index(0.5))
        assertEquals(0, index(1.0))
        assertEquals(0, index(1.9))
        assertEquals(1, index(2.5))
        assertNull(index(3.0))
    }

    /** Time zones with names that Java only knows on request. */
    @Test fun timeZones() {
        assertEquals("Asia/Tokyo", zone("Asia/Tokyo")?.id)
        assertEquals("-05:00", zone("EST")?.id)
        assertNull(zone("Mars/Base"))
    }
}
