package expo.modules.sonaramedia

import android.app.Activity
import android.os.Handler
import android.os.Looper
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList

// The last state pushed from JS with SonaraMedia.update(info). Plain values only.
data class MediaInfo(
  val title: String = "",
  val artist: String = "",
  val album: String = "",
  val artworkUrl: String = "",
  val durationMs: Long = 0L,
  val positionMs: Long = 0L,
  val playing: Boolean = false,
  val running: Boolean = false,
  val canSkip: Boolean = false,
  val volume: Double = 0.0,
  val connected: Boolean = false,
  val showOnLockScreen: Boolean = true
)

// Localized texts passed with SonaraMedia.start(options).
data class MediaLabels(
  val play: String = "Play",
  val pause: String = "Pause",
  val next: String = "Next",
  val stop: String = "Stop",
  val openApp: String = "Open SONARA"
)

// Process-wide link between the Expo module (JS), the media service and the rear-screen activity.
// Listeners are always called on the main thread.
object SonaraMediaBus {
  interface Listener {
    fun onInfoChanged(info: MediaInfo) {}
    fun onVolumeChanged(steps: Int, max: Int) {}
    fun onVolumeKeysChanged(enabled: Boolean) {}
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val listeners = CopyOnWriteArrayList<Listener>()

  @Volatile
  var emitter: ((String, Map<String, Any?>) -> Unit)? = null

  @Volatile
  var info: MediaInfo = MediaInfo()
    private set

  @Volatile
  var volumeSteps: Int = 20
    private set

  // The volume the session shows, in steps (0..volumeSteps). Optimistic after a key press.
  @Volatile
  var steps: Int = 0
    private set

  @Volatile
  var volumeKeysEnabled: Boolean = true
    private set

  @Volatile
  var labels: MediaLabels = MediaLabels()
    private set

  @Volatile
  var channelName: String = "Playback controls"
    private set

  @Volatile
  var channelDescription: String = "SONARA playback and volume"
    private set

  @Volatile
  private var rearActivity: WeakReference<Activity>? = null

  // Set by stop(); cleared by start(). The service checks it right after startForeground(), so a stop that
  // arrives before the service exists never brings it down before startForeground() (that would crash the app).
  @Volatile
  var stopRequested: Boolean = false

  // The running media service, if any. Only read and written on the main thread.
  @Volatile
  var service: SonaraMediaService? = null

  // Stop the media service through the main thread. Never stop it with Context.stopService: a
  // service started with startForegroundService() must call startForeground() first.
  fun requestStop() {
    stopRequested = true
    // Re-check the flag: a start() that came after this stop() wins and keeps the service.
    mainHandler.post { if (stopRequested) service?.stopSelf() }
  }

  fun addListener(listener: Listener) {
    if (!listeners.contains(listener)) listeners.add(listener)
  }

  fun removeListener(listener: Listener) {
    listeners.remove(listener)
  }

  fun emit(name: String, body: Map<String, Any?>) {
    val e = emitter ?: return
    try {
      e(name, body)
    } catch (err: Exception) {
      // The JS side is gone or reloading: drop the event.
    }
  }

  fun emitTransport(action: String) {
    emit("onTransport", mapOf("action" to action))
  }

  fun applyOptions(options: Map<String, Any?>) {
    val max = (options["volumeSteps"] as? Number)?.toInt()
    if (max != null && max in 1..100) volumeSteps = max
    val keys = options["volumeKeys"] as? Boolean
    if (keys != null) volumeKeysEnabled = keys
    (options["channelName"] as? String)?.takeIf { it.isNotBlank() }?.let { channelName = it }
    (options["channelDescription"] as? String)?.takeIf { it.isNotBlank() }?.let { channelDescription = it }
    val l = options["labels"] as? Map<*, *>
    if (l != null) {
      val d = MediaLabels()
      labels = MediaLabels(
        play = (l["play"] as? String)?.takeIf { it.isNotBlank() } ?: d.play,
        pause = (l["pause"] as? String)?.takeIf { it.isNotBlank() } ?: d.pause,
        next = (l["next"] as? String)?.takeIf { it.isNotBlank() } ?: d.next,
        stop = (l["stop"] as? String)?.takeIf { it.isNotBlank() } ?: d.stop,
        openApp = (l["openApp"] as? String)?.takeIf { it.isNotBlank() } ?: d.openApp
      )
    }
    steps = stepsFor(info.volume)
  }

  fun parseInfo(m: Map<String, Any?>): MediaInfo {
    val rawVolume = (m["volume"] as? Number)?.toDouble() ?: 0.0
    val volume = if (rawVolume.isNaN()) 0.0 else rawVolume.coerceIn(0.0, 1.0)
    return MediaInfo(
      title = (m["title"] as? String) ?: "",
      artist = (m["artist"] as? String) ?: "",
      album = (m["album"] as? String) ?: "",
      artworkUrl = (m["artworkUrl"] as? String) ?: "",
      durationMs = ((m["durationMs"] as? Number)?.toLong() ?: 0L).coerceAtLeast(0L),
      positionMs = ((m["positionMs"] as? Number)?.toLong() ?: 0L).coerceAtLeast(0L),
      playing = (m["playing"] as? Boolean) ?: false,
      running = (m["running"] as? Boolean) ?: false,
      canSkip = (m["canSkip"] as? Boolean) ?: false,
      volume = volume,
      connected = (m["connected"] as? Boolean) ?: false,
      showOnLockScreen = (m["showOnLockScreen"] as? Boolean) ?: true
    )
  }

  fun setInfo(next: MediaInfo) {
    info = next
    steps = stepsFor(next.volume)
    val s = steps
    val max = volumeSteps
    mainHandler.post {
      for (l in listeners) {
        l.onInfoChanged(next)
        l.onVolumeChanged(s, max)
      }
    }
  }

  // A volume change made on the phone (keys, system panel, rear screen): show it now and tell JS.
  fun setLocalVolume(value: Int) {
    val max = volumeSteps
    val n = value.coerceIn(0, max)
    steps = n
    emit("onVolume", mapOf("steps" to n, "max" to max))
    mainHandler.post {
      for (l in listeners) l.onVolumeChanged(n, max)
    }
  }

  // direction: -1 or 1. 0 and anything else (mute toggles) is ignored.
  fun adjustVolume(direction: Int) {
    if (direction != 1 && direction != -1) return
    setLocalVolume(steps + direction)
  }

  fun setVolumeKeys(enabled: Boolean) {
    volumeKeysEnabled = enabled
    mainHandler.post {
      for (l in listeners) l.onVolumeKeysChanged(enabled)
    }
  }

  fun setRearActivity(activity: Activity?) {
    rearActivity = if (activity == null) null else WeakReference(activity)
  }

  fun isRearActivity(activity: Activity): Boolean = rearActivity?.get() === activity

  fun requestRearFinish() {
    mainHandler.post {
      val a = rearActivity?.get()
      if (a != null && !a.isFinishing) a.finish()
    }
  }

  private fun stepsFor(volume: Double): Int {
    val max = volumeSteps
    return Math.round(volume * max).toInt().coerceIn(0, max)
  }
}
