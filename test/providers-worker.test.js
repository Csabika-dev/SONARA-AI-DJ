// Runs web/analysis-worker.js in Node with a fake worker global (`self`).
import test from 'node:test';
import assert from 'node:assert/strict';

const listeners = [];
const posted = [];
globalThis.self = {
  addEventListener: (type, fn) => type === 'message' && listeners.push(fn),
  postMessage: (msg) => posted.push(msg),
};
await import('../web/analysis-worker.js');

async function send(data) {
  posted.length = 0;
  await Promise.all(listeners.map((fn) => fn({ data })));
  return posted[0];
}

/** 12 s of 120 BPM kicks (decaying 60 Hz bursts) at 22.05 kHz. */
function kicks(rate = 22050, seconds = 12, bpm = 120) {
  const x = new Float32Array(rate * seconds);
  const period = Math.round((rate * 60) / bpm);
  for (let start = 0; start < x.length; start += period) {
    for (let i = 0; i < 2000 && start + i < x.length; i++) x[start + i] = Math.sin((2 * Math.PI * 60 * i) / rate) * Math.exp(-i / 400) * 0.8;
  }
  return x;
}

test('analysis worker: replies with the analysis for the job id', async () => {
  const reply = await send({ id: 7, samples: kicks(), sampleRate: 22050 });
  assert.equal(reply.id, 7);
  assert.equal(reply.ok, true, reply.error);
  assert.ok(Number.isFinite(reply.result.bpm));
  assert.ok(Math.abs(reply.result.duration - 12) < 0.01);
});

test('analysis worker: invalid input replies with an error instead of throwing', async () => {
  const reply = await send({ id: 8, samples: new Float32Array(0), sampleRate: 22050 });
  assert.deepEqual([reply.id, reply.ok], [8, false]);
  assert.match(reply.error, /no samples/);
  const bad = await send({ id: 9, samples: new Float32Array(10), sampleRate: 0 });
  assert.equal(bad.ok, false);
});
