package expo.modules.sonaramedia

import android.content.Context
import android.hardware.display.DisplayManager
import android.view.Display

// Finds a secondary built-in screen (the rear display of the Xiaomi 17/18 Pro) with public display APIs only.
// Returns null when there is none; never guesses a display id.
object RearDisplays {
  fun sizeOf(display: Display): Pair<Int, Int> {
    // Display.getMode() is API 23; minSdk is 24.
    val mode = display.mode
    return Pair(mode.physicalWidth, mode.physicalHeight)
  }

  fun find(ctx: Context): Display? {
    val dm = ctx.getSystemService(DisplayManager::class.java) ?: return null
    val all: Array<Display> = try {
      dm.displays
    } catch (e: Exception) {
      return null
    }
    val candidates = all.filter { d ->
      d.displayId != Display.DEFAULT_DISPLAY && d.isValid && (d.flags and Display.FLAG_PRIVATE) == 0
    }
    if (candidates.isEmpty()) return null

    val main = try {
      dm.getDisplay(Display.DEFAULT_DISPLAY)
    } catch (e: Exception) {
      null
    }
    val mainArea: Long = if (main != null) {
      val s = sizeOf(main)
      s.first.toLong() * s.second.toLong()
    } else {
      0L
    }

    // A rear screen is smaller than the main one; an external monitor or cast display usually is not.
    val smaller = candidates.filter { d ->
      val s = sizeOf(d)
      val area = s.first.toLong() * s.second.toLong()
      area > 0L && (mainArea == 0L || area < mainArea)
    }
    if (smaller.isEmpty()) return null
    return smaller.firstOrNull { d ->
      val s = sizeOf(d)
      s.first > s.second
    } ?: smaller.first()
  }
}
