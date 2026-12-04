// Journey curve: the planned energy arc of the set, where we are on it, and a dot per played track.
// Geometry is pure (Node-testable); drawJourney only needs a CanvasRenderingContext2D.

/**
 * Minutes the journey clock is ahead of (positive) or behind (negative) the session clock. A restored session
 * continues its journey (ahead); a mid-set mood change restarts the new journey at minute 0 (behind).
 * `journeyElapsedMin` is DJSession.getState().journey.elapsedMin, `sessionElapsedSec` is DJState.session.elapsed.
 */
export function journeyClockOffset(journeyElapsedMin, sessionElapsedSec) {
  if (!Number.isFinite(journeyElapsedMin)) return 0;
  const sessionMin = Number.isFinite(sessionElapsedSec) ? sessionElapsedSec / 60 : 0;
  return journeyElapsedMin - sessionMin;
}

/**
 * Played-track dots on the journey timeline: session times shifted by the clock offset. A track that started before
 * the current journey began (it was playing during a mood change) sits at the journey's start.
 */
export function playedOnJourney(played, offsetMin = 0) {
  const shift = Number.isFinite(offsetMin) ? offsetMin * 60 : 0;
  return (Array.isArray(played) ? played : []).map((p) => ({ ...p, elapsed: Math.max(0, p.elapsed + shift) }));
}

/**
 * Samples the planned energy over the visible time window.
 * `targetAt(journey, minutes, intensity)` is engine/journey.js targetAt. The window extends past the planned
 * duration once the set runs longer (the journey keeps a gentle wave there).
 * Returns { spanMin, points: [{ min, energy }] }.
 */
export function sampleJourney(journey, targetAt, { elapsedMin = 0, intensity = 0.5, steps = 120 } = {}) {
  const planned = Number.isFinite(journey?.durationMin) && journey.durationMin > 0 ? journey.durationMin : 60;
  const spanMin = Math.max(planned, elapsedMin * 1.15);
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const min = (spanMin * i) / steps;
    let energy = 0.5;
    try { energy = targetAt(journey, min, intensity).energy; } catch { /* keep the neutral line */ }
    points.push({ min, energy: clamp01(energy) });
  }
  return { spanMin, points };
}

const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5);

/** Maps (minutes, energy) into canvas pixels inside a padded box. */
export function makeScale(spanMin, width, height, pad = 12) {
  const w = Math.max(1, width - pad * 2);
  const h = Math.max(1, height - pad * 2);
  return {
    x: (min) => pad + (Math.min(Math.max(min, 0), spanMin) / spanMin) * w,
    y: (energy) => pad + (1 - clamp01(energy)) * h,
  };
}

/** Energy of the planned curve at a given minute (linear interpolation between samples). */
export function energyAt(points, min) {
  if (!points.length) return 0.5;
  if (min <= points[0].min) return points[0].energy;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (min <= b.min) return a.energy + ((b.energy - a.energy) * (min - a.min)) / (b.min - a.min || 1);
  }
  return points[points.length - 1].energy;
}

/**
 * Draws the curve. `played` = [{ elapsed (s), energy|null }], `now` = { elapsedMin, energy }.
 * `colors` = { accentA, accentB, grid, dot, text }.
 */
export function drawJourney(ctx, { width, height, sample, played = [], now, colors }) {
  const { spanMin, points } = sample;
  const sc = makeScale(spanMin, width, height);
  ctx.clearRect(0, 0, width, height);

  // Faint energy grid at 25 % steps.
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 1;
  for (const e of [0.25, 0.5, 0.75]) {
    ctx.beginPath();
    ctx.moveTo(sc.x(0), Math.round(sc.y(e)) + 0.5);
    ctx.lineTo(sc.x(spanMin), Math.round(sc.y(e)) + 0.5);
    ctx.stroke();
  }

  const gradient = ctx.createLinearGradient(sc.x(0), 0, sc.x(spanMin), 0);
  gradient.addColorStop(0, colors.accentA);
  gradient.addColorStop(1, colors.accentB);

  // Area under the curve, then the line. The played part is drawn stronger than the future.
  const pastX = sc.x(now?.elapsedMin ?? 0);
  tracePath(ctx, points, sc);
  ctx.lineTo(sc.x(spanMin), sc.y(0));
  ctx.lineTo(sc.x(0), sc.y(0));
  ctx.closePath();
  ctx.globalAlpha = 0.14;
  ctx.fillStyle = gradient;
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = gradient;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, pastX, height);
  ctx.clip();
  tracePath(ctx, points, sc);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.rect(pastX, 0, width - pastX, height);
  ctx.clip();
  ctx.globalAlpha = 0.35;
  ctx.setLineDash([4, 5]);
  tracePath(ctx, points, sc);
  ctx.stroke();
  ctx.restore();

  // Played tracks.
  ctx.fillStyle = colors.dot;
  for (const p of played) {
    const min = p.elapsed / 60;
    const e = Number.isFinite(p.energy) ? p.energy : energyAt(points, min);
    ctx.beginPath();
    ctx.arc(sc.x(min), sc.y(e), 3, 0, Math.PI * 2);
    ctx.fill();
  }

  // Now marker: thin line + glowing dot at the current energy.
  if (now) {
    const x = sc.x(now.elapsedMin);
    const y = sc.y(Number.isFinite(now.energy) ? now.energy : energyAt(points, now.elapsedMin));
    ctx.strokeStyle = colors.text;
    ctx.globalAlpha = 0.25;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, sc.y(1));
    ctx.lineTo(Math.round(x) + 0.5, sc.y(0));
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.shadowColor = colors.accentA;
    ctx.shadowBlur = 12;
    ctx.fillStyle = colors.text;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }
}

function tracePath(ctx, points, sc) {
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(sc.x(p.min), sc.y(p.energy)) : ctx.moveTo(sc.x(p.min), sc.y(p.energy))));
}
