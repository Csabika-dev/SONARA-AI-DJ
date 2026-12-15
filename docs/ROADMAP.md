# SONARA 2.0 roadmap: a DJ, not a playlist

Goal: SONARA should sound like a competent DJ making intentional musical decisions, not a playlist app putting the
same crossfade on every track. It should pick compatible tracks, know the structure of each one (vocals, drops,
breakdowns), choose a fitting technique, swap the bass and shape the EQ, land on phrases, adjust a mix while it
plays, keep a coherent energy curve, vary its mixes and recover from playback problems without stopping the music.

Status: ✅ done · 🟡 partly there · ⬜ not started. Where a feature lives is in brackets. Status as of 0.9.1.

## Ground rules

- Build on the existing code. Keep what works; don't rebuild a feature because another way looks easier.
- Local processing first. No paid cloud AI for basic DJing, no new dependency without weighing performance,
  licence, hardware needs and integration cost.
- No fake or placeholder features. Nothing is called working until it has been tested; critical audio algorithms
  get automated tests, and mixes are tried on different genres and song structures.
- Real-time safety: the audio thread never blocks, analysis runs asynchronously and is cached, heavy AI work stays
  apart from playback, and every AI feature has a fallback. An experimental feature must never destabilise playback.
- Manual control always wins over the autonomous DJ.
- Each phase ends with tests run, regressions fixed, docs updated and the remaining limits written down.

## Two engines

✅ **Track selection** (what plays next: tempo, key, genre, energy, variety, the set's direction)
[`src/engine/selector.js`, `journey.js`, `taste.js`] and the **performance engine** (how two tracks are mixed)
[`src/engine/performance.js`, `transitions.js`, `fxAutomation.js`, the performers in `src/providers/`] are separate
and talk through the session [`src/engine/session.js`] and the plan contract [`docs/CONTRACTS.md`].

## Phase 1: Foundation

- ⬜ Performance profiling of analysis and playback on low-end and high-end machines.
- 🟡 Structure analysis: intro, outro, breakdowns, drops and phrases [`src/analysis/structure.js`]; verse, chorus and
  build labels with a confidence [`sections.js`]; per-bar bass, melody/vocal and repetition [`mixProfile.js`];
  results cached on the server. **To do:** detect a chorus coming back (needs per-section chroma), instrumental vs.
  vocal vs. percussion-heavy sections, and something smarter than energy and bass thresholds (evaluate small local
  models).

## Phase 2: Professional mixing

- ✅ Three-band EQ, hard, rolling and traded bass swaps, gain and loudness matching, beat-matched and
  phrase-aligned starts.
- ✅ Context-chosen techniques instead of random ones: blend, echo out, filter, cut, cut into the drop, loop-assisted;
  improvised mixes built from moves, never the same mix twice in a row [`performance.js`].
- 🟡 **Vocal-aware mixing** (a priority). Today the mix avoids two melodies or voices at once using harmonic content on
  the full mix, and uses real vocal regions where a Remix Studio stem exists [`src/analysis/vocals.js`]. **To do:** vocal
  activity detection for every track without stems, vocal overlap prediction and collision avoidance in planning,
  preferring instrumental parts for the overlap, and deliberate vocal layering where it works.
- 🟡 **Adjusting a mix while it plays.** Today: phase lock during the overlap, mixes follow the beat actually heard on
  YouTube Music, a plan B (echo out on the same handover beat) when the beats are not locked shortly before the
  handover, and good/bad ratings feed later choices. **To do:** notice
  a blend that sounds wrong (clashing bass or vocals, drifting phase) and shorten, extend or re-EQ it on the fly.

## Phase 3: Musical intelligence

- 🟡 **Drops and build-ups.** Drops, breakdowns and builds are found from energy and bass; drop builds and cutting
  into a drop exist [`fxAutomation.js`]. **To do:** drop intensity, predicting when a drop lands, drop-to-drop and
  breakdown-to-build mixes, synchronising two build-ups, and finding the biggest moment even when it is not the loudest.
- ⬜ **Genre-aware profiles** for techno, hard techno, house, tech house, EDM, trance, drum and bass, hip-hop, R&B and
  pop: typical mix length, EQ strategy, effects, phrase alignment, energy curve, vocal overlap tolerance and drop
  preferences, adapting to the listener. Genre is context for the decision, not a hard-coded rule per genre. (Genre
  already steers some choices, and techno style turns any song into techno [`restyle.js`].)
- 🟡 **Loops.** Beat-synced slip loops [`src/audio/looper.js`], outro loops and loop rolls in mixes, and since 0.9.1 a
  song jumps back on its beat and plays on when the next one is late [`encore.js`, `src/providers/rewind.js`]. **To do:**
  extend breakdowns, choose loop points by phrase and content, and never loop or cut through a vocal line.

## Phase 4: Advanced DJing

- 🟡 **Effects.** Echo, reverb, high- and low-pass sweeps, loop rolls, stutter, risers and bass punch, all on the beat.
  **To do:** flanger, phaser and tempo-synced delay variants, smooth handovers between effects, and a clear effect
  intensity setting with sensible defaults. Keep effects sparing.
- 🟡 **Mashups**, kept apart from normal playback. Remix Studio already puts one track's vocal over another's
  instrumental (Demucs stems, tempo and key checks) [`src/engine/mashup.js`, `docs/REMIX.md`], and techno style adds
  synthesised drums live. **To do:** autonomous mashups inside a set, drum and percussion layering, bass and rhythm
  compatibility. Only on audio the user may process.
- 🟡 **Set evolution.** Journeys with energy curves, controlled peaks and dips, follows the night, variety and
  repetition rules, rating feedback [`journey.js`, `selector.js`, `taste.js`]. **To do:** plan several tracks ahead
  instead of one, smoother genre changes and long-range coherence.
- 🟡 **Recovery.** Failing decks, stalls, ads, lost tabs, tracks that end early, missing analysis, audio devices plugged
  in or out mid-set, and (0.9.1) a song that plays on while the next one is late. **To do:** try the play-on feature
  live on YouTube Music, and a soak test of a whole night.

## Phase 5: Interface

- 🟡 Live view with both tracks, the transition being planned, the energy journey, a visualizer and meters, in the
  black and purple style [`web/ui/liveView.js`]. **To do:** two-deck waveforms with beat grid and phrase marks, upcoming
  transition markers, EQ and filter activity, track structure and vocal activity lanes, and a next-track preview. Clean
  and useful, not a wall of graphs.
- 🟡 Controls: fully autonomous mode, moods and vibes, intensity (how bold the mixes are), Sound settings, auto remix on
  or off, skip (mix now), rate the mix. **To do:** choose the next technique by hand, vocal overlap preference, genre
  and energy preferences, effect intensity, and saved performance profiles.

## Done means

All ten points of the goal above work on real sets with local files and YouTube Music, with tests for the algorithms
behind them and each limit written down here.
