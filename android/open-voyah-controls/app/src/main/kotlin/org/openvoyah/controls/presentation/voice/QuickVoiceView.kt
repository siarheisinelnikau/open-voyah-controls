package org.openvoyah.controls.presentation.voice

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.Density
import androidx.core.content.res.ResourcesCompat
import org.openvoyah.controls.R
import org.openvoyah.controls.UiText
import org.openvoyah.controls.data.settings.AppearancePreferences
import org.openvoyah.controls.domain.settings.AppFontFamily
import org.openvoyah.controls.domain.voice.VoiceSequence
import org.openvoyah.controls.presentation.theme.cockpitColorsFor
import org.openvoyah.controls.presentation.theme.cockpitShapes
import org.openvoyah.controls.presentation.theme.multiplier
import org.openvoyah.controls.presentation.voice.VoiceViewModel.Phase
import kotlin.math.roundToInt

internal const val QUICK_VOICE_WIDTH_DP = 640
internal const val QUICK_VOICE_HEIGHT_DP = 144

/** Listening and its result share the same header, text baselines, and window dimensions. */
internal class QuickVoiceView(
    context: Context,
    listeningMillis: Long,
    cancelSequence: () -> Unit,
    recoverMicrophone: () -> Unit,
) : LinearLayout(context) {
    private val appearance = AppearancePreferences(context.applicationContext).load()
    private val colors = cockpitColorsFor(context, appearance)
    private val font = if (appearance.fontFamily == AppFontFamily.GOLOS_TEXT) {
        ResourcesCompat.getFont(context, R.font.golos_text)
    } else Typeface.DEFAULT
    private val outline = GradientDrawable()
    private val tileBackground = GradientDrawable()
    private val glyph = ImageView(context)
    private val headline = line(23f, 600, 2)
    private val detail = line(17f, 500, 2)
    private val progress = ListeningProgress(context, listeningMillis, colors.tertiary.toArgb())
    private val steps = LinearLayout(context).apply { orientation = VERTICAL }
    private val cancel = lazy { action(R.string.ui_89, cancelSequence).also { addView(it, actionLayout()) } }
    private val recover = lazy { action(R.string.quick_voice_microphone_settings, recoverMicrophone).also { addView(it, actionLayout()) } }
    private var phase: Phase? = null

    init {
        val shapes = cockpitShapes(appearance.corners)
        val density = Density(resources.displayMetrics.density, resources.configuration.fontScale)
        orientation = VERTICAL
        layoutDirection = LAYOUT_DIRECTION_LOCALE
        outline.setColor(colors.surface.toArgb())
        outline.cornerRadius = shapes.large.topStart.toPx(Size.Zero, density)
        background = outline

        val header = LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            isBaselineAligned = false
            setPadding(dp(22), dp(16), dp(22), dp(16))
        }
        val tile = FrameLayout(context)
        tileBackground.cornerRadius = shapes.medium.topStart.toPx(Size.Zero, density)
        tile.background = tileBackground
        glyph.setImageResource(R.drawable.ic_quick_voice_microphone)
        glyph.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        tile.addView(glyph, FrameLayout.LayoutParams(dp(34), dp(34), Gravity.CENTER))
        header.addView(tile, LayoutParams(dp(64), dp(64)).apply { marginEnd = dp(18) })

        val labels = FrameLayout(context).apply { accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE }
        val firstLineTop = dp(11)
        val secondLineTop = firstLineTop + headline.lineHeight + dp(6)
        labels.addView(headline, FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
            .apply { topMargin = firstLineTop })
        labels.addView(detail, FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
            .apply { topMargin = secondLineTop })
        labels.addView(progress, FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(4))
            .apply { topMargin = secondLineTop + dp(5) })
        val labelsHeight = maxOf(dp(88), secondLineTop + detail.lineHeight * 2).coerceAtMost(dp(112))
        header.addView(labels, LayoutParams(0, labelsHeight, 1f))
        addView(header, LayoutParams(LayoutParams.MATCH_PARENT, dp(QUICK_VOICE_HEIGHT_DP)))

        steps.setPadding(dp(22), 0, dp(22), dp(12))
        steps.minimumHeight = (line(15f, 400, 1).lineHeight + dp(5)) * (VoiceSequence.LIMIT + 1) + dp(12)
        addView(steps, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        steps.visibility = GONE
    }

    fun render(state: VoiceViewModel.State, showPhrase: Boolean, recoverMicrophone: Boolean = false) {
        if (state.phase == Phase.PREPARING) return
        val listening = state.phase == Phase.LISTENING
        val executing = state.phase == Phase.EXECUTING
        val phrase = state.phrase?.takeIf { showPhrase }
        outline.setStroke(dp(1), if (state.failed) colors.error.copy(alpha = .65f).toArgb()
            else colors.primary.copy(alpha = .42f).toArgb())
        val (tile, icon) = when {
            state.failed -> colors.errorContainer to colors.onErrorContainer
            listening -> colors.tertiaryContainer to colors.onTertiaryContainer
            executing -> colors.primaryContainer to colors.onPrimaryContainer
            else -> colors.surfaceVariant to colors.tertiary
        }
        tileBackground.setColor(tile.toArgb())
        glyph.imageTintList = ColorStateList.valueOf(icon.toArgb())

        headline.maxLines = if (phrase == null) 2 else 1
        headline.text = phrase ?: state.status
        headline.setTextColor(if (state.failed && phrase == null) colors.error.toArgb() else colors.onSurface.toArgb())
        detail.text = if (phrase == null) "" else state.status
        detail.setTextColor(if (state.failed) colors.error.toArgb() else colors.onSurfaceVariant.toArgb())
        detail.visibility = if (phrase == null) INVISIBLE else VISIBLE
        if (listening && phase != Phase.LISTENING) progress.restart()
        progress.visibility = if (listening && progress.hasDuration) VISIBLE else INVISIBLE
        phase = state.phase

        steps.visibility = if (state.steps.isEmpty()) GONE else VISIBLE
        if (steps.childCount > 0) steps.removeAllViews()
        for ((index, step) in state.steps.withIndex()) {
            val text = if (showPhrase && step.phrase.isNotBlank()) "${step.phrase} · ${step.result}" else step.result
            val row = line(15f, 400, 1)
            row.text = if (step.phrase.isEmpty()) text else "${index + 1}. $text"
            row.setTextColor(if (step.failed) colors.error.toArgb() else colors.onSurfaceVariant.toArgb())
            steps.addView(row, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply { topMargin = dp(5) })
        }
        if (state.steps.isNotEmpty() || cancel.isInitialized()) cancel.value.visibility = when {
            state.steps.isEmpty() -> GONE
            executing -> VISIBLE
            else -> INVISIBLE
        }
        if (recoverMicrophone || recover.isInitialized()) recover.value.visibility = if (recoverMicrophone) VISIBLE else GONE
    }

    private fun line(size: Float, weight: Int, lines: Int) = TextView(context).apply {
        val adjustedWeight = if (appearance.boldText) maxOf(weight, 700) else weight
        typeface = Typeface.create(font, adjustedWeight, false)
        textSize = size * appearance.textSize.multiplier
        maxLines = lines
        ellipsize = TextUtils.TruncateAt.END
        includeFontPadding = false
    }

    private fun action(label: Int, onClick: () -> Unit) = Button(context).apply {
        text = UiText.get(label)
        isAllCaps = false
        setTextColor(colors.primary.toArgb())
        backgroundTintList = ColorStateList.valueOf(colors.surfaceVariant.toArgb())
        setOnClickListener { onClick() }
    }

    private fun actionLayout() = LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT)
        .apply { marginStart = dp(22); bottomMargin = dp(12) }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()

    private class ListeningProgress(context: Context, private val duration: Long, color: Int) : View(context) {
        private var started = 0L
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }
        val hasDuration get() = duration > 0

        init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }

        fun restart() {
            started = SystemClock.elapsedRealtime()
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            if (!hasDuration) return
            val remaining = (duration - (SystemClock.elapsedRealtime() - started)).coerceAtLeast(0)
            val radius = height / 2f
            canvas.drawRoundRect(0f, 0f, width * (remaining.toFloat() / duration), height.toFloat(), radius, radius, paint)
            if (remaining > 0) postInvalidateOnAnimation()
        }
    }
}
