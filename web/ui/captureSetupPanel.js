// Setup panel for "YouTube Music (full mixing)": a live checklist driven by web/captureSetup.js.
//   1. SONARA Capture extension detected   2. Decks open ("Open decks")   3. Each deck connected (one click on the
//   SONARA icon per deck tab)   4. Ready. Errors (NOT_PAIRED, deck_lost, …) and ads are explained in plain words.
// Text comes from web/i18n (cap.*). The site's setup guide quotes the English labels "Open decks", "Connect decks",
// "SONARA icon", Alt+Shift+S and "Connect as SONARA deck": keep them in step when renaming (test/site-links.test.js).

import { h, setText, setFlag } from './dom.js';
import { CAPTURE_DECKS, setupStep, deckStatus } from '../captureSetup.js';
import { L, lm, onLanguageChange, t } from '../i18n/index.js';

const STEP_ORDER = ['extension', 'decks', 'connect', 'ready'];

/** createCaptureSetupPanel({ setup }) -> { el, update(state), show(), hide() } */
export function createCaptureSetupPanel({ setup }) {
  // ---- step 1: extension
  const extText = h('p.setup-text');
  const extRetry = h('button.btn-ghost.small', { type: 'button', onclick: () => setup.detect() }, L('cap.checkAgain'));
  const extHelp = h('ol.steps.setup-help', {},
    h('li', {}, L('cap.help1')),
    h('li', {}, L('cap.help2')),
    h('li', {}, L('cap.help3')));
  const stepExt = step(1, L('cap.step.extension'), extText, extHelp, extRetry);

  // ---- step 2: decks
  const decksText = h('p.setup-text');
  const openBtn = h('button.btn-secondary', { type: 'button', onclick: () => setup.openDecks() }, t('cap.openDecks'));
  const stepDecks = step(2, L('cap.step.decks'), decksText, h('div.button-row', {}, openBtn));

  // ---- step 3: connect each deck
  const deckRows = {};
  for (const d of CAPTURE_DECKS) {
    const dot = h('span.deck-dot', { 'aria-hidden': 'true' });
    const status = h('span.deck-status');
    const connectBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => setup.connect(d) }, L('cap.connect'));
    const focusBtn = h('button.btn-ghost.small', { type: 'button', onclick: () => setup.focusDeck(d), title: L('cap.showTabTitle', { deck: d }) }, L('cap.showTab'));
    const row = h('li.deck-row', {}, dot, h('span.deck-name', {}, L('cap.deck', { deck: d })), status, h('span.deck-actions', {}, focusBtn, connectBtn));
    deckRows[d] = { row, status, connectBtn, focusBtn };
  }
  const connectAllBtn = h('button.btn-secondary', { type: 'button', onclick: () => setup.connectAll() }, L('cap.connectDecks'));
  const connectHelp = h('p.setup-text', {},
    L('cap.connectHelp1'), h('strong', {}, '“SONARA Deck A”'),
    L('cap.connectHelp2'), h('strong', {}, L('cap.sonaraIcon')), L('cap.connectHelp3'), h('kbd', {}, 'Alt+Shift+S'),
    L('cap.connectHelp4'));
  const deckList = h('ul.deck-list', {}, ...CAPTURE_DECKS.map((d) => deckRows[d].row));
  const stepConnect = step(3, L('cap.step.connect'), connectHelp, deckList, h('div.button-row', {}, connectAllBtn));

  // ---- step 4: ready
  const readyText = h('p.setup-text');
  const stepReady = step(4, L('cap.step.ready'), readyText);

  const errorText = h('p.setup-error-text');
  const errorBox = h('div.setup-error', { role: 'alert', hidden: true }, errorText,
    h('button.btn-ghost.small', { type: 'button', onclick: () => setup.dismissError() }, L('common.dismiss')));
  const adNote = h('p.setup-ad', { role: 'status', hidden: true });

  const progress = h('span.badge.badge-accent.setup-progress');
  const el = h('section.capture-setup.card', { 'aria-labelledby': 'capture-setup-title', hidden: true },
    h('div.card-head.setup-head', {},
      h('h2#capture-setup-title.setup-title', {}, L('source.capture')),
      h('span.chip.setup-chip', {}, 'Chrome + SONARA Capture'),
      progress),
    h('p.hint.setup-lede', {}, L('cap.lede')),
    errorBox,
    h('ol.setup-steps', {}, stepExt.el, stepDecks.el, stepConnect.el, stepReady.el),
    adNote);

  const steps = { extension: stepExt, decks: stepDecks, connect: stepConnect, ready: stepReady };

  let lastState = null;
  onLanguageChange(() => { if (lastState) update(lastState); });

  function update(state) {
    lastState = state;
    const current = setupStep(state);
    const currentIdx = STEP_ORDER.indexOf(current === 'pair' ? 'decks' : current);
    STEP_ORDER.forEach((name, i) => {
      const s = steps[name];
      const mark = current === 'ready' || i < currentIdx ? 'done' : i === currentIdx ? 'current' : 'todo';
      if (s.el.dataset.state !== mark) s.el.dataset.state = mark;
      s.el.setAttribute('aria-current', mark === 'current' ? 'step' : 'false');
    });

    // extension
    const ext = state.extension;
    setText(extText, ext === 'found' ? (state.version ? t('cap.ext.foundVersion', { version: state.version }) : t('cap.ext.found'))
      : ext === 'checking' ? t('cap.ext.checking')
        : ext === 'gone' ? t('cap.ext.gone')
          : t('cap.ext.missing'));
    extHelp.hidden = ext !== 'missing';
    extRetry.hidden = ext === 'found' || ext === 'checking';

    // decks
    const open = CAPTURE_DECKS.filter((d) => state.decks[d].open).length;
    setText(decksText, state.paired === false ? t('cap.decks.notPaired')
      : open === 2 ? t('cap.decks.open') : t('cap.decks.closed'));
    openBtn.disabled = ext !== 'found' || state.opening;
    setText(openBtn, state.opening ? t('cap.opening') : open === 2 ? t('cap.reopenDecks') : t('cap.openDecks'));

    // connect
    let anyConnecting = false;
    for (const d of CAPTURE_DECKS) {
      const deck = state.decks[d];
      const st = deckStatus(deck);
      const r = deckRows[d];
      setText(r.status, st.text);
      if (r.row.dataset.tone !== st.tone) r.row.dataset.tone = st.tone;
      r.connectBtn.hidden = deck.connected;
      r.connectBtn.disabled = !deck.open || deck.connecting || ext !== 'found';
      r.focusBtn.hidden = !setup.canFocus();
      r.focusBtn.disabled = !deck.open || ext !== 'found';
      anyConnecting ||= deck.connecting;
    }
    const allConnected = CAPTURE_DECKS.every((d) => state.decks[d].connected);
    connectAllBtn.hidden = allConnected;
    connectAllBtn.disabled = open < 2 || anyConnecting || ext !== 'found';

    // ready
    setText(readyText, current === 'ready' ? t('cap.ready') : t('cap.finishSteps'));

    // errors + ads
    errorBox.hidden = !state.error;
    setText(errorText, lm(state.error?.message || ''));
    const ads = CAPTURE_DECKS.filter((d) => state.decks[d].ad);
    adNote.hidden = ads.length === 0;
    setText(adNote, ads.length
      ? t('cap.ad', { decks: ads.map((d) => t('cap.deck', { deck: d })).join(t('common.and')) })
      : '');
    setFlag(el, '.is-ready', current === 'ready');
    // Header badge: where the user is in the checklist ("Step 2 of 4"), or "Ready to mix".
    setText(progress, current === 'ready' ? t('cap.step.ready') : t('cap.progress', { n: currentIdx + 1, total: STEP_ORDER.length }));
    setFlag(progress, '.badge-success', current === 'ready');
    setFlag(progress, '.badge-accent', current !== 'ready');
  }

  return {
    el, update,
    show() { el.hidden = false; },
    hide() { el.hidden = true; },
  };
}

function step(n, title, ...body) {
  const el = h('li.setup-step', { dataset: { state: 'todo' } },
    h('span.step-mark', { 'aria-hidden': 'true' }, String(n)),
    h('div.step-body', {}, h('h3.step-title', {}, title), ...body));
  return { el };
}
