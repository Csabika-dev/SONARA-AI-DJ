package expo.modules.sonaraauto

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// SonaraAuto: Android Auto browsing and controls for SONARA. JS pushes moods, now-playing metadata and the
// playback state; the car's commands come back as 'onCommand' events. JS API: modules/sonara-auto/index.js.
class SonaraAutoModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SonaraAuto")

    Events("onCommand")

    OnCreate {
      SonaraAutoBus.setEmitter { name, body -> this@SonaraAutoModule.sendEvent(name, body) }
    }

    OnDestroy {
      // JS is gone: the car shows "open SONARA on your phone" instead of controls that would do nothing.
      SonaraAutoBus.setEmitter(null)
    }

    Function("setMoods") { list: List<Map<String, Any?>> ->
      SonaraAutoBus.setMoods(list)
    }

    Function("setNowPlaying") { meta: Map<String, Any?>? ->
      SonaraAutoBus.setNowPlaying(meta)
    }

    Function("setPlaybackState") { state: Map<String, Any?> ->
      SonaraAutoBus.setPlaybackState(state)
    }

    Function("setLabels") { labels: Map<String, Any?> ->
      SonaraAutoBus.setLabels(labels)
    }

    Function("setCurrentMood") { id: String? ->
      SonaraAutoBus.setCurrentMood(id)
    }
  }
}
