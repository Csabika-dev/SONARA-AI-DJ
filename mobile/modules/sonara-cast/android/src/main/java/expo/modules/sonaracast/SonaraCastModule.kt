package expo.modules.sonaracast

import android.util.Base64
import androidx.mediarouter.media.MediaRouteSelector
import androidx.mediarouter.media.MediaRouter
import com.google.android.gms.cast.CastMediaControlIntent
import com.google.android.gms.cast.MediaInfo
import com.google.android.gms.cast.MediaLoadRequestData
import com.google.android.gms.cast.MediaMetadata
import com.google.android.gms.cast.framework.CastContext
import com.google.android.gms.cast.framework.CastSession
import com.google.android.gms.cast.framework.SessionManagerListener
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// Cast SONARA's live mix from the phone to a Chromecast or Google/Nest speaker (docs/CAST.md).
//  - startDiscovery()/stopDiscovery(): Cast devices on this Wi-Fi arrive as "onDevices" events ([{ id, name }]).
//  - openStream() → { url }: starts the local relay (LiveRelay.kt) with a fresh random token.
//  - push(base64): the next bytes of the live WebM stream (from the engine page's encoder).
//  - castTo(deviceId, { url, title, subtitle }) → { device }: connects and tells the device to play the stream.
//  - stop(): ends the Cast session and the relay.
// "onCastState" events ({ state: 'idle' | 'connecting' | 'casting', device?, reason? }) follow the session.
class SonaraCastModule : Module() {
  private val relay = LiveRelay()
  private var castContext: CastContext? = null
  private var router: MediaRouter? = null
  private var selector: MediaRouteSelector? = null
  private var pendingCast: Promise? = null
  private var pendingMedia: Triple<String, String, String>? = null // url, title, subtitle
  private var discovering = false

  private fun context() = appContext.reactContext ?: throw IllegalStateException("No Android context")

  private fun ensureCast(): CastContext {
    castContext?.let { return it }
    val ctx = CastContext.getSharedInstance(context()) // main thread; throws without Google Play services
    ctx.sessionManager.addSessionManagerListener(sessionListener, CastSession::class.java)
    castContext = ctx
    router = MediaRouter.getInstance(context())
    selector = ctx.mergedSelector ?: MediaRouteSelector.Builder()
      .addControlCategory(CastMediaControlIntent.categoryForCast(CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID))
      .build()
    return ctx
  }

  private fun devices(): List<Map<String, String>> {
    val r = router ?: return emptyList()
    val s = selector ?: return emptyList()
    return r.routes
      .filter { !it.isDefault && it.isEnabled && it.matchesSelector(s) }
      .map { mapOf("id" to it.id, "name" to it.name.toString()) }
  }

  private val routerCallback = object : MediaRouter.Callback() {
    override fun onRouteAdded(router: MediaRouter, route: MediaRouter.RouteInfo) = emitDevices()
    override fun onRouteRemoved(router: MediaRouter, route: MediaRouter.RouteInfo) = emitDevices()
    override fun onRouteChanged(router: MediaRouter, route: MediaRouter.RouteInfo) = emitDevices()
  }

  private fun emitDevices() {
    sendEvent("onDevices", mapOf("devices" to devices()))
  }

  private fun emitState(state: String, device: String? = null, reason: String? = null) {
    val body = mutableMapOf<String, Any?>("state" to state)
    if (device != null) body["device"] = device
    if (reason != null) body["reason"] = reason
    sendEvent("onCastState", body)
  }

  private fun failPending(code: String, message: String) {
    pendingCast?.reject(code, message, null)
    pendingCast = null
    pendingMedia = null
  }

  private fun loadStream(session: CastSession) {
    val (url, title, subtitle) = pendingMedia ?: return
    val client = session.remoteMediaClient ?: return failPending("ERR_CAST_FAILED", "The device has no media player")
    val meta = MediaMetadata(MediaMetadata.MEDIA_TYPE_MUSIC_TRACK).apply {
      putString(MediaMetadata.KEY_TITLE, title)
      if (subtitle.isNotEmpty()) putString(MediaMetadata.KEY_ARTIST, subtitle)
    }
    val info = MediaInfo.Builder(url)
      .setStreamType(MediaInfo.STREAM_TYPE_LIVE)
      .setContentType("audio/webm")
      .setMetadata(meta)
      .build()
    val request = MediaLoadRequestData.Builder().setMediaInfo(info).setAutoplay(true).build()
    val device = session.castDevice?.friendlyName ?: ""
    client.load(request).setResultCallback { result ->
      if (result.status.isSuccess) {
        pendingCast?.resolve(mapOf("device" to device))
        pendingCast = null
        pendingMedia = null
        emitState("casting", device)
      } else {
        failPending("ERR_CAST_LOAD", "The device could not play the stream (${result.status.statusCode})")
        castContext?.sessionManager?.endCurrentSession(true)
      }
    }
  }

  private val sessionListener = object : SessionManagerListener<CastSession> {
    override fun onSessionStarting(session: CastSession) = emitState("connecting")
    override fun onSessionStarted(session: CastSession, sessionId: String) = loadStream(session)
    override fun onSessionStartFailed(session: CastSession, error: Int) {
      failPending("ERR_CAST_CONNECT", "Could not connect to the device ($error)")
      emitState("idle", reason = "connect-failed")
    }
    override fun onSessionEnding(session: CastSession) {}
    override fun onSessionEnded(session: CastSession, error: Int) {
      failPending("ERR_CAST_ENDED", "The cast ended")
      relay.close()
      emitState("idle", reason = "ended")
    }
    override fun onSessionResuming(session: CastSession, sessionId: String) {}
    // Cast may resume an earlier session to the same device instead of starting a new one: play on it too.
    override fun onSessionResumed(session: CastSession, wasSuspended: Boolean) = loadStream(session)
    override fun onSessionResumeFailed(session: CastSession, error: Int) {
      failPending("ERR_CAST_CONNECT", "Could not reconnect to the device ($error)")
      emitState("idle", reason = "connect-failed")
    }
    override fun onSessionSuspended(session: CastSession, reason: Int) {}
  }

  override fun definition() = ModuleDefinition {
    Name("SonaraCast")
    Events("onDevices", "onCastState")

    OnDestroy {
      relay.close()
      try { router?.removeCallback(routerCallback) } catch (_: Exception) {}
    }

    AsyncFunction("startDiscovery") { promise: Promise ->
      try {
        ensureCast()
        if (!discovering) {
          // Active scan: speakers show up in seconds instead of whenever the passive scan gets to them.
          router?.addCallback(
            selector!!,
            routerCallback,
            MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY or MediaRouter.CALLBACK_FLAG_PERFORM_ACTIVE_SCAN,
          )
          discovering = true
        }
        promise.resolve(devices())
      } catch (e: Throwable) {
        promise.reject("ERR_CAST_UNAVAILABLE", e.message ?: "Google Cast is not available on this phone", e)
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stopDiscovery") {
      if (discovering) {
        try { router?.removeCallback(routerCallback) } catch (_: Exception) {}
        discovering = false
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("openStream") { promise: Promise ->
      try {
        val url = relay.open()
        if (url == null) promise.reject("ERR_CAST_NO_WIFI", "The phone is not on a Wi-Fi network", null)
        else promise.resolve(mapOf("url" to url))
      } catch (e: Throwable) {
        promise.reject("ERR_CAST_FAILED", e.message ?: "Could not open the stream", e)
      }
    }

    Function("push") { base64: String ->
      relay.push(Base64.decode(base64, Base64.NO_WRAP))
      relay.listenerCount()
    }

    AsyncFunction("castTo") { deviceId: String, options: Map<String, Any?>, promise: Promise ->
      try {
        ensureCast()
        val route = router?.routes?.firstOrNull { it.id == deviceId }
          ?: return@AsyncFunction promise.reject("ERR_CAST_NO_DEVICE", "That device is no longer on the network", null)
        val url = options["url"] as? String
          ?: return@AsyncFunction promise.reject("ERR_CAST_FAILED", "No stream to cast", null)
        failPending("ERR_CAST_REPLACED", "Another cast started")
        pendingCast = promise
        pendingMedia = Triple(url, (options["title"] as? String) ?: "SONARA", (options["subtitle"] as? String) ?: "")
        val current = castContext?.sessionManager?.currentCastSession
        if (current != null && current.isConnected && router?.selectedRoute?.id == route.id) {
          loadStream(current) // already connected to this device: just play the new stream
        } else {
          val r = router!!
          // Selecting the route that is already selected does nothing, so no session would ever start: step off it first.
          if (r.selectedRoute.id == route.id) r.selectRoute(r.defaultRoute)
          r.selectRoute(route) // → onSessionStarted (or onSessionResumed) → loadStream
        }
      } catch (e: Throwable) {
        if (pendingCast === promise) { pendingCast = null; pendingMedia = null }
        promise.reject("ERR_CAST_UNAVAILABLE", e.message ?: "Google Cast is not available on this phone", e)
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stop") {
      failPending("ERR_CAST_STOPPED", "Casting stopped")
      try { castContext?.sessionManager?.endCurrentSession(true) } catch (_: Exception) {}
      relay.close()
    }.runOnQueue(Queues.MAIN)
  }
}
