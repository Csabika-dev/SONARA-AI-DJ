package expo.modules.sonaramedia

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.os.Build
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// SonaraMedia: the phone's media session for SONARA (lock-screen controls, hardware volume keys) and an
// experimental remote on a rear display. JS API: modules/sonara-media/index.js.
class SonaraMediaModule : Module() {
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("SonaraMedia")

    Events("onVolume", "onTransport", "onRear")

    OnCreate {
      SonaraMediaBus.emitter = { name, body -> this@SonaraMediaModule.sendEvent(name, body) }
    }

    OnDestroy {
      SonaraMediaBus.emitter = null
      // The JS side that answers the controls is gone: remove the session and its notification.
      SonaraMediaBus.requestStop()
      SonaraMediaBus.requestRearFinish()
    }

    AsyncFunction("start") { options: Map<String, Any?> ->
      SonaraMediaBus.applyOptions(options)
      val ctx = context
      val intent = Intent(ctx, SonaraMediaService::class.java)
      SonaraMediaBus.stopRequested = false
      try {
        if (Build.VERSION.SDK_INT >= 26) {
          ctx.startForegroundService(intent)
        } else {
          ctx.startService(intent)
        }
        true
      } catch (e: Exception) {
        // Android 12+: ForegroundServiceStartNotAllowedException when the app is not in the foreground.
        false
      }
    }

    AsyncFunction("stop") {
      // Through the main thread, so the service always reaches startForeground() before it stops.
      SonaraMediaBus.requestStop()
      Unit
    }

    Function("update") { info: Map<String, Any?> ->
      SonaraMediaBus.setInfo(SonaraMediaBus.parseInfo(info))
    }

    Function("setVolumeKeysEnabled") { on: Boolean ->
      SonaraMediaBus.setVolumeKeys(on)
    }

    Function("getRearDisplay") {
      val ctx = appContext.reactContext?.applicationContext
      val display = if (ctx != null) RearDisplays.find(ctx) else null
      if (display == null) {
        null
      } else {
        val size = RearDisplays.sizeOf(display)
        mapOf<String, Any?>("id" to display.displayId, "width" to size.first, "height" to size.second)
      }
    }

    AsyncFunction("showOnRearScreen") {
      val ctx = context
      if (Build.VERSION.SDK_INT < 26) {
        false
      } else {
        val display = RearDisplays.find(ctx)
        if (display == null) {
          false
        } else {
          try {
            val intent = Intent(ctx, RearActivity::class.java)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
            val options = ActivityOptions.makeBasic().setLaunchDisplayId(display.displayId)
            ctx.startActivity(intent, options.toBundle())
            true
          } catch (e: Exception) {
            // SecurityException, IllegalArgumentException, ActivityNotFoundException: the display refused us.
            false
          }
        }
      }
    }

    AsyncFunction("hideRearScreen") {
      SonaraMediaBus.requestRearFinish()
      Unit
    }
  }
}
