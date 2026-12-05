package expo.modules.sonaramedia

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.MediaMetadata
import android.media.VolumeProvider
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

// Foreground service (type mediaPlayback) that owns SONARA's MediaSession:
// - lock screen / control centre controls and metadata (MediaStyle notification linked to the session),
// - hardware volume keys and the system volume panel through a remote VolumeProvider (20 absolute steps).
// SONARA itself plays on the computer; every control is forwarded to JS as an event and sent over Wi-Fi.
class SonaraMediaService : Service(), SonaraMediaBus.Listener {
  companion object {
    const val CHANNEL_ID = "sonara_playback"
    const val NOTIFICATION_ID = 7310
    const val ACTION_PLAY = "com.sonara.remote.media.PLAY"
    const val ACTION_PAUSE = "com.sonara.remote.media.PAUSE"
    const val ACTION_NEXT = "com.sonara.remote.media.NEXT"
    const val ACTION_STOP = "com.sonara.remote.media.STOP"
    private const val MAX_ART_BYTES = 2 * 1024 * 1024
    private const val ART_MAX_SIDE = 512
    private const val TIMEOUT_MS = 4000
    private const val NOTIFY_MIN_INTERVAL_MS = 1000L
  }

  private val handler = Handler(Looper.getMainLooper())
  private var session: MediaSession? = null
  private var provider: VolumeProvider? = null
  private var remoteVolume = false
  private var executor: ExecutorService? = null
  private var foreground = false

  private var artUrl = ""
  private var artLoadingUrl = ""
  private var artBitmap: Bitmap? = null

  private var metadataKey = ""
  private var notificationKey = ""
  private var lastPlaying = false
  private var lastNotifyAt = 0L
  private var notifyPending = false
  private val notifyRunnable = Runnable { postNotification() }

  private val callback = object : MediaSession.Callback() {
    override fun onPlay() {
      SonaraMediaBus.emitTransport("play")
    }

    override fun onPause() {
      SonaraMediaBus.emitTransport("pause")
    }

    override fun onSkipToNext() {
      SonaraMediaBus.emitTransport("next")
    }

    override fun onStop() {
      SonaraMediaBus.emitTransport("stop")
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    executor = Executors.newSingleThreadExecutor()
    createChannel()

    val s = MediaSession(this, "SONARA")
    // The callback goes in before the session becomes active.
    s.setCallback(callback, handler)
    launchIntent()?.let { s.setSessionActivity(it) }
    session = s
    applyVolumeKeys(SonaraMediaBus.volumeKeysEnabled)
    val info = SonaraMediaBus.info
    lastPlaying = info.playing
    applySession(info)
    s.isActive = true

    SonaraMediaBus.service = this
    SonaraMediaBus.addListener(this)
    startInForeground()
    maybeLoadArt(info.artworkUrl)
    // stop() came before we existed: startForeground() has run, so stopping now is safe.
    if (SonaraMediaBus.stopRequested) stopSelf()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_PLAY -> SonaraMediaBus.emitTransport("play")
      ACTION_PAUSE -> SonaraMediaBus.emitTransport("pause")
      ACTION_NEXT -> SonaraMediaBus.emitTransport("next")
      ACTION_STOP -> SonaraMediaBus.emitTransport("stop")
      else -> startInForeground()
    }
    if (SonaraMediaBus.stopRequested) stopSelf()
    // If the process dies the JS link is gone too: do not restart on our own.
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    if (SonaraMediaBus.service === this) SonaraMediaBus.service = null
    SonaraMediaBus.removeListener(this)
    handler.removeCallbacks(notifyRunnable)
    notifyPending = false
    val s = session
    session = null
    provider = null
    if (s != null) {
      try {
        s.isActive = false
        s.release()
      } catch (e: Exception) {
        // already released
      }
    }
    if (foreground) {
      stopForeground(Service.STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    executor?.shutdownNow()
    executor = null
    artBitmap = null
    SonaraMediaBus.requestRearFinish()
    super.onDestroy()
  }

  // region SonaraMediaBus.Listener (main thread)

  override fun onInfoChanged(info: MediaInfo) {
    if (session == null) return
    applySession(info)
    maybeLoadArt(info.artworkUrl)
    val playChanged = info.playing != lastPlaying
    lastPlaying = info.playing
    scheduleNotify(playChanged)
  }

  override fun onVolumeChanged(steps: Int, max: Int) {
    val p = provider ?: return
    val n = steps.coerceIn(0, p.maxVolume)
    if (p.currentVolume != n) p.currentVolume = n
  }

  override fun onVolumeKeysChanged(enabled: Boolean) {
    if (session == null) return
    if (enabled != remoteVolume) applyVolumeKeys(enabled)
  }

  // endregion

  private fun applyVolumeKeys(enabled: Boolean) {
    val s = session ?: return
    if (enabled) {
      val max = SonaraMediaBus.volumeSteps
      val p = object : VolumeProvider(VolumeProvider.VOLUME_CONTROL_ABSOLUTE, max, SonaraMediaBus.steps.coerceIn(0, max)) {
        override fun onSetVolumeTo(volume: Int) {
          SonaraMediaBus.setLocalVolume(volume)
          currentVolume = SonaraMediaBus.steps.coerceIn(0, maxVolume)
        }

        override fun onAdjustVolume(direction: Int) {
          if (direction != 1 && direction != -1) return
          SonaraMediaBus.adjustVolume(direction)
          currentVolume = SonaraMediaBus.steps.coerceIn(0, maxVolume)
        }
      }
      provider = p
      s.setPlaybackToRemote(p)
    } else {
      provider = null
      s.setPlaybackToLocal(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
    }
    remoteVolume = enabled
  }

  private fun applySession(info: MediaInfo) {
    val s = session ?: return
    var actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
      PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP
    if (info.canSkip) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
    val state = when {
      info.playing -> PlaybackState.STATE_PLAYING
      info.running -> PlaybackState.STATE_PAUSED
      else -> PlaybackState.STATE_STOPPED
    }
    val speed = if (info.playing) 1f else 0f
    s.setPlaybackState(
      PlaybackState.Builder()
        .setActions(actions)
        .setState(state, info.positionMs, speed, SystemClock.elapsedRealtime())
        .build()
    )
    refreshMetadata(info)
  }

  private fun refreshMetadata(info: MediaInfo) {
    val s = session ?: return
    val bitmap = artBitmap
    val key = listOf(info.title, info.artist, info.album, info.durationMs.toString(), artUrl, (bitmap != null).toString())
      .joinToString("\u0001")
    if (key == metadataKey) return
    metadataKey = key
    val b = MediaMetadata.Builder()
      .putString(MediaMetadata.METADATA_KEY_TITLE, displayTitle(info))
      .putString(MediaMetadata.METADATA_KEY_ARTIST, info.artist)
      .putString(MediaMetadata.METADATA_KEY_ALBUM, info.album)
      .putLong(MediaMetadata.METADATA_KEY_DURATION, info.durationMs)
    if (bitmap != null) {
      b.putBitmap(MediaMetadata.METADATA_KEY_ART, bitmap)
      b.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bitmap)
    }
    s.setMetadata(b.build())
  }

  private fun displayTitle(info: MediaInfo): String = if (info.title.isNotEmpty()) info.title else "SONARA"

  // region Notification

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < 26) return
    val nm = getSystemService(NotificationManager::class.java) ?: return
    val channel = NotificationChannel(CHANNEL_ID, SonaraMediaBus.channelName, NotificationManager.IMPORTANCE_LOW)
    channel.description = SonaraMediaBus.channelDescription
    channel.setSound(null, null)
    channel.setShowBadge(false)
    channel.enableVibration(false)
    channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    try {
      nm.createNotificationChannel(channel)
    } catch (e: Exception) {
      // a channel problem must not stop the session
    }
  }

  @Suppress("DEPRECATION")
  private fun legacyBuilder(): Notification.Builder = Notification.Builder(this)

  private fun buildNotification(): Notification {
    val info = SonaraMediaBus.info
    val labels = SonaraMediaBus.labels
    val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID) else legacyBuilder()
    // Framework drawable: an adaptive launcher icon is not a valid status-bar icon on every Android version.
    builder.setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(displayTitle(info))
      .setContentText(if (info.artist.isNotEmpty()) info.artist else info.album)
      .setOngoing(true)
      .setShowWhen(false)
      .setOnlyAlertOnce(true)
      .setColor(Color.rgb(124, 58, 237))
      .setCategory(Notification.CATEGORY_TRANSPORT)
      .setVisibility(if (info.showOnLockScreen) Notification.VISIBILITY_PUBLIC else Notification.VISIBILITY_SECRET)
    launchIntent()?.let { builder.setContentIntent(it) }
    artBitmap?.let { builder.setLargeIcon(it) }

    if (info.playing) {
      builder.addAction(action(android.R.drawable.ic_media_pause, labels.pause, ACTION_PAUSE, 1))
    } else {
      builder.addAction(action(android.R.drawable.ic_media_play, labels.play, ACTION_PLAY, 2))
    }
    builder.addAction(action(android.R.drawable.ic_media_next, labels.next, ACTION_NEXT, 3))
    builder.addAction(action(android.R.drawable.ic_menu_close_clear_cancel, labels.stop, ACTION_STOP, 4))

    val s = session
    if (s != null) {
      builder.setStyle(
        Notification.MediaStyle()
          .setMediaSession(s.sessionToken)
          .setShowActionsInCompactView(0, 1)
      )
    }
    return builder.build()
  }

  private fun action(icon: Int, title: String, intentAction: String, requestCode: Int): Notification.Action {
    val intent = Intent(this, SonaraMediaService::class.java).setAction(intentAction)
    val pending = PendingIntent.getService(
      this,
      requestCode,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
    return Notification.Action.Builder(Icon.createWithResource(this, icon), title, pending).build()
  }

  private fun launchIntent(): PendingIntent? {
    var launch: Intent? = null
    try {
      launch = packageManager.getLaunchIntentForPackage(packageName)
    } catch (e: Exception) {
      launch = null
    }
    if (launch == null) return null
    return PendingIntent.getActivity(
      this,
      0,
      launch,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
  }

  private fun startInForeground() {
    val notification = buildNotification()
    try {
      if (Build.VERSION.SDK_INT >= 29) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      foreground = true
      lastNotifyAt = SystemClock.elapsedRealtime()
      notificationKey = notificationKeyOf(SonaraMediaBus.info)
    } catch (e: Exception) {
      // Not allowed to run in the foreground right now (e.g. started from the background on Android 12+).
      foreground = false
      stopSelf()
    }
  }

  private fun notificationKeyOf(info: MediaInfo): String =
    listOf(displayTitle(info), info.artist, info.album, info.playing.toString(), info.showOnLockScreen.toString(),
      artUrl, (artBitmap != null).toString()).joinToString("\u0001")

  // Re-post at most once per second, except for play/pause changes which show at once.
  private fun scheduleNotify(force: Boolean) {
    if (!foreground) return
    if (!force && notificationKeyOf(SonaraMediaBus.info) == notificationKey) return
    val wait = NOTIFY_MIN_INTERVAL_MS - (SystemClock.elapsedRealtime() - lastNotifyAt)
    if (force || wait <= 0L) {
      handler.removeCallbacks(notifyRunnable)
      postNotification()
    } else if (!notifyPending) {
      notifyPending = true
      handler.postDelayed(notifyRunnable, wait)
    }
  }

  private fun postNotification() {
    notifyPending = false
    if (!foreground || session == null) return
    lastNotifyAt = SystemClock.elapsedRealtime()
    notificationKey = notificationKeyOf(SonaraMediaBus.info)
    val nm = getSystemService(NotificationManager::class.java) ?: return
    try {
      nm.notify(NOTIFICATION_ID, buildNotification())
    } catch (e: Exception) {
      // notifications blocked: the session itself still works
    }
  }

  // endregion

  // region Artwork (single background thread, results posted back to the main thread)

  private fun maybeLoadArt(url: String) {
    if (url == artUrl || url == artLoadingUrl) return
    if (url.isEmpty()) {
      artLoadingUrl = ""
      artUrl = ""
      artBitmap = null
      refreshMetadata(SonaraMediaBus.info)
      scheduleNotify(true)
      return
    }
    // A new track: drop the old picture now instead of showing it on the wrong song.
    if (artBitmap != null) {
      artBitmap = null
      artUrl = ""
      refreshMetadata(SonaraMediaBus.info)
    }
    val ex = executor ?: return
    artLoadingUrl = url
    try {
      ex.execute {
        val bitmap = fetchBitmap(url)
        handler.post {
          if (session != null && artLoadingUrl == url) {
            artLoadingUrl = ""
            artUrl = url
            artBitmap = bitmap
            refreshMetadata(SonaraMediaBus.info)
            scheduleNotify(true)
          }
        }
      }
    } catch (e: Exception) {
      // executor shut down
      artLoadingUrl = ""
    }
  }

  private fun fetchBitmap(url: String): Bitmap? {
    if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) return null
    var conn: HttpURLConnection? = null
    try {
      conn = URL(url).openConnection() as? HttpURLConnection ?: return null
      conn.connectTimeout = TIMEOUT_MS
      conn.readTimeout = TIMEOUT_MS
      conn.instanceFollowRedirects = true
      val code = conn.responseCode
      if (code < 200 || code > 299) return null
      val declared = conn.contentLength
      if (declared > MAX_ART_BYTES) return null
      val bytes = readLimited(conn.inputStream, MAX_ART_BYTES) ?: return null
      return decodeSampled(bytes)
    } catch (e: Exception) {
      return null
    } catch (e: OutOfMemoryError) {
      return null
    } finally {
      try {
        conn?.disconnect()
      } catch (e: Exception) {
        // ignore
      }
    }
  }

  private fun readLimited(input: InputStream, limit: Int): ByteArray? {
    return input.use { stream ->
      val out = ByteArrayOutputStream()
      val buffer = ByteArray(16 * 1024)
      var total = 0
      var tooBig = false
      while (true) {
        val n = stream.read(buffer)
        if (n < 0) break
        total += n
        if (total > limit) {
          tooBig = true
          break
        }
        out.write(buffer, 0, n)
      }
      if (tooBig) null else out.toByteArray()
    }
  }

  private fun decodeSampled(bytes: ByteArray): Bitmap? {
    val bounds = BitmapFactory.Options()
    bounds.inJustDecodeBounds = true
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    val w = bounds.outWidth
    val h = bounds.outHeight
    if (w <= 0 || h <= 0) return null
    var sample = 1
    while (maxOf(w, h) / sample > ART_MAX_SIDE * 2) sample *= 2
    val opts = BitmapFactory.Options()
    opts.inSampleSize = sample
    val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
    val longest = maxOf(decoded.width, decoded.height)
    if (longest <= ART_MAX_SIDE) return decoded
    val scale = ART_MAX_SIDE.toFloat() / longest.toFloat()
    val sw = maxOf(1, (decoded.width * scale).toInt())
    val sh = maxOf(1, (decoded.height * scale).toInt())
    val scaled = Bitmap.createScaledBitmap(decoded, sw, sh, true)
    if (scaled !== decoded) decoded.recycle()
    return scaled
  }

  // endregion
}
