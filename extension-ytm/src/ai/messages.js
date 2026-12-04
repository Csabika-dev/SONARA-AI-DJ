// Local AI message shapes shared by the ISOLATED bridge (storage/bridge.js), the background (ai/llmService.js)
// and the MAIN-world planner (ai/planner.js). docs/FREE-AI.md section 4.
//
// MAIN world  ──window.postMessage (bridge secret)──▶ bridge ──runtime.sendMessage──▶ background ──fetch──▶ 127.0.0.1
//
// Both hops re-validate with cleanLlmRequest, so a request that reaches the background is always one of three ops
// with bounded fields. The background only ever calls the default loopback endpoints.

export const LLM_MESSAGE_TYPE = 'sonara-llm';
export const LLM_OPS = Object.freeze(['detect', 'plan', 'open-setup']);
export const LLM_BACKENDS = Object.freeze(['auto', 'ollama', 'lmstudio']);
export const MAX_LLM_TEXT = 1000;
export const MAX_LLM_MODEL = 200;
export const MAX_MOOD_ID = 40;

/** Optional host permissions the extension asks for when the user turns local AI on (manifest/base.json). */
export const LOCAL_AI_ORIGINS = Object.freeze(['http://127.0.0.1/*', 'http://localhost/*']);

/** The welcome page section that explains local AI and holds the "Allow local AI" button. */
export const LOCAL_AI_ANCHOR = 'local-ai';

const ctrl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Validates and bounds one request. → { op, ... } | null (refused).
 *   { op: 'detect', refresh?: boolean }
 *   { op: 'plan', backend, model: string|null, moodId: string, text: string }
 *   { op: 'open-setup' }
 */
export function cleanLlmRequest(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || !LLM_OPS.includes(msg.op)) return null;
  if (msg.op === 'detect') return { op: 'detect', refresh: msg.refresh === true };
  if (msg.op === 'open-setup') return { op: 'open-setup' };
  const backend = msg.backend === undefined ? 'auto' : msg.backend;
  if (!LLM_BACKENDS.includes(backend)) return null;
  let model = null;
  if (msg.model !== undefined && msg.model !== null) {
    if (typeof msg.model !== 'string') return null;
    model = msg.model.replace(ctrl, '').trim();
    if (model.length > MAX_LLM_MODEL) return null;
    if (!model) model = null;
  }
  const moodId = typeof msg.moodId === 'string' && /^[a-z0-9-]{1,40}$/.test(msg.moodId) ? msg.moodId : 'custom';
  if (msg.text !== undefined && msg.text !== null && typeof msg.text !== 'string') return null;
  const text = typeof msg.text === 'string' ? msg.text.replace(ctrl, ' ').trim().slice(0, MAX_LLM_TEXT) : '';
  return { op: 'plan', backend, model, moodId, text };
}
