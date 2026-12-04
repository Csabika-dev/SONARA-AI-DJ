// The 16 mood ids understood by the host (docs/ARCHITECTURE.md §4, setMood / start).
export const MOODS = [
  { id: 'club', label: 'Club', hint: 'Peak-time dance floor' },
  { id: 'techno', label: 'Techno', hint: 'Driving and hypnotic' },
  { id: 'hard-techno', label: 'Hard Techno', hint: 'Fast and relentless' },
  { id: 'house', label: 'House', hint: 'Warm, groovy, uplifting' },
  { id: 'deep-house', label: 'Deep House', hint: 'Smooth and soulful' },
  { id: 'progressive-house', label: 'Progressive', hint: 'Long, rising builds' },
  { id: 'edm', label: 'EDM', hint: 'Big drops, festival energy' },
  { id: 'rnb', label: 'R&B', hint: 'Silky vocals and slow grooves' },
  { id: 'hiphop', label: 'Hip-Hop', hint: 'Beats and bars' },
  { id: 'chill', label: 'Chill', hint: 'Easy and relaxed' },
  { id: 'late-night', label: 'Late Night', hint: 'Dark, deep, after hours' },
  { id: 'summer', label: 'Summer', hint: 'Sunny and bright' },
  { id: 'melancholic', label: 'Melancholic', hint: 'Emotional and moody' },
  { id: 'high-energy', label: 'High Energy', hint: 'Keep everyone moving' },
  { id: 'focus', label: 'Focus', hint: 'Steady background flow' },
  { id: 'custom', label: 'Describe it', hint: 'Say what you want in your own words' },
];

export function moodLabel(mood) {
  if (!mood) return null;
  if (mood.label) return mood.label;
  const m = MOODS.find((x) => x.id === mood.id);
  return m ? m.label : mood.id || null;
}
