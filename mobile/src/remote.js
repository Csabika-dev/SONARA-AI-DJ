// React glue around the pure client module: one shared client, a context and hooks.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { createRemoteClient, isLongCommand, pair, throttle } from './client';
import { loadPairing, savePairing, forgetToken } from './storage';
import { t } from './i18n/index.js';
import { hostText } from './i18n/host.js';

const RemoteContext = createContext(null);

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

  const pairAndConnect = useCallback(
    async (hostInput, code) => {
      const res = await pair(hostInput, code);
      await savePairing(res);
      setPairing(res);
      client.connect(res.host, res.token);
      return res;
    },
    [client]
  );

  const forget = useCallback(async () => {
    const host = pairing && pairing.host;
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
    () => ({ client, snapshot, ready, pairing, pairAndConnect, forget, command, notify, toast }),
    [client, snapshot, ready, pairing, pairAndConnect, forget, command, notify, toast]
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
