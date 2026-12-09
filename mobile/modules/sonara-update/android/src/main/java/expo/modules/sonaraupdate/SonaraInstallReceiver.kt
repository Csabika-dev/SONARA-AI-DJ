package expo.modules.sonaraupdate

import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build

// Result of an install session. When Android still wants the user to confirm (the first self-update, or a phone
// that ignores "no user action"), it hands over its confirmation screen here. With SONARA on screen we open it;
// in the background Android would block that, so it waits in pendingConfirm until the app is back
// (SonaraUpdateModule.showPendingConfirm). On success Android replaces the app, which ends this process.
class SonaraInstallReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
      PackageInstaller.STATUS_PENDING_USER_ACTION -> {
        val confirm: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(Intent.EXTRA_INTENT)
        }
        if (confirm == null) {
          lastError = "Android did not show its install screen"
          return
        }
        confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (!inForeground()) {
          pendingConfirm = confirm
          return
        }
        try {
          context.startActivity(confirm)
        } catch (e: Exception) {
          pendingConfirm = confirm
        }
      }
      PackageInstaller.STATUS_SUCCESS -> {
        lastError = null
        pendingConfirm = null
      }
      else -> lastError = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "The update did not install"
    }
  }

  companion object {
    @Volatile
    var lastError: String? = null

    /** Android's confirmation screen for an install, kept while SONARA was not on screen to open it. */
    @Volatile
    var pendingConfirm: Intent? = null

    fun inForeground(): Boolean {
      val info = ActivityManager.RunningAppProcessInfo()
      ActivityManager.getMyMemoryState(info)
      return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }
  }
}
