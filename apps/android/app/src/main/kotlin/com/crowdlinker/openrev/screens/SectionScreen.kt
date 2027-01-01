package com.crowdlinker.openrev.screens

import android.content.ClipData
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.toClipEntry
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.Changes
import com.crowdlinker.openrev.kit.Endpoints
import com.crowdlinker.openrev.kit.LoadProblem
import com.crowdlinker.openrev.kit.Reading
import com.crowdlinker.openrev.kit.RemoteFile
import com.crowdlinker.openrev.kit.SectionAction
import com.crowdlinker.openrev.kit.SectionBlock
import com.crowdlinker.openrev.kit.SectionCard
import com.crowdlinker.openrev.kit.SectionPage
import com.crowdlinker.openrev.kit.SectionPath
import com.crowdlinker.openrev.kit.SectionPicture
import com.crowdlinker.openrev.kit.SectionRow
import com.crowdlinker.openrev.kit.SectionTone
import com.crowdlinker.openrev.kit.start
import com.crowdlinker.openrev.model.Route
import com.crowdlinker.openrev.model.advice
import com.crowdlinker.openrev.model.keep
import com.crowdlinker.openrev.model.title
import com.crowdlinker.openrev.views.AppSheet
import com.crowdlinker.openrev.views.Badge
import com.crowdlinker.openrev.views.BarButton
import com.crowdlinker.openrev.views.BarIcon
import com.crowdlinker.openrev.views.ButtonLook
import com.crowdlinker.openrev.views.CapsuleButton
import com.crowdlinker.openrev.views.Card
import com.crowdlinker.openrev.views.CardContent
import com.crowdlinker.openrev.views.CardShape
import com.crowdlinker.openrev.views.DayRow
import com.crowdlinker.openrev.views.EmptyNote
import com.crowdlinker.openrev.views.Fact
import com.crowdlinker.openrev.views.Facts
import com.crowdlinker.openrev.views.Form
import com.crowdlinker.openrev.views.FormRow
import com.crowdlinker.openrev.views.FormSection
import com.crowdlinker.openrev.views.HiddenInRecents
import com.crowdlinker.openrev.views.Line
import com.crowdlinker.openrev.views.LinkRow
import com.crowdlinker.openrev.views.LocalGo
import com.crowdlinker.openrev.views.LocalSite
import com.crowdlinker.openrev.views.LocalWindow
import com.crowdlinker.openrev.views.PlainField
import com.crowdlinker.openrev.views.Question
import com.crowdlinker.openrev.views.ReportPage
import com.crowdlinker.openrev.views.SheetBar
import com.crowdlinker.openrev.views.Spinner
import com.crowdlinker.openrev.views.SplitRow
import com.crowdlinker.openrev.views.Symbol
import com.crowdlinker.openrev.views.TextAction
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.digits
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.crowdlinker.openrev.views.reachingOut
import com.crowdlinker.openrev.views.read
import com.crowdlinker.openrev.views.semibold
import com.crowdlinker.openrev.views.title
import java.time.LocalDate
import kotlin.math.max
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// Sections that a server brings along. Everything they say is shown as text, never as anything that runs or leads out of the app,
// and nothing of them is kept on the device.

private val SectionTone.color: Color
    @Composable get() = when (this) {
        SectionTone.NEEDS -> palette.brand
        SectionTone.GOOD -> palette.money
        SectionTone.BAD -> palette.red
        SectionTone.QUIET -> palette.secondary
    }

/** What the server said to a button. */
private class Said(val text: String, val isProblem: Boolean)

@Composable
fun SectionScreen(path: SectionPath, title: String) {
    val window = LocalWindow.current
    val state = keep("section") { Reading<SectionPage>() }.read(Endpoints.sectionPage(path, LocalSite.current.websiteId))
    var said by keep("said") { mutableStateOf<Said?>(null) }
    val answered = { answer: Said ->
        said = answer
        // Also after a problem: it can be different by now.
        window.refresh()
    }
    HiddenInRecents()
    ReportPage(state, state.value?.title ?: title, "section") {
        said?.let { SaidNote(it) { said = null } }
        val page = state.value
        if (page == null) {
            Card { CardContent(state, 320.dp) {} }
        } else {
            if (page.groups.isEmpty()) Card { EmptyNote("Nothing here right now.") }
            for (group in page.groups) GroupCard(group, answered)
        }
    }
}

@Composable
private fun SaidNote(said: Said, close: () -> Unit) {
    val color = if (said.isProblem) palette.orange else palette.money
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(color.copy(alpha = 0.12f)).padding(start = 14.dp).semantics { liveRegion = LiveRegionMode.Polite },
        Arrangement.spacedBy(10.dp), Alignment.CenterVertically,
    ) {
        Symbol(if (said.isProblem) R.drawable.ic_warning else R.drawable.ic_check_circle, tint = color)
        Text(said.text, Modifier.weight(1f).padding(vertical = 14.dp).testTag("section-said"), palette.primary, style = Type.subheadline)
        BarIcon(R.drawable.ic_clear, "Close", close, tint = palette.secondary)
    }
}

/** What goes together, on a card like the reports'. */
@Composable
private fun GroupCard(group: SectionPage.Group, answered: (Said) -> Unit) {
    val first = group.blocks.firstOrNull() as? SectionCard
    val edge = first?.tone?.takeIf { it == SectionTone.NEEDS || it == SectionTone.BAD }?.color
    Card(group.title, if (edge == null) Modifier else Modifier.border(1.dp, edge.copy(alpha = 0.5f), CardShape)) {
        for (block in group.blocks) BlockView(block, answered)
    }
}

@Composable
private fun BlockView(block: SectionBlock, answered: (Said) -> Unit) {
    when (block) {
        is SectionCard -> CardBlock(block)
        // A group has its heading already.
        is SectionBlock.Heading -> Text(block.text, color = palette.primary, style = Type.headline)
        is SectionBlock.Numbers -> Facts(block.items.map { Fact(it.first, it.second) }, width = 120.dp)
        is SectionBlock.Words -> Text(
            block.text, color = if (block.style == SectionBlock.TextStyle.QUIET) palette.secondary else palette.primary,
            style = when (block.style) {
                SectionBlock.TextStyle.NORMAL -> Type.subheadline
                SectionBlock.TextStyle.STRONG -> Type.subheadline.semibold
                SectionBlock.TextStyle.QUIET -> Type.footnote
            },
        )
        is SectionBlock.Points -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            block.items.forEachIndexed { index, item ->
                Row(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(8.dp)) {
                    Text(if (block.isNumbered) "${index + 1}." else "•", if (block.isNumbered) Modifier else Modifier.clearAndSetSemantics {}, palette.secondary, style = Type.subheadline.digits)
                    Text(item, color = palette.primary, style = Type.subheadline)
                }
            }
        }
        is SectionBlock.Copy -> CopyBlock(block)
        is SectionBlock.Lines -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            block.rows.forEachIndexed { index, row ->
                if (index > 0) Line()
                val to = row.to
                if (to != null) Column(Modifier.reachingOut()) { LinkRow(Route.Section(to, row.title), Modifier.testTag("section-row")) { RowBlock(row) } } else Box(Modifier.padding(vertical = 6.dp)) { RowBlock(row) }
            }
        }
        is SectionPicture -> PictureBlock(block)
        is SectionBlock.Actions -> Box(Modifier.fillMaxWidth(), Alignment.Center) {
            Column(Modifier.widthIn(max = 420.dp), Arrangement.spacedBy(10.dp)) { for (action in block.items) ActionBlock(action, answered) }
        }
    }
}

@Composable
private fun CardBlock(card: SectionCard) {
    val go = LocalGo.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val about = card.about
        val label = card.label
        if (label != null || about != null) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (label != null) Badge(label, card.tone.color)
                if (about != null) Text(about, color = palette.secondary, style = Type.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Text(card.title, Modifier.semantics { heading() }, palette.primary, style = Type.title3)
        card.text?.let { Text(it, color = palette.secondary, style = Type.subheadline) }
        card.to?.let { to -> TextAction(card.button ?: "Open", { go(Route.Section(to, card.title)) }, Modifier.testTag("section-open"), Type.subheadline.medium) }
    }
}

@Composable
private fun RowBlock(row: SectionRow) {
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
        Text(row.title, color = palette.primary, style = Type.subheadline.medium)
        row.label?.let { Badge(it.text, it.tone.color) }
        row.text?.let { Text(it, color = palette.secondary, style = Type.footnote) }
    }
}

@Composable
private fun CopyBlock(block: SectionBlock.Copy) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copies by remember { mutableIntStateOf(0) }
    LaunchedEffect(copies) {
        if (copies == 0) return@LaunchedEffect
        delay(2_000)
        copies = 0
    }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(palette.fill).padding(12.dp), Arrangement.spacedBy(8.dp)) {
        block.label?.let { Text(it, color = palette.secondary, style = Type.footnote) }
        SelectionContainer { Text(block.text, color = palette.primary, style = Type.subheadline) }
        CapsuleButton(
            if (copies > 0) "Copied" else "Copy",
            {
                copies += 1
                scope.launch { clipboard.setClipEntry(ClipData.newPlainText(block.label ?: "OpenRev", block.text).toClipEntry()) }
            },
            Modifier.testTag("section-copy"), ButtonLook.TINTED, isSmall = true,
        )
    }
}

/** A picture, or the part of it that matters, with a frame around what it's about. */
@Composable
private fun PictureBlock(picture: SectionPicture) {
    val site = LocalSite.current
    val refreshes = LocalWindow.current.refreshes
    var image by remember(picture) { mutableStateOf<ImageBitmap?>(null) }
    var hasFailed by remember(picture) { mutableStateOf(false) }
    LaunchedEffect(picture, refreshes) {
        val found = try {
            val data = site.client.file(RemoteFile.picture(picture, site.websiteId))
            withContext(Dispatchers.Default) { smallEnough(data) }
        } catch (_: LoadProblem) {
            null
        }
        if (found != null) image = found.asImageBitmap() else hasFailed = image == null
    }
    val shown = picture.shown
    val red = palette.red
    val shape = RoundedCornerShape(12.dp)
    Box(
        Modifier.fillMaxWidth().wrapContentWidth().widthIn(max = 640.dp).aspectRatio((shown.width / shown.height).toFloat().coerceIn(0.1f, 20f)).clip(shape).background(palette.fill)
            .clearAndSetSemantics {
                contentDescription = picture.label ?: "Picture"
                role = Role.Image
            },
        Alignment.Center,
    ) {
        val image = image
        if (image != null) {
            Canvas(Modifier.fillMaxSize()) {
                val scale = size.width / shown.width.toFloat()
                withTransform({ translate(-shown.x.toFloat() * scale, -shown.y.toFloat() * scale) }) {
                    drawImage(image, dstSize = IntSize((picture.width * scale).roundToInt(), (picture.height * scale).roundToInt()), filterQuality = FilterQuality.Medium)
                    picture.mark?.let { mark ->
                        val room = 6.dp.toPx()
                        drawRoundRect(
                            red, Offset(mark.x.toFloat() * scale - room, mark.y.toFloat() * scale - room), Size(mark.width.toFloat() * scale + 2 * room, mark.height.toFloat() * scale + 2 * room),
                            CornerRadius(room), Stroke(3.dp.toPx()),
                        )
                    }
                }
            }
        } else if (hasFailed) {
            Text("The picture couldn't be loaded.", Modifier.padding(16.dp), palette.secondary, style = Type.footnote)
        } else {
            Spinner()
        }
    }
}

/** A picture that's larger than a screen can show isn't worth the memory. */
private fun smallEnough(data: ByteArray): Bitmap? {
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(data, 0, data.size, options)
    options.inJustDecodeBounds = false
    options.inSampleSize = 1
    while (options.outWidth / options.inSampleSize > 4096 || options.outHeight / options.inSampleSize > 8192) options.inSampleSize *= 2
    return BitmapFactory.decodeByteArray(data, 0, data.size, options)
}

// Buttons

@Composable
private fun ActionBlock(action: SectionAction, answered: (Said) -> Unit) {
    val site = LocalSite.current
    val scope = rememberCoroutineScope()
    var isAsking by remember { mutableStateOf(false) }
    var isFilling by remember { mutableStateOf(false) }
    var isBusy by remember { mutableStateOf(false) }

    fun press(values: Map<String, String>) {
        if (isBusy) return
        isBusy = true
        scope.launch {
            val said = try {
                Said(site.client.change(Changes.press(action, values, site.websiteId)) ?: "Done.", false)
            } catch (problem: LoadProblem) {
                // It's done, and only the words are missing.
                if (problem == LoadProblem.Unreadable) Said("Done.", false) else Said(problem.words ?: "${problem.title}. ${problem.advice}", true)
            }
            isBusy = false
            answered(said)
        }
    }

    val isMain = action.style == SectionAction.Style.MAIN
    val color = if (action.style == SectionAction.Style.DANGER) palette.red else palette.brand
    Box(
        Modifier.fillMaxWidth().clip(CircleShape).background(if (isMain) color else color.copy(alpha = 0.12f)).clickable(!isBusy, role = Role.Button) {
            if (action.fields.isNotEmpty()) isFilling = true else if (action.asks) isAsking = true else press(emptyMap())
        }.testTag("section-action").heightIn(min = 50.dp).padding(horizontal = 20.dp, vertical = 8.dp),
        Alignment.Center,
    ) { if (isBusy) Spinner(size = 22.dp) else Text(action.label, color = if (isMain) Color.White else color, style = Type.headline, textAlign = TextAlign.Center) }
    if (isAsking) AskFirst(action, { isAsking = false }) { press(emptyMap()) }
    if (isFilling) FieldsSheet(action, { isFilling = false }, ::press)
}

/** The server's own words for what went wrong. */
private val LoadProblem.words: String?
    get() = when (this) {
        is LoadProblem.NotAllowed -> text
        is LoadProblem.NotFound -> text
        is LoadProblem.Server -> text
        else -> null
    }

/** The question before a button does something. */
@Composable
private fun AskFirst(action: SectionAction, close: () -> Unit, go: () -> Unit) {
    val ask = action.ask
    Question(
        ask?.title ?: action.label, if (ask == null) "Are you sure?" else ask.text.orEmpty(), ask?.yes ?: action.label, if (action.style == SectionAction.Style.DANGER) palette.red else palette.brand, close, go,
    )
}

/** What a button needs to know first. */
@Composable
private fun FieldsSheet(action: SectionAction, onClose: () -> Unit, go: (Map<String, String>) -> Unit) {
    val zone = LocalSite.current.zone
    val values = remember { mutableStateMapOf<String, String>().apply { putAll(action.startingValues(LocalDate.now(zone))) } }
    var isAsking by remember { mutableStateOf(false) }
    AppSheet(onClose, isTall = false) { close ->
        val finish = {
            val filled = values.toMap()
            close()
            go(filled)
        }
        SheetBar(action.label, { BarButton("Cancel", close) }, { BarButton("Go on", { if (action.asks) isAsking = true else finish() }, Modifier.testTag("section-go"), isMain = true) })
        Form { for (field in action.fields) FieldView(field, values[field.name].orEmpty()) { values[field.name] = it } }
        if (isAsking) AskFirst(action, { isAsking = false }, finish)
    }
}

@Composable
private fun FieldView(field: SectionAction.Field, value: String, change: (String) -> Unit) {
    when (field.kind) {
        SectionAction.Field.Kind.TEXT -> FormSection(field.label.ifEmpty { null }) {
            FormRow { PlainField(value, { change(field.longest?.let(it::take) ?: it) }, "", Modifier.testTag("field-${field.name}"), field.label, action = ImeAction.Default, lines = 8) }
        }
        SectionAction.Field.Kind.DATE -> FormSection {
            val day = runCatching { LocalDate.parse(value) }.getOrElse { LocalDate.now() }
            DayRow(field.label, day, field.latest ?: LocalDate.now().plusYears(10)) { change(it.toString()) }
        }
        SectionAction.Field.Kind.CHOICE -> FormSection(field.label.ifEmpty { null }) {
            field.options.forEachIndexed { index, option ->
                if (index > 0) Line(start = 16.dp)
                val isChosen = option.value == value
                FormRow(Modifier.semantics(mergeDescendants = true) { selected = isChosen }, { change(option.value) }) {
                    SplitRow(end = { if (isChosen) Symbol(R.drawable.ic_check, tint = palette.brand) }) {
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(option.label, color = palette.primary, style = Type.body)
                            option.hint?.let { Text(it, color = palette.secondary, style = Type.footnote) }
                        }
                    }
                }
            }
        }
        SectionAction.Field.Kind.SWITCH -> FormSection {
            Row(
                Modifier.fillMaxWidth().toggleable(value == "on", role = Role.Switch) { change(if (it) "on" else "off") }.heightIn(min = 50.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                Arrangement.spacedBy(16.dp), Alignment.CenterVertically,
            ) {
                Text(field.label, Modifier.weight(1f), palette.primary, style = Type.body)
                Switch(value == "on", null)
            }
        }
    }
}
