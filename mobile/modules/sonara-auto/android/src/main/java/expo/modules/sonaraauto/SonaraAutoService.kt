package expo.modules.sonaraauto

import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.Process
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

// Android Auto entry point: a Media3 MediaLibraryService with a mirror player (SonaraAutoPlayer).
// The car browses Moods (a grid of glass tiles) / Now playing and sends play, pause, next, mood choices and the
// Change mood button, which go to JS. Artwork tiles come from SonaraAutoArtProvider (read access granted here).
// The phone's own notification and lock-screen controls stay with the sonara-media module, so this service
// posts no notification of its own; it lives while the car is bound to it.
@OptIn(UnstableApi::class)
class SonaraAutoService : MediaLibraryService(), SonaraAutoBus.Listener {
  private var player: SonaraAutoPlayer? = null
  private var session: MediaLibrarySession? = null

  private val callback = object : MediaLibrarySession.Callback {
    // The service is exported (the car must find it), so every app on the phone could bind to it. Only the car
    // hosts, the system and SONARA itself may connect: the others could drive the user's computer in remote mode.
    override fun onConnect(
      session: MediaSession,
      controller: MediaSession.ControllerInfo
    ): MediaSession.ConnectionResult =
      if (isTrustedController(controller)) {
        grantArtwork(controller.packageName)
        MediaSession.ConnectionResult.AcceptedResultBuilder(session)
          .setAvailableSessionCommands(
            MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
              .add(SonaraAutoItems.CHANGE_MOOD_COMMAND)
              .build()
          )
          .build()
      } else {
        MediaSession.ConnectionResult.reject()
      }

    override fun onGetLibraryRoot(
      session: MediaLibrarySession,
      browser: MediaSession.ControllerInfo,
      params: LibraryParams?
    ): ListenableFuture<LibraryResult<MediaItem>> =
      Futures.immediateFuture(LibraryResult.ofItem(SonaraAutoItems.root(), rootParams(params)))

    // The car's search screen and "search SONARA for ..." show the matching mood tiles.
    override fun onSearch(
      session: MediaLibrarySession,
      browser: MediaSession.ControllerInfo,
      query: String,
      params: LibraryParams?
    ): ListenableFuture<LibraryResult<Void>> {
      session.notifySearchResultChanged(browser, query, SonaraAutoBus.searchMoods(query).size, params)
      return Futures.immediateFuture(LibraryResult.ofVoid())
    }

    override fun onGetSearchResult(
      session: MediaLibrarySession,
      browser: MediaSession.ControllerInfo,
      query: String,
      page: Int,
      pageSize: Int,
      params: LibraryParams?
    ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
      val found = SonaraAutoBus.searchMoods(query).map { SonaraAutoItems.mood(it) }
      return Futures.immediateFuture(LibraryResult.ofItemList(pageOf(found, page, pageSize), params))
    }

    // The Change mood button.
    override fun onCustomCommand(
      session: MediaSession,
      controller: MediaSession.ControllerInfo,
      customCommand: SessionCommand,
      args: Bundle
    ): ListenableFuture<SessionResult> {
      if (customCommand.customAction == SonaraAutoItems.ACTION_CHANGE_MOOD) {
        SonaraAutoBus.changeMood()
        return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
      }
      return super.onCustomCommand(session, controller, customCommand, args)
    }

    override fun onGetItem(
      session: MediaLibrarySession,
      browser: MediaSession.ControllerInfo,
      mediaId: String
    ): ListenableFuture<LibraryResult<MediaItem>> {
      val item = findItem(mediaId)
      return Futures.immediateFuture(
        if (item != null) LibraryResult.ofItem(item, null) else LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE)
      )
    }

    override fun onGetChildren(
      session: MediaLibrarySession,
      browser: MediaSession.ControllerInfo,
      parentId: String,
      page: Int,
      pageSize: Int,
      params: LibraryParams?
    ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
      val all = children(parentId)
        ?: return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE))
      return Futures.immediateFuture(LibraryResult.ofItemList(pageOf(all, page, pageSize), params))
    }

    // A tap on a mood or on the current track, or a voice search ("play chill on SONARA", English or
    // Hungarian mood names). Moods go to JS right away; the play() that Media3 sends next is folded into the
    // mood choice by SonaraAutoBus. A search that names no mood just plays (resumes the set).
    override fun onAddMediaItems(
      mediaSession: MediaSession,
      controller: MediaSession.ControllerInfo,
      mediaItems: MutableList<MediaItem>
    ): ListenableFuture<MutableList<MediaItem>> {
      val out = ArrayList<MediaItem>()
      for (item in mediaItems) {
        val id = item.mediaId
        val query = item.requestMetadata.searchQuery
        val mood = when {
          id.startsWith(SonaraAutoItems.MOOD_PREFIX) -> SonaraAutoBus.findMood(id.removePrefix(SonaraAutoItems.MOOD_PREFIX))
          !query.isNullOrBlank() -> SonaraAutoBus.searchMood(query)
          else -> null
        }
        if (mood != null) {
          SonaraAutoBus.command("mood", mood.id)
          out.add(SonaraAutoItems.mood(mood))
        } else if (id == SonaraAutoItems.TRACK_ID) {
          SonaraAutoBus.track?.let { out.add(SonaraAutoItems.track(it)) }
        }
      }
      return Futures.immediateFuture(out)
    }
  }

  override fun onCreate() {
    super.onCreate()
    SonaraAutoArt.init(packageName)
    val mirror = SonaraAutoPlayer(Looper.getMainLooper())
    player = mirror
    val builder = MediaLibrarySession.Builder(this, SonaraAutoForwardingPlayer(mirror), callback)
      .setId("sonara-auto")
      .setMediaButtonPreferences(buttons())
    launchIntent()?.let { builder.setSessionActivity(it) }
    session = builder.build()
    SonaraAutoBus.addListener(this)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

  // No notification from this service: sonara-media already shows SONARA's controls on the phone.
  override fun onUpdateNotification(session: MediaSession, startInForegroundRequired: Boolean) {}

  override fun onDestroy() {
    SonaraAutoBus.removeListener(this)
    session?.let {
      it.player.release()
      it.release()
    }
    session = null
    player = null
    super.onDestroy()
  }

  // ---- SonaraAutoBus.Listener (main thread) ----

  override fun onMoodsChanged() {
    val s = session ?: return
    s.notifyChildrenChanged(SonaraAutoItems.MOODS_ID, children(SonaraAutoItems.MOODS_ID)?.size ?: 0, null)
  }

  override fun onTrackChanged() {
    player?.refresh()
    val s = session ?: return
    s.notifyChildrenChanged(SonaraAutoItems.NOW_ID, 1, null)
  }

  override fun onPlaybackChanged() {
    player?.refresh()
  }

  override fun onLabelsChanged() {
    val s = session ?: return
    s.setMediaButtonPreferences(buttons())
    s.notifyChildrenChanged(SonaraAutoItems.ROOT_ID, 2, null)
    s.notifyChildrenChanged(SonaraAutoItems.MOODS_ID, children(SonaraAutoItems.MOODS_ID)?.size ?: 0, null)
    s.notifyChildrenChanged(SonaraAutoItems.NOW_ID, 1, null)
  }

  // ---- browse tree ----

  private fun buttons(): ImmutableList<CommandButton> = ImmutableList.of(
    SonaraAutoItems.changeMoodButton(label(SonaraAutoBus.labels.changeMood, R.string.sonara_auto_change_mood))
  )

  // Root hints: grids by default (Moods), search supported. The caller's own flags and extras are kept.
  private fun rootParams(params: LibraryParams?): LibraryParams {
    val extras = Bundle()
    params?.extras?.let { extras.putAll(it) }
    extras.putAll(SonaraAutoItems.rootExtras())
    return LibraryParams.Builder()
      .setOffline(params?.isOffline ?: false)
      .setRecent(params?.isRecent ?: false)
      .setSuggested(params?.isSuggested ?: false)
      .setExtras(extras)
      .build()
  }

  // The car draws artwork from content:// URIs it was granted. Read access to the /art/ prefix of
  // SonaraAutoArtProvider (generated tiles only) goes to each verified car host; never to other apps.
  private fun grantArtwork(pkg: String) {
    if (pkg == packageName || pkg !in CAR_HOSTS) return
    val base = SonaraAutoArt.baseUri() ?: return
    try {
      grantUriPermission(pkg, base, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
    } catch (e: Exception) {
      // the host is gone or not installed: no artwork, everything else still works
    }
  }

  private fun label(fromJs: String?, res: Int): String = fromJs ?: getString(res)

  private fun children(parentId: String): List<MediaItem>? {
    val labels = SonaraAutoBus.labels
    return when (parentId) {
      SonaraAutoItems.ROOT_ID -> listOf(
        SonaraAutoItems.moodsFolder(label(labels.moods, R.string.sonara_auto_moods)),
        SonaraAutoItems.nowFolder(label(labels.nowPlaying, R.string.sonara_auto_now_playing))
      )
      SonaraAutoItems.MOODS_ID -> {
        val moods = SonaraAutoBus.moods
        if (!SonaraAutoBus.hasJs() || moods.isEmpty()) {
          listOf(SonaraAutoItems.hint(label(labels.openApp, R.string.sonara_auto_open_app)))
        } else {
          moods.map { SonaraAutoItems.mood(it) }
        }
      }
      SonaraAutoItems.NOW_ID -> {
        val t = SonaraAutoBus.track
        when {
          !SonaraAutoBus.hasJs() -> listOf(SonaraAutoItems.hint(label(labels.openApp, R.string.sonara_auto_open_app)))
          t == null -> listOf(SonaraAutoItems.hint(label(labels.nothingPlaying, R.string.sonara_auto_nothing_playing)))
          else -> listOf(SonaraAutoItems.track(t))
        }
      }
      else -> null
    }
  }

  private fun findItem(mediaId: String): MediaItem? {
    val labels = SonaraAutoBus.labels
    return when {
      mediaId == SonaraAutoItems.ROOT_ID -> SonaraAutoItems.root()
      mediaId == SonaraAutoItems.MOODS_ID -> SonaraAutoItems.moodsFolder(label(labels.moods, R.string.sonara_auto_moods))
      mediaId == SonaraAutoItems.NOW_ID -> SonaraAutoItems.nowFolder(label(labels.nowPlaying, R.string.sonara_auto_now_playing))
      mediaId == SonaraAutoItems.TRACK_ID -> SonaraAutoBus.track?.let { SonaraAutoItems.track(it) }
      mediaId.startsWith(SonaraAutoItems.MOOD_PREFIX) ->
        SonaraAutoBus.findMood(mediaId.removePrefix(SonaraAutoItems.MOOD_PREFIX))?.let { SonaraAutoItems.mood(it) }
      else -> null
    }
  }

  private fun pageOf(all: List<MediaItem>, page: Int, pageSize: Int): List<MediaItem> {
    if (page < 0 || pageSize <= 0) return all
    val from = page.toLong() * pageSize.toLong()
    if (from >= all.size) return emptyList()
    val to = minOf(all.size.toLong(), from + pageSize).toInt()
    return all.subList(from.toInt(), to)
  }

  // ---- who may connect ----

  private fun isTrustedController(controller: MediaSession.ControllerInfo): Boolean {
    val uid = controller.uid
    if (uid == Process.myUid() || uid == Process.SYSTEM_UID) return true
    // Holders of MEDIA_CONTENT_CONTROL and enabled notification listeners (SystemUI, the system media controls).
    if (controller.isTrusted) return true
    val pkg = controller.packageName
    if (pkg !in CAR_HOSTS) return false
    // The package name is checked against the caller's uid by the system. A car host must also be part of the
    // system image or come from Google Play, so a sideloaded app can not claim the name.
    return packageOwnedByUid(pkg, uid) && (isSystemApp(pkg) || installedFromPlay(pkg))
  }

  private fun packageOwnedByUid(pkg: String, uid: Int): Boolean =
    packageManager.getPackagesForUid(uid)?.contains(pkg) == true

  private fun isSystemApp(pkg: String): Boolean = try {
    val info = packageManager.getApplicationInfo(pkg, 0)
    (info.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP)) != 0
  } catch (e: PackageManager.NameNotFoundException) {
    false
  }

  @Suppress("DEPRECATION")
  private fun installedFromPlay(pkg: String): Boolean = try {
    val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      packageManager.getInstallSourceInfo(pkg).installingPackageName
    } else {
      packageManager.getInstallerPackageName(pkg)
    }
    installer == PLAY_STORE
  } catch (e: Exception) {
    false
  }

  private fun launchIntent(): PendingIntent? {
    val intent = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    return PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  companion object {
    /** Android Auto (phone projection), the Google car assistant and Android Automotive's media centre. */
    private val CAR_HOSTS = setOf(
      "com.google.android.projection.gearhead",
      "com.google.android.carassistant",
      "com.android.car.media"
    )
    private const val PLAY_STORE = "com.android.vending"
  }
}
