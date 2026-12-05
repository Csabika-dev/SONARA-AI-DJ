# Linking a phone with a QR code

SONARA Remote (the Android app in `mobile/`) pairs with the computer using the computer's LAN address and the
6-digit pairing code (`POST /api/pair`, see `server/auth.js`). Typing both still works. The QR code does the same
thing in one scan.

## The contract

All three parts below (the desktop QR, the `/link` page and the app's scanner and deep-link handler, see "Phone side") must agree on
these formats.

| What | Format |
| --- | --- |
| QR content | `http://<pc-lan-ip>:<port>/link#c=<6 digits>` |
| App deep link | `sonara://pair?h=<host:port>&c=<6 digits>` |
| Android intent (on the `/link` page) | `intent://pair?h=<host:port>&c=<code>#Intent;scheme=sonara;package=com.sonara.remote;S.browser_fallback_url=<encoded APK URL>;end` |
| APK fallback | `https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk` |

- The code is always exactly 6 digits (`^\d{6}$`).
- `h` is the `host:port` a phone types: an IPv4 address or a host name, with an optional port. IPv6
  addresses are not supported. SONARA writes it without percent-encoding. Parsers must still accept a percent-encoded value and decode it.
- The code travels in the URL **fragment** (`#c=`). Browsers never send the fragment to a server, so the code never
  appears in server logs, proxies or `Referer` headers.
- The in-app scanner accepts either the `http(s)://…/link#c=…` form or the `sonara://pair?…` form. For the `http`
  form, the host is the URL's `host:port` and the code is the fragment's `c`; a URL without a port means the
  scheme's default (80 for `http`, 443 for `https`), not 4870. SONARA always writes the port in the QR, and the
  `/link` page always passes it in `h`. A plain `host:port` without a code is never put in a QR.

The shared helpers are in `web/ui/pairLink.js`: `pairLinkUrl`, `parseLinkFragment`, `appDeepLink`,
`androidIntentUrl`, `APK_URL` and `isPairHost`. Use them rather than building these strings by hand.

## Desktop: the QR

- `web/ui/qr.js` is a small QR Code encoder with no dependencies. It uses byte mode and error correction level M,
  and picks the smallest of versions 1–10 that fits the data. It tries all 8 masks, keeps the one with the lowest
  standard penalty score, and writes the format and version information. `qrToSvg` draws the code with a 4-module
  quiet zone. `test/web-qr.test.js` checks it against ISO table values and the "HELLO WORLD" 1-M Reed–Solomon
  example. It also compares full matrices for every version and mask with an independent encoder (the
  `qrcode-terminal` copy that ships inside npm). That encoder is used only as a test oracle. Production code never
  imports it.
- `web/ui/pairQr.js` shows the QR in **Settings → Phone remote** and on the welcome guide's phone step. It draws dark
  modules on a white tile, because that scans most reliably. The caption reads "Scan with your phone camera or in
  SONARA Remote".
- The QR is redrawn whenever the pairing code changes. A code can change in three ways: Settings opens and reads
  `/api/host-token`, the user presses **New code**, or the server pushes a rotation over the host socket
  (`pairingCode` message).
- The QR is also redrawn when the user picks a different address. When the computer has more than one LAN address
  (the `lanUrls` of `/api/host-token`), a picker chooses which one goes in the QR. The
  default is the most likely Wi-Fi or Ethernet address: `192.168.x.x` first, then `10.x.x.x`, then
  `172.16–31.x.x`, then any other address, with link-local `169.254.x.x` last (a phone on Wi-Fi usually cannot
  reach it).
- The typed fallback (the address and the code) stays visible next to the QR.

## Server: `GET /link`

`server/static.js` (`serveLinkPage`) serves `web/link/index.html` at `/link` (and `/link/`). The page works as
follows:

- **No sign-in.** It needs no token, because the phone is not paired yet.
- **Same bytes for everyone.** The page is a static file. It never contains the pairing code or any token, and
  query strings are ignored.
- **Strict headers.** The page is served with a Content Security Policy that allows only the page's own scripts and
  styles (no inline code, no `connect-src`, no framing). Other headers set `Referrer-Policy: no-referrer`,
  `Cache-Control: no-store`, `X-Frame-Options: DENY` and `nosniff`. See `LINK_PAGE_HEADERS`.

`web/link/link.js` reads the code from `location.hash` and the address from `location.host`. It then shows:

1. A large **Open in SONARA Remote** button. On Android, it is the intent above: if SONARA Remote is not installed,
   Chrome opens the APK download instead. On Android, the page also tries this link once by itself when it loads
   (once per code per tab, tracked in `sessionStorage`). On other devices, the button is the `sonara://` link.
2. A **Get the app** link to the APK.
3. The address and the code, for typing by hand.

The page is in English or Hungarian, chosen from `navigator.language(s)`, and uses the `link.*` keys in
`web/i18n/en.js` and `hu.js`.

`test/server-link.test.js` covers these points. It starts the server on a random port with a temporary data folder,
then checks the headers, checks that the code and tokens never leak, and checks HEAD, the trailing slash and 404s.
It also tests the helpers and the page model.

## Phone side

- **Scheme.** `mobile/app.json` sets `"scheme": "sonara"`, so the Android build gets an intent filter for
  `sonara://` links. This is the link that the `/link` page opens. `mobile/test/android-build.test.js` checks that the
  scheme and package match `web/ui/pairLink.js`.
- **Parsing.** `mobile/src/pairLink.js` (`parsePairLink`) accepts only the two forms in the contract. Everything else
  returns `null`.
- **Deep links.** `mobile/src/remote.js` waits until the saved pairing has loaded. It then reads the launch URL
  (`Linking.getInitialURL()`, handled once per run; if pairing from it fails, the same URL may be tried again) and listens for `Linking` `url` events. React Native's built-in
  `Linking` is used, not `expo-linking`. A link that is not a SONARA link shows the toast "This QR code is not a
  SONARA link".
- **Decision.** `mobile/src/pairFlow.js` (`decideLinkAction`) is pure and tested in `mobile/test/pairFlow.test.js`.
  It returns one of these actions:
  - `ignore`: the phone is connected to the same computer (same `host:port`, compared case-insensitively with the
    default port 4870) with its saved token. The phone shows a short "Already paired" toast.
  - `wait`: the phone holds a token for the same computer and is still connecting or reconnecting with it. A link
    that starts the app arrives in this state, often because the token was revoked. The app keeps the link: if the
    computer then rejects the token, it pairs with the link's code; once connected, it shows "Already paired".
  - `pair`: the phone has no pairing, its token was rejected, or it is paired with another computer. The app runs
    the same `pairAndConnect(host, code)` as the typed form. On the Connect screen, the fields are filled in, the
    button shows progress and errors appear inline with the same messages. When the phone switches from another
    computer, toasts show the progress and the result. If the new pairing fails, the old pairing stays.
  - `busy`: a pairing (from a link or typed on the Connect screen) is already running. The new link is dropped.
    Only one pairing runs at a time.
- **Scanner.** The Connect screen shows a **Scan QR code** button only when the `sonara-scan` native module is in
  the build (`isAvailable()`). The scanner is the Google code scanner, so the app needs no camera permission.
  `classifyScan` handles the result: a cancelled scan does nothing, a QR that is not from SONARA shows an inline
  error, and a SONARA QR pairs. If the scanner cannot open (for example, the phone has no Google Play services), a
  note says to scan with the phone camera or to type the address and code.
- **Paste.** If a full link is pasted into the address field, the app fills in both the address and the code.
- **Manual entry.** Typing the address and code always works.

## Why not put the code in the query string?

The query string reaches the server. It would end up in access logs and proxies, and in the `Referer` header of
anything the page loads. The fragment stays in the phone's browser. The code also
rotates after too many failed attempts and whenever the user presses **New code**, so an old screenshot of the QR
stops working.
