package expo.modules.sonaraauto

import android.net.Uri
import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.SessionCommand

// The browse tree the car sees:
//   root            (content style supported: grids by default, search supported)
//   |- Moods        (tab: one playable glass tile per SONARA mood, shown as a GRID of large tiles)
//   '- Now playing  (tab: the current track, or a hint, shown as a LIST)
object SonaraAutoItems {
  const val ROOT_ID = "sonara:root"
  const val MOODS_ID = "sonara:moods"
  const val NOW_ID = "sonara:now"
  const val TRACK_ID = "sonara:track"
  const val HINT_ID = "sonara:hint"
  const val MOOD_PREFIX = "sonara:mood:"

  // The car's "Change mood" button (a custom session command).
  const val ACTION_CHANGE_MOOD = "sonara.auto.CHANGE_MOOD"
  val CHANGE_MOOD_COMMAND = SessionCommand(ACTION_CHANGE_MOOD, Bundle.EMPTY)

  // androidx.media.utils.MediaConstants values (that library is not a dependency here).
  const val CONTENT_STYLE_SUPPORTED = "android.media.browse.CONTENT_STYLE_SUPPORTED"
  const val CONTENT_STYLE_BROWSABLE = "android.media.browse.CONTENT_STYLE_BROWSABLE_HINT"
  const val CONTENT_STYLE_PLAYABLE = "android.media.browse.CONTENT_STYLE_PLAYABLE_HINT"
  const val SEARCH_SUPPORTED = "android.media.browse.SEARCH_SUPPORTED"
  const val CONTENT_STYLE_LIST = 1
  const val CONTENT_STYLE_GRID = 2

  // Tab icons: plain white vector drawables, as Android Auto asks for.
  const val ICON_TAB_MOODS = "sonara_auto_tab_moods"
  const val ICON_TAB_NOW = "sonara_auto_tab_now"

  private fun uri(url: String): Uri? = if (url.isEmpty()) null else Uri.parse(url)

  /** Extras returned with the library root: the car may use grids, and SONARA can be searched by voice. */
  fun rootExtras(): Bundle = Bundle().apply {
    putBoolean(CONTENT_STYLE_SUPPORTED, true)
    putBoolean(SEARCH_SUPPORTED, true)
    putInt(CONTENT_STYLE_BROWSABLE, CONTENT_STYLE_GRID)
    putInt(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_GRID)
  }

  fun root(): MediaItem = folder(ROOT_ID, "SONARA", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED, rootExtras(), null)

  fun moodsFolder(title: String): MediaItem {
    val extras = Bundle().apply {
      putInt(CONTENT_STYLE_BROWSABLE, CONTENT_STYLE_GRID)
      putInt(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_GRID)
    }
    return folder(MOODS_ID, title, MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS, extras, SonaraAutoArt.resourceUri(ICON_TAB_MOODS))
  }

  // Now playing stays a list: one wide row with the cover and the title is easier to read than a lone tile.
  fun nowFolder(title: String): MediaItem {
    val extras = Bundle().apply {
      putInt(CONTENT_STYLE_BROWSABLE, CONTENT_STYLE_LIST)
      putInt(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_LIST)
    }
    return folder(NOW_ID, title, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED, extras, SonaraAutoArt.resourceUri(ICON_TAB_NOW))
  }

  // A mood tile: the JS artwork if it sent one, else the generated glass tile with the mood's name.
  fun mood(m: AutoMood): MediaItem = MediaItem.Builder()
    .setMediaId(MOOD_PREFIX + m.id)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(m.name)
        .setSubtitle(m.subtitle.ifEmpty { null })
        .setArtworkUri(uri(m.artworkUrl) ?: SonaraAutoArt.moodUri(m))
        .setIsBrowsable(false)
        .setIsPlayable(true)
        .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST)
        .build()
    )
    .build()

  // The current track: its cover, or the glass SONARA tile when it has none.
  fun track(t: AutoTrack): MediaItem = MediaItem.Builder()
    .setMediaId(TRACK_ID)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(t.title.ifEmpty { t.artist })
        .setArtist(t.artist.ifEmpty { null })
        .setAlbumTitle(t.album.ifEmpty { null })
        .setSubtitle(t.artist.ifEmpty { null })
        .setArtworkUri(uri(t.artworkUrl) ?: SonaraAutoArt.trackUri())
        .setIsBrowsable(false)
        .setIsPlayable(true)
        .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
        .build()
    )
    .build()

  // A line of text (nothing playing, open the app) on the glass SONARA tile. Neither browsable nor playable.
  fun hint(title: String): MediaItem = MediaItem.Builder()
    .setMediaId(HINT_ID)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(title)
        .setArtworkUri(SonaraAutoArt.trackUri())
        .setIsBrowsable(false)
        .setIsPlayable(false)
        .build()
    )
    .build()

  /**
   * The only extra button: "Change mood", a white glyph the car tints. It takes the slot of "previous" (a DJ set only goes
   * forward, so previous is not offered) and falls back to the overflow row. Play/pause and next are the
   * standard buttons; thumbs, shuffle and repeat are never offered.
   */
  @OptIn(UnstableApi::class)
  fun changeMoodButton(label: String): CommandButton = CommandButton.Builder(CommandButton.ICON_UNDEFINED)
    .setDisplayName(label)
    .setCustomIconResId(R.drawable.sonara_auto_change_mood)
    .setSessionCommand(CHANGE_MOOD_COMMAND)
    .setSlots(CommandButton.SLOT_BACK, CommandButton.SLOT_OVERFLOW)
    .build()

  private fun folder(id: String, title: String, type: Int, extras: Bundle?, icon: Uri?): MediaItem = MediaItem.Builder()
    .setMediaId(id)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(title)
        .setArtworkUri(icon)
        .setIsBrowsable(true)
        .setIsPlayable(false)
        .setMediaType(type)
        .setExtras(extras)
        .build()
    )
    .build()
}
