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
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.Density
import androidx.core.content.res.ResourcesCompat
import org.openvoyah.controls.R
import org.openvoyah.controls.data.settings.AppearancePreferences
import org.openvoyah.controls.domain.settings.AppFontFamily
import org.openvoyah.controls.presentation.theme.cockpitColorsFor
import org.openvoyah.controls.presentation.theme.cockpitShapes
import org.openvoyah.controls.presentation.theme.multiplier
import kotlin.math.roundToInt

/** Draws the active microphone in the first frame after capture without loading a Compose window. */
internal class QuickVoiceListeningView(context: Context, listeningMillis: Long) : LinearLayout(context) {
    private val status = TextView(context)

    init {
        val appearance = AppearancePreferences(context.applicationContext).load()
        val colors = cockpitColorsFor(context, appearance)
        val shapes = cockpitShapes(appearance.corners)
        val density = Density(resources.displayMetrics.density, resources.configuration.fontScale)
        gravity = Gravity.CENTER_VERTICAL
        layoutDirection = LAYOUT_DIRECTION_LOCALE
        setPadding(dp(22), dp(16), dp(22), dp(16))
        background = GradientDrawable().apply {
            setColor(colors.surface.toArgb())
            cornerRadius = shapes.large.topStart.toPx(Size.Zero, density)
            setStroke(dp(1), colors.primary.copy(alpha = .42f).toArgb())
        }

        val tile = FrameLayout(context)
        tile.background = GradientDrawable().apply {
            setColor(colors.tertiaryContainer.toArgb())
            cornerRadius = shapes.medium.topStart.toPx(Size.Zero, density)
        }
        val icon = ImageView(context).apply {
            setImageResource(R.drawable.ic_quick_voice_microphone)
            imageTintList = ColorStateList.valueOf(colors.onTertiaryContainer.toArgb())
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        tile.addView(icon, FrameLayout.LayoutParams(dp(34), dp(34), Gravity.CENTER))
        addView(tile, LayoutParams(dp(64), dp(64)).apply { marginEnd = dp(18) })

        val details = LinearLayout(context).apply { orientation = VERTICAL }
        val family = if (appearance.fontFamily == AppFontFamily.GOLOS_TEXT) {
            ResourcesCompat.getFont(context, R.font.golos_text)
        } else Typeface.DEFAULT
        status.typeface = Typeface.create(family, if (appearance.boldText) 700 else 600, false)
        status.textSize = 23f * appearance.textSize.multiplier
        status.maxLines = 2
        status.ellipsize = TextUtils.TruncateAt.END
        status.includeFontPadding = false
        status.setTextColor(colors.onSurface.toArgb())
        status.accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
        details.addView(status, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        if (listeningMillis > 0) {
            details.addView(ListeningProgress(context, listeningMillis, colors.tertiary.toArgb()),
                LayoutParams(LayoutParams.MATCH_PARENT, dp(4)).apply { topMargin = dp(10) })
        }
        addView(details, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
    }

    fun label(value: String) {
        status.text = value
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()

    private class ListeningProgress(context: Context, private val duration: Long, color: Int) : View(context) {
        private val started = SystemClock.elapsedRealtime()
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }

        init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }

        override fun onDraw(canvas: Canvas) {
            val remaining = (duration - (SystemClock.elapsedRealtime() - started)).coerceAtLeast(0)
            val radius = height / 2f
            canvas.drawRoundRect(0f, 0f, width * (remaining.toFloat() / duration), height.toFloat(), radius, radius, paint)
            if (remaining > 0) postInvalidateOnAnimation()
        }
    }
}
