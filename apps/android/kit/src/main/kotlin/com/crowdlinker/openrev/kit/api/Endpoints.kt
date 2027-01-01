package com.crowdlinker.openrev.kit

import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * A read of the API, and how its answer is understood.
 *
 * @param isPrivate the answer is never saved on the device.
 * @param isWhole `read` gets the whole answer instead of its `data`, for reports whose totals are next to their rows.
 */
class Endpoint<T>(val path: String, val query: List<Pair<String, String>> = emptyList(), val isWhole: Boolean = false, val isPrivate: Boolean = false, val read: (JsonElement) -> T) {
    override fun equals(other: Any?) = other is Endpoint<*> && other.path == path && other.query == query
    override fun hashCode() = 31 * path.hashCode() + query.hashCode()
    override fun toString() = "$path?" + query.joinToString("&") { "${it.first}=${it.second}" }

    /**
     * Whether an answer from `date` is still about the days it was asked for. "Today" from last night is yesterday, and "this
     * month" from the 31st is last month.
     */
    fun isCurrent(date: Instant, now: Instant, zone: ZoneId): Boolean {
        val then = date.day(zone)
        val today = now.day(zone)
        return when (query.firstOrNull { it.first == "period" }?.second) {
            "today", "yesterday" -> then == today
            "wtd" -> then.monday == today.monday
            "mtd" -> then.year == today.year && then.month == today.month
            "ytd" -> then.year == today.year
            else -> true
        }
    }
}

enum class BreakdownSort(val code: String) { VISITORS("visitors"), REVENUE("revenue"), CONVERSION_RATE("conversion_rate") }

enum class KeywordSort(val code: String) { CLICKS("clicks"), IMPRESSIONS("impressions"), REVENUE("revenue") }

enum class AcquisitionGroup(val dimension: ReportDimension) {
    CHANNEL(ReportDimension.CHANNEL), SOURCE(ReportDimension.SOURCE), CAMPAIGN(ReportDimension.CAMPAIGN), COUNTRY(ReportDimension.COUNTRY);

    val code: String get() = dimension.code
}

/** Something the app changes. There are only these few: everything else is done in the dashboard. */
class Change<T>(val method: String, val path: String, val query: List<Pair<String, String>>, val body: JsonObject? = null, val read: (JsonElement) -> T)

object Changes {
    private fun website(id: String?) = listOfNotNull(id?.let { "websiteId" to it })

    /** Ends a running test for good. Sending it twice does no harm. */
    fun stop(test: String, websiteId: String?) =
        Change("POST", "tests/${escaped(test)}/stop", website(websiteId)) { WebsiteTest.read(it.asObject()) }

    /** The server refuses it when somebody changed the flag since it looked like this. */
    fun turn(flag: WebsiteTest, isOn: Boolean, websiteId: String?): Change<WebsiteTest> {
        val body = buildJsonObject {
            put("on", isOn)
            flag.updatedAt?.let { put("updated_at", it.toEpochMilli()) }
        }
        return Change("PATCH", "tests/${escaped(flag.key)}", website(websiteId), body) { WebsiteTest.read(it.asObject()) }
    }

    /** A button on a page that the server brings along, with what somebody filled in. It answers what the server says to it. */
    fun press(action: SectionAction, filledIn: Map<String, String>, websiteId: String?): Change<String?> =
        Change("POST", action.to.apiPath, website(websiteId), JsonObject((action.send + filledIn).mapValues { JsonPrimitive(it.value) })) { (it as? JsonObject)?.text("message") }
}

object Endpoints {
    private fun item(name: String, value: String?): List<Pair<String, String>> = if (value == null) emptyList() else listOf(name to value)

    fun websites() = Endpoint("websites") { Rows.read(it, Website::read) }

    /** Totals, and those of the period before. A period that isn't over is compared with the same part of the last one. */
    fun overview(scope: Scope) = Endpoint("analytics/overview", scope.parameters + item("compare", "elapsed"), read = Metrics::read)

    fun timeseries(scope: Scope, by: Granularity? = null) =
        Endpoint("analytics/timeseries", scope.parameters + item("interval", by?.code)) { Rows.read(it, Point::read) }

    fun breakdown(dimension: ReportDimension, scope: Scope, sort: BreakdownSort = BreakdownSort.VISITORS, limit: Int = 100) =
        Endpoint("analytics/breakdowns/${dimension.code}", scope.parameters + item("sort", sort.code) + item("limit", "$limit")) { Rows.read(it, BreakdownRow::read) }

    fun mrr(scope: Scope, by: Granularity? = null) = Endpoint("analytics/mrr", scope.parameters + item("interval", by?.code), read = MrrReport::read)

    fun mrrBreakdown(scope: Scope, by: AcquisitionGroup) =
        Endpoint("analytics/mrr/breakdown", scope.parameters + item("group", by.code)) { Rows.read(it, MrrGroupRow::read) }

    fun lifetimeValue(scope: Scope, by: AcquisitionGroup) = Endpoint("ltv", scope.parameters + item("group", by.code)) { Rows.read(it, LifetimeValueRow::read) }

    fun funnels(websiteId: String?) = Endpoint("funnels", item("websiteId", websiteId)) { Rows.read(it, Funnel::read) }

    fun funnel(id: String, scope: Scope) = Endpoint("funnels/${escaped(id)}", scope.parameters) { Rows.read(it, FunnelResult::read) }

    fun visitors(scope: Scope, search: String = "", customersOnly: Boolean = false, goal: String? = null, limit: Int = 50, offset: Int = 0) = Endpoint(
        "visitors",
        scope.parameters + item("search", search.trim().ifEmpty { null }) + item("customers", if (customersOnly) "1" else null) + item("goal", goal) +
            item("limit", "$limit") + item("offset", if (offset > 0) "$offset" else null),
    ) { Rows.read(it, Visitor::read) }

    fun visitor(id: String, websiteId: String?) = Endpoint("visitors/${escaped(id)}", item("websiteId", websiteId), read = VisitorProfile::read)

    fun payments(scope: Scope, limit: Int = 50, offset: Int = 0) =
        Endpoint("payments", scope.parameters + item("limit", "$limit") + item("offset", if (offset > 0) "$offset" else null)) { Rows.read(it, Payment::read) }

    /** New and returning visitors, and the hours of the week in which people come and buy. */
    fun timing(scope: Scope) = Endpoint("analytics/timing", scope.parameters, read = TimingReport::read)

    fun profit(scope: Scope, by: CostGroup = CostGroup.CHANNEL, limit: Int = 100) =
        Endpoint("analytics/profit", scope.parameters + item("group", by.code) + item("limit", "$limit"), isWhole = true, read = ProfitReport::read)

    /** How many subscribers still pay after some months. `by` is one of `CostGroup.ofVisits`. */
    fun retention(scope: Scope, by: CostGroup = CostGroup.CHANNEL, limit: Int = 100) =
        Endpoint("analytics/retention", scope.parameters + item("group", by.code) + item("limit", "$limit"), isWhole = true, read = RetentionReport::read)

    /** Payments that failed, and refunds. `by` is one of `CostGroup.ofVisits`. */
    fun failedPayments(scope: Scope, by: CostGroup = CostGroup.CHANNEL, limit: Int = 100) =
        Endpoint("analytics/failed-payments", scope.parameters + item("group", by.code) + item("limit", "$limit"), isWhole = true, read = FailedReport::read)

    /** How much revenue has a source, and why the rest has none. */
    fun traced(scope: Scope) = Endpoint("analytics/traced", scope.parameters, read = TracedReport::read)

    fun realtime(websiteId: String?) = Endpoint("analytics/realtime", item("websiteId", websiteId), read = Realtime::read)

    // Reports without filters

    /** The notes on the chart. Older servers only have them in the dashboard, and answer 404. */
    fun notes(scope: Scope) = Endpoint("notes", scope.unfiltered.parameters) { Rows.read(it, Note::read) }

    /** What changed in the weeks after a note. */
    fun noteEffect(note: String, websiteId: String?) = Endpoint("notes/${escaped(note)}/effect", item("websiteId", websiteId), read = NoteEffect::read)

    /** What's wrong with the website, and whether it's up. */
    fun health(websiteId: String?) = Endpoint("analytics/health", item("websiteId", websiteId), read = HealthReport::read)

    fun speed(scope: Scope, device: DeviceKind? = null) =
        Endpoint("analytics/speed", scope.unfiltered.parameters + item("device", device?.code), read = SpeedReport::read)

    fun installs(scope: Scope, by: InstallGroup = InstallGroup.CAMPAIGN) =
        Endpoint("analytics/installs", scope.unfiltered.parameters + item("group", by.code), read = InstallReport::read)

    fun forms(websiteId: String?) = Endpoint("forms", item("websiteId", websiteId)) { Rows.read(it, FormSummary::read) }

    fun formResults(id: String, scope: Scope) = Endpoint("forms/${escaped(id)}/results", scope.unfiltered.parameters, read = FormResults::read)

    /** What single people answered. A server refuses it to people who may not read that. */
    fun formAnswers(id: String, websiteId: String?, writtenOnly: Boolean = false, before: String? = null) = Endpoint(
        "forms/${escaped(id)}/answers", item("websiteId", websiteId) + item("written", if (writtenOnly) "1" else null) + item("before", before), isWhole = true,
        read = FormAnswers::read,
    )

    /** A/B tests and feature flags. Servers before 0.6.0 only have them in the dashboard, and answer 404. */
    fun tests(websiteId: String?) = Endpoint("tests", item("websiteId", websiteId), isWhole = true, read = WebsiteTests::read)

    fun test(key: String, websiteId: String?) = Endpoint("tests/${escaped(key)}", item("websiteId", websiteId), isWhole = true, read = TestDetail::read)

    /** What was sent with a goal. Older servers only have it in the dashboard, and answer 404. */
    fun goalProperties(goal: String, scope: Scope) = Endpoint("goals/${escaped(goal)}/properties", scope.parameters) { Rows.read(it, GoalProperty::read) }

    /** Searches on Google that brought people, for websites connected to Search Console. */
    fun searchKeywords(scope: Scope, sort: KeywordSort = KeywordSort.CLICKS, limit: Int = 50) =
        Endpoint("analytics/search-keywords", scope.unfiltered.parameters + item("sort", sort.code) + item("limit", "$limit")) { Rows.read(it, Keyword::read) }

    /** Requests of AI crawlers and search engines, for websites whose server reports them. */
    fun crawlers(scope: Scope, category: CrawlerCategory? = null) =
        Endpoint("analytics/crawlers", scope.unfiltered.parameters + item("category", category?.code), read = CrawlerReport::read)

    /** The same, for the pages that AI reads and sends people to. `unvisited`: only those nobody came to. */
    fun aiPages(scope: Scope, sort: AiPage.Sort = AiPage.Sort.READS, unvisited: Boolean = false, limit: Int = 50) =
        Endpoint(
            "analytics/crawlers", scope.unfiltered.parameters + item("page_sort", sort.code) + item("unvisited", if (unvisited) "1" else null) + item("limit", "$limit"),
            read = CrawlerReport::read,
        )

    // Recordings and heatmaps. They only work with the token of a phone that may watch, and nothing of them is saved.

    /** Whether the website records, asked for with the newest one. */
    fun recordingState(websiteId: String?) =
        Endpoint("recordings", item("websiteId", websiteId) + item("period", "all") + item("limit", "1"), isWhole = true, isPrivate = true, read = RecordingState::read)

    fun recordings(scope: Scope, show: Recording.Show = Recording.Show.ALL, device: DeviceKind? = null, page: HeatmapPages.Address? = null, limit: Int = 30, offset: Int = 0) =
        Endpoint(
            "recordings", scope.unfiltered.parameters + item("show", show.code) + item("device", device?.code) + item("page", page?.let { it.id ?: it.path }) + item("limit", "$limit") + item("offset", "$offset"),
            isPrivate = true,
        ) { Rows.read(it, Recording::read) }

    /** One visitor's, whenever they were. */
    fun recordingsOf(visitor: String, websiteId: String?, limit: Int = 30, offset: Int = 0) =
        Endpoint("recordings", item("websiteId", websiteId) + item("visitor", visitor) + item("limit", "$limit") + item("offset", "$offset"), isPrivate = true) { Rows.read(it, Recording::read) }

    fun recording(id: String, websiteId: String?) = Endpoint("recordings/${escaped(id)}", item("websiteId", websiteId), isPrivate = true, read = RecordingDetail::read)
    fun heatmapPages(scope: Scope) = Endpoint("heatmaps", scope.unfiltered.parameters, isPrivate = true, read = HeatmapPages::read)

    /** Without a device it's about phones, or the device with the most page views. */
    fun heatmap(page: HeatmapPages.Address, scope: Scope, device: DeviceKind? = null) =
        Endpoint("heatmaps/page", scope.unfiltered.parameters + (if (page.id != null) item("page", page.id) else item("path", page.path)) + item("device", device?.code), isPrivate = true, read = Heatmap::read)

    /** The sections this server brings along, for this person. Most have none. */
    fun sections(websiteId: String?) = Endpoint("sections", item("websiteId", websiteId), isPrivate = true) { Rows.read(it, ServerSection::read) }
    fun sectionPage(path: SectionPath, websiteId: String?) = Endpoint(path.apiPath, item("websiteId", websiteId), isPrivate = true, read = SectionPage::read)

    /** Posts that mention the website, and what they brought. */
    fun social(scope: Scope, platform: SocialPost.Platform? = null) =
        Endpoint("analytics/social", scope.unfiltered.parameters + item("platform", platform?.code), read = SocialReport::read)
}

/** Bytes that the player asks for. They're handed on as they came, and never saved. */
class RemoteFile private constructor(internal val path: String, internal val query: List<Pair<String, String>>) {
    companion object {
        fun part(recording: String, number: Int, websiteId: String?) = RemoteFile("recordings/${escaped(recording)}/parts/$number", listOfNotNull(websiteId?.let { "websiteId" to it }))
        fun picture(of: SectionPicture, websiteId: String?) = RemoteFile(of.source.apiPath, listOfNotNull(websiteId?.let { "websiteId" to it }))
        fun picture(id: String, websiteId: String?) = RemoteFile("heatmaps/pictures/${escaped(id)}", listOfNotNull(websiteId?.let { "websiteId" to it }))
    }
}
