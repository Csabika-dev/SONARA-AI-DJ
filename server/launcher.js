// SONARA launcher (`npm start`, start-sonara.cmd): runs server/index.js as a child with the same arguments and
// SONARA_LAUNCHER=1, and starts it again when it exits with code 75 (server/updater.js finished an update). At most
// MAX_RESTARTS restarts per RESTART_WINDOW_MS, so a broken update cannot loop forever. Ctrl+C / SIGTERM go to the
// server, which shuts down cleanly; the launcher then exits with the server's exit code. No dependencies.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RESTART_CODE = 75;
export const MAX_RESTARTS = 5;
export const RESTART_WINDOW_MS = 10 * 60_000;

/**
 * Restart budget (pure). `history` = times of earlier restarts. → { restart, history } where history is the new
 * list (only restarts inside the window are kept).
 */
export function restartDecision(code, history, now, { max = MAX_RESTARTS, windowMs = RESTART_WINDOW_MS } = {}) {
  const recent = history.filter((t) => now - t < windowMs);
  if (code !== RESTART_CODE) return { restart: false, history: recent };
  if (recent.length >= max) return { restart: false, history: recent, exhausted: true };
  return { restart: true, history: [...recent, now] };
}

/** The exit code for the launcher when the server stopped for good. */
export const exitCodeFor = (code, signal) => (typeof code === 'number' ? code : signal ? 1 : 0);

function main() {
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
  let child = null;
  let history = [];
  let stopping = false;

  const run = () => {
    child = spawn(process.execPath, [server, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, SONARA_LAUNCHER: '1' },
    });
    child.on('error', (err) => {
      console.error(`Could not start SONARA: ${err.message}`);
      process.exit(1);
    });
    child.on('exit', (code, signal) => {
      const d = stopping ? { restart: false } : restartDecision(code, history, Date.now());
      if (d.history) history = d.history;
      if (d.restart) {
        console.log('\n  Restarting SONARA for the update...\n');
        run();
        return;
      }
      if (d.exhausted) console.error(`SONARA restarted ${MAX_RESTARTS} times in ${RESTART_WINDOW_MS / 60_000} minutes; stopping. Start it again by hand.`);
      process.exit(d.exhausted ? 1 : exitCodeFor(code, signal));
    });
  };

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      stopping = true;
      // On Windows the console already delivers Ctrl+C to the server (same console); killing it here would skip
      // its clean shutdown. Elsewhere, pass the signal on.
      if (process.platform === 'win32' && sig === 'SIGINT') return;
      try { child?.kill(sig); } catch { /* already gone */ }
    });
  }
  run();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
