package com.crowdlinker.openrev.views

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.R
import kotlinx.coroutines.launch

// Sheets and forms, in the shape of the iPhone's: a title between two actions, and groups of rows.

/**
 * A sheet from the bottom. What `content` gets closes it.
 *
 * @param isTall it opens over the whole height; others open as high as they need, or half.
 * @param mayClose whether it can be swiped away.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppSheet(onClose: () -> Unit, isTall: Boolean = true, mayClose: Boolean = true, content: @Composable ColumnScope.(close: () -> Unit) -> Unit) {
    val state = rememberBottomSheetState(
        SheetValue.Hidden, if (isTall) setOf(SheetValue.Hidden, SheetValue.Expanded) else setOf(SheetValue.Hidden, SheetValue.PartiallyExpanded, SheetValue.Expanded), { mayClose },
    )
    val scope = rememberCoroutineScope()
    val close: () -> Unit = remember(onClose) {
        {
            scope.launch { state.hide() }.invokeOnCompletion { onClose() }
        }
    }
    ModalBottomSheet(
        onClose, sheetState = state, sheetMaxWidth = 640.dp, shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp), containerColor = palette.page, contentColor = palette.primary,
        tonalElevation = 0.dp, dragHandle = { Grabber() }, contentWindowInsets = { WindowInsets(0) },
    ) {
        Column(Modifier.semantics { testTagsAsResourceId = true }.fillMaxWidth().then(if (isTall) Modifier.fillMaxHeight(0.96f) else Modifier).imePadding()) { content(close) }
    }
}

@Composable
private fun Grabber() = Box(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 2.dp), Alignment.Center) {
    Box(Modifier.size(36.dp, 5.dp).background(palette.tertiary, CircleShape))
}

@Composable
fun SheetBar(title: String, leading: (@Composable () -> Unit)? = null, trailing: (@Composable () -> Unit)? = null) {
    Box(Modifier.fillMaxWidth().padding(horizontal = 8.dp).heightIn(min = 52.dp)) {
        Text(title, Modifier.align(Alignment.Center).padding(horizontal = 80.dp).semantics { heading() }, palette.primary, style = Type.headline, textAlign = TextAlign.Center)
        Box(Modifier.align(Alignment.CenterStart)) { leading?.invoke() }
        Box(Modifier.align(Alignment.CenterEnd)) { trailing?.invoke() }
    }
}

@Composable
fun BarButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, isMain: Boolean = false, isEnabled: Boolean = true, color: Color = palette.brand) {
    Box(
        modifier.clip(CircleShape).clickable(isEnabled, role = Role.Button, onClick = onClick).alpha(if (isEnabled) 1f else 0.35f)
            .defaultMinSize(minHeight = 44.dp).padding(horizontal = 8.dp),
        Alignment.Center,
    ) { Text(text, color = color, style = if (isMain) Type.headline else Type.body, maxLines = 1) }
}

@Composable
fun BarIcon(@DrawableRes icon: Int, label: String, onClick: () -> Unit, modifier: Modifier = Modifier, tint: Color = palette.brand) {
    Box(modifier.size(48.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onClick).semantics { contentDescription = label }, Alignment.Center) {
        Symbol(icon, size = 24.dp, tint = tint)
    }
}

/** A menu under what opens it. */
@Composable
fun Menu(isOpen: Boolean, close: () -> Unit, content: @Composable ColumnScope.() -> Unit) =
    DropdownMenu(isOpen, close, Modifier.semantics { testTagsAsResourceId = true }, shape = RoundedCornerShape(18.dp), content = content)

/** The scrolling part of a sheet. */
@Composable
fun Form(modifier: Modifier = Modifier, spacing: Dp = 22.dp, content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp).navigationBarsPadding(), Arrangement.spacedBy(spacing),
        content = content,
    )
}

@Composable
fun FormSection(header: String? = null, footer: String? = null, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
        if (header != null) Text(header, Modifier.padding(horizontal = 16.dp).semantics { heading() }, palette.secondary, style = Type.subheadline.semibold)
        Column(Modifier.fillMaxWidth().clip(CardShape).background(palette.card), content = content)
        if (footer != null) Text(footer, Modifier.padding(horizontal = 16.dp), palette.secondary, style = Type.footnote)
    }
}

/** A row of a form. With `onClick`, all of it reacts. */
@Composable
fun FormRow(modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, isEnabled: Boolean = true, content: @Composable () -> Unit) {
    Box(
        modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(isEnabled, role = Role.Button, onClick = onClick) else Modifier)
            .alpha(if (isEnabled) 1f else 0.4f).heightIn(min = 50.dp).padding(horizontal = 16.dp, vertical = 10.dp),
        Alignment.CenterStart,
    ) { content() }
}

/** An action in a form. */
@Composable
fun FormAction(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, @DrawableRes icon: Int? = null, color: Color = palette.brand) {
    FormRow(modifier, onClick) {
        Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
            if (icon != null) Symbol(icon, size = 22.dp, tint = color)
            Text(text, color = color, style = Type.body)
        }
    }
}

/** A name and its value. */
@Composable
fun FormValue(title: String, value: String) {
    FormRow(Modifier.semantics(mergeDescendants = true) {}) {
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
            Text(title, Modifier.widthIn(max = 200.dp), palette.primary, style = Type.body)
            Text(value, Modifier.weight(1f), palette.secondary, style = Type.body, textAlign = TextAlign.End)
        }
    }
}

/** Plain text to type, without a frame of its own. The screens hold the text, which the newer kind of field wants to do itself. */
@Suppress("DEPRECATION")
@Composable
fun PlainField(
    text: String, change: (String) -> Unit, prompt: String, modifier: Modifier = Modifier, label: String = prompt, type: KeyboardType = KeyboardType.Text, action: ImeAction = ImeAction.Done,
    isSecret: Boolean = false, lines: Int = 1, submit: () -> Unit = {},
) {
    BasicTextField(
        text, change, modifier.fillMaxWidth().semantics { contentDescription = label }, textStyle = Type.body.copy(color = palette.primary), singleLine = lines == 1, maxLines = lines,
        keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = type, imeAction = action),
        keyboardActions = KeyboardActions { submit() }, visualTransformation = if (isSecret) PasswordVisualTransformation() else VisualTransformation.None, cursorBrush = SolidColor(palette.brand),
        decorationBox = { field ->
            Box(contentAlignment = Alignment.CenterStart) {
                if (text.isEmpty()) Text(prompt, color = palette.secondary, style = Type.body, maxLines = 1)
                field()
            }
        },
    )
}

/** @param modifier for the text itself, which is what takes the keyboard. */
@Composable
fun SearchField(text: String, change: (String) -> Unit, prompt: String, modifier: Modifier = Modifier) {
    Row(
        Modifier.fillMaxWidth().clip(CircleShape).background(if (palette.isDark) palette.card else palette.floating).heightIn(min = 48.dp).padding(start = 14.dp, end = 4.dp),
        Arrangement.spacedBy(10.dp), Alignment.CenterVertically,
    ) {
        Symbol(R.drawable.ic_search, size = 22.dp)
        PlainField(text, change, prompt, modifier.weight(1f), action = ImeAction.Search)
        if (text.isNotEmpty()) BarIcon(R.drawable.ic_clear, "Clear", { change("") }, Modifier.widthIn(max = 44.dp), palette.secondary)
    }
}
