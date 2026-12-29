package com.crowdlinker.openrev.kit

import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.JsonElement

/** A read of the API, and how its answer is understood. */
class Endpoint<T>(val path: String, val query: List<Pair<String, String>> = emptyList(), val read: (JsonElement) -> T) {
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

object Endpoints {
    private fun item(name: String, value: String?): List<Pair<String, String>> = if (value == null) emptyList() else listOf(name to value)

    fun websites() = Endpoint("websites") { Rows.read(it, Website::read) }

    /** Totals, and those of the period before. A period that isn't over is compared with the same part of the last one. */
    fun overview(scope: Scope) = Endpoint("analytics/overview", scope.parameters + item("compare", "elapsed"), Metrics::read)

    fun timeseries(scope: Scope, by: Granularity? = null) =
        Endpoint("analytics/timeseries", scope.parameters + item("interval", by?.code)) { Rows.read(it, Point::read) }

    fun breakdown(dimension: ReportDimension, scope: Scope, sort: BreakdownSort = BreakdownSort.VISITORS, limit: Int = 100) =
        Endpoint("analytics/breakdowns/${dimension.code}", scope.parameters + item("sort", sort.code) + item("limit", "$limit")) { Rows.read(it, BreakdownRow::read) }

    fun mrr(scope: Scope, by: Granularity? = null) = Endpoint("analytics/mrr", scope.parameters + item("interval", by?.code), MrrReport::read)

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

    fun visitor(id: String, websiteId: String?) = Endpoint("visitors/${escaped(id)}", item("websiteId", websiteId), VisitorProfile::read)

    fun payments(scope: Scope, limit: Int = 50, offset: Int = 0) =
        Endpoint("payments", scope.parameters + item("limit", "$limit") + item("offset", if (offset > 0) "$offset" else null)) { Rows.read(it, Payment::read) }

    fun realtime(websiteId: String?) = Endpoint("analytics/realtime", item("websiteId", websiteId), Realtime::read)

    // Reports without filters

    /** The notes on the chart. Older servers only have them in the dashboard, and answer 404. */
    fun notes(scope: Scope) = Endpoint("notes", scope.unfiltered.parameters) { Rows.read(it, Note::read) }

    /** What was sent with a goal. Older servers only have it in the dashboard, and answer 404. */
    fun goalProperties(goal: String, scope: Scope) = Endpoint("goals/${escaped(goal)}/properties", scope.parameters) { Rows.read(it, GoalProperty::read) }

    /** Searches on Google that brought people, for websites connected to Search Console. */
    fun searchKeywords(scope: Scope, sort: KeywordSort = KeywordSort.CLICKS, limit: Int = 50) =
        Endpoint("analytics/search-keywords", scope.unfiltered.parameters + item("sort", sort.code) + item("limit", "$limit")) { Rows.read(it, Keyword::read) }

    /** Requests of AI crawlers and search engines, for websites whose server reports them. */
    fun crawlers(scope: Scope, category: CrawlerCategory? = null) =
        Endpoint("analytics/crawlers", scope.unfiltered.parameters + item("category", category?.code), CrawlerReport::read)

    /** Posts that mention the website, and what they brought. */
    fun social(scope: Scope, platform: SocialPost.Platform? = null) =
        Endpoint("analytics/social", scope.unfiltered.parameters + item("platform", platform?.code), SocialReport::read)
}
