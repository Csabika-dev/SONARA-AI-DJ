package expo.modules.sonaraauto

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata

// The browse tree the car sees:
//   root
//   |- Moods        (browsable tab: one playable item per SONARA mood, shown as a grid)
//   '- Now playing  (browsable tab: the current track, or a hint)
object SonaraAutoItems {
  const val ROOT_ID = "sonara:root"
  const val MOODS_ID = "sonara:moods"
  const val NOW_ID = "sonara:now"
  const val TRACK_ID = "sonara:track"
  const val HINT_ID = "sonara:hint"
  const val MOOD_PREFIX = "sonara:mood:"

  // androidx.media.utils.MediaConstants values (not a dependency here): show playable children as a grid.
  private const val CONTENT_STYLE_PLAYABLE = "android.media.browse.CONTENT_STYLE_PLAYABLE_HINT"
  private const val CONTENT_STYLE_GRID = 2

  private fun uri(url: String): Uri? = if (url.isEmpty()) null else Uri.parse(url)

  fun root(): MediaItem = folder(ROOT_ID, "SONARA", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED, null)

  fun moodsFolder(title: String): MediaItem {
    val extras = Bundle().apply { putInt(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_GRID) }
    return folder(MOODS_ID, title, MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS, extras)
  }

  fun nowFolder(title: String): MediaItem = folder(NOW_ID, title, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED, null)

  fun mood(m: AutoMood): MediaItem = MediaItem.Builder()
    .setMediaId(MOOD_PREFIX + m.id)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(m.name)
        .setSubtitle(m.subtitle.ifEmpty { null })
        .setArtworkUri(uri(m.artworkUrl))
        .setIsBrowsable(false)
        .setIsPlayable(true)
        .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST)
        .build()
    )
    .build()

  fun track(t: AutoTrack): MediaItem = MediaItem.Builder()
    .setMediaId(TRACK_ID)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(t.title.ifEmpty { t.artist })
        .setArtist(t.artist.ifEmpty { null })
        .setAlbumTitle(t.album.ifEmpty { null })
        .setSubtitle(t.artist.ifEmpty { null })
        .setArtworkUri(uri(t.artworkUrl))
        .setIsBrowsable(false)
        .setIsPlayable(true)
        .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
        .build()
    )
    .build()

  // A line of text in a list (nothing playing, open the app). Neither browsable nor playable.
  fun hint(title: String): MediaItem = MediaItem.Builder()
    .setMediaId(HINT_ID)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(title)
        .setIsBrowsable(false)
        .setIsPlayable(false)
        .build()
    )
    .build()

  private fun folder(id: String, title: String, type: Int, extras: Bundle?): MediaItem = MediaItem.Builder()
    .setMediaId(id)
    .setMediaMetadata(
      MediaMetadata.Builder()
        .setTitle(title)
        .setIsBrowsable(true)
        .setIsPlayable(false)
        .setMediaType(type)
        .setExtras(extras)
        .build()
    )
    .build()
}
