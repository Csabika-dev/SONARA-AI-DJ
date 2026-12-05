package expo.modules.sonaramedia

import android.app.Activity
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

// SONARA remote for the rear display (Xiaomi 17/18 Pro), launched on that display by SonaraMediaModule.
// Experimental: it relies on the undocumented miui.rear.policy meta-data in the module manifest.
// Plain programmatic views, black + purple. Laid out for a 912 x 596 canvas; the left 30 % stays empty for
// the camera bump. Every control goes through SonaraMediaBus, the same path as the lock screen and the keys.
class RearActivity : Activity(), SonaraMediaBus.Listener {
  private var titleView: TextView? = null
  private var artistView: TextView? = null
  private var playIcon: ImageView? = null
  private var volumeFill: View? = null
  private var volumeRest: View? = null
  private var volumeLabel: TextView? = null
  private var nextButton: View? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= 27) {
      setShowWhenLocked(true)
      setTurnScreenOn(true)
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    SonaraMediaBus.setRearActivity(this)
    setContentView(buildLayout())
    render(SonaraMediaBus.info)
    renderVolume(SonaraMediaBus.steps, SonaraMediaBus.volumeSteps)
    SonaraMediaBus.emit("onRear", mapOf("visible" to true))
  }

  override fun onStart() {
    super.onStart()
    SonaraMediaBus.addListener(this)
    render(SonaraMediaBus.info)
    renderVolume(SonaraMediaBus.steps, SonaraMediaBus.volumeSteps)
  }

  override fun onStop() {
    SonaraMediaBus.removeListener(this)
    super.onStop()
  }

  override fun onDestroy() {
    SonaraMediaBus.removeListener(this)
    if (SonaraMediaBus.isRearActivity(this)) SonaraMediaBus.setRearActivity(null)
    SonaraMediaBus.emit("onRear", mapOf("visible" to false))
    super.onDestroy()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    setContentView(buildLayout())
    render(SonaraMediaBus.info)
    renderVolume(SonaraMediaBus.steps, SonaraMediaBus.volumeSteps)
  }

  // region SonaraMediaBus.Listener (main thread)

  override fun onInfoChanged(info: MediaInfo) {
    render(info)
  }

  override fun onVolumeChanged(steps: Int, max: Int) {
    renderVolume(steps, max)
  }

  // endregion

  private fun render(info: MediaInfo) {
    titleView?.text = if (info.title.isNotEmpty()) info.title else "SONARA"
    artistView?.text = if (info.artist.isNotEmpty()) info.artist else info.album
    playIcon?.setImageResource(if (info.playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play)
    playIcon?.contentDescription = if (info.playing) SonaraMediaBus.labels.pause else SonaraMediaBus.labels.play
    nextButton?.alpha = if (info.canSkip) 1f else 0.4f
  }

  private fun renderVolume(steps: Int, max: Int) {
    val m = if (max > 0) max else 1
    val n = steps.coerceIn(0, m)
    val fill = volumeFill ?: return
    val rest = volumeRest ?: return
    val fillParams = fill.layoutParams as? LinearLayout.LayoutParams ?: return
    val restParams = rest.layoutParams as? LinearLayout.LayoutParams ?: return
    fillParams.weight = n.toFloat()
    restParams.weight = (m - n).toFloat()
    fill.visibility = if (n == 0) View.GONE else View.VISIBLE
    rest.visibility = if (n == m) View.GONE else View.VISIBLE
    fill.layoutParams = fillParams
    rest.layoutParams = restParams
    volumeLabel?.text = "${Math.round(n * 100f / m)}%"
  }

  // region Layout

  private fun buildLayout(): View {
    val metrics = resources.displayMetrics
    val w = metrics.widthPixels.toFloat().coerceAtLeast(1f)
    val h = metrics.heightPixels.toFloat().coerceAtLeast(1f)
    // u = one pixel of the 912 x 596 design canvas, scaled to fit this display.
    val u = minOf(w / 912f, h / 596f)
    fun px(v: Float): Int = maxOf(1, Math.round(v * u))

    val root = FrameLayout(this)
    root.setBackgroundColor(Color.BLACK)

    // Soft purple glow behind the controls.
    val glow = View(this)
    val glowDrawable = GradientDrawable(
      GradientDrawable.Orientation.TOP_BOTTOM,
      intArrayOf(Color.argb(102, 109, 40, 217), Color.argb(0, 0, 0, 0))
    )
    glowDrawable.gradientType = GradientDrawable.RADIAL_GRADIENT
    glowDrawable.setGradientRadius(maxOf(w, h) * 0.55f)
    glowDrawable.setGradientCenter(0.65f, 0.5f)
    glow.background = glowDrawable
    root.addView(glow, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

    val row = LinearLayout(this)
    row.orientation = LinearLayout.HORIZONTAL
    root.addView(row, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

    // Left 30 %: kept clear for the camera bump.
    row.addView(View(this), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 0.3f))

    val column = LinearLayout(this)
    column.orientation = LinearLayout.VERTICAL
    column.gravity = Gravity.CENTER_VERTICAL
    column.setPadding(px(12f), px(28f), px(40f), px(28f))
    row.addView(column, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 0.7f))

    val title = TextView(this)
    title.setTextColor(Color.WHITE)
    title.setTypeface(Typeface.DEFAULT, Typeface.BOLD)
    title.setTextSize(TypedValue.COMPLEX_UNIT_PX, px(44f).toFloat())
    title.setSingleLine(true)
    title.ellipsize = TextUtils.TruncateAt.END
    column.addView(title, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    titleView = title

    val artist = TextView(this)
    artist.setTextColor(Color.rgb(196, 181, 253))
    artist.setTextSize(TypedValue.COMPLEX_UNIT_PX, px(30f).toFloat())
    artist.setSingleLine(true)
    artist.ellipsize = TextUtils.TruncateAt.END
    val artistParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    artistParams.topMargin = px(6f)
    column.addView(artist, artistParams)
    artistView = artist

    // Round glass buttons: play/pause, next, volume down, volume up.
    val buttons = LinearLayout(this)
    buttons.orientation = LinearLayout.HORIZONTAL
    buttons.gravity = Gravity.CENTER_VERTICAL
    val buttonsParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    buttonsParams.topMargin = px(36f)
    column.addView(buttons, buttonsParams)

    val size = px(112f)
    val gap = px(22f)

    val play = iconButton(android.R.drawable.ic_media_play, size, px(28f))
    play.setOnClickListener {
      SonaraMediaBus.emitTransport(if (SonaraMediaBus.info.playing) "pause" else "play")
    }
    buttons.addView(play, buttonParams(size, 0))
    playIcon = play

    val next = iconButton(android.R.drawable.ic_media_next, size, px(30f))
    next.contentDescription = SonaraMediaBus.labels.next
    next.setOnClickListener {
      if (SonaraMediaBus.info.canSkip) SonaraMediaBus.emitTransport("next")
    }
    buttons.addView(next, buttonParams(size, gap))
    nextButton = next

    val down = textButton("−", size, px(52f))
    down.contentDescription = "-"
    down.setOnClickListener { SonaraMediaBus.adjustVolume(-1) }
    buttons.addView(down, buttonParams(size, gap * 2))

    val up = textButton("+", size, px(52f))
    up.contentDescription = "+"
    up.setOnClickListener { SonaraMediaBus.adjustVolume(1) }
    buttons.addView(up, buttonParams(size, gap))

    // Volume bar: purple gradient fill on a translucent track, plus the percent.
    val volumeRow = LinearLayout(this)
    volumeRow.orientation = LinearLayout.HORIZONTAL
    volumeRow.gravity = Gravity.CENTER_VERTICAL
    val volumeRowParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    volumeRowParams.topMargin = px(40f)
    column.addView(volumeRow, volumeRowParams)

    val barHeight = px(16f)
    val track = LinearLayout(this)
    track.orientation = LinearLayout.HORIZONTAL
    val trackBg = GradientDrawable()
    trackBg.shape = GradientDrawable.RECTANGLE
    trackBg.cornerRadius = barHeight / 2f
    trackBg.setColor(Color.argb(38, 255, 255, 255))
    trackBg.setStroke(maxOf(1, px(1.5f)), Color.argb(56, 255, 255, 255))
    track.background = trackBg
    volumeRow.addView(track, LinearLayout.LayoutParams(0, barHeight, 1f))

    val fill = View(this)
    val fillBg = GradientDrawable(
      GradientDrawable.Orientation.LEFT_RIGHT,
      intArrayOf(Color.rgb(168, 85, 247), Color.rgb(109, 40, 217))
    )
    fillBg.cornerRadius = barHeight / 2f
    fill.background = fillBg
    track.addView(fill, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 0f))
    volumeFill = fill

    val rest = View(this)
    track.addView(rest, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
    volumeRest = rest

    val label = TextView(this)
    label.setTextColor(Color.WHITE)
    label.setTypeface(Typeface.DEFAULT, Typeface.BOLD)
    label.setTextSize(TypedValue.COMPLEX_UNIT_PX, px(30f).toFloat())
    label.gravity = Gravity.END or Gravity.CENTER_VERTICAL
    label.minWidth = px(100f)
    val labelParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    labelParams.leftMargin = px(20f)
    volumeRow.addView(label, labelParams)
    volumeLabel = label

    return root
  }

  private fun buttonParams(size: Int, leftMargin: Int): LinearLayout.LayoutParams {
    val p = LinearLayout.LayoutParams(size, size)
    p.leftMargin = leftMargin
    return p
  }

  private fun glassCircle(): GradientDrawable {
    val d = GradientDrawable()
    d.shape = GradientDrawable.OVAL
    d.setColor(Color.argb(26, 255, 255, 255))
    d.setStroke(maxOf(1, Math.round(resources.displayMetrics.density)), Color.argb(89, 255, 255, 255))
    return d
  }

  private fun iconButton(icon: Int, size: Int, padding: Int): ImageView {
    val v = ImageView(this)
    v.setImageResource(icon)
    v.scaleType = ImageView.ScaleType.FIT_CENTER
    v.setPadding(padding, padding, padding, padding)
    v.background = glassCircle()
    v.isClickable = true
    v.setFocusable(true)
    v.minimumWidth = size
    v.minimumHeight = size
    return v
  }

  private fun textButton(text: String, size: Int, textPx: Int): TextView {
    val v = TextView(this)
    v.text = text
    v.gravity = Gravity.CENTER
    v.setTextColor(Color.WHITE)
    v.setTypeface(Typeface.DEFAULT, Typeface.BOLD)
    v.setTextSize(TypedValue.COMPLEX_UNIT_PX, textPx.toFloat())
    v.background = glassCircle()
    v.isClickable = true
    v.setFocusable(true)
    v.minWidth = size
    v.minHeight = size
    return v
  }

  // endregion
}
