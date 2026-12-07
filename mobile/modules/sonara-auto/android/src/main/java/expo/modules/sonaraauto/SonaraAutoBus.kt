package expo.modules.sonaraauto

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.CopyOnWriteArrayList

data class AutoMood(
  val id: String,
  val name: String,
  val subtitle: String = "",
  val artworkUrl: String = ""
)

data class AutoTrack(
  val id: String,
  val title: String,
  val artist: String = "",
  val album: String = "",
  val artworkUrl: String = "",
  val durationMs: Long = 0L
)

// Playback state as JS last reported it. The position runs on from updatedAt while playing.
data class AutoPlayback(
  val playing: Boolean = false,
  val positionMs: Long = 0L,
  val updatedAt: Long = SystemClock.elapsedRealtime()
) {
  fun positionAt(now: Long, durationMs: Long): Long {
    val p = if (playing) positionMs + (now - updatedAt).coerceAtLeast(0L) else positionMs
    return if (durationMs > 0L) p.coerceIn(0L, durationMs) else p.coerceAtLeast(0L)
  }
}

// Texts from JS in the app's language. null: the service uses its string resources (en, hu).
data class AutoLabels(
  val moods: String? = null,
  val nowPlaying: String? = null,
  val nothingPlaying: String? = null,
  val openApp: String? = null
)

// Process-wide link between the Expo module (JS) and the Android Auto media service.
// JS pushes state here; the service reads it and forwards car commands back as 'onCommand' events.
// Listeners are always called on the main thread (the Media3 player's application thread).
object SonaraAutoBus {
  interface Listener {
    fun onMoodsChanged() {}
    fun onTrackChanged() {}
    fun onPlaybackChanged() {}
    fun onLabelsChanged() {}
  }

  const val MAX_MOODS = 50
  const val MAX_TEXT = 200
  const val MAX_ID = 100
  const val MAX_URL = 2048
  const val MAX_MS = 7L * 24 * 60 * 60 * 1000
  // A play request right after a mood choice belongs to that choice (Media3 calls play() after setMediaItems).
  private const val MOOD_PLAY_WINDOW_MS = 1500L
  private val COMMANDS = setOf("play", "pause", "next", "previous", "mood")

  private val main = Handler(Looper.getMainLooper())
  private val listeners = CopyOnWriteArrayList<Listener>()

  @Volatile
  private var emitter: ((String, Map<String, Any?>) -> Unit)? = null

  @Volatile
  var moods: List<AutoMood> = emptyList()
    private set

  @Volatile
  var track: AutoTrack? = null
    private set

  @Volatile
  var playback: AutoPlayback = AutoPlayback()
    private set

  @Volatile
  var labels: AutoLabels = AutoLabels()
    private set

  @Volatile
  private var moodPlayUntil = 0L

  fun hasJs(): Boolean = emitter != null

  fun setEmitter(e: ((String, Map<String, Any?>) -> Unit)?) {
    emitter = e
    // With or without JS the car shows different hints.
    post { l -> l.onLabelsChanged() }
  }

  fun addListener(listener: Listener) {
    if (!listeners.contains(listener)) listeners.add(listener)
  }

  fun removeListener(listener: Listener) {
    listeners.remove(listener)
  }

  private fun post(block: (Listener) -> Unit) {
    main.post {
      for (l in listeners) {
        try {
          block(l)
        } catch (e: Exception) {
          // one broken listener does not stop the others
        }
      }
    }
  }

  // ---- state from JS ----

  fun setMoods(raw: List<Map<String, Any?>>?) {
    val out = ArrayList<AutoMood>()
    val seen = HashSet<String>()
    for (m in raw ?: emptyList()) {
      if (out.size >= MAX_MOODS) break
      val id = text(m["id"], MAX_ID)
      if (id.isEmpty() || !seen.add(id)) continue
      out.add(AutoMood(id, text(m["name"]).ifEmpty { id }, text(m["subtitle"]), url(m["artworkUrl"])))
    }
    moods = out
    post { l -> l.onMoodsChanged() }
  }

  fun setNowPlaying(raw: Map<String, Any?>?) {
    val next = if (raw == null) {
      null
    } else {
      val title = text(raw["title"])
      val artist = text(raw["artist"])
      if (title.isEmpty() && artist.isEmpty()) {
        null
      } else {
        AutoTrack(
          id = text(raw["id"], MAX_ID).ifEmpty { "$title—$artist" },
          title = title,
          artist = artist,
          album = text(raw["album"]),
          artworkUrl = url(raw["artworkUrl"]),
          durationMs = ms(raw["durationMs"])
        )
      }
    }
    track = next
    if (next == null) playback = AutoPlayback(false, 0L)
    post { l ->
      l.onTrackChanged()
      l.onPlaybackChanged()
    }
  }

  fun setPlaybackState(raw: Map<String, Any?>?) {
    val playing = (raw?.get("playing") as? Boolean) ?: false
    playback = AutoPlayback(playing, ms(raw?.get("positionMs")))
    post { l -> l.onPlaybackChanged() }
  }

  fun setLabels(raw: Map<String, Any?>?) {
    fun pick(k: String): String? = text(raw?.get(k), 80).ifEmpty { null }
    labels = AutoLabels(pick("moods"), pick("nowPlaying"), pick("nothingPlaying"), pick("openApp"))
    post { l -> l.onLabelsChanged() }
  }

  fun findMood(id: String): AutoMood? = moods.firstOrNull { it.id == id }

  // Voice search ("play chill on SONARA"): exact id or name first, then a name that contains the query.
  fun searchMood(query: String): AutoMood? {
    val q = query.trim().lowercase()
    if (q.isEmpty()) return null
    val list = moods
    return list.firstOrNull { it.id.lowercase() == q || it.name.lowercase() == q }
      ?: list.firstOrNull { it.name.lowercase().contains(q) || q.contains(it.name.lowercase()) }
  }

  // ---- commands to JS ----

  // -> true when the command was delivered (or deliberately folded into a mood choice).
  fun command(type: String, moodId: String? = null): Boolean {
    if (type !in COMMANDS) return false
    val now = SystemClock.elapsedRealtime()
    if (type == "mood") {
      if (moodId.isNullOrEmpty()) return false
      moodPlayUntil = now + MOOD_PLAY_WINDOW_MS
    } else if (type == "play" && now < moodPlayUntil) {
      moodPlayUntil = 0L
      return true
    }
    val e = emitter ?: return false
    val body = if (type == "mood") mapOf("type" to type, "moodId" to moodId) else mapOf<String, Any?>("type" to type)
    return try {
      e("onCommand", body)
      true
    } catch (err: Exception) {
      // JS is reloading: the car shows the real state again with the next push.
      false
    }
  }

  // Play/pause from the car: tell JS and show the requested state until JS reports the real one.
  fun requestPlaying(playing: Boolean) {
    command(if (playing) "play" else "pause")
    val t = track
    val now = SystemClock.elapsedRealtime()
    playback = AutoPlayback(playing, playback.positionAt(now, t?.durationMs ?: 0L), now)
    post { l -> l.onPlaybackChanged() }
  }

  // ---- parsing ----

  private fun text(v: Any?, max: Int = MAX_TEXT): String {
    val s = when (v) {
      is String -> v
      is Number -> if (v.toDouble().isFinite()) v.toString() else ""
      else -> ""
    }
    val clean = s.replace(Regex("[\\u0000-\\u001f\\u007f]+"), " ").replace(Regex("\\s+"), " ").trim()
    return if (clean.length > max) clean.substring(0, max).trimEnd() else clean
  }

  private fun url(v: Any?): String {
    val s = (v as? String)?.trim() ?: return ""
    if (s.isEmpty() || s.length > MAX_URL) return ""
    return if (Regex("^https?://\\S+$", RegexOption.IGNORE_CASE).matches(s)) s else ""
  }

  private fun ms(v: Any?): Long {
    val d = (v as? Number)?.toDouble() ?: return 0L
    if (!d.isFinite() || d <= 0.0) return 0L
    return d.toLong().coerceAtMost(MAX_MS)
  }
}
