// Records a fatal JavaScript error that happens in "On this phone" mode, so the next launch can go back to remote
// mode and show it (see launchGuard.js). In a release build React Native closes the app on a fatal error; the
// default handler runs only after the error is stored, or after 1.5 s at the latest.
import { describeError } from './launchGuard';
import { saveLaunchGuard } from './storage';

let phoneGuard = null; // the stored guard while phone mode runs; null in remote mode

/** Phone mode started (guard: what is stored now) or ended (null). */
export function setPhoneGuard(guard) {
  phoneGuard = guard || null;
}

export function installCrashRecorder() {
  const EU = globalThis.ErrorUtils;
  if (!EU || typeof EU.setGlobalHandler !== 'function' || EU.__sonaraRecorder) return;
  const previous = typeof EU.getGlobalHandler === 'function' ? EU.getGlobalHandler() : null;
  EU.setGlobalHandler((err, isFatal) => {
    const pass = () => {
      if (previous) previous(err, isFatal);
    };
    if (!isFatal || !phoneGuard) {
      pass();
      return;
    }
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      pass();
    };
    saveLaunchGuard({ ...phoneGuard, error: describeError(err) }).then(once, once);
    setTimeout(once, 1500);
  });
  EU.__sonaraRecorder = true;
}
