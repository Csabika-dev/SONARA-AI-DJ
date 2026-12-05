// The pairing QR in Settings -> Phone remote and in the welcome guide (docs/QR-LINKING.md).
// It shows http://<pc-lan-ip>:<port>/link#c=<code> as a QR on a white tile (dark modules on light scan best),
// redraws whenever the pairing code or the chosen address changes, and lets the user pick the address when the
// computer has several LAN addresses. The typed fallback (address + code) stays visible in the host UI.

import { h } from './dom.js';
import { L } from '../i18n/index.js';
import { encodeQr, qrDataUrl } from './qr.js';
import { hostOf, isPairCode, pairLinkUrl } from './pairLink.js';

let uid = 0;

/**
 * How likely a LAN address is the phone-reachable Wi-Fi / Ethernet one (lower is better). Virtual adapters
 * (WSL, Hyper-V, VPN) often use 172.16-31.x, and 169.254.x is link-local, so those go after the usual home ranges.
 */
export function lanRank(url) {
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostOf(url).replace(/:\d+$/, ''));
  if (!m) return 3;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 1;
  if (a === 172 && b >= 16 && b <= 31) return 2;
  if (a === 169 && b === 254) return 4;
  return 3;
}

/** The http(s) LAN URLs worth offering (dedup, strings only), most likely reachable first. */
export function usableLanUrls(urls) {
  const out = [];
  for (const u of Array.isArray(urls) ? urls : []) {
    if (typeof u === 'string' && pairLinkUrl(u, '000000') && !out.includes(u)) out.push(u);
  }
  return out
    .map((u, i) => ({ u, i, r: lanRank(u) }))
    .sort((x, y) => x.r - y.r || x.i - y.i)
    .map((x) => x.u);
}

/**
 * -> { el, update({ lanUrls?, code? }), setCode(code), get url, get address }
 * `url` is the link the QR holds right now (null while there is no code or no LAN address).
 */
export function createPairQr() {
  const id = `pair-qr-addr-${++uid}`;
  let urls = [];
  let chosen = '';
  let code = '';
  let url = null;

  const img = h('img.pair-qr-img', { alt: L('phone.qrAlt'), width: '232', height: '232', decoding: 'async' });
  const tile = h('div.pair-qr-tile', {}, img);
  const caption = h('figcaption.pair-qr-caption', {}, L('phone.qrCaption'));
  const noLan = h('p.hint.pair-qr-empty', {}, L('phone.qrNoLan'));
  const waiting = h('p.hint.pair-qr-empty', {}, L('phone.qrWaiting'));
  const select = h('select.select-input.pair-qr-select', { id, onchange: () => { chosen = select.value; render(); } });
  const picker = h('div.pair-qr-picker', {}, h('label.label', { for: id }, L('phone.qrPick')), select);
  const figure = h('figure.pair-qr', {}, tile, caption);
  picker.hidden = true;
  const el = h('div.pair-qr-wrap', {}, figure, noLan, waiting, picker);

  function render() {
    const next = chosen && isPairCode(code) ? pairLinkUrl(chosen, code) : null;
    figure.hidden = !next;
    noLan.hidden = Boolean(next) || urls.length > 0;
    waiting.hidden = Boolean(next) || urls.length === 0;
    if (next === url) return;
    url = next;
    if (!url) { img.removeAttribute('src'); return; }
    img.setAttribute('src', qrDataUrl(encodeQr(url)));
    el.dataset.link = url; // for tests and debugging; the code is on screen anyway
  }

  function renderPicker() {
    const sig = urls.join('\n');
    if (select.dataset.sig !== sig) {
      select.replaceChildren(...urls.map((u) => h('option', { value: u }, hostOf(u))));
      select.dataset.sig = sig;
    }
    if (select.value !== chosen) select.value = chosen;
    picker.hidden = urls.length < 2;
  }

  /** New host info: { lanUrls, code } (either may be left out to keep the current value). */
  function update({ lanUrls, code: nextCode } = {}) {
    if (lanUrls !== undefined) {
      urls = usableLanUrls(lanUrls);
      if (!urls.includes(chosen)) chosen = urls[0] || '';
      renderPicker();
    }
    if (nextCode !== undefined && nextCode !== null) code = String(nextCode);
    render();
  }

  render();
  return {
    el,
    update,
    setCode: (value) => update({ code: value }),
    choose: (u) => { if (urls.includes(u)) { chosen = u; renderPicker(); render(); } },
    get url() { return url; },
    get address() { return chosen; },
  };
}
