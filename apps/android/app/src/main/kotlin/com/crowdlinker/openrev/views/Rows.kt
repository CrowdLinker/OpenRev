package com.crowdlinker.openrev.views

import android.content.ClipData
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.toClipEntry
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.unit.sp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Account
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.BreakdownSort
import com.crowdlinker.openrev.kit.Filter
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.NetworkTransport
import com.crowdlinker.openrev.kit.NoAnswer
import com.crowdlinker.openrev.kit.Payment
import com.crowdlinker.openrev.kit.ReportDimension
import com.crowdlinker.openrev.kit.Request
import com.crowdlinker.openrev.kit.Scope
import com.crowdlinker.openrev.kit.Visitor
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.model.DeviceName
import com.crowdlinker.openrev.model.Phrase
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.display
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.route
import com.crowdlinker.openrev.model.sourceName
import com.crowdlinker.openrev.model.summary
import com.crowdlinker.openrev.model.text
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Icons of websites, kept in memory only: a list of who links to someone must not stay on the device after them. */
object Icons {
    private val transport = NetworkTransport(20)
    private val images = LruCache<String, Bitmap>(200)
    private val missing = java.util.Collections.synchronizedSet(HashSet<String>())
    private val locks = List(8) { Mutex() }

    fun known(url: String): Bitmap? = images.get(url)

    /** Two rows with the same icon ask once. */
    suspend fun load(url: String): Bitmap? = locks[Math.floorMod(url.hashCode(), locks.size)].withLock {
        known(url)?.let { return it }
        if (url in missing) return null
        val response = try {
            transport.send(Request(url))
        } catch (_: NoAnswer) {
            return null
        }
        val image = if (response.status == 200) withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(response.body, 0, response.body.size) } else null
        if (image == null) missing.add(url) else images.put(url, image)
        image
    }
}

private val Dp.fixed: androidx.compose.ui.unit.TextUnit
    @Composable
    get() = with(LocalDensity.current) { this@fixed.toSp() }

/** A site's icon, through the person's own OpenRev, or its first letter. */
@Composable
fun SiteIcon(domain: String?, name: String, modifier: Modifier = Modifier, size: Dp = 22.dp) {
    val account = LocalSite.current.account
    // The demo's websites don't exist, and the demo never touches the network.
    val url = if (account.kind == Account.Kind.DEMO) null else domain?.let(account.address::favicon)
    val image by produceState(url?.let(Icons::known), url) { value = url?.let { Icons.load(it) } }
    val shape = modifier.size(size).clip(RoundedCornerShape(size * 0.24f)).clearAndSetSemantics {}
    val known = image
    if (known != null) {
        Image(known.asImageBitmap(), null, shape)
    } else {
        Box(shape.background(namedColor(name).gradient()), Alignment.Center) {
            Text(name.firstOrNull()?.uppercase() ?: "•", color = Color.White, style = Type.caption.copy(fontSize = (size * 0.56f).fixed, lineHeight = (size * 0.7f).fixed, fontWeight = FontWeight.Bold))
        }
    }
}

@Composable
fun Avatar(name: String, size: Dp = 36.dp) {
    val initials = name.split(' ').filter { it.isNotEmpty() }.take(2).joinToString("") { String(Character.toChars(it.codePointAt(0))) }.uppercase()
    Box(Modifier.size(size).clip(CircleShape).background(namedColor(name).gradient()).clearAndSetSemantics {}, Alignment.Center) {
        Text(initials, color = Color.White, style = Type.caption.copy(fontSize = (size * 0.38f).fixed, lineHeight = (size * 0.5f).fixed, fontWeight = FontWeight.SemiBold), maxLines = 1)
    }
}

/** Whether rows of a breakdown have a picture. */
val ReportDimension.hasIcons: Boolean
    get() = when (this) {
        ReportDimension.CHANNEL, ReportDimension.SOURCE, ReportDimension.REFERRER, ReportDimension.COUNTRY, ReportDimension.REGION, ReportDimension.CITY, ReportDimension.DEVICE -> true
        else -> false
    }

/** The picture of a breakdown's row. */
@Composable
fun RowIcon(dimension: ReportDimension, row: BreakdownRow) {
    Box(Modifier.size(24.dp).clearAndSetSemantics {}, Alignment.Center) {
        when (dimension) {
            ReportDimension.CHANNEL -> Box(Modifier.size(10.dp).background(palette.channel(row.value), CircleShape))
            ReportDimension.SOURCE, ReportDimension.REFERRER ->
                if (row.isUnattributed || row.value.isEmpty()) {
                    Symbol(if (row.isUnattributed) R.drawable.ic_question else R.drawable.ic_direct, size = 18.dp, tint = palette.secondary)
                } else {
                    SiteIcon(if (dimension == ReportDimension.REFERRER) row.value else row.meta, row.value)
                }
            ReportDimension.COUNTRY -> Flag(row.value)
            ReportDimension.REGION, ReportDimension.CITY -> Flag(row.meta)
            ReportDimension.DEVICE -> Symbol(DeviceName.icon(row.value), tint = palette.secondary)
            else -> {}
        }
    }
}

@Composable
fun Flag(country: String?, modifier: Modifier = Modifier, spoken: String = "") {
    Text(Formats.flag(country), modifier.clearAndSetSemantics { if (spoken.isNotEmpty()) contentDescription = spoken }, style = TextStyle(fontSize = 17.sp), maxLines = 1, softWrap = false)
}

@Composable
private fun currency(): String = LocalCurrency.current ?: LocalSite.current.currency

private fun BreakdownRow.amount(sort: BreakdownSort): Double = when (sort) {
    BreakdownSort.VISITORS -> visitors.toDouble()
    BreakdownSort.REVENUE -> maxOf(0.0, revenue ?: 0.0)
    BreakdownSort.CONVERSION_RATE -> conversionRate ?: 0.0
}

/**
 * A breakdown's row: its share as a bar behind the name, visitors, and revenue when there is any.
 *
 * @param showsDetails a second line with everything else that's known.
 */
@Composable
fun BreakdownRowView(dimension: ReportDimension, row: BreakdownRow, largest: Double, sort: BreakdownSort, showsMoney: Boolean, showsDetails: Boolean, modifier: Modifier = Modifier) {
    val formats = LocalFormats.current
    val currency = currency()
    val large = isLargeText
    val revenue = row.revenue
    val rate = row.conversionRate
    val details = if (!showsDetails) emptyList() else buildList {
        row.completions?.takeIf { dimension == ReportDimension.GOAL }?.let { add(if (it == 1L) "Once" else "${formats.count(it)} times") }
        if (dimension != ReportDimension.GOAL && dimension != ReportDimension.OUTBOUND && !row.isUnattributed) {
            row.bounceRate?.let { add("${formats.percent(it, 0)} bounce") }
            row.sessionDuration?.takeIf { it > 0 }?.let { add(formats.duration(it)) }
        }
        if (showsMoney) {
            row.customers?.takeIf { it > 0 }?.let { add(Phrase.customers(it, formats)) }
            row.revenuePerVisitor?.takeIf { it > 0 && !row.isUnattributed }?.let { add("${formats.money(it, currency)} per visitor") }
        }
    }
    val title = dimension.display(row.value, formats)
    val spoken = buildList {
        add(title)
        if (sort == BreakdownSort.CONVERSION_RATE && rate != null) add("${formats.percent(rate)} conversion")
        add(Phrase.visitors(row.visitors, formats, compact = false))
        if (showsMoney && revenue != null) add(formats.money(revenue, currency))
        addAll(details)
    }.joinToString(", ")

    @Composable
    fun name() = Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        if (dimension.hasIcons) RowIcon(dimension, row)
        val isAddress = dimension == ReportDimension.PAGE || dimension == ReportDimension.ENTRY_PAGE || dimension == ReportDimension.EXIT_PAGE || dimension == ReportDimension.OUTBOUND
        Text(if (isAddress) address(title) else title, color = palette.primary, style = Type.subheadline, maxLines = if (large) 3 else 1, overflow = if (isAddress && !large) TextOverflow.MiddleEllipsis else TextOverflow.Ellipsis)
    }

    @Composable
    fun figures() = Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
        if (sort == BreakdownSort.CONVERSION_RATE && rate != null) Text(formats.percent(rate), color = palette.secondary, style = Type.subheadline.digits, maxLines = 1)
        if (showsMoney && revenue != null && (revenue != 0.0 || sort == BreakdownSort.REVENUE)) {
            Text(formats.money(revenue, currency), color = palette.money, style = Type.subheadline.medium.digits, maxLines = 1)
        }
        Text(formats.count(row.visitors), Modifier.widthIn(min = 44.dp), palette.primary, style = Type.subheadline.medium.digits, maxLines = 1, textAlign = if (large) TextAlign.Start else TextAlign.End)
    }

    Box(modifier.fillMaxWidth().clearAndSetSemantics { contentDescription = spoken }) {
        ShareBar(if (largest > 0) row.amount(sort) / largest else 0.0, if (sort == BreakdownSort.VISITORS) palette.brand else palette.money)
        Column(Modifier.fillMaxWidth().padding(8.dp), Arrangement.spacedBy(2.dp)) {
            if (large) {
                name()
                figures()
            } else {
                SplitRow(end = { figures() }) { name() }
            }
            if (details.isNotEmpty()) FactsLine(details, Type.footnote.digits, Modifier.padding(start = if (dimension.hasIcons && !large) 34.dp else 0.dp))
        }
    }
}

/** An address stays in one piece between words that are written from right to left: `/docs`, not `docs/`. */
@Composable
fun address(text: String): String = if (LocalLayoutDirection.current == LayoutDirection.Rtl) "\u2066$text\u2069" else text

/** Lets rows reach 8 further to both sides than the text above them, so that their bars begin before their names. */
fun Modifier.reachingOut(by: Dp = 8.dp): Modifier = layout { view, constraints ->
    val more = by.roundToPx()
    val placed = view.measure(constraints.offset(horizontal = 2 * more))
    layout(maxOf(0, placed.width - 2 * more), placed.height) { placed.place(-more, 0) }
}

/** Rows that open the same reports for one of them. Holding one offers more. */
@Composable
fun BreakdownRows(
    dimension: ReportDimension, rows: List<BreakdownRow>, filters: List<Filter>, showsMoney: Boolean, sort: BreakdownSort = BreakdownSort.VISITORS, showsDetails: Boolean = false,
) {
    val settings = LocalSettings.current
    val go = LocalGo.current
    val haptics = LocalHapticFeedback.current
    val largest = rows.maxOfOrNull { it.amount(sort) } ?: 0.0
    Column(Modifier.reachingOut(), Arrangement.spacedBy(2.dp)) {
        for (row in rows) {
            val filter = Filter(dimension, row.value)
            // The server takes ten filters: a row that would be the eleventh leads nowhere.
            val leadsSomewhere = !row.isUnattributed && settings.filters(filters + filter).size <= Scope.MAXIMUM_FILTERS
            var isOpen by remember(row.id) { mutableStateOf(false) }
            Box {
                val action = if (!leadsSomewhere) Modifier else Modifier.clip(RoundedCornerShape(8.dp)).combinedClickable(
                    onLongClickLabel = "More",
                    onLongClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        isOpen = true
                    },
                ) { go(Route.Segment(filters + filter)) }
                Box(action.testTag("row")) { BreakdownRowView(dimension, row, largest, sort, showsMoney, showsDetails) }
                FilterActions(filter, filters, isOpen) { isOpen = false }
            }
        }
    }
}

/**
 * What else can be done with a row.
 *
 * @param route what led to this screen counts too.
 */
@Composable
private fun FilterActions(filter: Filter, route: List<Filter>, isOpen: Boolean, close: () -> Unit) {
    val settings = LocalSettings.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    fun add(match: Filter.Match) {
        val new = filter.copy(match = match)
        if (new !in settings.filters && settings.filters(route + new).size <= Scope.MAXIMUM_FILTERS) settings.filters += new
        close()
    }
    Menu(isOpen, close) {
        DropdownMenuItem({ Text("Show only this everywhere") }, { add(Filter.Match.IS) }, leadingIcon = { Symbol(R.drawable.ic_filter) })
        DropdownMenuItem({ Text("Leave this out everywhere") }, { add(Filter.Match.IS_NOT) }, leadingIcon = { Symbol(R.drawable.ic_minus) })
        val value = filter.values.firstOrNull().orEmpty()
        if (value.isNotEmpty()) {
            DropdownMenuItem(
                { Text("Copy") },
                {
                    scope.launch { clipboard.setClipEntry(ClipData.newPlainText(value, value).toClipEntry()) }
                    close()
                },
                leadingIcon = { Symbol(R.drawable.ic_copy) },
            )
        }
    }
}

/** A person's row: a picture, two lines, and something at the end. */
@Composable
fun PersonRow(name: String, detail: String, modifier: Modifier = Modifier, badge: (@Composable () -> Unit)? = null, end: @Composable () -> Unit) {
    SplitRow(modifier.semantics(mergeDescendants = true) {}, end = end) {
        Avatar(name)
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(name, Modifier.weight(1f, fill = false), palette.primary, style = Type.subheadline.medium, maxLines = if (isLargeText) 2 else 1, overflow = TextOverflow.Ellipsis)
                badge?.invoke()
            }
            Text(detail, color = palette.secondary, style = Type.footnote, maxLines = if (isLargeText) 3 else 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** A sale, a renewal or a refund. */
@Composable
fun PaymentRow(payment: Payment, modifier: Modifier = Modifier, showsDate: Boolean = false) {
    val formats = LocalFormats.current
    val zone = LocalSite.current.zone
    val origin = buildList {
        add(
            when (payment.kind) {
                Payment.Kind.RENEWAL -> "Renewal"
                Payment.Kind.REFUND -> "Refund"
                Payment.Kind.NEW -> payment.summary ?: "New sale"
            },
        )
        (payment.origin.sourceName ?: payment.origin.channel)?.let { add("from $it") }
    }
    PersonRow(payment.customer ?: "Someone", origin.joinToString(" · "), modifier) {
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(1.dp)) {
            val color = when (payment.kind) {
                Payment.Kind.REFUND -> palette.red
                Payment.Kind.NEW -> palette.money
                Payment.Kind.RENEWAL -> palette.primary
            }
            Text(formats.money(payment.revenue, payment.revenueCurrency ?: currency(), Formats.MoneyStyle.REGULAR), color = color, style = Type.subheadline.semibold.digits, maxLines = 1)
            Text(if (showsDate) formats.shortDay(payment.date, zone) else formats.time(payment.date, zone), color = palette.secondary, style = Type.footnote, maxLines = 1)
        }
    }
}

/** Payments that open their visitor, when one is known. */
@Composable
fun PaymentLinks(payments: List<Payment>, showsDate: (Payment) -> Boolean) {
    val go = LocalGo.current
    Column(Modifier.reachingOut()) {
        for (payment in payments) {
            val id = payment.visitorId
            val open = if (id == null) Modifier else Modifier.clip(RoundedCornerShape(10.dp)).combinedClickable { go(Route.Visitor(id, payment.customer.orEmpty())) }
            PaymentRow(payment, open.testTag("payment").padding(horizontal = 8.dp, vertical = 6.dp), showsDate(payment))
        }
    }
}
