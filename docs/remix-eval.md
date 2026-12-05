# Remix listening evaluation

A repeatable way to judge whether Remix Studio's vocal remixes and mashups are good enough to play in a set, and to
catch regressions when a recipe, a model or the engine changes. It combines a blind listening test with objective
measurements from the same renders. It uses only your own music files, and nothing leaves your computer.

## When to run it

- after any change to a remix recipe (`src/remix/*`, `server/remix/worker.py`), the separation model or its settings;
- after updating the remix engine (PyTorch, Demucs, Rubber Band);
- before switching automatic mode (`remix.auto`) from *Suggest* to *Automatic* for a new kind of remix.

## The fixed set

`data/remix/eval/set.json` (in your data folder, never committed: it names your own tracks):

```json
{ "version": 1, "seed": 20260601,
  "tracks": [{ "id": "<16-hex track id>", "label": "Artist – Title", "style": "house" }],
  "pairs":  [{ "vocal": "<track id>", "inst": "<track id>", "label": "Vocal × Music" }] }
```

- **10 tracks** across genres, each with a vocal-remix style. Cover the hard cases on purpose: a dense rock or pop mix
  (separation artefacts), a slow ballad, a track with a pickup before the first downbeat, a fast track (drum and bass
  or hip-hop double time), a 3/4 track (should be refused), a live recording with tempo drift (should be refused).
- **10 pairs** for mashups: the best suggestions from your library, plus two or three you think will fail (a key
  clash, a big tempo gap) to check that the scorer refuses them.
- The first `npm run remix:eval` proposes a set (10 analysed tracks spread over genres, styles in turn, and the 10
  best mashup suggestions) and saves it. Edit it by hand, then keep it: **the set only changes with a new `version`**,
  and results of different versions are not compared.

Every render uses the set's fixed `seed` and the default settings of its kind, so the same engine and recipe version
produce byte-identical files (a re-run reuses the stored remix when nothing changed).

## Running it

1. Start SONARA on this computer with the remix engine set up (and no set playing, so the renders run at full speed).
2. `npm run remix:eval` (add `-- --base http://127.0.0.1:<port>` for a server on another port, `-- --data <folder>`
   for another data folder, `-- --dry-run` to only write the sheet from an existing set without rendering).
3. The script queues every item through `POST /api/remix`, waits for the jobs, reads the assets and their analysis, and
   writes `data/remix/eval/<run>/report.md` (the rating sheet) and `key.json` (which side is the remix).

## Blind A/B rating

- Each item has two sides, **A** and **B**: the original and the remix, in a shuffled order that is stored only in
  `key.json`. Ideally someone else plays the sides for you from `key.json`; alone, play them without reading the key's
  `remix` field and rate before you look.
- Listen on the system you DJ with (same speakers or headphones, same volume) and play at least the first drop or
  chorus of each side, plus one transition into and out of the remix from a neighbouring track of the set.
- Rate **both sides** 1–5 on each criterion:

| Criterion | 1 | 5 |
| --- | --- | --- |
| Separation artefacts | watery hats, garbled or phasey vocals | clean, no audible artefacts |
| Groove lock | drifting or flamming against the beat | locked to the grid all the way |
| Vocal intelligibility | words lost in the music | every word clear |
| Harmonic clash | vocal and music clash | consonant throughout |
| Transition smoothness | abrupt section changes, clicks | seamless arrangement and mix in/out |
| Loudness consistency | obvious jump against neighbours | even with the tracks around it |

- After rating, open the key and mark each remix **usable in a set: yes / no**.

## Objective companions (in the same report)

For every remix the report lists:

- **BPM** of the plan and as SONARA's analysis re-measures the rendered file (error should stay within ±0.1 BPM);
- **key** as re-analysed (for a mashup: the music track's key, or the shifted vocal's when that was the plan);
- **integrated loudness** (LUFS) against the target, and **true peak** (must be at or below −1 dBTP);
- the job **status** (refused items show the refusal reason: a refused 3/4 or drifting track is a pass).

## Acceptance

- At least **70 %** of the mashups the scorer accepts are rated *usable in a set*.
- No criterion's mean drops by more than **0.3 points** against the previous run of the same set version.
- Objective checks all pass (tempo error, true peak), and the expected refusals are still refused.

## Keeping results

Each run stays in its own folder under `data/remix/eval/`. Copy your filled-in ratings into `report.md` of that run,
note the engine and recipe version (the report header shows the device and the PyTorch version), and compare the means
per criterion with the previous run.
