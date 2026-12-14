# SONARA: free AI planning (local models + Claude app via MCP)

Design document for the free AI planning feature (user-facing setup: README, "Free local AI" and "Control SONARA
from Claude"). It records the names, shapes, routes and commands the three parts share: `local` (local models in
the server and web app), `mcp` (the MCP server) and `ytm` (the YouTube Music extension). The "owner" labels below
say which part a file belongs to.

Goal: "Describe a vibe" / mood planning must not require a paid Anthropic API key.

- **(A) Local AI**: SONARA asks a model running on the user's own PC (Ollama or LM Studio). Auto-detected,
  selectable in Settings (Auto / Local AI / Claude API / Built-in). Output is validated with the same schema as the
  Claude planner; any failure falls back to the built-in parser (unchanged `parseMoodText` / `journeyFromMood`).
- **(B) Claude app control via MCP**: a stdio MCP server lets Claude Desktop / Claude Code (the user's normal
  subscription, no API key) read and drive SONARA, including handing SONARA a complete journey plan that Claude
  designed itself.

The existing Claude SDK path (`server/ai.js`, `@anthropic-ai/sdk`, `ANTHROPIC_API_KEY` / `ant auth login`) keeps
working exactly as today.

Ground rules (all builders): plain JS ES modules, `node:test`, `npm test` must stay green. The repo is public
(GPL-3.0): never write personal paths, user names, tokens or secrets into files; use placeholders such as
`C:\path\to\Sonara` and `/path/to/Sonara`. Visual identity: black + purple, no pink. Never `console.log` from code
that runs inside the MCP process (stdout is the JSON-RPC channel): log to stderr.

---

## 1. Shared module: `src/ai/` (owner: **local**; read-only for mcp and ytm)

`src/ai/` is environment-neutral: no Node built-ins, no `zod`, no `@anthropic-ai/sdk`, no DOM. It is imported by the
Node server, the browser host page (`web/controller.js` via `/src/...`), and the YouTube Music extension bundle.

Why no zod here: zod 4 contains a `new Function` probe, and `extension-ytm/build.mjs` fails any bundle that contains
dynamic code. So the zod schema stays in `server/ai.js` (Node only) and `src/ai/journeySpec.js` carries a zod-free
mirror; a test proves the two agree (section 1.3).

The **local builder creates these two files first** (before anything else) so the other builders can import them.
mcp and ytm code against the exported names below and may assume they exist.

### 1.1 `src/ai/journeySpec.js` (moved out of `server/ai.js`, behaviour unchanged)

```js
export const MAX_TEXT_LENGTH = 1000;
export const MOOD_IDS = [...];                 // same 16 ids as today (server/ai.js)
export const LIMITS = { segments: 8, genresPerSegment: 6, queries: 12, label: 80, query: 100, genre: 40,
                        bpmMin: 60, bpmMax: 200, bpmSpan: 4 };
export const SYSTEM_PROMPT = `...`;            // the exact text now in server/ai.js
export const LOCAL_SYSTEM_PROMPT = SYSTEM_PROMPT +
  '\n\nReply with one JSON object that matches the given schema. No prose, no markdown, no code fences.';
export function buildUserMessage({ moodId, text }) { ... }   // unchanged
export function normalizeSpec(raw) { ... }                   // unchanged: clean JourneySpec | null
/** Strict JSON Schema of a JourneySpec (OpenAI "strict" compatible: every object has
 *  additionalProperties:false and lists every property in `required`). Used as Ollama `format`
 *  and LM Studio `response_format.json_schema.schema`. */
export const JOURNEY_SPEC_JSON_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['label', 'segments', 'familiarity', 'searchQueries'],
  properties: {
    label: { type: 'string' },
    segments: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['share', 'genres', 'energyStart', 'energyEnd', 'bpmMin', 'bpmMax'],
      properties: {
        share: { type: 'number' }, genres: { type: 'array', items: { type: 'string' } },
        energyStart: { type: 'number' }, energyEnd: { type: 'number' },
        bpmMin: { type: 'number' }, bpmMax: { type: 'number' },
      } } },
    familiarity: { type: 'number' },
    searchQueries: { type: 'array', items: { type: 'string' } },
  },
};
/** Structural check mirroring server/ai.js JourneySpecSchema (types only, like zod's parse):
 *  true when `raw` would pass JourneySpecSchema.safeParse. Extra keys are allowed (zod strips them). */
export function matchesSpecShape(raw) { ... }
/** Parses model text into an object: trims, strips a ```json fence, takes the outermost {...}. → object | null */
export function parseJsonReply(text) { ... }
```

`server/ai.js` re-exports `MAX_TEXT_LENGTH, MOOD_IDS, SYSTEM_PROMPT, normalizeSpec, buildUserMessage` from here, so
every existing import (`server/api.js` imports `MAX_TEXT_LENGTH`) and `test/server-ai.test.js` keep working.

### 1.2 `src/ai/localLlm.js` (fetch-injected client for Ollama and LM Studio)

```js
export const BACKENDS = ['ollama', 'lmstudio'];
export const DEFAULT_ENDPOINTS = { ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234' };
export const DETECT_TIMEOUT_MS = 1500;
export const PLAN_TIMEOUT_MS = 120_000;       // first request may load the model from disk

/** http: only, host 127.0.0.1 | localhost | [::1], any port, no credentials, no path beyond '/'. */
export function isLoopbackUrl(url) → boolean

/**
 * Probes both backends in parallel; never throws. Unreachable / timeout / non-JSON / unexpected shape → running:false.
 * Ollama:   GET {ollama}/api/tags        → { models: [{ name, model, size, details: { parameter_size, family } }] }
 * LM Studio: GET {lmstudio}/v1/models    → { data: [{ id }] }   (drop ids matching /embed/i)
 */
export async function detectLocal({ fetchImpl, endpoints = DEFAULT_ENDPOINTS, timeoutMs = DETECT_TIMEOUT_MS })
  → { ollama: BackendStatus, lmstudio: BackendStatus }
// BackendStatus = { running: boolean, url: string, models: [{ id: string, label: string }], error?: string }
//   label: Ollama "qwen3:8b (8.2B)"; LM Studio the id.
//   error codes (plain text for the UI): 'not running' | 'timed out' | 'forbidden (403)' | 'unexpected reply'

/** Preferred model if listed, else a heuristic pick: skip /embed|embedding|vision-only/i, prefer names matching
 *  qwen | llama | mistral | gemma | phi | gpt-oss (in that order), else the first. → id | null */
export function chooseModel(models, preferred = null)

/** Picks the backend: `backend` if 'ollama'|'lmstudio' and running; 'auto' → ollama if running with a model,
 *  else lmstudio if running with a model. → { backend, url, model } | null */
export function pickLocal(status, { backend = 'auto', model = null } = {})

/**
 * One planning call. Never throws. Returns the parsed (NOT yet validated) object.
 * → { ok: true, raw: object, ms } | { ok: false, code, error, ms }
 *   code: 'unreachable' | 'timeout' | 'forbidden' | 'http' | 'bad-json' | 'bad-url'
 */
export async function planWithLocal({ backend, url, model, moodId, text, fetchImpl, timeoutMs = PLAN_TIMEOUT_MS, signal })
```

Requests (`stream: false`, temperature 0.4, `Content-Type: application/json`, no auth header):

- **Ollama** `POST {url}/api/chat`
  ```json
  { "model": "<id>", "stream": false, "think": false, "keep_alive": "10m",
    "format": JOURNEY_SPEC_JSON_SCHEMA,
    "options": { "temperature": 0.4, "num_ctx": 8192 },
    "messages": [ { "role": "system", "content": LOCAL_SYSTEM_PROMPT },
                  { "role": "user", "content": buildUserMessage({ moodId, text }) } ] }
  ```
  Reply text: `body.message.content`. If the reply is HTTP 400 and the error mentions `think`, retry once without
  `think`.
- **LM Studio** `POST {url}/v1/chat/completions`
  ```json
  { "model": "<id>", "stream": false, "temperature": 0.4, "max_tokens": 2000,
    "response_format": { "type": "json_schema",
      "json_schema": { "name": "journey_spec", "strict": true, "schema": JOURNEY_SPEC_JSON_SCHEMA } },
    "messages": [ ...same two messages... ] }
  ```
  Reply text: `body.choices[0].message.content`. If HTTP 400 mentions `response_format`, retry once without it.

Then `parseJsonReply(text)`; `null` → `{ ok: false, code: 'bad-json' }`. `planWithLocal` refuses any `url` for which
`isLoopbackUrl` is false (`code: 'bad-url'`), so neither the server nor the extension can be pointed elsewhere.
HTTP 403 → `code: 'forbidden'` (Ollama rejecting a browser-extension Origin; see section 5).

### 1.3 Validation rule (everyone)

A local reply is accepted only if it passes the schema **and** `normalizeSpec` returns non-null:

- Server (Node): `JourneySpecSchema.safeParse(raw)` (the zod schema in `server/ai.js`, the very one the Claude
  path uses) → `normalizeSpec(result.data)`.
- Browser / extension (no zod): `matchesSpecShape(raw)` → `normalizeSpec(raw)`.

`test/ai-journeySpec.test.js` (local) must assert `matchesSpecShape(x) === JourneySpecSchema.safeParse(x).success`
over a fixture table (valid spec, missing field, wrong types, extra keys, nested bad segment, arrays of non-strings,
null, array). Any failure anywhere → planner returns `null` → the session's built-in parser runs.

---

## 2. Local AI on the server (owner: **local**)

### 2.1 Config (`data/config.json`, key `ai`; `data/` is git-ignored)

```json
{ "ai": { "provider": "auto",
          "local": { "backend": "auto", "model": null,
                     "ollamaUrl": "http://127.0.0.1:11434", "lmstudioUrl": "http://127.0.0.1:1234" } } }
```

- `provider`: `'auto' | 'local' | 'claude' | 'builtin'` (default `'auto'`).
- `local.backend`: `'auto' | 'ollama' | 'lmstudio' | 'openvino'` (the last: section 2.8, server only); `local.model`: string ≤ 200 chars or `null` (= automatic pick).
- URLs must pass `isLoopbackUrl`; invalid values are replaced by the defaults on load and refused (400) on save.
- Env override at startup only: `SONARA_AI_PROVIDER` (same enum).
- Exported from `server/ai.js`: `DEFAULT_AI_SETTINGS`, `cleanAiSettings(raw) → AiSettings` (load: lenient, fills
  defaults), `validateAiPatch(patch) → { ok: true, value } | { ok: false, error }` (save: strict).

### 2.2 Provider routing (`server/ai.js`)

- Rename today's planner factory to `createClaudePlanner(...)` (same signature and behaviour, exported).
- `createPlanner({ client = null, log, checkCredentials, now, fetchImpl = globalThis.fetch, settings, detect })` is
  the router. `detect` defaults to `(endpoints) => detectLocal({ fetchImpl, endpoints })` and is injectable in tests.
  Returns:

```js
{
  planJourney({ moodId, text }) → Promise<JourneySpec | null>,   // never throws
  available() → Promise<boolean>,          // Claude credentials, unchanged meaning (health.claude)
  status({ refresh = false } = {}) → Promise<AiStatus>,
  getSettings() → AiSettings,
  setSettings(next: AiSettings) → AiSettings,
  get lastPlan() → LastPlan | null,
}
```

Routing for one `planJourney` call:

| provider | text given | no text (preset only) |
|---|---|---|
| `builtin` | `null` | `null` |
| `claude` | Claude | Claude |
| `local` | local | local |
| `auto` | local → Claude (if credentials) → `null` | Claude (if credentials) → `null` |

(Auto never makes a preset wait for a local model; presets keep their instant built-in shapes unless Claude is
configured, exactly like today.) "local" means: `status()` (cached 30 s) → `pickLocal(status, settings.local)` →
`planWithLocal` → schema + `normalizeSpec` (1.3). Every outcome sets `lastPlan` and logs one line (`info` on success
with backend, model and seconds; `warn` on failure with the reason, never the prompt text).

```js
AiStatus = {
  provider: 'auto'|'local'|'claude'|'builtin',          // the setting
  active: 'local'|'claude'|'builtin',                   // what a described vibe would use right now
  claude: boolean,
  local: { ollama: BackendStatus, lmstudio: BackendStatus,
           selected: { backend, model } | null },       // pickLocal result
  checkedAt: number,                                    // ms epoch of the last probe
}
LastPlan = { provider: 'local'|'claude', backend?: 'ollama'|'lmstudio', model?: string,
             ok: boolean, ms: number, at: number, error?: string }
```

`server/index.js` (local owns it) loads `config.ai` through `cleanAiSettings`, applies `SONARA_AI_PROVIDER`, and
passes `settings` and `fetchImpl` into `createPlanner`. Existing `createServer({ anthropicClient })` tests must keep
passing: when a test injects `fetchImpl` the detector uses it, and detection must treat any odd reply as
"not running".

### 2.3 HTTP routes (`server/api.js`)

| Method & path | Guard | Request | Response |
|---|---|---|---|
| `GET /api/health` | none | – | existing fields **plus** `ai: { provider, active, backend?, model? }` (from cached status; never waits more than one 1.5 s probe; `backend`/`model` only for loopback requests or a valid token) |
| `POST /api/plan` | token | unchanged | `{ spec, source }` with `source: 'local'|'claude'|null` (additive) |
| `GET /api/ai` | host (loopback + host token) | `?refresh=1` forces a re-probe | `{ settings: AiSettings, status: AiStatus, lastPlan: LastPlan|null }` |
| `POST /api/ai/settings` | host | partial `{ provider?, local?: { backend?, model?, ollamaUrl?, lmstudioUrl? } }` | `{ settings, status }`; 400 `{ error }` on invalid input; persisted with `saveConfig({ ai })` |
| `POST /api/ai/test` | host | `{ text?: string ≤ 1000 }` (default `"warm deep house building into melodic techno"`) | `{ ok, provider, backend?, model?, ms, spec: JourneySpec|null, error? }`; 409 while another test runs |

The test route bypasses the auto "preset" rule: it always plans with `text`, using the provider the settings select
(`auto` → local then Claude).

One-click Ollama routes (section 2.6; all host only):

| Method & path | Request | Response |
|---|---|---|
| `GET /api/ai/ollama` | `?refresh=1` re-probes | `{ installed, running, probeError, starting, startError, hasModel, recommended: { name, label, size, bytes }, alternatives, downloadUrl, pull: PullState }` |
| `POST /api/ai/ollama/start` | `{}` | `{ ok, already?, code?, error?, info }`; `code`: `not-installed` / `spawn` / `timeout` / `bad-url` |
| `POST /api/ai/ollama/pull` | `{ model? }` (default the recommended model; only names from the recommended list) | 202 `{ pull }`; 409 when Ollama is not running or a download runs; 400 for another model |
| `GET /api/ai/ollama/pull` | – | `{ pull }` |
| `POST /api/ai/ollama/pull/cancel` | `{}` | `{ pull }` |

`PullState = { state: 'idle'|'running'|'done'|'error'|'cancelled', model, status, completed, total, percent|null, error }`.

"Set up free AI" routes (section 2.7; all host only: loopback request + host token; a paired phone gets 401, a LAN
request 403):

| Method & path | Request | Response |
|---|---|---|
| `GET /api/ai/setup` | – | `{ setup: SetupJob }` (the page re-attaches with this after a reload) |
| `POST /api/ai/setup` | `{}` | 202 `{ setup }`; starts the job, or returns the running one unchanged (idempotent) |
| `POST /api/ai/setup/cancel` | `{}` | `{ ok, code?, setup }`; `code`: `not-running` / `not-cancellable` (while the installer or the model selection runs) |

`SetupJob = { state: 'idle'|'running'|'done'|'error'|'cancelled'|'manual', stage, plan: [stage…], percent (0-100, one
bar over the whole run), completed, total (bytes of the current download), cancellable, model, error: { code, message }|null,
manual: { reason, platform, url, command|null }|null, test: { ok, ms, model, label }|null, startedAt, finishedAt }`.
Stages: `check`, `download-ollama`, `verify`, `install`, `start`, `download-model`, `select`, `test` (then `ready`).
`GET /api/ai/ollama` also carries `setup`, `platform`, `canAutoInstall` and `manualInstall`.

### 2.4 Settings UI (`web/ui/settingsPanel.js`, `web/app.js`, `web/styles.css`)

Replace the "AI planner" block (keep the YouTube line):

- **Planner** select: `Auto (recommended)` / `Local AI (free, on this PC)` / `Claude API (paid key)` /
  `Built-in (no AI)`. Saving calls `POST /api/ai/settings` and toasts.
- **Local AI** sub-block (shown for Auto and Local): one status line per backend, e.g.
  "Ollama: running, 3 models" / "LM Studio: not running"; a **Model** select (`Automatic` + every detected model,
  value `backend|model`); buttons **Refresh** (`GET /api/ai?refresh=1`) and **Test** (`POST /api/ai/test`, shows
  "Planned "<label>" in 8.4 s with qwen3:8b" or the error). When nothing runs, a short help text: install Ollama
  (ollama.com) and run `ollama pull qwen3:8b` (any 7-14B instruct model works), or start LM Studio's local server;
  then press Refresh.
- **Claude line**: today's text when `provider` is `claude`/`auto`.
- **Use SONARA from the Claude app** (static help, all providers): "Claude Desktop or Claude Code can DJ with your
  normal Claude subscription, no API key. Run `npm run mcp` setup once: see README, 'Control SONARA from Claude'."
- New services in `web/app.js`: `aiStatus(refresh)`, `setAiSettings(patch)`, `testAi(text)` (all via the host-token
  `api` client). Purple accents only; reuse existing classes (`select-input`, `btn-secondary`, `hint`,
  `setting-value`).

### 2.5 Tests (local)

`test/ai-journeySpec.test.js`, `test/ai-localLlm.test.js` (fake fetch: tags/models parsing, timeouts, 403, bad
JSON, fences, think/response_format retries, loopback guard), `test/server-ai.test.js` (update: inject `detect` /
`settings` so no test ever probes real ports), `test/server-ai-local.test.js` (routing table above, zod rejection →
null, lastPlan), `test/server-ai-routes.test.js` (guards: host-only routes refuse LAN and missing token; 400s;
persistence to a temp `dataDir`), and `test/web-ui.test.js` updates for the panel.

### 2.6 One-click free AI (`server/ollama-setup.js`, `server/api.js`, `web/ui/settingsPanel.js`)

Settings → AI planner shows a helper box (for Auto and Local) that walks a new user to a working local model.
Every action is one explicit button click; opening Settings or pressing Refresh never starts or downloads anything.

| Ollama state | The box shows |
|---|---|
| not installed (no binary found, nothing answers) | a link to https://ollama.com/download and three steps: install, press Refresh / Start Ollama, Download recommended model |
| installed, not running | **Start Ollama**: the server spawns the installed binary as `ollama serve` (detached, no window, `OLLAMA_HOST` set to the loopback host:port of the configured Ollama URL, so it never listens on the network) and waits up to 90 s for `/api/tags` to answer (a cold first start on a laptop took over 20 s) |
| running, no usable chat model | **Download recommended model (qwen2.5:3b, 1.9 GB)**: `POST /api/pull { model, stream: true }`; the server folds the NDJSON progress lines into one percentage that the page polls (live bar, percent, MB of GB, **Cancel download**, errors). No data for 90 s → "stalled" error. Ollama keeps partial downloads, so Download again resumes |
| running with a model | hidden |
| something else answers on the port (403, wrong reply) | hidden (the backend line explains it) |

The binary is looked up on `PATH`, then at the installers' default places: Windows
`%LOCALAPPDATA%\Programs\Ollama\ollama.exe` (and `%ProgramFiles%\Ollama\ollama.exe`); macOS
`/Applications/Ollama.app/Contents/Resources/ollama`, `~/Applications/…`, `/opt/homebrew/bin`, `/usr/local/bin`;
Linux `/usr/local/bin`, `/usr/bin`, `/bin`, `~/.local/bin`. The path is never sent to the page or written to the
log (it contains the account name). A spawn failure is reported only with its error code, for example
"Could not start Ollama (EACCES)", because Node's spawn error message contains the path.

Recommended model: `qwen2.5:3b` (1.9 GB, Qwen 2.5 is strong at structured JSON output and runs on a CPU); the only
other allowed name is `llama3.2:3b` (2.0 GB). Bigger models (`qwen3:8b`, …) stay a manual `ollama pull`. When a
download finishes, the server selects the model (`local: { backend: 'ollama', model }`, saved with `saveConfig`;
the provider is unchanged), and the page runs the normal **Test** if the download was started from that page.
While the model is selected the pull stays `running` with `status: 'selecting model'` (percent 100, nothing left
to cancel); `done` is reported only after the selection is saved and the AI status is refreshed, so the page never
sees `done` next to a stale "no chat model" status.

Tests: `test/server-ollama-setup.test.js` (candidate paths per OS, fake spawn: arguments, detached, loopback
`OLLAMA_HOST`, double click spawns once, not installed / spawn error without the binary path / timeout; a fake Ollama HTTP server streaming
`/api/pull`: progress, success → model selected before `done`, error line, HTTP 500, early end, cancel, stall; route guards) and
`test/web-ollama-setup.test.js` (view states, progress sentences, host-token client).

### 2.7 Set up free AI: one button (`server/ollama-setup.js`, `server/api.js`, `server/index.js`, `web/ui/settingsPanel.js`, `web/ui/onboarding.js`)

Settings → AI planner (and the welcome guide's AI step) shows one **Set up free AI** button (HU "Ingyenes AI
beállítása"). It shows one progress bar, one plain-language line per stage and **Cancel**. The controls from
section 2.6 and the model list are kept under a collapsed **Advanced** disclosure. Nothing runs until the button is
pressed. The server owns the job, which runs these steps:

1. **check**: probe Ollama (`/api/tags`). If something else answers on its address (403 or a wrong reply), the job
   ends with the error `port-busy`. On Windows, `persistUserOrigins()` then adds `chrome-extension://*,moz-extension://*`
   to the user's own `OLLAMA_ORIGINS` (HKCU\Environment, merged with what is there, through PowerShell
   `[Environment]::SetEnvironmentVariable(..., 'User')`; the origins go in through an environment variable, never the
   command text). The Ollama app that starts at every login then lets the extension in too. Repeating it changes
   nothing.
2. If Ollama is not running and no binary is found:
   - **Windows**:
     - **download-ollama**: download `https://ollama.com/download/OllamaSetup.exe` over HTTPS into
       `%TEMP%\sonara-ollama-setup\` with byte progress. A `.part` file left by a cancel or failure is resumed with
       `Range` plus `If-Range` (the ETag, or Last-Modified, of the response it came from, kept in `.part.meta`).
       When Ollama published a new release in between, the server sends the whole new file (200) instead of the
       rest of another one. A partial file without a validator is not resumed. A redirect away from HTTPS is
       refused. No data for 90 s means the download stalled.
     - **verify**: PowerShell `Get-AuthenticodeSignature`, with the path passed in through an environment variable,
       never in the command text. `Status` must be `Valid`, and the signer's CN or O must start with "Ollama".
       Otherwise SONARA deletes the file. If that file was resumed or left from an earlier try, it downloads the
       installer once more from the start and checks again; a second failure (or a failure on a fresh download) ends
       the job as `manual` (reason `signature`).
     - **install** (cannot be cancelled): run the installer with `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-`.
       Ollama's installer (`app/ollama.iss` in the Ollama repository) is Inno Setup with
       `PrivilegesRequired=lowest` and installs to `{localappdata}\Programs\Ollama`, so it needs no UAC. A non-zero
       exit code (Inno Setup's 1-8), a spawn error or a 10-minute timeout ends the job as `manual` (reason `install`,
       or `admin` for EACCES/EPERM), with the official download page. On success the installer file is deleted and the
       binary is looked up again.
   - **macOS / Linux**: the job ends as `manual` (reason `not-installed`) with the official instructions: the
     ollama.com/download page on macOS, `curl -fsSL https://ollama.com/install.sh | sh` on Linux. SONARA never runs
     that command.
3. **start**: the existing `start()` (detached `ollama serve` with `OLLAMA_HOST` set to loopback). It also sets
   `OLLAMA_ORIGINS` to the user's existing value plus `chrome-extension://*,moz-extension://*`. Ollama appends its own
   defaults (localhost, 127.0.0.1, 0.0.0.0, app://, file://, tauri://, vscode-webview://) to the variable, so nothing
   is removed (`envconfig.AllowedOrigins`). The installer gets the same two variables, so the Ollama app it launches
   at the end inherits them.
3b. **restart** (only when needed, cannot be cancelled): the job asks the running Ollama `/api/tags` with
   `Origin: chrome-extension://sonara-check`. A 403 means it was started without the extension origins (its tray app
   from before the setting existed, a terminal). On Windows the job quits `ollama app.exe` and `ollama.exe`
   (`taskkill /F /IM`, no shell), waits until the port is free and runs **start** again. If Ollama does not stop, the
   job ends with the error `restart`. It never restarts while a model download runs. On macOS / Linux it does not
   restart anything. The job's `extension` field ends as `ok` / `blocked` / `unknown`, and `GET /api/ai/ollama`
   reports `extensionAccess` the same way. While it is `blocked`, the box keeps the **Set up free AI** button even
   when the AI is ready (the extension's 403 hint sends people to it), with the words to fix it by hand on macOS /
   Linux.
4. **download-model**: the recommended model is used if Ollama lists it. Otherwise any local chat model that
   `chooseModel` would pick is used, so 1.9 GB is not downloaded twice. Otherwise the existing pull runs, and the job
   follows a pull that the Advanced buttons already started.
5. **select**: `provider: 'local'`, `local: { backend: 'ollama', model }`, saved with `saveConfig`.
6. **test**: the existing `planner.test()`. Success ends the job as `done` ("Free AI is ready ✓" plus the test
   result). A failed test ends it as `error` (code `test`).

Pressing the button again continues the job: every finished step is skipped and partial downloads resume. A POST
while the job runs returns the same job. A cancelled job ends at once, aborts the download or the Ollama pull, and
can be continued later. Errors and logs never contain the binary or temp path. The page polls `GET /api/ai/setup`
every 0.7 s while a job runs, and after a reload `refreshAi()` / the guide's AI step re-attach with a GET. A GET
never starts a job.

**Autostart on boot** (`server/index.js`): `npm start` calls `createServer({ aiAutostart: true })`, which calls
`handleApi.autostartAi()` in the background. It starts Ollama only when the saved setting has provider `auto` or
`local` with `local.backend: 'ollama'`, an Ollama binary is installed and Ollama is not running. It uses the same
loopback `start()` and never downloads or installs anything. `createServer()` without the flag (tests, embedding)
never starts anything. The result is `app.aiAutostarted`.

Tests: `test/server-ai-setup.test.js` (fake installer CDN with Range, fake signature check, fake installer, fake
spawn and fake Ollama: the full Windows run, signature failure, installer failure and admin, already ready, another
model, start-only, idempotent POST, cancel and resume of the installer download, cancel of the model download,
non-cancellable install, macOS/Linux manual, the extension-origin repair (restart, cannot quit, not during a pull,
macOS / Linux report only), a new release between cancel and retry (If-Range), a resumed installer failing the
signature check, port busy, failed test then retry, start timeout, no paths in output,
`downloadFile` (If-Range, a changed ETag) / `persistUserOrigins` / `stopWindowsOllama` / `verifyAuthenticode` / `runWindowsInstaller` / `signatureOk` / `serveOrigins` units, route guards and
re-attach, autostart on boot and when it is skipped) and `test/web-free-ai-setup.test.js` (view states in English and
Hungarian, the box following a job, re-attach and cancel, the welcome guide, the client routes).

### 2.8 Free AI on the laptop's own graphics / NPU (`server/openvino-llm.js`, `server/remix/llm_worker.py`, `web/ui/openvinoAiSetup.js`)

A third local backend, `openvino`, for laptops whose NVIDIA card is missing or switched off: a small instruct model
(Qwen2.5 1.5B Instruct, INT4 OpenVINO IR by the OpenVINO organisation, Apache-2.0, 0.92 GB) that OpenVINO GenAI runs
on the integrated Intel graphics (`igpu`, Arc / Iris) or the NPU (`npu`, Intel AI Boost), so planning leaves the
processor to the decks. It runs in the remix engine's Python (`llm_worker.py`, the same JSON-lines protocol as
`worker.py`, below-normal priority, stopped after 10 idle minutes).

- **Device order** (the same as the remix engine's, docs/REMIX.md): Auto prefers Ollama while an NVIDIA card works
  (`preferred: false`; the remix engine's measured device decides, before its setup the hardware profile), else this
  backend, else Ollama on the processor. Within the backend, the setup's `measure` stage loads the model on each
  device present and times a short answer to the real planner prompt (first token and tokens/s, a plan estimated at
  400 tokens). The integrated graphics win whenever they work (graphics first, the same rule as the remix engine);
  the NPU is only chosen without working graphics and when it is faster than the processor (measured only then). The result is stored next to the model (`sonara-device.json`); every plan uses
  exactly that device and fails with a clear error (`no-device`) when it is gone, never moving to another one.
  Measured on a Core Ultra 9 285H with the planner prompt (1052 tokens): Arc 140T 52.5 tokens/s, NPU 5.3 tokens/s
  (driver 32.0.100.3159), processor 40.9 tokens/s: the Arc graphics are chosen.
- **Download**: the pinned Hugging Face revision only, over HTTPS to `huggingface.co` and its `*.hf.co` CDN hosts
  (every redirect is followed by hand and checked against the allowlist), resumable, every file checked against the
  published size and SHA-256 / git blob hash; kept in `%LOCALAPPDATA%\Sonara\models` on Windows, `data/models`
  elsewhere. OpenVINO GenAI is installed into the remix engine's venv when missing (`packages`).
- **Setup job** (host only): `GET /api/ai/openvino` (devices, NPU driver hint, model, stored device and
  measurements, no paths), `GET`/`POST /api/ai/openvino/setup`, `POST /api/ai/openvino/setup/cancel`. Stages:
  `check`, `packages`, `download`, `verify`, `measure`, `test`, `select` (saves provider `local`, backend
  `openvino`). Without the remix engine the box offers its setup first and continues by itself.
- **NPU driver**: `server/hardware.js` reads the NPU driver version (Windows); below Intel's recommended
  32.0.100.4841 the Settings box and the Performance note suggest updating it from Intel's website. SONARA never
  installs drivers. `npuUsable` in the hardware profile is the remix engine's measurement, never a guess. Only Intel
  NPUs (by PCI ID vendor `8086`, the name only when no PCI ID is known) are offered; AMD and Qualcomm NPUs get the
  `vendor` reason.
- **Telemetry**: every Python SONARA starts for OpenVINO gets `OPENVINO_TELEMETRY_OPTOUT=1` and
  `HF_HUB_DISABLE_TELEMETRY=1` (`HF_HUB_OFFLINE=1` for the planner worker), and the workers set them again themselves.
- **Benchmark**: `npm run benchmark:ai -- --only llm` times the model on the graphics, the NPU and the processor, and
  Ollama when it runs (docs/REMIX.md, `scripts/benchmark-ai.js`). Run it yourself; SONARA never does.

Tests: `test/openvino-llm.test.js` (device support and the Auto preference, the device choice, the allowlist and
manifest checks, the worker protocol, the setup job with measuring, no fallback when the device is gone, routes) and
`test/web-openvino-ai-setup.test.js` (view states in English and Hungarian, the driver hint, the box following a job).

---

## 3. MCP server: Claude app drives SONARA (owner: **mcp**)

### 3.1 Topology

```
Claude Desktop / Claude Code ──stdio JSON-RPC──▶ node server/mcp.js
        │  GET  http://127.0.0.1:4870/api/host-token          (loopback-only, existing)
        │  WS   ws://127.0.0.1:4870/ws?role=agent&token=<host token>
        │  GET  /api/library, /api/yt/search                   (Bearer host token, existing)
        ▼
SONARA server (npm start) ──hub──▶ host page in the browser (web/controller.js dispatch) ──▶ DJSession
```

- The MCP process does **not** start SONARA. The user runs `npm start` and keeps the SONARA page open (the DJ runs in
  that page). Tool errors say so in plain language:
  - server down: "SONARA isn't running. Start it with `npm start` (in the Sonara folder) and open http://localhost:4870."
  - host page not connected (`hostStatus.connected === false`): "Open http://localhost:4870 in your browser; the DJ runs in that page."
- `SONARA_URL` env (default `http://127.0.0.1:4870`) must be loopback (`isLoopbackUrl` from `src/ai/localLlm.js`),
  otherwise the process exits with a stderr message. The host token is fetched on (re)connect and never logged,
  never returned by a tool.
- Node 22+ global `WebSocket` and `fetch`; no new transport deps beyond the MCP SDK.
- Uses the official `@modelcontextprotocol/sdk` (1.32.x accepts `zod ^4`): `McpServer` + `StdioServerTransport`,
  `registerTool(name, { title, description, inputSchema: zodShape }, handler)`. Tool results:
  `{ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result }`; failures:
  `{ isError: true, content: [{ type: 'text', text: '<plain sentence>' }] }`.
- Lazy connect on the first tool call; reconnect on the next call after a drop; command ack timeout 10 s
  (`start`/`setMood`/`setJourney` are acked within ~2.5 s by the controller and keep running).

### 3.2 Hub: new `agent` role (`server/hub.js` owned by mcp; `server/index.js` upgrade branch written by local)

- `server/index.js` (local adds exactly this, mcp relies on it): `role` may be `'host' | 'remote' | 'agent'`. For
  `agent`: `!isLocalRequest(req)` → `rejectUpgrade(socket, 403, 'Agents must run on this computer')`;
  `!auth.isHostToken(token)` → `rejectUpgrade(socket, 401, 'Host token required')`; else
  `hub.attach(conn, 'agent')`. (Before the hub change lands, `attach(conn, 'agent')` falls into the remote branch,
  which already works.)
- `hub.attach(conn, 'agent')` (mcp): kept in a separate `agents` set, `MAX_AGENTS = 4` (over → close 1013).
  Receives `{ type: 'hello', role: 'agent' }`, `hostStatus`, cached `state`, and every `state` broadcast. Its
  `command` messages are handled exactly like a remote's (same validation, same pending/ack routing). Not closed by
  `disconnectRemotes()` ("Forget paired phones"); closed by `closeAll()`. Host receives
  `{ type: 'agentStatus', count: n }` whenever the count changes (hosts ignore unknown types). Getter
  `hub.agentCount`.
- Ack passthrough (additive): the host may add `result` (a plain object, JSON ≤ 4 KB, else dropped) to an ack; the hub
  forwards it: `{ type: 'ack', id, ok, error?, result? }`. Phones ignore it.

### 3.3 New host commands (`web/controller.js`, mcp)

Add to `COMMANDS`. `dispatch` may now resolve `{ ok: true, result }` when a handler returns a plain object;
`handleMessage` copies `result` into the ack.

**`setJourney`** — Claude supplies the whole plan; SONARA executes it.

```json
{ "type": "command", "id": "…", "cmd": "setJourney",
  "args": { "spec": { "label": "Sunset to midnight",
                      "segments": [ { "share": 0.4, "genres": ["deep house"], "energyStart": 0.35, "energyEnd": 0.55, "bpmMin": 118, "bpmMax": 123 },
                                    { "share": 0.6, "genres": ["melodic techno"], "energyStart": 0.55, "energyEnd": 0.85, "bpmMin": 122, "bpmMax": 126 } ],
                      "familiarity": 0.5,
                      "searchQueries": ["Bicep Glue", "afro house vocal"] },
            "text": "optional description, ≤ 500 chars" } }
```

- Validation: `matchesSpecShape(spec)` then `normalizeSpec(spec)` (from `src/ai/journeySpec.js`); null →
  `CommandError('That journey plan has no usable segment (each needs genres and a BPM range)')`.
- Effect: prefs become `{ moodId: 'custom', text: text || spec.label }`. Running → `session.setMood({ moodId:
  'custom', text, spec })` via `acceptWithin`. Stopped → same path as `start` (startGuard applies) with
  `session.start({ moodId: 'custom', text, intensity, spec })`. No planner call happens.
- `result`: `{ label, segments: <normalized count>, started: boolean }`.

**`queueTracks`** — play specific tracks next (after the current one), in order.

```json
{ "cmd": "queueTracks", "args": { "tracks": [ { "id": "<library id or YouTube video id>", "title": "…", "artist": "…" } ], "replace": false } }
```

- 1..20 entries; `id` string ≤ 128 chars; `title`/`artist` optional strings ≤ 200 (needed for YouTube ids, ignored
  for library ids). `replace: true` clears the queue first; `tracks: []` with `replace: true` clears it.
- Needs a running session; resolves via `session.enqueue(refs, { replace })`.
- `result`: `{ queued: number, skipped: [{ id, reason }], queueLength: number }`.

**DJState additions** (additive, phones ignore):

```js
journey: { label, durationMin, elapsedMin, targetEnergy,
           segments: [{ from, to, genres, energy: [start, end], bpm: [lo, hi] }] } | null,
queue: [{ title, artist }]          // tracks waiting from queueTracks, in play order
```

### 3.4 Engine and providers (mcp; additive and browser-safe, the extension imports `src/engine` too)

- `DJSession.start({ ..., spec })` and `setMood({ moodId, text, spec })`: when `spec` is given, `#planJourney`
  uses `journeyFromSpec(spec, opts)` without calling the planner, and `start` ignores a restored saved journey.
- `DJSession.enqueue(refs, { replace = false })` → `Promise<{ queued, skipped }>`: resolves refs with the optional
  catalog method `catalog.lookup(refs) → Promise<Track[]>` (missing → `Error('Queueing specific tracks isn't
  supported with this music source')`). Queue max 50, de-duplicated by id. `#planNext` takes the queue head first
  (prepare failure → skip to the next queued, then the pool); adding to the queue invalidates a prepared next track
  unless a transition is running. `stop()` clears the queue; mood/journey changes keep it. `getState().queue` and
  `getState().journey` as in 3.3.
- `lookup` in `src/providers/localCatalog.js` (ids from the cached `/api/library` list),
  `src/providers/youtubeCatalog.js` and `src/providers/captureCatalog.js` (build a Track from `{ id: videoId, title,
  artist }` with the same estimates `discover` uses).

### 3.5 MCP tools (`server/mcp-tools.js`, names are final)

All inputs are zod shapes; numbers are validated by the controller too.

| Tool | Input | Does | Output (`structuredContent`) |
|---|---|---|---|
| `get_status` | `{}` | cached state (waits ≤ 3 s for the first `state`) | `Status` below |
| `list_moods` | `{}` | from `src/engine/moods.js` | `{ moods: [{ id, label }] }` |
| `search_library` | `{ query?: string ≤ 200, bpmMin?, bpmMax?, limit?: 1..50 = 20 }` | `GET /api/library`, case-insensitive match on title/artist/album/genres | `{ tracks: [{ id, title, artist, album, genres, bpm, duration }], total }` |
| `search_youtube` | `{ query: string 1..200, limit?: 1..25 = 10 }` | `GET /api/yt/search` | `{ tracks: [{ id, title, artist, duration }] }` |
| `start_set` | `{ mood?: MoodId, text?: string ≤ 500 }` | `start` | `{ ok: true }` |
| `stop_set` / `pause` / `resume` / `skip_track` | `{}` | `stop` / `pause` / `resume` / `skip` | `{ ok: true }` |
| `set_vibe` | `{ mood?: MoodId, text?: string ≤ 500 }` (one required) | `setMood` (SONARA's own planner, which may be local AI) | `{ ok: true }` |
| `plan_journey` | `{ spec: JourneySpecSchema, text?: string ≤ 500 }` | `setJourney`; starts the set if stopped | ack `result` |
| `queue_tracks` | `{ tracks: [{ id, title?, artist? }] 1..20, replace?: boolean }` | `queueTracks` | ack `result` |
| `set_intensity` | `{ value: 0..1 }` | `setIntensity` | `{ ok: true }` |
| `set_style` | `{ style: 'techno' \| 'normal' }` | `setStyle` | `{ style: 'techno' \| null }` |
| `set_volume` | `{ value: 0..1 }` | `setVolume` | `{ ok: true }` |
| `set_sound` | `{ profile?: string, eq?: { bass?, mid?, treble? } (−12..12 dB), bassBoost?: { enabled?, amount? }, fx?: [{ name: FxName, enabled?, amount? }] }` | `setProfile` then `setEq` / `setBassBoost` / `setFx` in that order; stops at the first failure | `{ applied: string[] }` |
| `set_auto_remix` | `{ level: 'off' \| 'suggest' \| 'auto' }` | `remix.setAuto` | `{ auto }` |
| `play_remix` | `{ id: string }` (a ready remix asset, `rx-…`) | `remix.enqueue` | `{ queued, skipped }` |
| `start_radio` | `{ id?: video id, title?, artist?, query?: string }` (id or query; a query uses the first YouTube Music song) | `radio.start` | `{ ok, radio, started }` |
| `stop_radio` | `{}` | `radio.stop` | `{ ok, stopped }` |

```js
Status = { connected: { server: boolean, host: boolean },
           running, paused, provider, mood: { id, label, text? }, intensity, energy, status,
           track: { title, artist, bpm, key, energy, position, duration } | null,
           upcoming: [{ title, artist, bpm, key }], queue: [{ title, artist }],
           transition: { inSeconds, style, label } | null,
           journey: <DJState.journey>,
           sound: { volume, profile, eq, bassBoost, fx }, profiles: [{ id, name }] }   // no artwork URLs, no tokens
```

Descriptions matter (Claude reads them). `plan_journey`'s description must summarise the planning rules from
`SYSTEM_PROMPT` (segments 2-6, shares sum to 1, realistic narrow BPM windows with the genre tempo table, energy arc,
neighbouring segments connect, 6-12 search queries for individual songs) and say "SONARA picks, beat-matches and mixes
the tracks; you design the arc". `set_sound` on the YouTube (non-capture) source returns the controller's
"Sound shaping needs Your music" error as-is. Optionally also register an MCP prompt `dj_set` that asks Claude to
call `get_status`, then `plan_journey`.

### 3.6 Files, script, docs (mcp)

- `server/mcp.js` (entry; `#!/usr/bin/env node` not required), `server/mcp-link.js` (connection: token fetch, WS,
  `command(cmd, args) → { ok, error?, result? }`, state cache, `get(path)`; all I/O injectable for tests),
  `server/mcp-tools.js` (pure tool table + handlers taking a `link`).
- `package.json`: dependency `@modelcontextprotocol/sdk` (`^1.32.0`), script `"mcp": "node server/mcp.js"`; run
  `npm install` so `package-lock.json` updates.
- Setup snippets (README section written by local from this text; site docs and `docs/` by mcp):

  Claude Desktop, `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\claude_desktop_config.json`, macOS:
  `~/Library/Application Support/Claude/claude_desktop_config.json`), then fully quit and reopen Claude Desktop:

  ```json
  {
    "mcpServers": {
      "sonara": {
        "command": "node",
        "args": ["C:\\path\\to\\Sonara\\server\\mcp.js"],
        "env": { "SONARA_URL": "http://127.0.0.1:4870" }
      }
    }
  }
  ```

  Claude Code:

  ```
  claude mcp add sonara --scope user -e SONARA_URL=http://127.0.0.1:4870 -- node /path/to/Sonara/server/mcp.js
  ```

  Then: `npm start`, open http://localhost:4870, and ask Claude e.g. "Plan a 60-minute sunset set that starts with
  deep house and peaks with melodic techno, then start it." Uses the Claude subscription's normal limits; no API key.
  Test without Claude: `npx @modelcontextprotocol/inspector node server/mcp.js`.

### 3.7 Tests (mcp)

`test/mcp-tools.test.js` (fake link: every tool's validation, mapping to commands, error texts),
`test/mcp-link.test.js` (fake fetch + fake WebSocket: token fetch, reconnect, ack timeout, non-loopback
`SONARA_URL` refused), `test/server-hub-agent.test.js` (agent role: hello, state, commands/acks, `result`
passthrough, survives `disconnectRemotes`, cap), `test/web-controller.test.js` (setJourney, queueTracks, result in
ack, DJState journey/queue), `test/engine-session.test.js` (spec override, enqueue/planNext order, stop clears),
provider tests for `lookup`, and one stdio smoke test that spawns `node server/mcp.js`, sends `initialize` +
`tools/list`, and checks the 15 tool names (no SONARA server needed).

---

## 4. YouTube Music extension (owner: **ytm**)

The extension has no server and today uses `planner: null`. It gains local AI only (no Claude API key path in the
extension; MCP is server-only).

- **Why the background**: the planner runs in the MAIN world of music.youtube.com, which cannot fetch
  `http://127.0.0.1` (CORS / private-network rules). Requests go MAIN world → ISOLATED bridge (`window.postMessage`,
  existing secret handshake) → `runtime.sendMessage` → background, which calls `src/ai/localLlm.js` with its own
  `fetch` and host permission.
- **Permissions**: `manifest/base.json` adds
  `"optional_host_permissions": ["http://127.0.0.1/*", "http://localhost/*"]`. They are requested only when the user
  turns local AI on, from an extension page (the welcome page gets a "Local AI" section with an **Allow local AI**
  button calling `permissions.request`). `hasHostPermissions` keeps checking only the required YouTube origins.
- **Runtime message** (bridge → background): `{ type: 'sonara-llm', op: 'detect' }` →
  `{ ok: true, status: { ollama, lmstudio } }`; `{ type: 'sonara-llm', op: 'plan', backend: 'auto'|'ollama'|'lmstudio',
  model: string|null, moodId, text }` → `{ ok: true, raw, backend, model, ms }` | `{ ok: false, code, error }`
  (`code: 'no-permission'` when the optional origins are not granted). Background accepts it only when
  `sender.id === runtime.id` and the sender tab URL is music.youtube.com, and only ever calls the default loopback
  endpoints.
- **Planner** (`extension-ytm/src/ai/planner.js`, MAIN world): `createLocalPlanner({ request, getSettings, log })` →
  `{ planJourney({ moodId, text }) }`; accepts the reply only if `matchesSpecShape(raw)` and `normalizeSpec(raw)` are
  non-null, else `null` (built-in parser runs). Routing: `builtin` → `null`; `local` → always; `auto` → only when
  `text` is non-empty (presets stay instant).
- **Settings** (`src/app/settings.js`): `ai: { provider: 'auto'|'local'|'builtin' = 'auto', backend: 'auto'|'ollama'|'lmstudio' = 'auto', model: string|null = null }`,
  clamped like the rest; `SETTINGS_VERSION` stays 1.
- **UI**: an "AI planner" row (mix tab or a small settings area of the panel): provider select, detected status
  ("Ollama: running, qwen3:8b"), model select, "Allow local AI" button (opens the welcome page section) when
  permission is missing, and a hint when Ollama answers 403: "Ollama blocked the extension. Set the environment
  variable `OLLAMA_ORIGINS` to `chrome-extension://*,moz-extension://*` and restart Ollama." Black + purple.
- **Docs**: `extension-ytm/README.md` "Free local AI" section and a DESIGN.md section for this flow.
- **Tests**: `test/ytm-ai-planner.test.js`, `test/ytm-ai-background.test.js` (sender checks, no-permission,
  loopback only), and updates to `test/ytm-settings.test.js`, `test/ytm-manifest.test.js`,
  `test/ytm-background.test.js`, `test/ytm-build.test.js` (the bundle including `src/ai/*` must pass the dynamic-code
  scan: no zod).

---

## 5. Notes for user-facing text (all builders)

- Ollama: install from ollama.com, `ollama pull qwen3:8b` (or any 7-14B instruct model), it serves on port 11434
  automatically. LM Studio: download a model, then Developer → Start server (port 1234). JIT model loading means a
  listed model may take 10-60 s on its first request.
- Local AI is free and private (nothing leaves the PC); quality depends on the model; failures silently fall back to
  the built-in parser, and the Settings "Test" button shows why.
- MCP: free in the sense of "no API key"; it uses the user's Claude plan. SONARA must be running and its page open.
- Never print or document a real path, user name or token; use `C:\path\to\Sonara` and `/path/to/Sonara`.

---

## 6. File ownership (no overlaps)

| Builder | Owns (create or edit) |
|---|---|
| **local** | `src/ai/journeySpec.js`, `src/ai/localLlm.js` (new; create first), `server/ai.js`, `server/api.js`, `server/index.js` (planner wiring **and** the `agent` upgrade branch from 3.2), `web/app.js`, `web/ui/settingsPanel.js`, `web/styles.css`, `README.md` (Local AI section + "Control SONARA from Claude" section using the snippets in 3.6), `test/ai-journeySpec.test.js`, `test/ai-localLlm.test.js`, `test/server-ai.test.js`, `test/server-ai-local.test.js`, `test/server-ai-routes.test.js`, `test/web-ui.test.js` |
| **mcp** | `server/mcp.js`, `server/mcp-link.js`, `server/mcp-tools.js` (new), `server/hub.js`, `web/controller.js`, `src/engine/session.js` (and other `src/engine/*` only if needed), `src/providers/localCatalog.js`, `src/providers/youtubeCatalog.js`, `src/providers/captureCatalog.js`, `package.json`, `package-lock.json`, `docs/CONTRACTS.md` and `docs/ARCHITECTURE.md` (protocol, DJState, REST rows from 2.3, agent role), `site/` (docs page: Local AI + Claude app sections), `test/mcp-*.test.js`, `test/server-hub-agent.test.js`, `test/server-ws.test.js`, `test/web-controller.test.js`, `test/engine-*.test.js`, `test/providers-*.test.js`, `test/site-links.test.js` |
| **ytm** | everything under `extension-ytm/` (src incl. new `src/ai/`, `manifest/`, `build.mjs`, `scripts/`, README, DESIGN), `test/ytm-*.test.js` |
| nobody | `server/auth.js`, `server/http-util.js`, `server/ws.js`, `mobile/`, `docs/FREE-AI.md` (this file) |

Cross-dependencies: mcp and ytm import `src/ai/journeySpec.js` / `src/ai/localLlm.js` (local creates them first,
exports exactly as in section 1); mcp relies on local's `agent` upgrade branch (3.2) and on `JourneySpecSchema`
staying exported from `server/ai.js`. If a builder needs something outside its files, it reports the request instead
of editing.
