package expo.modules.sonaraupdate

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

// In-app updater for SONARA Remote. download() fetches a release APK from SONARA's own GitHub releases into the
// app's cache and checks it against the release's SHA-256; install() hands it to Android's PackageInstaller.
// From Android 12 on the session asks for no user action, so once SONARA has installed itself one time (it is then
// the "installer of record") later updates go through without a prompt; otherwise Android shows its own
// confirmation (SonaraInstallReceiver opens it). Android itself refuses an APK signed with a different key.
class SonaraUpdateModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw CodedException("ERR_UPDATE_NO_CONTEXT", "The app is not ready", null)

  override fun definition() = ModuleDefinition {
    Name("SonaraUpdate")

    Function("isUnmetered") { unmetered() }
    Function("canInstall") { canInstall() }
    Function("installsSilently") { installsSilently() }
    Function("showPendingConfirm") { showPendingConfirm() }
    Function("lastError") { SonaraInstallReceiver.lastError }
    Function("openInstallSettings") { openInstallSettings() }
    Function("clear") { clearDownloads() }

    // Off Expo's shared async queue: a 100 MB download there would hold up every other module's async call.
    AsyncFunction("download") Coroutine { url: String, sha256: String, version: String ->
      withContext(Dispatchers.IO) { download(url, sha256, version) }
    }
    AsyncFunction("install") Coroutine { path: String ->
      withContext(Dispatchers.IO) { install(path) }
    }
  }

  private fun updatesDir() = File(context.cacheDir, "updates")

  private fun unmetered(): Boolean = try {
    val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
    caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true
  } catch (e: Exception) {
    false
  }

  // Android 12+ skips the confirmation only when SONARA is the app's installer of record, i.e. it installed itself
  // before. The first self-update (the APK came from the browser) always asks.
  private fun installsSilently(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
    return try {
      context.packageManager.getInstallSourceInfo(context.packageName).installingPackageName == context.packageName
    } catch (e: Exception) {
      false
    }
  }

  private fun showPendingConfirm(): Boolean {
    val confirm = SonaraInstallReceiver.pendingConfirm ?: return false
    SonaraInstallReceiver.pendingConfirm = null
    return try {
      (appContext.currentActivity ?: context).startActivity(confirm)
      true
    } catch (e: Exception) {
      false
    }
  }

  private fun canInstall(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.packageManager.canRequestPackageInstalls() else true

  private fun openInstallSettings(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return try {
      (appContext.currentActivity ?: context).startActivity(intent)
      true
    } catch (e: Exception) {
      false
    }
  }

  private fun clearDownloads(): Boolean {
    updatesDir().listFiles()?.forEach { it.delete() }
    return true
  }

  private fun sha256Of(file: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    FileInputStream(file).use { input ->
      val buf = ByteArray(64 * 1024)
      while (true) {
        val n = input.read(buf)
        if (n < 0) break
        md.update(buf, 0, n)
      }
    }
    return hex(md.digest())
  }

  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

  private fun download(url: String, sha256: String, version: String): String {
    if (!url.startsWith(RELEASE_PREFIX)) throw CodedException("ERR_UPDATE_URL", "Not a SONARA release download", null)
    val want = sha256.trim().lowercase()
    if (!Regex("^[0-9a-f]{64}$").matches(want)) throw CodedException("ERR_UPDATE_HASH", "No valid SHA-256 for the update", null)
    val safe = version.replace(Regex("[^0-9A-Za-z.-]"), "")
    val dir = updatesDir().apply { mkdirs() }
    val target = File(dir, "sonara-$safe.apk")
    if (target.exists() && sha256Of(target) == want) return target.absolutePath
    dir.listFiles()?.forEach { it.delete() }
    val part = File(dir, "sonara-$safe.apk.part")
    val conn = URL(url).openConnection() as HttpURLConnection
    try {
      conn.instanceFollowRedirects = true
      conn.connectTimeout = 15_000
      conn.readTimeout = 30_000
      conn.setRequestProperty("User-Agent", "SONARA-Remote")
      val code = conn.responseCode
      if (code !in 200..299) throw CodedException("ERR_UPDATE_DOWNLOAD", "The download failed (HTTP $code)", null)
      val md = MessageDigest.getInstance("SHA-256")
      conn.inputStream.use { input ->
        FileOutputStream(part).use { out ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
            out.write(buf, 0, n)
          }
        }
      }
      if (hex(md.digest()) != want) {
        part.delete()
        throw CodedException("ERR_UPDATE_HASH", "The downloaded update does not match its SHA-256", null)
      }
    } catch (e: CodedException) {
      part.delete()
      throw e
    } catch (e: Exception) {
      part.delete()
      throw CodedException("ERR_UPDATE_DOWNLOAD", e.message ?: "The download failed", e)
    } finally {
      conn.disconnect()
    }
    if (!part.renameTo(target)) throw CodedException("ERR_UPDATE_DOWNLOAD", "Could not save the update", null)
    return target.absolutePath
  }

  private fun install(path: String): String {
    val file = File(path)
    val dir = updatesDir()
    if (!file.exists() || !file.canonicalPath.startsWith(dir.canonicalPath + File.separator)) {
      throw CodedException("ERR_UPDATE_FILE", "The downloaded update is gone", null)
    }
    if (!canInstall()) throw CodedException("ERR_UPDATE_PERMISSION", "SONARA may not install apps yet", null)
    SonaraInstallReceiver.lastError = null
    SonaraInstallReceiver.pendingConfirm = null
    val installer = context.packageManager.packageInstaller
    // An earlier attempt that never finished (its confirmation was dismissed) would otherwise linger.
    installer.mySessions.forEach { s -> try { installer.abandonSession(s.sessionId) } catch (_: Exception) {} }
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
    params.setAppPackageName(context.packageName)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) params.setRequestUpdateOwnership(true)
    val id = installer.createSession(params)
    try {
      installer.openSession(id).use { session ->
        session.openWrite("sonara.apk", 0, file.length()).use { out ->
          FileInputStream(file).use { it.copyTo(out, 64 * 1024) }
          session.fsync(out)
        }
        val intent = Intent(context, SonaraInstallReceiver::class.java).setPackage(context.packageName)
        var flags = PendingIntent.FLAG_UPDATE_CURRENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags = flags or PendingIntent.FLAG_MUTABLE
        val pending = PendingIntent.getBroadcast(context, id, intent, flags)
        session.commit(pending.intentSender)
      }
    } catch (e: Exception) {
      try { installer.abandonSession(id) } catch (_: Exception) {}
      throw CodedException("ERR_UPDATE_INSTALL", e.message ?: "The update could not start", e)
    }
    return "started"
  }

  companion object {
    const val RELEASE_PREFIX = "https://github.com/Csabika-dev/SONARA-AI-DJ/releases/download/"
  }
}
