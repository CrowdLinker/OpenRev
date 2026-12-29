package com.crowdlinker.openrev.views

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Endpoint
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.Granularity
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.PagedList
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.model.Sheet
import com.crowdlinker.openrev.model.advice
import com.crowdlinker.openrev.model.icon
import com.crowdlinker.openrev.model.title
import kotlin.time.Duration
import kotlinx.coroutines.delay

/** Reads `endpoint` while the caller is on screen: when it appears, changes or is refreshed, and every `interval`. */
@Composable
fun <T> Reading<T>.read(endpoint: Endpoint<T>?, every: Duration? = null): Reading.State<T> {
    val site = LocalSite.current
    val refreshes = LocalWindow.current.refreshes
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(this, endpoint, site.id, site.client.cacheId, refreshes) {
        if (endpoint == null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            read(endpoint, site.client, site.zone)
            while (every != null) {
                delay(every)
                read(endpoint, site.client, site.zone)
            }
        }
    }
    return state.collectAsState().value
}

@Composable
fun Spinner(modifier: Modifier = Modifier, size: Dp = 26.dp) =
    CircularProgressIndicator(modifier.size(size).semantics { contentDescription = "Loading" }.testTag("spinner"), palette.secondary, size / 10)

private val BannerShape = RoundedCornerShape(14.dp)

/**
 * Says when figures are old, late or missing. Nothing is shown while everything is as it should be.
 *
 * @param saysEstimated not where visitors are beside the point.
 */
@Composable
fun StatusBanner(state: Reading.State<*>, saysEstimated: Boolean = true) {
    val window = LocalWindow.current
    val formats = LocalFormats.current
    val problem = state.problem
    val loaded = state.loaded
    if (loaded != null && problem != null) {
        Row(
            Modifier.fillMaxWidth().clip(BannerShape).background(palette.card).padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite }.testTag("status"),
            Arrangement.spacedBy(10.dp), Alignment.CenterVertically,
        ) {
            Symbol(problem.icon)
            Column(Modifier.weight(1f)) {
                Text(problem.title, color = palette.primary, style = Type.footnote.medium)
                Text("Saved ${formats.ago(loaded.date, Formats.AgoStyle.WIDE)}", color = palette.secondary, style = Type.footnote)
            }
            CapsuleButton("Try again", window::refresh, look = ButtonLook.TINTED, isSmall = true)
        }
    } else if (state.isSlow) {
        Row(Modifier.fillMaxWidth().clip(BannerShape).background(palette.card).padding(12.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
            Spinner(size = 18.dp)
            Column {
                Text("Still waiting for the server…", color = palette.secondary, style = Type.footnote)
                if (state.isSaved && loaded != null) Text("Saved ${formats.ago(loaded.date, Formats.AgoStyle.WIDE)}", color = palette.secondary, style = Type.footnote)
            }
        }
    }
    loaded?.report?.range?.let { RangeNote(it.limitedFrom, isEstimated = saysEstimated && it.isEstimated) }
}

/**
 * Says that figures cover less than what was asked for, or that visitors are an estimate. A server that keeps only daily totals of
 * older days answers like that.
 */
@Composable
fun RangeNote(limitedFrom: String?, modifier: Modifier = Modifier, isEstimated: Boolean = false) {
    val text = when {
        limitedFrom != null ->
            "Only visits from ${LocalFormats.current.bucket(limitedFrom, Granularity.DAY, long = true)} on. Your OpenRev keeps daily totals of the days before."
        isEstimated -> "Visitors are an estimate: your OpenRev keeps older days as daily totals. Visits, page views, goals and revenue are exact."
        else -> return
    }
    Row(modifier.fillMaxWidth().testTag("range-note"), Arrangement.spacedBy(8.dp)) {
        Symbol(R.drawable.ic_calendar, size = 16.dp, tint = palette.secondary)
        Text(text, color = palette.secondary, style = Type.footnote)
    }
}

/** A whole screen without anything to show, and what to do about it. */
@Composable
fun Unavailable(@DrawableRes icon: Int, title: String, modifier: Modifier = Modifier, text: String? = null, action: (@Composable () -> Unit)? = null) {
    Column(modifier.fillMaxWidth().padding(24.dp), Arrangement.spacedBy(8.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Symbol(icon, size = 48.dp, tint = palette.secondary)
        Text(title, color = palette.primary, style = Type.title3.bold, textAlign = TextAlign.Center)
        if (text != null) Text(text, Modifier.widthIn(max = 420.dp), palette.secondary, style = Type.subheadline, textAlign = TextAlign.Center)
        if (action != null) Box(Modifier.padding(top = 10.dp)) { action() }
    }
}

@Composable
fun ProblemView(problem: LoadProblem, modifier: Modifier = Modifier) {
    val window = LocalWindow.current
    Unavailable(problem.icon, problem.title, modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag("problem"), problem.advice) {
        if (problem == LoadProblem.SignedOut) {
            CapsuleButton("Connect again", { window.sheet = Sheet.Connect })
        } else if (problem.isTemporary) {
            CapsuleButton("Try again", window::refresh, look = ButtonLook.TINTED)
        }
    }
}

/** Under a list that couldn't be brought up to date, or read further. */
@Composable
fun ListProblem(problem: LoadProblem, retry: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Symbol(problem.icon)
        Text(problem.title, Modifier.weight(1f), palette.primary, style = Type.footnote)
        CapsuleButton("Try again", retry, look = ButtonLook.TINTED, isSmall = true)
    }
}

/** Loading, empty and failed lists. */
@Composable
fun ListState(state: PagedList.State<*>, empty: String, @DrawableRes icon: Int, modifier: Modifier = Modifier) {
    if (state.items.isNotEmpty()) return
    val problem = state.problem
    when {
        problem != null -> ProblemView(problem, modifier)
        state.hasLoaded && !state.isLoading -> Unavailable(icon, empty, modifier)
        else -> Box(modifier.fillMaxWidth(), Alignment.Center) { Spinner() }
    }
}

/** A quiet line inside a card with nothing in it. */
@Composable
fun EmptyNote(text: String, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().heightIn(min = 72.dp), Alignment.Center) { Text(text, color = palette.secondary, style = Type.subheadline, textAlign = TextAlign.Center) }
}

/** A card's content: what loaded, a placeholder before, or what went wrong. */
@Composable
fun <T> CardContent(state: Reading.State<T>, height: Dp = 160.dp, spacing: Dp = 12.dp, content: @Composable (T) -> Unit) {
    val window = LocalWindow.current
    val value = state.value
    val problem = state.problem
    if (value != null) {
        CompositionLocalProvider(LocalCurrency provides state.currency) { Column(Modifier.outdated(state.isOutdated), Arrangement.spacedBy(spacing)) { content(value) } }
    } else if (problem != null) {
        Column(Modifier.fillMaxWidth().heightIn(min = height), Arrangement.spacedBy(4.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Symbol(problem.icon)
                Text(problem.title, color = palette.primary, style = Type.subheadline.medium)
            }
            Text(problem.advice, color = palette.secondary, style = Type.footnote, textAlign = TextAlign.Center)
            if (problem.isTemporary) {
                CapsuleButton("Try again", window::refresh, Modifier.padding(top = 6.dp), ButtonLook.TINTED, isSmall = true, isEnabled = !state.isLoading)
            }
        }
    } else {
        Column(Modifier.fillMaxWidth().heightIn(min = height).semantics { contentDescription = "Loading" }.testTag("loading"), Arrangement.spacedBy(14.dp, Alignment.CenterVertically)) {
            repeat(maxOf(1, (height / 40.dp).toInt())) { row ->
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
                    val shape = RoundedCornerShape(5.dp)
                    Box(Modifier.width(listOf(150, 110, 130, 90, 120)[row % 5].dp).heightIn(min = 12.dp).clip(shape).background(palette.quaternary))
                    Box(Modifier.width(40.dp).heightIn(min = 12.dp).clip(shape).background(palette.quaternary))
                }
            }
        }
    }
}

/** A quiet explanation below a card. */
@Composable
fun Footnote(text: String, modifier: Modifier = Modifier) = Text(text, modifier.fillMaxWidth().padding(horizontal = 4.dp), palette.secondary, style = Type.footnote, overflow = TextOverflow.Clip)
