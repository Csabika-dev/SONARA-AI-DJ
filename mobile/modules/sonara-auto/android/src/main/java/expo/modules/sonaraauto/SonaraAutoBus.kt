package expo.modules.sonaraauto

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.text.Normalizer
import java.util.Locale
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
  val openApp: String? = null,
  val changeMood: String? = null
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

  // The mood last chosen from the car (grid, voice or the Change mood button) and delivered to JS.
  @Volatile
  private var lastMoodId: String? = null

  // The mood SONARA is on, as JS reports it (chosen anywhere: phone tabs, Drive screen, computer or car).
  // Change mood moves on from it; lastMoodId is only the fallback.
  @Volatile
  var currentMoodId: String? = null
    private set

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
    labels = AutoLabels(pick("moods"), pick("nowPlaying"), pick("nothingPlaying"), pick("openApp"), pick("changeMood"))
    post { l -> l.onLabelsChanged() }
  }

  fun setCurrentMood(raw: Any?) {
    currentMoodId = text(raw, MAX_ID).ifEmpty { null }
  }

  fun findMood(id: String): AutoMood? = moods.firstOrNull { it.id == id }

  // Spoken names of SONARA's preset moods in English and Hungarian (mobile/src/i18n en.js / hu.js plus common
  // ways to say them), so "play chill on SONARA" and "játssz nyugis zenét a SONARA-n" both work whichever
  // language the app shows. Matching ignores case, accents, hyphens and filler words.
  private val MOOD_ALIASES: Map<String, List<String>> = mapOf(
    "club" to listOf("club", "klub", "clubbing", "buli", "parti", "party"),
    "techno" to listOf("techno", "tekno"),
    "hard-techno" to listOf("hard techno", "hardtechno", "kemény techno"),
    "house" to listOf("house"),
    "deep-house" to listOf("deep house", "deephouse"),
    "progressive-house" to listOf("progressive", "progressive house", "progresszív", "progresszív house"),
    "edm" to listOf("edm", "e d m", "electronic dance", "fesztivál", "festival"),
    "rnb" to listOf("r&b", "r and b", "rnb", "r n b", "rhythm and blues", "ritmus és blues"),
    "hiphop" to listOf("hip-hop", "hip hop", "hiphop", "rap"),
    "chill" to listOf("chill", "chill out", "chillout", "nyugis", "laza", "relax", "pihenés"),
    "late-night" to listOf("late night", "késő este", "késő esti", "éjszakai", "éjszaka", "night"),
    "summer" to listOf("summer", "nyár", "nyári"),
    "melancholic" to listOf("melancholic", "melankolikus", "sad", "szomorú", "borongós"),
    "high-energy" to listOf("high energy", "pörgős", "energetic", "energikus", "pörgés"),
    "focus" to listOf("focus", "fókusz", "koncentráció", "concentration", "munka")
  )

  // Common single words that are aliases but also appear in requests that name no mood ("play the night drive
  // playlist", "party songs"). They count only when they are the whole request ("play night"), never inside one.
  private val GENERIC_WORDS: Set<String> = setOf(
    "night", "ejszaka", "party", "parti", "buli", "festival", "fesztival", "rap", "sad", "relax", "laza", "munka"
  ).map { norm(it) }.toSet()

  // Words around a mood name in a spoken request ("play some chill music", "játssz egy nyugis zenét").
  private val FILLERS: Set<String> = setOf(
    "play", "start", "put", "on", "some", "the", "a", "an", "me", "mood", "music", "vibe", "vibes", "mix",
    "sonara", "please", "jatszd", "jatssz", "jatszal", "inditsd", "indits", "kerek", "kerem", "egy", "az",
    "hangulat", "hangulatot", "hangulatu", "zene", "zenet", "zeneket", "valami", "valamit", "kis", "sonaran",
    "sonarat", "legyen", "most"
  ).map { norm(it) }.toSet()

  /** Lower case, no accents, '&' as 'and', other punctuation as spaces, single spaces. */
  fun norm(s: String): String {
    val noAccents = Normalizer.normalize(s.lowercase(Locale.ROOT), Normalizer.Form.NFD).replace(Regex("\\p{Mn}+"), "")
    return noAccents.replace("&", " and ").replace(Regex("[^\\p{L}\\p{N}]+"), " ").trim().replace(Regex("\\s+"), " ")
  }

  private fun stripFillers(q: String): String = q.split(' ').filter { it.isNotEmpty() && it !in FILLERS }.joinToString(" ")

  // How well a mood answers the query: 3 exact, 2 a whole name inside the query (longer names win, so
  // "deep house" beats "house"), 1.5 a word that starts with a name ("nyárias"), 1 a name that starts with the query.
  private fun score(m: AutoMood, q: String): Double {
    val names = (listOf(m.id, m.name) + (MOOD_ALIASES[m.id] ?: emptyList())).map { norm(it) }.filter { it.isNotEmpty() }
    if (names.any { it == q }) return 3.0
    val specific = names.filter { it !in GENERIC_WORDS }
    val padded = " $q "
    val inside = specific.filter { it.length >= 3 && padded.contains(" $it ") }.maxOfOrNull { it.length }
    if (inside != null) return 2.0 + inside / 1000.0
    val words = q.split(' ')
    if (specific.any { n -> n.length >= 4 && words.any { w -> w.startsWith(n) } }) return 1.5
    if (q.length >= 3 && names.any { it.startsWith(q) }) return 1.0
    return 0.0
  }

  /** Moods for a voice or typed search, best first. Empty when nothing matches (the car then just plays). */
  fun searchMoods(query: String): List<AutoMood> {
    val full = norm(query)
    val q = stripFillers(full).ifEmpty { return emptyList() }
    return moods
      .map { it to maxOf(score(it, q), score(it, full)) }
      .filter { it.second > 0.0 }
      .sortedByDescending { it.second }
      .map { it.first }
  }

  fun searchMood(query: String): AutoMood? = searchMoods(query).firstOrNull()

  /**
   * The mood the Change mood button starts: the one after the current mood (JS reports it), else after the last
   * mood chosen from the car, else the first. Never the mood that is already on (mirrors nextMoodId in core.js).
   */
  fun nextMood(): AutoMood? {
    val list = moods
    if (list.isEmpty()) return null
    val current = currentMoodId ?: lastMoodId
    val i = list.indexOfFirst { it.id == current }
    val next = list[(i + 1) % list.size]
    return if (next.id == current) null else next
  }

  /** The car's Change mood button. -> true when a mood command went to JS. */
  fun changeMood(): Boolean {
    val m = nextMood() ?: return false
    // Not followed by a play() from Media3, so a real play right after it must not be swallowed.
    return command("mood", m.id, foldNextPlay = false)
  }

  // ---- commands to JS ----

  // -> true when the command was delivered (or deliberately folded into a mood choice).
  fun command(type: String, moodId: String? = null, foldNextPlay: Boolean = true): Boolean {
    if (type !in COMMANDS) return false
    val now = SystemClock.elapsedRealtime()
    if (type == "mood") {
      if (moodId.isNullOrEmpty()) return false
      moodPlayUntil = if (foldNextPlay) now + MOOD_PLAY_WINDOW_MS else 0L
    } else if (type == "play" && now < moodPlayUntil) {
      moodPlayUntil = 0L
      return true
    }
    val e = emitter ?: return false
    val body = if (type == "mood") mapOf("type" to type, "moodId" to moodId) else mapOf<String, Any?>("type" to type)
    return try {
      e("onCommand", body)
      if (type == "mood") lastMoodId = moodId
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
