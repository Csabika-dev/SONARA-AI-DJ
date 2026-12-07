// React glue around the pure client module: one shared client, a context and hooks.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Linking } from 'react-native';
import { createRemoteClient, isLongCommand, pair, throttle } from './client';
import { loadPairing, savePairing, forgetToken } from './storage';
import { t } from './i18n/index.js';
import { hostText } from './i18n/host.js';
import { parsePairLink } from './pairLink.js';
import { decideLinkAction, pairErrorInfo, sameHost } from './pairFlow.js';

// Exported for the "On this phone" mode (src/standalone/StandaloneProvider.js), which provides the same shape.
export const RemoteContext = createContext(null);

// The deep link that launched the app, once handled (module scope: survives a remount of the provider).
let handledInitialUrl = null;

export function RemoteProvider({ children }) {
  const clientRef = useRef(null);
  if (!clientRef.current) {
    clientRef.current = createRemoteClient({ WebSocket: globalThis.WebSocket });
  }
  const client = clientRef.current;
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);

  const [ready, setReady] = useState(false);
  const [pairing, setPairing] = useState(null); // { host, token? }
  const [toast, setToast] = useState(null); // { id, text, tone }
  const toastTimer = useRef(null);

  // Command errors in acks come from the computer in English (CommandError.message keeps that raw text, e.g. for
  // live.js isUnknownCommandError); known ones are shown in the phone's language.
  const notify = useCallback((text, tone = 'error') => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), text: hostText(text), tone });
    toastTimer.current = setTimeout(() => setToast(null), 2800);
  }, []);

  // Load saved pairing and connect.
  useEffect(() => {
    let alive = true;
    loadPairing().then((p) => {
      if (!alive) return;
      setPairing(p);
      if (p && p.host && p.token) client.connect(p.host, p.token);
      setReady(true);
    });
    return () => {
      alive = false;
    };
  }, [client]);

  // Back in the foreground: retry immediately instead of waiting for the backoff timer.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') client.retryNow();
    });
    return () => sub.remove();
  }, [client]);

  // QR / deep-link pairing (docs/QR-LINKING.md, "Phone side"). linkPair is what ConnectScreen shows while a link
  // pairs: { id, host, code, busy, error } (error: { key, vars } | { text } | null).
  const [linkPair, setLinkPair] = useState(null);

  // One pairing at a time, whether typed on ConnectScreen or from a link: two at once would mint two tokens and
  // the last one to finish would win.
  const pairInFlight = useRef(false);
  const pairAndConnect = useCallback(
    async (hostInput, code) => {
      if (pairInFlight.current) throw Object.assign(new Error('pairing in progress'), { key: 'connect.pairing' });
      pairInFlight.current = true;
      try {
        const res = await pair(hostInput, code);
        await savePairing(res);
        setPairing(res);
        client.connect(res.host, res.token);
        setLinkPair(null); // an earlier failed link must not reappear on a later ConnectScreen
        return res;
      } finally {
        pairInFlight.current = false;
      }
    },
    [client]
  );
  const pairingRef = useRef(pairing);
  pairingRef.current = pairing;
  const linkInFlight = useRef(null);
  const pendingLinkRef = useRef(null); // a 'wait' link: { host, code }

  const pairFromLink = useCallback(
    async (link) => {
      const decision = decideLinkAction({
        link,
        pairing: pairingRef.current,
        status: client.getSnapshot().status,
        inFlight: linkInFlight.current || (pairInFlight.current ? {} : null),
      });
      if (decision.action === 'invalid') {
        notify(t('link.notSonara'));
        return decision;
      }
      if (decision.action === 'busy') return decision;
      if (decision.action === 'ignore') {
        notify(t('link.alreadyPaired'), 'info');
        return decision;
      }
      if (decision.action === 'wait') {
        // Still connecting with the saved token: decide once the computer accepts or rejects it (effect below).
        pendingLinkRef.current = { host: decision.host, code: decision.code };
        return decision;
      }
      const { host, code, replacing } = decision;
      const id = Date.now();
      linkInFlight.current = { host, code };
      setLinkPair({ id, host, code, busy: true, error: null });
      if (replacing) notify(t('link.switching', { host }), 'info');
      try {
        await pairAndConnect(host, code);
        setLinkPair(null);
        if (replacing) notify(t('link.switched', { host }), 'ok');
        return { ...decision, ok: true };
      } catch (err) {
        const error = pairErrorInfo(err);
        // A launch link that failed (Wi-Fi off, computer not reachable yet) may be retried with the same URL.
        const initial = handledInitialUrl ? parsePairLink(handledInitialUrl) : null;
        if (initial && initial.host === host && initial.code === code) handledInitialUrl = null;
        if (replacing) {
          // The connected screens have no form: say it in a toast (the old pairing is kept).
          setLinkPair(null);
          notify(error.key ? t(error.key, error.vars) : error.text);
        } else {
          setLinkPair({ id, host, code, busy: false, error });
        }
        return { ...decision, ok: false, error };
      } finally {
        linkInFlight.current = null;
      }
    },
    [client, notify, pairAndConnect]
  );

  const clearLinkPair = useCallback(() => setLinkPair(null), []);

  // Deep links: the URL that opened the app, then any sonara:// link while it runs. Waits for the saved pairing
  // so "already paired with this computer" is judged correctly.
  const pairFromLinkRef = useRef(pairFromLink);
  pairFromLinkRef.current = pairFromLink;
  useEffect(() => {
    if (!ready) return undefined;
    let alive = true;
    const handle = (url) => {
      if (!alive || typeof url !== 'string' || !url) return;
      const link = parsePairLink(url);
      if (!link) {
        notify(t('link.notSonara'));
        return;
      }
      pairFromLinkRef.current(link).catch(() => {});
    };
    Linking.getInitialURL()
      .then((url) => {
        // The launch URL stays the same for the whole run (and after the activity is recreated): handle it once.
        if (url === handledInitialUrl) return;
        handledInitialUrl = url;
        handle(url);
      })
      .catch(() => {});
    const sub = Linking.addEventListener('url', (e) => handle(e && e.url));
    return () => {
      alive = false;
      sub.remove();
    };
  }, [ready, notify]);

  // A link that arrived while the saved pairing for the same computer was still connecting ('wait'): pair with it
  // if the computer rejects the saved token, drop it once connected.
  useEffect(() => {
    const link = pendingLinkRef.current;
    if (!link) return;
    const status = snapshot.status;
    if (status === 'unauthorized') {
      pendingLinkRef.current = null;
      const p = pairingRef.current;
      if (p && sameHost(p.host, link.host)) pairFromLinkRef.current(link).catch(() => {});
    } else if (status === 'connected') {
      pendingLinkRef.current = null;
      notify(t('link.alreadyPaired'), 'info');
    } else if (status === 'idle') {
      pendingLinkRef.current = null; // forgotten or disconnected meanwhile
    }
  }, [snapshot.status, notify]);

  const forget = useCallback(async () => {
    const host = pairing && pairing.host;
    pendingLinkRef.current = null;
    setLinkPair(null);
    client.disconnect({ clear: true });
    await forgetToken(host);
    setPairing(host ? { host } : null);
  }, [client, pairing]);

  const command = useCallback(
    (cmd, args) =>
      client.send(cmd, args).catch((err) => {
        // A slow start/mood change/skip is not an error: the DJ is still working and the next state shows it.
        const stillWorking = err && err.kind === 'timeout' && isLongCommand(cmd);
        notify(err && err.message ? err.message : t('common.error'), stillWorking ? 'info' : 'error');
        throw err;
      }),
    [client, notify]
  );

  const value = useMemo(
    () => ({
      client,
      snapshot,
      ready,
      pairing,
      pairAndConnect,
      pairFromLink,
      linkPair,
      clearLinkPair,
      forget,
      command,
      notify,
      toast,
    }),
    [client, snapshot, ready, pairing, pairAndConnect, pairFromLink, linkPair, clearLinkPair, forget, command, notify, toast]
  );
  return React.createElement(RemoteContext.Provider, { value }, children);
}

export function useRemote() {
  const ctx = useContext(RemoteContext);
  if (!ctx) throw new Error('useRemote must be used inside RemoteProvider');
  return ctx;
}

/** Fire-and-forget command (errors are shown as a toast by `command`). */
export function useCommand() {
  const { command } = useRemote();
  return useCallback((cmd, args) => command(cmd, args).catch(() => {}), [command]);
}

/**
 * A control bound to a value in DJState, with an optimistic local value.
 *
 * - change(v): show v immediately, send throttled (~10/s by default).
 * - commit(v): show v, send now (end of a slider drag, a toggle tap).
 * The local value is kept until a state update arrives after every send has been answered,
 * then the server's value takes over again. If a send fails, the server's value is shown.
 */
export function useControl(serverValue, send, { interval = 100 } = {}) {
  const { snapshot } = useRemote();
  const [local, setLocal] = useState(null); // { value } | null
  const sendRef = useRef(send);
  sendRef.current = send;
  const inFlight = useRef(0);
  const dragging = useRef(false);
  const failed = useRef(false);

  const throttled = useMemo(
    () =>
      throttle((v) => {
        inFlight.current += 1;
        Promise.resolve()
          .then(() => sendRef.current(v))
          .catch(() => {
            failed.current = true;
          })
          .finally(() => {
            inFlight.current -= 1;
            if (failed.current && inFlight.current === 0 && !dragging.current) {
              failed.current = false;
              setLocal(null);
            }
          });
      }, interval),
    [interval]
  );

  useEffect(() => () => throttled.cancel(), [throttled]);

  // A new state arrived: hand control back to the server once we're idle.
  useEffect(() => {
    if (local && !dragging.current && !throttled.pending() && inFlight.current === 0) setLocal(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.stateVersion]);

  const change = useCallback(
    (v) => {
      dragging.current = true;
      setLocal({ value: v });
      throttled(v);
    },
    [throttled]
  );

  const commit = useCallback(
    (v) => {
      dragging.current = false;
      setLocal({ value: v });
      throttled(v);
      throttled.flush();
    },
    [throttled]
  );

  return { value: local ? local.value : serverValue, change, commit };
}
