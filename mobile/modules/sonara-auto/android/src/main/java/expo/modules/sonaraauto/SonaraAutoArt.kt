package expo.modules.sonaraauto

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.net.Uri
import android.text.TextPaint
import android.text.TextUtils
import android.util.LruCache
import java.io.ByteArrayOutputStream

// Liquid glass artwork for the car: Android Auto draws media apps with Google's own templates, so the tiles are
// the one place SONARA's look can show. Each mood gets a square tile (black, a purple glow, a frosted highlight
// band, a soft border) with no text: in the grid the car already prints the mood's name under the tile, and
// repeating it would only add to what a driver has to read. A track without a cover (and a hint row) gets the
// same style with the SONARA name in large white text. Tiles are drawn on demand, kept in memory and served read-only by SonaraAutoArtProvider:
// the car can not read files private to the app, only a content:// URI it was granted.
object SonaraAutoArt {
  const val SIZE = 512
  const val MIME = "image/jpeg"
  const val PATH_ROOT = "art"
  const val KIND_MOOD = "mood"
  const val KIND_TRACK = "track"
  const val TRACK_FILE = "sonara.jpg"
  private const val AUTHORITY_SUFFIX = ".sonaraauto.art"
  private const val QUALITY = 92
  private const val CACHE_BYTES = 4 * 1024 * 1024

  // Brand colours (mobile/src/theme.js). Glow hues stay between 250 and 285 degrees: violet, never pink.
  private const val HUE_MIN = 250
  private const val HUE_SPAN = 35
  private val LABEL_COLOR = Color.rgb(0xC4, 0xB5, 0xFD)

  @Volatile
  private var packageName: String? = null

  private val cache = object : LruCache<String, ByteArray>(CACHE_BYTES) {
    override fun sizeOf(key: String, value: ByteArray): Int = value.size
  }

  fun init(pkg: String) {
    if (pkg.isNotEmpty()) packageName = pkg
  }

  fun authority(pkg: String): String = pkg + AUTHORITY_SUFFIX

  /** content://<app>.sonaraauto.art/art/ : the prefix granted to the car hosts. */
  fun baseUri(): Uri? = packageName?.let { Uri.parse("content://${authority(it)}/$PATH_ROOT/") }

  /** The tile URI changes with the mood's name, so the car fetches a new tile when the language changes. */
  fun moodUri(m: AutoMood): Uri? = packageName?.let {
    Uri.Builder().scheme("content").authority(authority(it))
      .appendPath(PATH_ROOT).appendPath(KIND_MOOD).appendPath(m.id).appendPath(version(m.name) + ".jpg")
      .build()
  }

  fun trackUri(): Uri? = packageName?.let {
    Uri.Builder().scheme("content").authority(authority(it))
      .appendPath(PATH_ROOT).appendPath(KIND_TRACK).appendPath(TRACK_FILE)
      .build()
  }

  /** android.resource:// URI of a drawable in this app (tab icons). */
  fun resourceUri(name: String): Uri? = packageName?.let { Uri.parse("android.resource://$it/drawable/$name") }

  /** The bytes behind a tile URI, or null when the URI names no current tile (unknown mood, other path). */
  fun tileFor(uri: Uri): ByteArray? {
    val seg = uri.pathSegments ?: return null
    if (seg.size < 3 || seg[0] != PATH_ROOT) return null
    return when (seg[1]) {
      KIND_MOOD -> if (seg.size == 4) SonaraAutoBus.findMood(seg[2])?.let { moodTile(it) } else null
      KIND_TRACK -> if (seg.size == 3 && seg[2] == TRACK_FILE) trackTile() else null
      else -> null
    }
  }

  fun moodTile(m: AutoMood): ByteArray = cached("mood:${m.id}:${m.name}") { render(null, null, m.id.hashCode()) }

  fun trackTile(): ByteArray = cached("track") { render("SONARA", "AI DJ", 0) }

  private fun version(name: String): String = Integer.toHexString(name.hashCode())

  private fun cached(key: String, make: () -> ByteArray): ByteArray {
    cache.get(key)?.let { return it }
    val bytes = make()
    cache.put(key, bytes)
    return bytes
  }

  private fun alpha(color: Int, a: Int): Int = Color.argb(a, Color.red(color), Color.green(color), Color.blue(color))

  private fun render(title: String?, label: String?, seed: Int): ByteArray {
    val bmp = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
    try {
      draw(Canvas(bmp), title, label, seed)
      val out = ByteArrayOutputStream()
      bmp.compress(Bitmap.CompressFormat.JPEG, QUALITY, out)
      return out.toByteArray()
    } finally {
      bmp.recycle()
    }
  }

  // title / label null: a mood tile, glass only (no text).
  private fun draw(c: Canvas, title: String?, label: String?, seed: Int) {
    val s = SIZE.toFloat()
    val hue = (HUE_MIN + Math.floorMod(seed, HUE_SPAN + 1)).toFloat()
    val glow = Color.HSVToColor(floatArrayOf(hue, 0.70f, 0.97f))
    val deep = Color.HSVToColor(floatArrayOf(hue, 0.85f, 0.50f))
    // The glow wanders a little from mood to mood, so neighbouring tiles do not look identical.
    val gx = s * (0.20f + Math.floorMod(seed ushr 3, 40) / 100f)
    val gy = s * (0.18f + Math.floorMod(seed ushr 9, 20) / 100f)
    val full = RectF(0f, 0f, s, s)
    val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.DITHER_FLAG)

    c.drawColor(Color.BLACK)
    // Deep violet wash on the diagonal (the app's 135 degree accent gradient, darkened).
    p.shader = LinearGradient(0f, 0f, s, s, intArrayOf(alpha(deep, 170), Color.BLACK), null, Shader.TileMode.CLAMP)
    c.drawRect(full, p)
    // Main glow.
    p.shader = RadialGradient(
      gx, gy, s * 0.78f,
      intArrayOf(alpha(glow, 215), alpha(glow, 70), Color.TRANSPARENT),
      floatArrayOf(0f, 0.45f, 1f),
      Shader.TileMode.CLAMP
    )
    c.drawRect(full, p)
    // Second, deeper glow low on the right.
    p.shader = RadialGradient(s * 0.88f, s * 0.92f, s * 0.62f, intArrayOf(alpha(deep, 190), Color.TRANSPARENT), null, Shader.TileMode.CLAMP)
    c.drawRect(full, p)

    // Frosted glass band: a tilted, translucent white strip with a bright top edge.
    c.save()
    c.rotate(-16f, s / 2f, s / 2f)
    val band = RectF(-s * 0.25f, s * 0.12f, s * 1.25f, s * 0.40f)
    p.shader = LinearGradient(
      0f, band.top, 0f, band.bottom,
      intArrayOf(Color.argb(52, 255, 255, 255), Color.argb(16, 255, 255, 255), Color.argb(0, 255, 255, 255)),
      null,
      Shader.TileMode.CLAMP
    )
    c.drawRect(band, p)
    p.shader = null
    p.color = Color.argb(80, 255, 255, 255)
    p.strokeWidth = s * 0.004f
    c.drawLine(band.left, band.top, band.right, band.top, p)
    c.restore()

    // Dark scrim at the bottom so the name stays readable at a glance (softer on text-free mood tiles).
    val scrim = if (title == null) 120 else 200
    p.shader = LinearGradient(0f, s * 0.45f, 0f, s, intArrayOf(Color.TRANSPARENT, Color.argb(scrim, 0, 0, 0)), null, Shader.TileMode.CLAMP)
    c.drawRect(0f, s * 0.45f, s, s, p)

    // Soft border: white at the top fading into violet, like the app's glass panels.
    val inset = s * 0.03f
    val radius = s * 0.09f
    p.shader = LinearGradient(0f, 0f, 0f, s, intArrayOf(Color.argb(120, 255, 255, 255), alpha(glow, 60)), null, Shader.TileMode.CLAMP)
    p.style = Paint.Style.STROKE
    p.strokeWidth = s * 0.012f
    c.drawRoundRect(RectF(inset, inset, s - inset, s - inset), radius, radius, p)
    p.style = Paint.Style.FILL
    p.shader = null

    if (title == null) return

    val left = s * 0.09f
    val maxWidth = s * 0.82f

    // Small label at the top.
    val small = TextPaint(Paint.ANTI_ALIAS_FLAG)
    small.color = LABEL_COLOR
    small.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
    small.textSize = s * 0.055f
    small.letterSpacing = 0.25f
    if (!label.isNullOrEmpty()) c.drawText(label, left, s * 0.15f, small)

    // The name, as large as fits on one or two lines.
    val big = TextPaint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG)
    big.color = Color.WHITE
    big.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
    big.setShadowLayer(s * 0.02f, 0f, s * 0.004f, Color.argb(170, 0, 0, 0))
    val lines = fitLines(title.ifBlank { "SONARA" }, big, maxWidth)
    val lineHeight = big.textSize * 1.08f
    var y = s * 0.88f - (lines.size - 1) * lineHeight
    for (line in lines) {
      c.drawText(line, left, y, big)
      y += lineHeight
    }
  }

  // One line if it fits, else the most even two-line split, shrinking the text down to a floor; past the floor
  // the lines are cut with an ellipsis.
  private fun fitLines(text: String, paint: TextPaint, maxWidth: Float): List<String> {
    val t = text.trim()
    val min = SIZE * 0.085f
    var size = SIZE * 0.17f
    while (true) {
      paint.textSize = size
      if (paint.measureText(t) <= maxWidth) return listOf(t)
      val two = split(t, paint)
      if (two != null && two.all { paint.measureText(it) <= maxWidth }) return two
      if (size <= min) break
      size = maxOf(min, size * 0.92f)
    }
    paint.textSize = min
    return (split(t, paint) ?: listOf(t)).map { TextUtils.ellipsize(it, paint, maxWidth, TextUtils.TruncateAt.END).toString() }
  }

  private fun split(text: String, paint: TextPaint): List<String>? {
    val spaces = text.indices.filter { text[it] == ' ' }
    val at = spaces.minByOrNull { i -> maxOf(paint.measureText(text, 0, i), paint.measureText(text, i + 1, text.length)) }
      ?: return null
    return listOf(text.substring(0, at), text.substring(at + 1))
  }
}
