// Floating chrome (the capsule tab bar) floats over the screens, so their scroll views need to know how much room
// to leave at the bottom and need to report scrolling (the bar shrinks while you scroll down). Screens outside the
// main tabs (Connect) get the defaults: no extra room, no reporting.
import { createContext, useContext, useMemo } from 'react';

export const ChromeContext = createContext({ bottomSpace: 0, onScroll: null });

/**
 * Props to spread on a tab screen's ScrollView: bottom room for the floating bar and the scroll report.
 * `base` is the screen's own bottom padding.
 */
export function useChromeScroll(base = 0) {
  const { bottomSpace, onScroll } = useContext(ChromeContext);
  return useMemo(
    () => ({
      contentPad: { paddingBottom: base + bottomSpace },
      scrollProps: onScroll ? { onScroll, scrollEventThrottle: 32 } : {},
    }),
    [base, bottomSpace, onScroll]
  );
}
