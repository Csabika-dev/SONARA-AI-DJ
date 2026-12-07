package expo.modules.sonaraauto

import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

// A player that plays nothing itself: it mirrors what JS reports (the audio comes from the standalone WebView
// or from the computer) and turns the car's requests into commands for JS. The session sees a normal player
// with the right controls, title, artwork and a running position.
@OptIn(UnstableApi::class)
class SonaraAutoPlayer(looper: Looper) : SimpleBasePlayer(looper) {
  companion object {
    // Few, big controls for driving: play/pause and next. No previous (a DJ set only goes forward; its slot shows
    // the "Change mood" button instead), no seeking, no shuffle, no repeat, no thumbs/rating.
    private val COMMANDS: Player.Commands = Player.Commands.Builder()
      .addAll(
        Player.COMMAND_PLAY_PAUSE,
        Player.COMMAND_PREPARE,
        Player.COMMAND_STOP,
        Player.COMMAND_SEEK_TO_NEXT,
        Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
        Player.COMMAND_SET_MEDIA_ITEM,
        Player.COMMAND_CHANGE_MEDIA_ITEMS,
        Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
        Player.COMMAND_GET_TIMELINE,
        Player.COMMAND_GET_METADATA,
        Player.COMMAND_RELEASE
      )
      .build()
  }

  // Re-read SonaraAutoBus. Main thread only (the application looper).
  fun refresh() {
    invalidateState()
  }

  override fun getState(): State {
    val track = SonaraAutoBus.track
    val pb = SonaraAutoBus.playback
    val builder = State.Builder()
      .setAvailableCommands(COMMANDS)
      .setPlayWhenReady(pb.playing, Player.PLAY_WHEN_READY_CHANGE_REASON_REMOTE)
    if (track == null) {
      return builder.setPlaylist(emptyList()).setPlaybackState(Player.STATE_IDLE).build()
    }
    val durationMs = track.durationMs
    val item = MediaItemData.Builder(track.id)
      .setMediaItem(SonaraAutoItems.track(track))
      .setDurationUs(if (durationMs > 0L) durationMs * 1000L else C.TIME_UNSET)
      // The car shows progress but no seek bar: SONARA mixes, it does not jump inside a track.
      .setIsSeekable(false)
      .build()
    return builder
      .setPlaylist(listOf(item))
      .setCurrentMediaItemIndex(0)
      .setPlaybackState(Player.STATE_READY)
      .setContentPositionMs(PositionSupplier { pb.positionAt(SystemClock.elapsedRealtime(), durationMs) })
      .build()
  }

  override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
    SonaraAutoBus.requestPlaying(playWhenReady)
    return Futures.immediateVoidFuture()
  }

  override fun handlePrepare(): ListenableFuture<*> = Futures.immediateVoidFuture()

  override fun handleStop(): ListenableFuture<*> {
    SonaraAutoBus.requestPlaying(false)
    return Futures.immediateVoidFuture()
  }

  override fun handleRelease(): ListenableFuture<*> = Futures.immediateVoidFuture()

  // The playlist is whatever JS reports; a mood choice was already sent by the session callback.
  override fun handleSetMediaItems(
    mediaItems: List<MediaItem>,
    startIndex: Int,
    startPositionMs: Long
  ): ListenableFuture<*> = Futures.immediateVoidFuture()

  override fun handleAddMediaItems(index: Int, mediaItems: List<MediaItem>): ListenableFuture<*> =
    Futures.immediateVoidFuture()

  override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> {
    when (seekCommand) {
      Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> SonaraAutoBus.command("next")
      else -> {}
    }
    return Futures.immediateVoidFuture()
  }
}

// The player given to the session. With a one-item playlist BasePlayer would ignore next (there is no next item),
// so it is forwarded to JS here instead of reaching SimpleBasePlayer's seek logic. Previous is not an available
// command; a controller that sends it anyway still reaches JS, which ignores it (src/carMap.js).
@OptIn(UnstableApi::class)
class SonaraAutoForwardingPlayer(player: SonaraAutoPlayer) : ForwardingPlayer(player) {
  override fun seekToNext() {
    SonaraAutoBus.command("next")
  }

  override fun seekToNextMediaItem() {
    SonaraAutoBus.command("next")
  }

  override fun seekToPrevious() {
    SonaraAutoBus.command("previous")
  }

  override fun seekToPreviousMediaItem() {
    SonaraAutoBus.command("previous")
  }
}
