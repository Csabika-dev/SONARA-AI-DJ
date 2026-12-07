package expo.modules.sonaraauto

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException

// Serves the glass tiles of SonaraAutoArt to the car, read-only. Nothing else: no files, no other paths, no
// writes. The provider is not exported; SonaraAutoService grants read access to the /art/ prefix only to the
// car hosts it has verified (manifest: <grant-uri-permission android:pathPrefix="/art/" />).
class SonaraAutoArtProvider : ContentProvider() {
  override fun onCreate(): Boolean {
    context?.packageName?.let { SonaraAutoArt.init(it) }
    return true
  }

  override fun getType(uri: Uri): String? = if (isOurs(uri)) SonaraAutoArt.MIME else null

  override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
    if (mode != "r") throw SecurityException("SONARA artwork is read-only")
    if (!isOurs(uri)) throw FileNotFoundException("unknown artwork")
    val bytes = SonaraAutoArt.tileFor(uri) ?: throw FileNotFoundException("unknown artwork")
    return openPipeHelper(uri, SonaraAutoArt.MIME, null, bytes, WRITER)
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?
  ): Cursor? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException("read-only")

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int =
    throw UnsupportedOperationException("read-only")

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
    throw UnsupportedOperationException("read-only")

  private fun isOurs(uri: Uri): Boolean {
    val pkg = context?.packageName ?: return false
    return uri.scheme == "content" && uri.authority == SonaraAutoArt.authority(pkg) &&
      uri.pathSegments?.firstOrNull() == SonaraAutoArt.PATH_ROOT
  }

  companion object {
    // Writes the cached bytes into the pipe the reader holds. openPipeHelper closes the write end afterwards.
    private val WRITER = ContentProvider.PipeDataWriter<ByteArray> { output, _, _, _, data ->
      try {
        val out = FileOutputStream(output.fileDescriptor)
        out.write(data)
        out.flush()
      } catch (e: IOException) {
        // the reader went away (the car scrolled on)
      }
    }
  }
}
