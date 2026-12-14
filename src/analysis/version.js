// Version of the analyzeTrack() output (docs/ARCHITECTURE.md §3), stored with every cached analysis.
// Version 1 (entries without a version): bpm, grid, key, energy, loudness, structure, waveform.
// Version 2: + meter, drift, sectionLabels (and vocalRegions when a vocal stem was analysed).
// Version 3: + mix (per-bar bass, melody and repetition plus the kick rhythm, mixProfile.js).
// Clients keep using older entries and re-analyse them lazily in the background (needsAnalysis, common.js).
// Kept in its own tiny module so the providers can import it without loading the analysis code.

export const ANALYSIS_VERSION = 3;

/** The version of a stored analysis (entries written before versioning are version 1). */
export function analysisVersionOf(analysis) {
  const v = analysis?.version;
  return Number.isInteger(v) && v > 0 ? v : 1;
}
