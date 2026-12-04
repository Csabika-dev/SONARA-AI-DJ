// Setup panel for "YouTube Music (full mixing)": a live checklist driven by web/captureSetup.js.
//   1. SONARA Capture extension detected   2. Decks open ("Open decks")   3. Each deck connected (one click on the
//   SONARA icon per deck tab)   4. Ready. Errors (NOT_PAIRED, deck_lost, …) and ads are explained in plain words.

import { h, setText, setFlag } from './dom.js';
import { CAPTURE_DECKS, setupStep, deckStatus } from '../captureSetup.js';

const STEP_ORDER = ['extension', 'decks', 'connect', 'ready'];

/** createCaptureSetupPanel({ setup }) -> { el, update(state), show(), hide() } */
export function createCaptureSetupPanel({ setup }) {
  // ---- step 1: extension
  const extText = h('p.setup-text');
  const extRetry = h('button.btn-ghost.small', { type: 'button', onclick: () => setup.detect() }, 'Check again');
  const extHelp = h('ol.steps.setup-help', {},
    h('li', {}, 'In Chrome, open chrome://extensions and turn on Developer mode.'),
    h('li', {}, 'Click “Load unpacked” and choose the extension folder inside SONARA.'),
    h('li', {}, 'Reload this page.'));
  const stepExt = step(1, 'SONARA Capture extension', extText, extHelp, extRetry);

  // ---- step 2: decks
  const decksText = h('p.setup-text');
  const openBtn = h('button.btn-secondary', { type: 'button', onclick: () => setup.openDecks() }, 'Open decks');
  const stepDecks = step(2, 'Open the decks', decksText, h('div.button-row', {}, openBtn));

  // ---- step 3: connect each deck
  const deckRows = {};
  for (const d of CAPTURE_DECKS) {
    const dot = h('span.deck-dot', { 'aria-hidden': 'true' });
    const status = h('span.deck-status');
    const connectBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => setup.connect(d) }, 'Connect');
    const focusBtn = h('button.btn-ghost.small', { type: 'button', onclick: () => setup.focusDeck(d), title: `Bring the tab “SONARA Deck ${d}” to the front` }, 'Show tab');
    const row = h('li.deck-row', {}, dot, h('span.deck-name', {}, `Deck ${d}`), status, h('span.deck-actions', {}, focusBtn, connectBtn));
    deckRows[d] = { row, status, connectBtn, focusBtn };
  }
  const connectAllBtn = h('button.btn-secondary', { type: 'button', onclick: () => setup.connectAll() }, 'Connect decks');
  const connectHelp = h('p.setup-text', {},
    'Chrome needs one click per deck: switch to the tab ', h('strong', {}, '“SONARA Deck A”'),
    ' and click the ', h('strong', {}, 'SONARA icon'), ' in the toolbar, or press ', h('kbd', {}, 'Alt+Shift+S'),
    ' (or right-click the page → “Connect as SONARA deck”). Then do the same in “SONARA Deck B”. Connect decks brings each tab forward for you.');
  const deckList = h('ul.deck-list', {}, ...CAPTURE_DECKS.map((d) => deckRows[d].row));
  const stepConnect = step(3, 'Connect each deck', connectHelp, deckList, h('div.button-row', {}, connectAllBtn));

  // ---- step 4: ready
  const readyText = h('p.setup-text');
  const stepReady = step(4, 'Ready to mix', readyText);

  const errorText = h('p.setup-error-text');
  const errorBox = h('div.setup-error', { role: 'alert', hidden: true }, errorText,
    h('button.btn-ghost.small', { type: 'button', onclick: () => setup.dismissError() }, 'Dismiss'));
  const adNote = h('p.setup-ad', { role: 'status', hidden: true });

  const el = h('section.capture-setup.card', { 'aria-labelledby': 'capture-setup-title', hidden: true },
    h('div.card-head', {},
      h('h2#capture-setup-title.setup-title', {}, 'YouTube Music (full mixing)'),
      h('span.chip.setup-chip', {}, 'Chrome + SONARA Capture')),
    h('p.hint.setup-lede', {}, 'SONARA mixes two YouTube Music tabs live, with beatmatching, EQ and effects. Nothing is downloaded or saved. YouTube Premium recommended: ads interrupt the mix.'),
    errorBox,
    h('ol.setup-steps', {}, stepExt.el, stepDecks.el, stepConnect.el, stepReady.el),
    adNote);

  const steps = { extension: stepExt, decks: stepDecks, connect: stepConnect, ready: stepReady };

  function update(state) {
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
    setText(extText, ext === 'found' ? `Detected${state.version ? ` (version ${state.version})` : ''}.`
      : ext === 'checking' ? 'Looking for the extension…'
        : ext === 'gone' ? 'The extension was reloaded or removed. Reload this page.'
          : 'Not detected. Install SONARA Capture in Chrome (one time):');
    extHelp.hidden = ext !== 'missing';
    extRetry.hidden = ext === 'found' || ext === 'checking';

    // decks
    const open = CAPTURE_DECKS.filter((d) => state.decks[d].open).length;
    setText(decksText, state.paired === false
      ? 'Another SONARA page controls the decks. Click the SONARA icon in Chrome’s toolbar while this page is in front.'
      : open === 2 ? 'Both deck tabs are open (pinned, titled “SONARA Deck A” and “SONARA Deck B”). Sign in to YouTube Music there if it asks.'
        : 'Opens two pinned YouTube Music tabs, “SONARA Deck A” and “SONARA Deck B”. Leave them open while you mix.');
    openBtn.disabled = ext !== 'found' || state.opening;
    setText(openBtn, state.opening ? 'Opening…' : open === 2 ? 'Reopen decks' : 'Open decks');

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
    setText(readyText, current === 'ready'
      ? 'Both decks are connected. Pick a mood and press START. The deck tabs stay silent: you hear them through SONARA.'
      : 'Finish the steps above to start a set.');

    // errors + ads
    errorBox.hidden = !state.error;
    setText(errorText, state.error?.message || '');
    const ads = CAPTURE_DECKS.filter((d) => state.decks[d].ad);
    adNote.hidden = ads.length === 0;
    setText(adNote, ads.length
      ? `An ad is playing in ${ads.map((d) => `Deck ${d}`).join(' and ')}. SONARA never mixes into an ad and waits for it to end. YouTube Premium avoids ads.`
      : '');
    setFlag(el, '.is-ready', current === 'ready');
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
