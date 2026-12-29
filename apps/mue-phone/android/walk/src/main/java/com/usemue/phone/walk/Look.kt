package com.usemue.phone.walk

import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.TextView
import com.usemue.phone.walk.core.Phase
import com.usemue.phone.walk.core.initials

/** The messenger palette, light or dark (the system's setting), and the app's drawing helpers: every colour is from here. */
class Look(private val context: Context) {
    val dark = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    val canvas = if (dark) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
    /** The headers and the composer. */
    val bar = if (dark) 0xFF121212.toInt() else 0xFFFFFFFF.toInt()
    /** The text box, chips and cards. */
    val field = if (dark) 0xFF242526.toInt() else 0xFFF0F2F5.toInt()
    val incoming = if (dark) 0xFF303030.toInt() else 0xFFF0F0F0.toInt()
    val ink = if (dark) 0xFFE4E6EB.toInt() else 0xFF050505.toInt()
    val muted = if (dark) 0xFFB0B3B8.toInt() else 0xFF65676B.toInt()
    val hairline = if (dark) 0xFF2F3031.toInt() else 0xFFE4E6EB.toInt()
    val ripple = if (dark) 0x33FFFFFF else 0x1F000000
    val accent = 0xFF0084FF.toInt()
    /** A reply of mine waiting for signal: the accent, lighter. */
    val queued = if (dark) 0xFF0B5CAD.toInt() else 0xFF59ADFF.toInt()
    /** A light wash of the accent: the reading strip. */
    val accentWash = if (dark) 0x330084FF else 0x1A0084FF
    val onAccent = 0xFFFFFFFF.toInt()
    val danger = 0xFFE41E3F.toInt()
    val amber = 0xFFD97706.toInt()
    /** Inline code's background, inside a bubble of either side. */
    val codeTint = if (dark) 0x33FFFFFF else 0x14000000

    /** The colour of what the walk is doing; amber while waiting on trouble (offline, a refused read). */
    fun phase(phase: Phase, trouble: Boolean): Int = when (phase) {
        Phase.WAITING -> if (trouble) amber else 0xFF31A24C.toInt()
        Phase.READING -> accent
        Phase.LISTENING -> danger
        Phase.SENDING -> 0xFF7B1FA2.toInt()
        Phase.CONNECTING -> 0xFF8A8D91.toInt()
    }

    fun dp(v: Int) = (v * context.resources.displayMetrics.density).toInt()
    fun dpf(v: Float) = v * context.resources.displayMetrics.density

    fun round(color: Int, radius: Int): GradientDrawable = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
    }

    fun circle(color: Int): GradientDrawable = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(color)
    }

    /** `shape` with a touch ripple clipped to it. */
    fun pressable(shape: Drawable): Drawable = RippleDrawable(ColorStateList.valueOf(ripple), shape, null)

    /** A ripple with no shape of its own: rows, borderless icon buttons. */
    fun touch(bounded: Boolean = true): Drawable =
        RippleDrawable(ColorStateList.valueOf(ripple), null, if (bounded) GradientDrawable().apply { setColor(0xFFFFFFFF.toInt()) } else null)

    /** A 40dp icon button: borderless in `tint`, or a filled circle (`fill`) with the icon in `tint`. */
    fun icon(res: Int, tint: Int, description: String, fill: Int? = null, onClick: () -> Unit) = ImageButton(context).apply {
        setImageResource(res)
        imageTintList = ColorStateList.valueOf(tint)
        contentDescription = description
        scaleType = android.widget.ImageView.ScaleType.CENTER
        background = if (fill == null) touch(bounded = false) else pressable(circle(fill))
        setOnClickListener { onClick() }
    }

    fun text(size: Float, color: Int = ink, bold: Boolean = false) = TextView(context).apply {
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    /** A thin line between areas (1px). */
    fun line() = View(context).apply { setBackgroundColor(hairline) }

    /**
     * A round avatar of `size` dp with `name`'s initials, in a colour of its own (the same name, the same colour), and,
     * when `dot` is set, a phase dot at its bottom right ringed with `ring` (what is behind it).
     */
    fun avatar(name: String, key: String, size: Int, dot: Int? = null, ring: Int = canvas): View {
        val face = TextView(context).apply {
            text = initials(name)
            gravity = Gravity.CENTER
            setTextColor(0xFFFFFFFF.toInt())
            typeface = Typeface.DEFAULT_BOLD
            textSize = size * 0.38f
            includeFontPadding = false
            background = circle(AVATARS[Math.floorMod(key.hashCode(), AVATARS.size)].toInt())
        }
        if (dot == null) return face.apply { layoutParams = FrameLayout.LayoutParams(dp(size), dp(size)) }
        return FrameLayout(context).apply {
            addView(face, FrameLayout.LayoutParams(dp(size), dp(size)))
            val d = if (size >= 40) 14 else 12 // the dot (10dp) and its 2dp ring
            addView(View(context).apply {
                background = circle(dot).apply { setStroke(dp(2), ring) }
            }, FrameLayout.LayoutParams(dp(d), dp(d), Gravity.BOTTOM or Gravity.END).apply { setMargins(0, 0, -dp(1), -dp(1)) })
            clipChildren = false
        }
    }

    companion object {
        /** Avatar colours, vivid enough for white initials. */
        private val AVATARS = longArrayOf(0xFF0084FF, 0xFF44BEC7, 0xFFFFC300, 0xFFFA3C4C, 0xFFD696BB, 0xFF6699CC, 0xFF13CF13, 0xFFFF7E29, 0xFF7646FF, 0xFF20CEF5)
    }
}
