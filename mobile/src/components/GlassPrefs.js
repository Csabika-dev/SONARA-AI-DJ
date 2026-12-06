// Provides the glass preferences to every glass component: the "Solid surfaces" setting (stored on the phone) and
// the system reduce-motion flag. Kept apart from Glass.js so Glass.js does not import LiquidBackdrop (which imports
// Glass.js for CAPS).
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { GlassPrefsContext } from './Glass';
import { useReduceMotion } from './LiquidBackdrop';
import { loadGlassPrefs, saveGlassPrefs } from '../storage';

export function GlassPrefsProvider({ children }) {
  const reduceMotion = useReduceMotion();
  const [solid, setSolidState] = useState(false);

  useEffect(() => {
    let alive = true;
    loadGlassPrefs().then((p) => {
      if (alive && p && typeof p.solid === 'boolean') setSolidState(p.solid);
    });
    return () => {
      alive = false;
    };
  }, []);

  const setSolid = useCallback((on) => {
    const next = !!on;
    setSolidState(next);
    saveGlassPrefs({ solid: next });
  }, []);

  const value = useMemo(() => ({ solid, reduceMotion, setSolid }), [solid, reduceMotion, setSolid]);
  return <GlassPrefsContext.Provider value={value}>{children}</GlassPrefsContext.Provider>;
}
