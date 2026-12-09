// Builds the Windows downloads of SONARA: a portable zip with its own Node.js, and (with --setup) the Inno Setup
// installer made from the same files. Plain Node, no npm dependencies; runs locally and in .github/workflows/windows.yml.
//
//   node scripts/build-windows.mjs                    → dist/windows/SONARA-windows-portable.zip (+ .sha256)
//   node scripts/build-windows.mjs --setup            also → dist/windows/SONARA-Setup.exe (+ .sha256), needs Inno Setup 6
//   node scripts/build-windows.mjs --node=24.11.1     an exact Node.js version (default: newest LTS of NODE_MAJOR)
//   node scripts/build-windows.mjs --out=<dir>        output folder (default dist/windows, ignored by git)
//   node scripts/build-windows.mjs --no-zip           only the staged folder (e.g. for --setup alone)
//
// What goes in (dist/windows/SONARA/):
//   - the files git tracks under server/, web/, src/, extension/, plus package.json, package-lock.json, LICENSE and
//     README.md. Never data/ (settings, paired phones, taste, analysis: SONARA creates it on the first start), tests,
//     docs, the phone app or anything untracked.
//   - node_modules/ from `npm ci --omit=dev --ignore-scripts` (production packages only).
//   - node/: the official Node.js win-x64 zip from nodejs.org, checked against the release's SHASUMS256.txt.
//   - Start SONARA.cmd (runs node\node.exe server\launcher.js and opens http://localhost:4870), sonara.ico, and
//     PORTABLE_MARKER (sonara-portable.json). The updater (server/updater.js) sees a downloaded copy ('zip' mode),
//     leaves node/ alone (no release archive contains it) and runs `npm install --omit=dev` with the bundled npm.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_OUT = path.join(ROOT_DIR, 'dist', 'windows');
/** Node.js line bundled by default (package.json engines: >=22). */
export const NODE_MAJOR = 24;
export const NODE_DIST = 'https://nodejs.org/dist';
export const APP_DIRS = Object.freeze(['server', 'web', 'src', 'extension']);
export const APP_FILES = Object.freeze(['package.json', 'package-lock.json', 'LICENSE', 'README.md']);
export const PORTABLE_MARKER = 'sonara-portable.json'; // same name as server/updater.js PORTABLE_MARKER
export const START_CMD = 'Start SONARA.cmd';
export const ZIP_NAME = 'SONARA-windows-portable.zip';
export const SETUP_NAME = 'SONARA-Setup.exe';
export const STAGE_NAME = 'SONARA';
export const ISS_FILE = path.join(ROOT_DIR, 'scripts', 'windows', 'sonara.iss');
const ICON_PNGS = ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png'].map((f) => path.join(ROOT_DIR, 'extension-ytm', 'icons', f));
/** Never shipped, even if tracked one day. */
const NEVER = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|log))$|(^|\/)(node_modules|data|test|tests|fixtures|\.git)(\/|$)/i;

const log = (...a) => console.log(...a);
class BuildError extends Error {}

/** Parse CLI flags. Pure. */
export function parseArgs(argv) {
  const opts = { out: DEFAULT_OUT, node: null, zip: true, setup: false };
  for (const a of argv) {
    if (a === '--setup') opts.setup = true;
    else if (a === '--no-zip') opts.zip = false;
    else if (a.startsWith('--node=')) opts.node = a.slice(7).replace(/^v/, '');
    else if (a.startsWith('--out=')) opts.out = path.resolve(a.slice(6));
    else throw new BuildError(`Unknown option ${a}. Options: --setup --no-zip --node=<x.y.z> --out=<dir>`);
  }
  if (opts.node !== null && !/^\d+\.\d+\.\d+$/.test(opts.node)) throw new BuildError(`--node must be x.y.z, not "${opts.node}"`);
  return opts;
}

/** The newest release of `major` that has a win-x64 zip, from nodejs.org/dist/index.json. Pure. */
export function pickNodeVersion(index, major = NODE_MAJOR) {
  const hit = (Array.isArray(index) ? index : []).find((r) => typeof r?.version === 'string'
    && r.version.startsWith(`v${major}.`) && Array.isArray(r.files) && r.files.includes('win-x64-zip'));
  return hit ? hit.version.slice(1) : null;
}

/** The sha256 of `file` in a SHASUMS256.txt, or null. Pure. */
export function shaFromSums(text, file) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === file) return m[1];
  }
  return null;
}

/** The launcher: bundled node first on PATH (npm scripts during an update find it), page opens after 3 s. Pure. */
export function startCmd() {
  return [
    '@echo off',
    'rem Starts SONARA with the Node.js in the node folder and opens it in your browser.',
    'rem Close this window to stop SONARA.',
    'cd /d "%~dp0"',
    'title SONARA',
    'set "PATH=%~dp0node;%PATH%"',
    'start "" cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:4870"',
    '"%~dp0node\\node.exe" server\\launcher.js',
    'pause',
    '',
  ].join('\r\n');
}

/** Decodes an 8-bit RGBA, non-interlaced PNG (the extension icons). → { width, height, rgba } Pure. */
export function decodePng(png) {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new BuildError('Not a PNG');
  let p = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (p < png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString('latin1', p + 4, p + 8);
    const body = png.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 6 || body[12] !== 0) throw new BuildError('Icon PNGs must be 8-bit RGBA, not interlaced');
    } else if (type === 'IDAT') idat.push(body);
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const b = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      rgba[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, rgba };
}

/** A classic .ico (32-bit BMP frames, which every Windows and Inno Setup read) from RGBA PNGs. Pure. */
export function icoFromPngs(pngs) {
  const frames = pngs.map((png) => {
    const { width: w, height: h, rgba } = decodePng(png);
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40, 0);
    info.writeInt32LE(w, 4);
    info.writeInt32LE(h * 2, 8); // colour + mask
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    const pixels = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = ((h - 1 - y) * w + x) * 4; // bottom-up
        const d = (y * w + x) * 4;
        pixels[d] = rgba[s + 2];
        pixels[d + 1] = rgba[s + 1];
        pixels[d + 2] = rgba[s];
        pixels[d + 3] = rgba[s + 3];
      }
    }
    const mask = Buffer.alloc((((w + 31) >> 5) << 2) * h); // all zero: the alpha channel decides
    return { w, h, data: Buffer.concat([info, pixels, mask]) };
  });
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const dir = Buffer.alloc(16 * frames.length);
  let offset = 6 + dir.length;
  frames.forEach(({ w, h, data }, i) => {
    const e = i * 16;
    dir.writeUInt8(w >= 256 ? 0 : w, e);
    dir.writeUInt8(h >= 256 ? 0 : h, e + 1);
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(data.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...frames.map((f) => f.data)]);
}

/** App files to ship (posix, relative to the repo): git-tracked when possible, else a walk. */
export function appFiles(root = ROOT_DIR) {
  let list = null;
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', ...APP_DIRS, ...APP_FILES], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  if (!r.error && r.status === 0) list = r.stdout.split('\0').filter(Boolean);
  if (!list) {
    list = APP_FILES.filter((f) => existsSync(path.join(root, f)));
    const walk = (rel) => {
      for (const name of readdirSync(path.join(root, rel))) {
        const child = `${rel}/${name}`;
        if (name.startsWith('.')) continue;
        if (statSync(path.join(root, child)).isDirectory()) walk(child);
        else list.push(child);
      }
    };
    for (const d of APP_DIRS) if (existsSync(path.join(root, d))) walk(d);
  }
  return [...new Set(list)].filter((f) => !NEVER.test(f) && existsSync(path.join(root, f))).sort();
}

async function download(url, dest) {
  log(`  downloading ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': 'sonara-build' } });
  if (!res.ok) throw new BuildError(`${url} answered HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (dest) writeFileSync(dest, buf);
  return buf;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Downloads (or reuses from cache) and verifies the Node.js win-x64 zip. → { version, zip: Buffer, file } */
export async function fetchNode({ version, cacheDir }) {
  if (!version) {
    const index = JSON.parse((await download(`${NODE_DIST}/index.json`)).toString('utf8'));
    version = pickNodeVersion(index);
    if (!version) throw new BuildError(`No Node.js ${NODE_MAJOR}.x with a win-x64 zip in ${NODE_DIST}/index.json`);
  }
  const file = `node-v${version}-win-x64.zip`;
  mkdirSync(cacheDir, { recursive: true });
  const sums = (await download(`${NODE_DIST}/v${version}/SHASUMS256.txt`)).toString('utf8');
  const want = shaFromSums(sums, file);
  if (!want) throw new BuildError(`${file} is not listed in SHASUMS256.txt of Node.js ${version}`);
  const cached = path.join(cacheDir, file);
  let zip = existsSync(cached) ? readFileSync(cached) : null;
  if (!zip || sha256(zip) !== want) zip = await download(`${NODE_DIST}/v${version}/${file}`, cached);
  const got = sha256(zip);
  if (got !== want) {
    rmSync(cached, { force: true });
    throw new BuildError(`${file}: sha256 ${got} does not match SHASUMS256.txt (${want})`);
  }
  log(`  Node.js ${version}: sha256 verified against SHASUMS256.txt`);
  return { version, zip, file };
}

/** Entries of a zip buffer (no zip64). → [{ name, data }] directories left out. CRCs are checked. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new BuildError('Not a zip file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new BuildError('Broken zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (/^[\\/]|^[A-Za-z]:/.test(name) || name.split(/[\\/]/).includes('..')) throw new BuildError(`Unsafe zip entry ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null;
    if (!data) throw new BuildError(`Unsupported zip method ${method} for ${name}`);
    if ((crc32(data) >>> 0) !== crc) throw new BuildError(`CRC mismatch in ${name}`);
    out.push({ name, data });
  }
  return out;
}

/** Writes a zip of every file under `dir`, each entry prefixed with `prefix/`. Streams to disk. → { entries, bytes } */
export function writeZip(dir, dest, prefix) {
  const files = [];
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      const child = rel ? `${rel}/${name}` : name;
      if (statSync(path.join(dir, child)).isDirectory()) walk(child);
      else files.push(child);
    }
  };
  walk('');
  if (files.length >= 0xffff) throw new BuildError(`${files.length} files: too many for a zip without zip64`);
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const fd = openSync(dest, 'w');
  const central = [];
  let offset = 0;
  try {
    for (const rel of files) {
      const data = readFileSync(path.join(dir, ...rel.split('/')));
      const deflated = deflateRawSync(data, { level: 9 });
      const useDeflate = deflated.length < data.length;
      const body = useDeflate ? deflated : data;
      const name = Buffer.from(`${prefix}/${rel}`, 'utf8');
      const crc = crc32(data) >>> 0;
      if (offset + 30 + name.length + body.length > 0xffffffff) throw new BuildError('Zip larger than 4 GB');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6);
      local.writeUInt16LE(useDeflate ? 8 : 0, 8);
      local.writeUInt16LE(0, 10);
      local.writeUInt16LE(DOS_DATE, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26);
      writeSync(fd, local);
      writeSync(fd, name);
      writeSync(fd, body);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE(20, 4);
      c.writeUInt16LE(20, 6);
      c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(useDeflate ? 8 : 0, 10);
      c.writeUInt16LE(0, 12);
      c.writeUInt16LE(DOS_DATE, 14);
      c.writeUInt32LE(crc, 16);
      c.writeUInt32LE(body.length, 20);
      c.writeUInt32LE(data.length, 24);
      c.writeUInt16LE(name.length, 28);
      c.writeUInt32LE(offset, 42);
      central.push(c, name);
      offset += 30 + name.length + body.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
    writeSync(fd, cd);
    writeSync(fd, end);
    return { entries: files.length, bytes: offset + cd.length + 22 };
  } finally {
    closeSync(fd);
  }
}

function run(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { stdio: 'inherit', windowsHide: true, ...opts });
  if (r.error) throw new BuildError(`Could not run ${path.basename(bin)}: ${r.error.message}`);
  if (r.status !== 0) throw new BuildError(`${path.basename(bin)} ${args.slice(0, 2).join(' ')} failed (exit ${r.status})`);
}

/** ISCC.exe of Inno Setup 6: PATH, then the usual install folders. → path | null */
export function findIscc(env = process.env) {
  const dirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const base of [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
    if (base) dirs.push(path.join(base, 'Inno Setup 6'));
  }
  for (const d of dirs) {
    const exe = path.join(d, 'ISCC.exe');
    if (existsSync(exe)) return exe;
  }
  return null;
}

function writeSha(file) {
  const line = `${sha256(readFileSync(file))}  ${path.basename(file)}\n`;
  writeFileSync(`${file}.sha256`, line);
  return line.split(' ')[0];
}

export async function buildWindows(opts) {
  const pkg = JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const out = opts.out;
  const stage = path.join(out, STAGE_NAME);
  log(`SONARA ${pkg.version} for Windows → ${out}`);
  if (existsSync(stage)) rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  log('1/5 App files');
  const files = appFiles();
  for (const rel of files) {
    const dest = path.join(stage, ...rel.split('/'));
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(ROOT_DIR, ...rel.split('/')), dest);
  }
  log(`  ${files.length} files`);

  log('2/5 Node.js runtime');
  const node = await fetchNode({ version: opts.node, cacheDir: path.join(out, 'cache') });
  const top = `node-v${node.version}-win-x64/`;
  for (const { name, data } of readZip(node.zip)) {
    if (!name.startsWith(top)) throw new BuildError(`Unexpected entry ${name} in ${node.file}`);
    const dest = path.join(stage, 'node', ...name.slice(top.length).split('/'));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }
  const nodeExe = path.join(stage, 'node', 'node.exe');
  const npmCli = path.join(stage, 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(nodeExe) || !existsSync(npmCli)) throw new BuildError('The Node.js zip has no node.exe or npm');

  log('3/5 Production packages (npm ci --omit=dev)');
  const npmArgs = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (process.platform === 'win32') {
    run(nodeExe, [npmCli, ...npmArgs], { cwd: stage, env: { ...process.env, PATH: `${path.dirname(nodeExe)}${path.delimiter}${process.env.PATH ?? ''}` } });
  } else {
    run('npm', npmArgs, { cwd: stage });
  }

  log('4/5 Launcher, icon, marker');
  writeFileSync(path.join(stage, START_CMD), startCmd());
  writeFileSync(path.join(stage, 'sonara.ico'), icoFromPngs(ICON_PNGS.map((f) => readFileSync(f))));
  writeFileSync(path.join(stage, PORTABLE_MARKER), `${JSON.stringify({ layout: 'windows', sonara: pkg.version, node: node.version }, null, 2)}\n`);
  if (existsSync(path.join(stage, 'data'))) throw new BuildError('data/ ended up in the build: it must never ship');

  if (process.platform === 'win32') {
    const v = spawnSync(nodeExe, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (v.status !== 0 || v.stdout.trim() !== `v${node.version}`) throw new BuildError(`Bundled node --version gave "${v.stdout.trim()}"`);
    log(`  bundled node --version: ${v.stdout.trim()}`);
    // Imports only (no server start): the launcher and updater load, and a production package resolves.
    const smoke = spawnSync(nodeExe, ['--input-type=module', '-e', "await import('./server/launcher.js'); await import('./server/updater.js'); await import('zod'); console.log('ok')"], { cwd: stage, encoding: 'utf8', windowsHide: true });
    if (smoke.status !== 0 || smoke.stdout.trim() !== 'ok') throw new BuildError(`Import check failed: ${(smoke.stderr || smoke.stdout).trim().slice(0, 400)}`);
    log('  import check: ok');
  }

  log('5/5 Packages');
  const result = { version: pkg.version, node: node.version, stage };
  if (opts.zip) {
    const zipPath = path.join(out, ZIP_NAME);
    const z = writeZip(stage, zipPath, STAGE_NAME);
    result.zip = zipPath;
    result.zipSha = writeSha(zipPath);
    log(`  ${ZIP_NAME}: ${z.entries} files, ${(z.bytes / 1048576).toFixed(1)} MB`);
  }
  if (opts.setup) {
    const iscc = findIscc();
    if (!iscc) throw new BuildError('Inno Setup 6 (ISCC.exe) not found: install it (choco install innosetup) or leave out --setup');
    run(iscc, ['/Qp', `/DAppVersion=${pkg.version}`, `/DSourceDir=${stage}`, `/DOutputDir=${out}`, ISS_FILE]);
    result.setup = path.join(out, SETUP_NAME);
    if (!existsSync(result.setup)) throw new BuildError(`ISCC finished but ${SETUP_NAME} is missing`);
    result.setupSha = writeSha(result.setup);
    log(`  ${SETUP_NAME}: ${(statSync(result.setup).size / 1048576).toFixed(1)} MB`);
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = await buildWindows(parseArgs(process.argv.slice(2)));
    log(`Done: SONARA ${res.version} with Node.js ${res.node}.`);
    if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `version=${res.version}\nnode=${res.node}\n`, { flag: 'a' });
  } catch (err) {
    console.error(err instanceof BuildError ? err.message : err);
    process.exitCode = 1;
  }
}
