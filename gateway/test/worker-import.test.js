// Cloudflare Workers forbids random values, timers and network calls in GLOBAL scope (at import time).
// Node allows them, so an ordinary test would not notice. This one makes them throw while the Worker loads.
import test from 'node:test';
import assert from 'node:assert/strict';

test('the Worker and everything it imports load without random, timer or network calls', async () => {
  const forbidden = (what) => () => { throw new Error(`${what} is not allowed in Workers global scope`); };
  const saved = { uuid: crypto.randomUUID, rnd: crypto.getRandomValues, timeout: globalThis.setTimeout, fetch: globalThis.fetch };
  crypto.randomUUID = forbidden('crypto.randomUUID');
  crypto.getRandomValues = forbidden('crypto.getRandomValues');
  globalThis.setTimeout = forbidden('setTimeout');
  globalThis.fetch = forbidden('fetch');
  try {
    const mod = await import('../src/worker.js');
    assert.equal(typeof mod.default.fetch, 'function');
  } finally {
    delete crypto.randomUUID;
    delete crypto.getRandomValues;
    globalThis.setTimeout = saved.timeout;
    globalThis.fetch = saved.fetch;
  }
});
