// web/ui/pairQr.js: the pairing QR in Settings and the welcome guide (docs/QR-LINKING.md), on a fake DOM.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setLanguage } from '../web/i18n/index.js';
import { encodeQr, qrDataUrl } from '../web/ui/qr.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';

const flush = async (rounds = 20) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

let saved;
let doc;
beforeEach(() => {
  saved = { document: globalThis.document, Node: globalThis.Node, raf: globalThis.requestAnimationFrame, location: globalThis.location };
  globalThis.location = { port: '4870', protocol: 'http:' };
  doc = createFakeDocument();
  const make = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = make(tag);
    if (el.style && typeof el.style.setProperty !== 'function') el.style.setProperty = (k, v) => { el.style[k] = v; };
    if (typeof el.toggleAttribute !== 'function') {
      el.toggleAttribute = (name, on) => { if (on) el.setAttribute(name, ''); else el.removeAttribute(name); return on; };
    }
    if (tag === 'dialog') {
      el.open = false;
      el.showModal = () => { el.open = true; };
      el.close = () => { el.open = false; el.dispatchEvent(new Event('close')); };
    }
    return el;
  };
  globalThis.document = doc;
  globalThis.Node = FakeElement;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
});
afterEach(() => {
  setLanguage('en', { doc: null });
  globalThis.document = saved.document;
  globalThis.Node = saved.Node;
  globalThis.requestAnimationFrame = saved.raf;
  if (saved.location === undefined) delete globalThis.location; else globalThis.location = saved.location;
});

const LAN = ['http://192.168.1.20:4870', 'http://10.0.0.2:4870'];
const parts = (qr) => ({
  img: qr.el.querySelector('img'),
  figure: qr.el.querySelector('figure'),
  picker: qr.el.querySelector('.pair-qr-picker'),
  select: qr.el.querySelector('select'),
  empties: qr.el.querySelectorAll('.pair-qr-empty'),
});

describe('pairing QR', () => {
  test('one address: the QR holds <lan>/link#c=<code>, no picker, caption shown', async () => {
    const { createPairQr } = await import('../web/ui/pairQr.js');
    const qr = createPairQr();
    qr.update({ lanUrls: [LAN[0]], code: '123456' });
    const p = parts(qr);
    assert.equal(qr.url, 'http://192.168.1.20:4870/link#c=123456');
    assert.equal(p.img.getAttribute('src'), qrDataUrl(encodeQr(qr.url)));
    assert.equal(p.img.getAttribute('alt'), 'QR code that links SONARA Remote to this computer');
    assert.equal(p.figure.hidden, false);
    assert.equal(p.picker.hidden, true);
    assert.equal(qr.el.querySelector('figcaption').textContent, 'Scan with your phone camera or in SONARA Remote');
    assert.ok(p.empties.every((e) => e.hidden));
  });

  test('a new code redraws; the same code does not', async () => {
    const { createPairQr } = await import('../web/ui/pairQr.js');
    const qr = createPairQr();
    qr.update({ lanUrls: LAN, code: '123456' });
    const img = parts(qr).img;
    const first = img.getAttribute('src');
    qr.setCode('123456');
    assert.equal(img.getAttribute('src'), first);
    qr.setCode(654321);
    assert.equal(qr.url, 'http://192.168.1.20:4870/link#c=654321');
    assert.notEqual(img.getAttribute('src'), first);
  });

  test('several addresses: a picker; choosing one redraws; the choice survives a refresh', async () => {
    const { createPairQr } = await import('../web/ui/pairQr.js');
    const qr = createPairQr();
    qr.update({ lanUrls: [...LAN, LAN[0], 42], code: '123456' });
    const p = parts(qr);
    assert.equal(p.picker.hidden, false);
    assert.deepEqual(p.select.children.map((o) => o.textContent), ['192.168.1.20:4870', '10.0.0.2:4870']);
    assert.equal(p.select.value, LAN[0]);
    assert.ok(qr.el.querySelector('label').getAttribute('for') === p.select.id);
    p.select.value = LAN[1];
    p.select.dispatchEvent(new Event('change'));
    assert.equal(qr.url, 'http://10.0.0.2:4870/link#c=123456');
    qr.update({ lanUrls: LAN, code: '123456' });
    assert.equal(qr.address, LAN[1], 'still the chosen one');
    qr.update({ lanUrls: [LAN[0]] });
    assert.equal(qr.address, LAN[0], 'gone: back to the first');
    assert.equal(parts(qr).picker.hidden, true);
  });

  test('no LAN address or no code yet: no QR, a hint instead', async () => {
    const { createPairQr } = await import('../web/ui/pairQr.js');
    const qr = createPairQr();
    qr.update({ lanUrls: [], code: '123456' });
    let p = parts(qr);
    assert.equal(qr.url, null);
    assert.equal(p.figure.hidden, true);
    assert.deepEqual(p.empties.filter((e) => !e.hidden).map((e) => e.textContent), [
      'No network address found for a QR code. Connect this computer to the Wi-Fi, then open this again. Typing the address and code still works.']);
    qr.update({ lanUrls: LAN, code: null });
    qr.update({ lanUrls: LAN });
    p = parts(qr);
    assert.ok(qr.url, 'the earlier code is kept');
    const fresh = createPairQr();
    fresh.update({ lanUrls: LAN });
    assert.equal(fresh.url, null);
    assert.deepEqual(parts(fresh).empties.filter((e) => !e.hidden).map((e) => e.textContent), ['The QR code appears as soon as the pairing code is ready.']);
  });

  test('labels follow the language', async () => {
    const { createPairQr } = await import('../web/ui/pairQr.js');
    const qr = createPairQr();
    qr.update({ lanUrls: LAN, code: '123456' });
    setLanguage('hu', { doc: null });
    assert.equal(qr.el.querySelector('figcaption').textContent, 'Olvasd be a telefon kamerájával vagy a SONARA Remote-ban');
  });
});

describe('Settings and the welcome guide show the QR next to the typed address + code', () => {
  const hostInfo = async () => ({ pairingCode: '123456', lanUrls: LAN });

  test('Settings: QR from the host info; a pushed or regenerated code redraws it', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const panel = createSettingsPanel({
      services: {
        health: async () => ({ musicDir: '' }), hostInfo, libraryProgress: () => ({ total: 0, analysed: 0 }),
        regeneratePairing: async () => ({ pairingCode: '777777' }),
      },
    });
    await panel.open();
    await flush();
    const card = panel.el.querySelector('.pair-card');
    const wrap = card.querySelector('.pair-qr-wrap');
    assert.equal(wrap.dataset.link, 'http://192.168.1.20:4870/link#c=123456');
    assert.equal(card.querySelector('.pair-code').textContent, '123 456', 'the typed code stays');
    assert.match(panel.el.querySelector('.pair-lan').textContent, /192\.168\.1\.20:4870/, 'the typed address stays');
    panel.setPairingCode('111222');
    assert.equal(wrap.dataset.link, 'http://192.168.1.20:4870/link#c=111222');
    const regen = card.querySelectorAll('button').find((b) => b.textContent === 'New code');
    regen.click();
    await flush();
    assert.equal(wrap.dataset.link, 'http://192.168.1.20:4870/link#c=777777');
    panel.el.close();
  });

  test('welcome guide: the phone step has the QR, the address and the code', async () => {
    const { createOnboarding } = await import('../web/ui/onboarding.js');
    const store = new Map();
    const storage = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
    const guide = createOnboarding({ services: { health: async () => ({ tracks: 0 }), hostInfo }, storage });
    guide.open({ step: 2 });
    await flush();
    const wrap = guide.el.querySelector('.pair-qr-wrap');
    assert.equal(wrap.dataset.link, 'http://192.168.1.20:4870/link#c=123456');
    assert.equal(guide.el.querySelector('.onb-code').textContent, '123 456');
    guide.setPairingCode('333444');
    assert.equal(wrap.dataset.link, 'http://192.168.1.20:4870/link#c=333444');
    guide.close();
  });
});

describe('usableLanUrls: likely Wi-Fi / Ethernet address first', () => {
  test('192.168 > 10 > 172.16-31 > other > 169.254, otherwise original order', async () => {
    const { usableLanUrls } = await import('../web/ui/pairQr.js');
    const got = usableLanUrls([
      'http://169.254.10.1:4870', 'http://172.20.0.1:4870', 'http://8.8.8.8:4870',
      'http://10.0.0.2:4870', 'http://192.168.1.20:4870', 'http://172.32.0.1:4870', 'http://192.168.56.1:4870',
    ]);
    assert.deepEqual(got, [
      'http://192.168.1.20:4870', 'http://192.168.56.1:4870', 'http://10.0.0.2:4870', 'http://172.20.0.1:4870',
      'http://8.8.8.8:4870', 'http://172.32.0.1:4870', 'http://169.254.10.1:4870',
    ]);
  });
});
