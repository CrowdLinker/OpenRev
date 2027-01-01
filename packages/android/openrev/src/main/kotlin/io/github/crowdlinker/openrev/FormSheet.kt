package io.github.crowdlinker.openrev

import android.app.Activity
import android.app.Application
import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.Window
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.CheckBox
import android.widget.CompoundButton
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.ScrollView
import android.widget.TextView

/** A form in a sheet at the bottom of the screen. Made of the system's own views, so that an app needs no library for it. */
internal class FormSheet(
    private val activity: Activity,
    private val form: Form,
    private val send: (answers: List<FormAnswer>, completed: Boolean) -> Unit,
    private val onDone: (FormResult) -> Unit,
    private var step: Int = 0,
    private val given: MutableList<FormAnswer> = mutableListOf(),
    /** What they picked and wrote for the question on the screen. */
    private val picked: MutableList<String> = mutableListOf(),
    private var written: String = "",
) {
    private val dark = form.theme == "dark" ||
        form.theme == "auto" && activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val paint = (if (dark) form.darkPaint else form.lightPaint).map(Color::parseColor)
    private val accent = paint[0]
    private val area = paint[1]
    private val ink = paint[2]
    private val card = if (dark) 0xff1c1c1f.toInt() else Color.WHITE
    private val dialog = Dialog(activity, if (dark) android.R.style.Theme_Material_Dialog_NoActionBar else android.R.style.Theme_Material_Light_Dialog_NoActionBar)
    private val context: Context = dialog.context
    private val strong = if (dark) 0xfff4f4f5.toInt() else 0xff18181b.toInt()
    private val minor = if (dark) 0xffb0b0b8.toInt() else 0xff52525b.toInt()
    private val line = if (dark) 0xff7d7d87.toInt() else 0xff8a8a93.toInt()
    private val sheet = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }

    fun show() {
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setContentView(AtMost(context).apply { addView(sheet, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)) })
        // A tap beside it, maybe by accident, doesn't throw away what they wrote.
        dialog.setCanceledOnTouchOutside(false)
        dialog.window?.apply {
            setBackgroundDrawable(GradientDrawable().apply { setColor(card); cornerRadius = dp(18).toFloat() })
            decorView.setPadding(0, 0, 0, 0)
            // A card with some space around it: the window ends above the navigation bar, where the app shows through.
            setLayout(minOf(activity.resources.displayMetrics.widthPixels - dp(16), dp(560)), WRAP_CONTENT)
            setGravity(Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
            attributes = attributes.apply { y = dp(8) }
            setWindowAnimations(android.R.style.Animation_InputMethod)
            @Suppress("DEPRECATION") // The new way needs Android 11.
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        val watcher = Watcher()
        activity.application.registerActivityLifecycleCallbacks(watcher)
        dialog.setOnDismissListener {
            if (watcher.moving) return@setOnDismissListener
            activity.application.unregisterActivityLifecycleCallbacks(watcher)
            val answered = step == form.questions.size
            if (!answered && given.isNotEmpty()) send(given, false)
            onDone(if (answered) FormResult.ANSWERED else FormResult.CLOSED)
        }
        draw()
        dialog.show()
    }

    private fun draw() {
        sheet.removeAllViews()
        val question = form.questions.getOrNull(step)
        // A screen reader says what is asked next.
        if (Build.VERSION.SDK_INT >= 28) sheet.accessibilityPaneTitle = question?.title ?: form.words["thanks"]
        val close = label(CLOSE, 24f, minor).apply {
            gravity = Gravity.CENTER
            contentDescription = form.words["close"]
            pressable { dialog.dismiss() }
        }
        val top = LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPaddingRelative(dp(20), dp(6), dp(6), 0)
        }
        val bar = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = form.questions.size
            progress = step + 1
            progressTintList = ColorStateList.valueOf(area)
            contentDescription = "${step + 1} / ${form.questions.size}"
            visibility = if (question != null && form.questions.size > 1) View.VISIBLE else View.INVISIBLE
        }
        top.addView(bar, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        top.addView(close, LinearLayout.LayoutParams(dp(48), dp(48)))
        sheet.addView(top)
        if (question != null) {
            sheet.addView(ScrollView(context).apply { addView(page(question)) }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, 1f))
        } else {
            thanks()
        }
        if (form.credit) sheet.addView(label(CREDIT, 13f, minor).apply { gravity = Gravity.CENTER; setPadding(0, 0, 0, dp(12)) })
    }

    private fun thanks() {
        val text = label(form.words["thanks"].orEmpty(), 17f, strong, bold = true).apply {
            gravity = Gravity.CENTER
            setPadding(dp(20), dp(8), dp(20), dp(40))
        }
        sheet.addView(label(CHECK, 34f, accent).apply { gravity = Gravity.CENTER; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO })
        sheet.addView(text)
        sheet.postDelayed({ dialog.dismiss() }, THANKS_MS)
    }

    private fun page(question: FormQuestion): View = column(dp(14)).apply {
        setPaddingRelative(dp(20), 0, dp(20), dp(20))
        val next = Button(context, null, 0, android.R.style.Widget_Material_Button_Borderless)
        fun changed() {
            next.isEnabled = question.answer(picked, written) != null
            next.alpha = if (next.isEnabled) 1f else 0.45f
        }
        fun go(answer: FormAnswer?) {
            if (answer != null) given.add(answer)
            if (step + 1 == form.questions.size && given.isNotEmpty()) send(given, true)
            step++
            picked.clear()
            written = ""
            draw()
        }
        val title = label(question.title, 18f, strong, bold = true)
        if (Build.VERSION.SDK_INT >= 28) title.isAccessibilityHeading = true
        addView(title)
        if (question.hint.isNotEmpty()) addView(label(question.hint, 14f, minor))

        val field = { lines: Int, name: String ->
            EditText(context).apply {
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or if (lines > 1) InputType.TYPE_TEXT_FLAG_MULTI_LINE else 0
                minLines = lines
                gravity = Gravity.TOP or Gravity.START
                filters = arrayOf(InputFilter.LengthFilter(FormAnswer.MAX_TEXT))
                contentDescription = name
                setTextColor(strong)
                background = box(false)
                setPadding(dp(12), dp(12), dp(12), dp(12))
                setText(written)
                addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
                    override fun afterTextChanged(s: Editable?) {
                        written = s.toString()
                        changed()
                    }
                })
            }
        }
        when (question.type) {
            FormQuestion.Type.SHORT -> addView(field(1, question.title))
            FormQuestion.Type.LONG -> addView(field(4, question.title))
            FormQuestion.Type.STARS -> addView(scale(question, picked, ::changed))
            FormQuestion.Type.SCORE -> addView(scale(question, picked, ::changed))
            FormQuestion.Type.ONE, FormQuestion.Type.MANY -> {
                val other = field(1, form.words["other"].orEmpty()).apply { visibility = if (FormQuestion.OTHER in picked) View.VISIBLE else View.GONE }
                addView(options(question, picked) {
                    other.visibility = if (FormQuestion.OTHER in picked) View.VISIBLE else View.GONE
                    changed()
                })
                addView(other)
            }
        }
        if (question.type == FormQuestion.Type.STARS || question.type == FormQuestion.Type.SCORE) {
            addView(LinearLayout(context).apply {
                addView(label(question.low, 14f, minor), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                addView(label(question.high, 14f, minor).apply { gravity = Gravity.END }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                visibility = if (question.low.isEmpty() && question.high.isEmpty()) View.GONE else View.VISIBLE
            })
        }
        addView(LinearLayout(context).apply {
            if (question.optional) {
                val skip = label(form.words["skip"].orEmpty(), 16f, minor).apply {
                    gravity = Gravity.CENTER
                    setPadding(dp(18), 0, dp(18), 0)
                    pressable { go(null) }
                }
                addView(skip, LinearLayout.LayoutParams(WRAP_CONTENT, dp(48)))
            }
            next.write(form.words[if (step + 1 == form.questions.size) "send" else "next"].orEmpty())
            next.isAllCaps = false
            next.textSize = 16f
            next.setTextColor(ink)
            next.typeface = Typeface.DEFAULT_BOLD
            next.background = GradientDrawable().apply { setColor(area); cornerRadius = dp(10).toFloat() }
            next.setOnClickListener { question.answer(picked, written)?.let(::go) }
            addView(next, LinearLayout.LayoutParams(0, dp(48), 1f))
        })
        changed()
    }

    private fun options(question: FormQuestion, picked: MutableList<String>, changed: () -> Unit): View = column(dp(8)).apply {
        val many = question.type == FormQuestion.Type.MANY
        val buttons = mutableListOf<CompoundButton>()
        for (option in question.offered(form.words["other"].orEmpty())) {
            val button = if (many) CheckBox(context) else RadioButton(context)
            button.write(option.label)
            button.textSize = 16f
            button.setTextColor(strong)
            button.buttonTintList = ColorStateList(arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(accent, line))
            button.isChecked = option.id in picked
            button.background = box(button.isChecked)
            button.minHeight = dp(48)
            button.setPaddingRelative(dp(8), dp(8), dp(12), dp(8))
            button.setOnClickListener {
                if (!many) picked.clear()
                if (!many || button.isChecked) picked.add(option.id) else picked.remove(option.id)
                for (one in buttons) {
                    if (!many) one.isChecked = one === button
                    one.background = box(one.isChecked)
                }
                changed()
            }
            buttons.add(button)
            addView(button, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
    }

    /** Stars, or the numbers from 0 to 10 in two rows. */
    private fun scale(question: FormQuestion, picked: MutableList<String>, changed: () -> Unit): View = column(dp(6)).apply {
        val stars = question.type == FormQuestion.Type.STARS
        val signs = mutableListOf<Pair<FormOption, TextView>>()
        fun color() {
            val score = picked.firstOrNull()?.toInt() ?: -1
            for ((option, sign) in signs) {
                val on = if (stars) option.id.toInt() <= score else option.id.toInt() == score
                sign.isSelected = option.id == picked.firstOrNull()
                sign.setTextColor(if (stars) (if (on) accent else line) else if (on) ink else strong)
                if (stars) sign.write(if (on) STAR else NO_STAR) else sign.background = box(on, if (on) area else Color.TRANSPARENT)
            }
        }
        for (row in question.offered("").chunked(6)) {
            val views = LinearLayout(context).apply { gravity = Gravity.CENTER }
            for (option in row) {
                val sign = label(option.label, if (stars) 36f else 16f, strong).apply {
                    gravity = Gravity.CENTER
                    contentDescription = if (stars) "${option.label} / 5" else option.label
                    pressable {
                        picked.clear()
                        picked.add(option.id)
                        color()
                        changed()
                    }
                }
                signs.add(option to sign)
                views.addView(sign, LinearLayout.LayoutParams(0, dp(48), 1f).apply { setMargins(dp(3), 0, dp(3), 0) })
            }
            // The second row's numbers are as wide as the first's.
            if (!stars) repeat(6 - row.size) { views.addView(View(context), LinearLayout.LayoutParams(0, dp(48), 1f).apply { setMargins(dp(3), 0, dp(3), 0) }) }
            addView(views, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        color()
    }

    private fun column(space: Int) = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        showDividers = LinearLayout.SHOW_DIVIDER_MIDDLE
        dividerDrawable = GradientDrawable().apply { setSize(0, space) }
    }

    private fun box(on: Boolean, fill: Int = Color.TRANSPARENT) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(10).toFloat()
        setStroke(dp(if (on) 2 else 1), if (on) accent else line)
    }

    private fun label(words: String, size: Float, color: Int, bold: Boolean = false) = TextView(context).apply {
        write(words)
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun TextView.write(words: String) {
        text = words
    }

    /** Something to tap, which a screen reader calls a button. */
    private fun View.pressable(tap: () -> Unit) {
        isFocusable = true
        setAccessibilityDelegate(object : View.AccessibilityDelegate() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                info.className = Button::class.java.name
            }
        })
        setOnClickListener { tap() }
    }

    private fun dp(size: Int): Int = (size * context.resources.displayMetrics.density + 0.5f).toInt()

    /** As high as it needs, and at most 85 % of the room there is. */
    private class AtMost(context: Context) : FrameLayout(context) {
        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val room = MeasureSpec.getSize(heightMeasureSpec).takeIf { it > 0 } ?: resources.displayMetrics.heightPixels
            super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(room * 85 / 100, MeasureSpec.AT_MOST))
        }
    }

    /** Turning the phone makes a new activity: the form moves to it, as far as they got. */
    private inner class Watcher : Application.ActivityLifecycleCallbacks {
        private val old = activity
        var moving = false

        override fun onActivityDestroyed(activity: Activity) {
            if (activity !== old) return
            moving = activity.isChangingConfigurations
            dialog.dismiss()
        }

        override fun onActivityResumed(activity: Activity) {
            if (!moving || activity.javaClass != old.javaClass) return
            activity.application.unregisterActivityLifecycleCallbacks(this)
            FormSheet(activity, form, send, onDone, step, given, picked, written).show()
        }

        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
        override fun onActivityStarted(activity: Activity) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivityStopped(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    }

    private companion object {
        const val THANKS_MS = 4000L
        const val CREDIT = "Made with OpenRev"
        const val CLOSE = "×"
        const val CHECK = "✓"
        const val STAR = "★"
        const val NO_STAR = "☆"
    }
}
