package expo.modules.sonarascan

import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicBoolean

// QR scanner for pairing with SONARA. Uses the Google code scanner: Google Play services draws the camera UI
// in its own process, so this app needs no camera permission. scan() resolves with the raw QR text, null when
// the user cancels, and rejects with ERR_SCAN_* codes on failure.
class SonaraScanModule : Module() {
  private val scanning = AtomicBoolean(false)

  override fun definition() = ModuleDefinition {
    Name("SonaraScan")

    AsyncFunction("scan") { promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("ERR_SCAN_NO_ACTIVITY", "The app is not in the foreground", null)
        return@AsyncFunction
      }
      if (!scanning.compareAndSet(false, true)) {
        promise.reject("ERR_SCAN_IN_PROGRESS", "A scan is already running", null)
        return@AsyncFunction
      }
      activity.runOnUiThread {
        try {
          val options = GmsBarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .build()
          GmsBarcodeScanning.getClient(activity, options)
            .startScan()
            .addOnSuccessListener { barcode ->
              scanning.set(false)
              val raw: String? = barcode.rawValue
              if (raw == null || raw.isEmpty()) {
                promise.resolve(null)
              } else {
                promise.resolve(raw)
              }
            }
            .addOnCanceledListener {
              scanning.set(false)
              promise.resolve(null)
            }
            .addOnFailureListener { e ->
              scanning.set(false)
              promise.reject("ERR_SCAN_FAILED", e.message ?: "The QR scanner is not available", e)
            }
        } catch (e: Throwable) {
          scanning.set(false)
          promise.reject("ERR_SCAN_UNAVAILABLE", e.message ?: "The QR scanner is not available", e)
        }
      }
    }
  }
}
