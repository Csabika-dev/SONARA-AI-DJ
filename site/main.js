// SONARA website: link config, nav toggle, OS hints, docs scroll-spy and the hero waveform.
// No dependencies, no tracking. Works from file:// and from any static host.

/**
 * The ONE place where outside links are configured.
 * Leave a value empty ('') until it really exists: every link that points to it then shows a
 * "Coming soon" state instead of a fake URL. Derived links (releases, issues, ...) are built from
 * REPO_URL unless set explicitly.
 */
const CONFIG = {
  REPO_URL: 'https://github.com/Csabika-dev/SONARA-AI-DJ', // the public repository (no trailing slash)
  BRANCH: 'main', // the repository's default branch
  RELEASES_URL: '', // default: REPO_URL + '/releases'
  // The Android APK. .github/workflows/android.yml attaches "sonara-remote.apk" (+ .sha256) to the GitHub
  // Release of every v* tag. No release exists yet, so this stays '' ("Coming soon"). Once the v0.1.0 run has
  // passed and its release lists sonara-remote.apk, set it to REPO_URL + '/releases/latest' (direct file:
  // REPO_URL + '/releases/latest/download/sonara-remote.apk') and give the static data-link="apk" anchors
  // in site/index.html and site/docs/index.html that href again (test/site-links.test.js checks both).
  APK_URL: 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest',
  EXTENSION_URL: '', // TODO: Chrome Web Store listing; default: the extension/ folder in the repo
  ROADMAP_URL: '', // TODO: public roadmap / project board
  CONTRIBUTING_URL: '', // default: REPO_URL + '/blob/<branch>/CONTRIBUTING.md' — only once that file exists
  LICENSE_NAME: 'GPL-3.0', // same license as BeamMP EasyServer (LICENSE in the repo root)
  LICENSE_URL: '', // default: REPO_URL + '/blob/<branch>/LICENSE' when LICENSE_NAME is set
  VERSION: '0.8.3', // keep in sync with package.json
};

function resolveLinks(c) {
  const repo = c.REPO_URL.replace(/\/+$/, '');
  const inRepo = (p) => (repo ? `${repo}/${p}` : '');
  return {
    repo,
    releases: c.RELEASES_URL || inRepo('releases'),
    issues: inRepo('issues'),
    discussions: inRepo('discussions'),
    apk: c.APK_URL,
    extension: c.EXTENSION_URL || inRepo(`tree/${c.BRANCH}/extension`),
    roadmap: c.ROADMAP_URL,
    contributing: c.CONTRIBUTING_URL,
    license: c.LICENSE_URL || (c.LICENSE_NAME ? inRepo(`blob/${c.BRANCH}/LICENSE`) : ''),
    edit: '', // filled per page below
  };
}

function applyLinks() {
  const links = resolveLinks(CONFIG);
  const editPath = document.body.dataset.editPath;
  if (editPath && links.repo) links.edit = `${links.repo}/edit/${CONFIG.BRANCH}/${editPath}`;

  // The HTML ships links that already exist (repo, releases, issues, extension folder, edit page)
  // with a real href, so they work without JS too; every other [data-link] ships in its inert
  // "Coming soon" state (no href). This pass re-applies CONFIG either way: a configured URL turns
  // a link on, an empty one turns it into "Coming soon". test/site-links.test.js keeps the static
  // hrefs in sync with CONFIG.
  document.querySelectorAll('[data-link]').forEach((el) => {
    const url = links[el.dataset.link];
    if (url) {
      el.href = url;
      if (/^https?:/.test(url)) el.rel = 'noopener';
      el.classList.remove('is-soon');
      el.removeAttribute('aria-disabled');
      el.removeAttribute('role');
      el.removeAttribute('title');
      el.querySelectorAll('.soon-tag').forEach((t) => t.remove());
      return;
    }
    el.removeAttribute('href');
    el.classList.add('is-soon');
    el.setAttribute('aria-disabled', 'true');
    el.setAttribute('role', 'link');
    el.title = 'Coming soon';
    if (!el.querySelector('.soon-tag')) {
      const tag = document.createElement('span');
      tag.className = 'soon-tag';
      tag.textContent = 'Coming soon';
      el.append(' ', tag);
    }
  });

  document.querySelectorAll('[data-version]').forEach((el) => { el.textContent = CONFIG.VERSION; });
  if (CONFIG.LICENSE_NAME) {
    document.querySelectorAll('[data-license-text]').forEach((el) => { el.textContent = `${CONFIG.LICENSE_NAME} license`; });
    document.querySelectorAll('[data-license-short]').forEach((el) => { el.textContent = `${CONFIG.LICENSE_NAME} license`; });
  }
}

function setupNav() {
  const toggle = document.querySelector('.nav-toggle');
  const nav = document.getElementById('site-nav');
  if (!toggle || !nav) return;
  const set = (open) => {
    nav.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => set(!nav.classList.contains('is-open')));
  nav.addEventListener('click', (e) => { if (e.target.closest('a[href]')) set(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && nav.classList.contains('is-open')) { set(false); toggle.focus(); }
  });
}

function detectOs() {
  const ua = navigator.userAgent || '';
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return 'windows';
  if (/Mac/i.test(platform) || /Mac OS X/i.test(ua)) return 'macos';
  if (/Linux|X11|CrOS/i.test(platform + ua)) return 'linux';
  return 'unknown';
}

function applyOsHints() {
  const os = detectOs();
  const card = os === 'android' ? 'android' : ['windows', 'macos', 'linux'].includes(os) ? 'desktop' : null;
  if (card) document.querySelector(`.download[data-platform="${card}"]`)?.classList.add('is-recommended');
  // Docs: open the install branch for this OS.
  const branch = document.querySelector(`.os-branch[data-os="${os}"]`);
  if (branch) { branch.open = true; branch.dataset.detected = ''; }
}

/* ---------- Hero waveform: periodic over 1200 units so the drift loops seamlessly ---------- */

const W = 1200;
const TAU = Math.PI * 2;

function wavePath(fn, { step = 6, width = W * 2 } = {}) {
  let d = '';
  for (let x = 0; x <= width; x += step) d += `${x === 0 ? 'M' : 'L'}${x} ${fn(x).toFixed(2)}`;
  return d;
}

function buildHeroWave() {
  const lines = document.getElementById('wave-lines');
  const bars = document.getElementById('wave-bars');
  if (!lines || !bars) return;
  const NS = 'http://www.w3.org/2000/svg';
  const mid = 110;
  const layers = [
    { amp: 46, k: [2, 5, 9], w: [1, 0.45, 0.2], phase: 0, stroke: 'url(#wave-grad)', width: 2.6, opacity: 1 },
    { amp: 30, k: [3, 7, 11], w: [1, 0.4, 0.25], phase: 1.7, stroke: '#a78bfa', width: 1.4, opacity: 0.45 },
    { amp: 20, k: [1, 4, 13], w: [1, 0.5, 0.3], phase: 3.1, stroke: '#6d28d9', width: 1.2, opacity: 0.6 },
  ];
  for (const l of layers) {
    const norm = l.w.reduce((a, b) => a + b, 0);
    const fn = (x) => mid - (l.amp / norm) * l.k.reduce((s, k, i) => s + l.w[i] * Math.sin((TAU * k * x) / W + l.phase * (i + 1)), 0);
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', wavePath(fn));
    p.setAttribute('class', 'wave-line');
    p.setAttribute('stroke', l.stroke);
    p.setAttribute('stroke-width', l.width);
    p.setAttribute('stroke-opacity', l.opacity);
    p.setAttribute('vector-effect', 'non-scaling-stroke');
    lines.append(p);
  }
  // Bars: a mirrored "track overview" waveform behind the lines.
  const n = 150;
  const bw = W / n;
  for (let i = 0; i < n * 2; i++) {
    const x = (i % n) / n;
    const env = 0.35 + 0.65 * Math.abs(Math.sin(TAU * x * 3 + 0.6) * 0.7 + Math.sin(TAU * x * 8) * 0.3);
    const h = Math.max(4, env * 150);
    const r = document.createElementNS(NS, 'rect');
    r.setAttribute('x', (i * bw + 1).toFixed(2));
    r.setAttribute('y', (mid - h / 2).toFixed(2));
    r.setAttribute('width', (bw - 3).toFixed(2));
    r.setAttribute('height', h.toFixed(2));
    r.setAttribute('rx', 1.5);
    bars.append(r);
  }
}

function buildMiniWaves() {
  document.querySelectorAll('svg[data-miniwave]').forEach((svg, idx) => {
    const NS = 'http://www.w3.org/2000/svg';
    const n = 60;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const env = idx === 0 ? 0.5 + 0.5 * Math.sin(Math.PI * Math.min(1, t * 1.2)) : 0.25 + 0.75 * t;
      const h = Math.max(2, 36 * env * (0.55 + 0.45 * Math.abs(Math.sin(i * 1.7 + idx))));
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', (i * (200 / n)).toFixed(2));
      r.setAttribute('y', (20 - h / 2).toFixed(2));
      r.setAttribute('width', (200 / n - 1).toFixed(2));
      r.setAttribute('height', h.toFixed(2));
      const played = idx === 0 && t < 0.78;
      r.setAttribute('fill', played ? '#8b5cf6' : '#2b2b3a');
      svg.append(r);
    }
  });
}

/* ---------- Docs: highlight the current section in the sidebar and the TOC ---------- */

function setupScrollSpy() {
  const navLinks = [...document.querySelectorAll('.docs-sidebar a[href^="#"], .docs-toc a[href^="#"]')];
  if (!navLinks.length || !('IntersectionObserver' in window)) return;
  const targets = [...new Set(navLinks.map((a) => a.getAttribute('href').slice(1)))]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  const visible = new Map();
  const update = () => {
    let current = null;
    for (const t of targets) if (visible.get(t.id)) { current = t.id; break; }
    if (!current) return;
    navLinks.forEach((a) => {
      const on = a.getAttribute('href') === `#${current}`;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'location'); else a.removeAttribute('aria-current');
    });
  };
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => visible.set(e.target.id, e.isIntersecting));
    update();
  }, { rootMargin: '-80px 0px -65% 0px' });
  targets.forEach((t) => io.observe(t));
}

/* ---------- Pause the hero waveform while it is off screen ---------- */

function setupWavePause() {
  const band = document.querySelector('.wave-band');
  if (!band || !('IntersectionObserver' in window)) return;
  new IntersectionObserver(([e]) => band.classList.toggle('is-paused', !e.isIntersecting)).observe(band);
}

/* ---------- Open a <details> when the URL hash points at it (e.g. #faq-legal) ---------- */

function openHashTarget() {
  const id = decodeURIComponent(location.hash.slice(1));
  if (!id) return;
  const t = document.getElementById(id);
  if (t && t.tagName === 'DETAILS') t.open = true;
}

/* ---------- Make horizontally scrollable code blocks reachable by keyboard ---------- */

function markScrollablePres() {
  document.querySelectorAll('pre').forEach((pre) => {
    if (pre.scrollWidth > pre.clientWidth + 1) {
      pre.tabIndex = 0;
      if (!pre.hasAttribute('aria-label')) pre.setAttribute('aria-label', 'Code (scrollable)');
    } else if (pre.getAttribute('aria-label') === 'Code (scrollable)') {
      pre.removeAttribute('tabindex');
      pre.removeAttribute('aria-label');
    }
  });
}

applyLinks();
setupNav();
applyOsHints();
buildHeroWave();
buildMiniWaves();
setupScrollSpy();
setupWavePause();
openHashTarget();
window.addEventListener('hashchange', openHashTarget);
markScrollablePres();
let preTimer;
window.addEventListener('resize', () => { clearTimeout(preTimer); preTimer = setTimeout(markScrollablePres, 150); });
