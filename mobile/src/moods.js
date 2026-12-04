import { getLocale, t } from './i18n/index.js';

// The 16 mood ids understood by the host (docs/ARCHITECTURE.md §4, setMood / start). Ids are protocol values
// and never translated; `label` / `hint` are getters so they follow the current language (src/i18n).
const IDS = [
  'club',
  'techno',
  'hard-techno',
  'house',
  'deep-house',
  'progressive-house',
  'edm',
  'rnb',
  'hiphop',
  'chill',
  'late-night',
  'summer',
  'melancholic',
  'high-energy',
  'focus',
  'custom',
];

export const MOODS = Object.freeze(
  IDS.map((id) =>
    Object.freeze({
      id,
      get label() {
        return t(`mood.${id}.label`);
      },
      get hint() {
        return t(`mood.${id}.hint`);
      },
    })
  )
);

export const MOOD_IDS = Object.freeze([...IDS]);

/**
 * Display name for DJState.mood. In English the host's own label wins (as before); in another language a
 * known preset id shows its translated name. Custom moods keep the host's label, except the English placeholders
 * the engine makes up when there are no words of its own ("Custom", "Saved journey"), which are translated.
 */
export function moodLabel(mood) {
  if (!mood) return null;
  const known = mood.id && mood.id !== 'custom' && IDS.includes(mood.id);
  if (known && getLocale() !== 'en') return t(`mood.${mood.id}.label`);
  if (mood.label === 'Custom' || (mood.id === 'custom' && !mood.label)) return t('mood.customName');
  if (mood.label === 'Saved journey') return t('msg.savedJourney');
  if (mood.label) return mood.label;
  const m = MOODS.find((x) => x.id === mood.id);
  return m ? m.label : mood.id || null;
}
