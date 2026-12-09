package expo.modules.sonaraupdate

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build

// Result of an install session. When Android still wants the user to confirm (the first self-update, or a phone
// that ignores "no user action"), it hands over its confirmation screen here and we open it. On success Android
// replaces the app, which ends this process; nothing to do.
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
        try {
          context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
          lastError = e.message ?: "Android did not show its install screen"
        }
      }
      PackageInstaller.STATUS_SUCCESS -> lastError = null
      else -> lastError = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "The update did not install"
    }
  }

  companion object {
    @Volatile
    var lastError: String? = null
  }
}
