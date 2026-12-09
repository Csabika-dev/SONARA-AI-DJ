// Is this laptop on the charger? Many gaming laptops switch the NVIDIA card off on battery, and Ollama only looks for
// graphics cards when it starts: so "on battery" explains a model that runs on the processor. Windows: one read-only
// CIM query (Win32_Battery.BatteryStatus), cached; other systems and desktops answer 'unknown' / 'ac'.

import { execFile as nodeExecFile } from 'node:child_process';

export const POWER_TTL_MS = 30_000;
const QUERY = '$b = Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue; if (-not $b) { "none" } else { ($b | Select-Object -First 1).BatteryStatus }';

/** Win32_Battery.BatteryStatus text → 'ac' | 'battery' | 'unknown'. 1 = discharging (on battery), 2 = on AC. Pure. */
export function parseBatteryStatus(text) {
  const v = String(text || '').trim();
  if (v === 'none') return 'ac'; // no battery: a desktop
  const n = Number(v);
  if (!Number.isInteger(n)) return 'unknown';
  if (n === 1 || n === 4 || n === 5) return 'battery'; // discharging, low, critical
  if (n >= 2 && n <= 11) return 'ac'; // on AC, charging, fully charged, …
  return 'unknown';
}

/** createPowerSource({ platform, execFile, now }) → () => Promise<'ac' | 'battery' | 'unknown'>, never throws. */
export function createPowerSource({ platform = process.platform, execFile = nodeExecFile, now = Date.now, ttlMs = POWER_TTL_MS } = {}) {
  let cached = null;
  return async function powerSource() {
    if (platform !== 'win32') return 'unknown';
    if (cached && now() - cached.at < ttlMs) return cached.value;
    const value = await new Promise((resolve) => {
      try {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', QUERY], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
          resolve(err ? 'unknown' : parseBatteryStatus(stdout));
        });
      } catch {
        resolve('unknown');
      }
    });
    cached = { value, at: now() };
    return value;
  };
}
