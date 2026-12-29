// Runs the end-to-end script (scripts/e2e-live.mjs) against the real Worker code over real HTTP, with an in-memory
// database and a fake Workers AI binding. If the API changes and the script is not updated, this fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handle, createStore } from '../src/handler.js';
import { createD1 } from './d1shim.js';
import { ENC_KEY, sseRes } from './helpers.js';
import { runE2E, register } from '../scripts/e2e-live.mjs';

// Behaves like the live Workers AI API, including its rejection of "content": null (error 5006).
const fakeAi = {
  async run(model, input) {
    if (input.messages.some((m) => m.content === null || m.content === undefined)) throw new Error("5006: AiError: Bad input: Type mismatch of '/messages/1/content', 'string' not in 'null'");
    if (input.stream) { // the REAL stream shape, captured from the live API: OpenAI chunks + extras, zero-usage chunk, trailing totals
      const base = { id: 'chatcmpl-up', object: 'chat.completion.chunk', created: 1, model: '@cf/meta/llama-3.3-70b-instruct-sd', response: '', tool_calls: [], p: 'x' };
      const u = (pt, ct) => ({ prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct, neurons: 1 });
      return sseRes([
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], usage: u(6, 0) },
        { ...base, choices: [{ index: 0, delta: { content: 'po' }, finish_reason: null }], usage: u(0, 1) },
        { ...base, choices: [{ index: 0, delta: { content: 'ng' }, finish_reason: 'stop' }], usage: u(0, 1) },
        { ...base, choices: [], usage: u(0, 0) },
        { response: '', tool_calls: [], usage: u(6, 2) },
        'data: [DONE]\n\n',
      ]).body;
    }
    const last = input.messages.at(-1);
    if (input.tools && last.role !== 'tool') {
      return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'chatcmpl-tool-1', type: 'function', function: { name: input.tools[0].function.name, arguments: '{"city":"Nairobi"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5 } };
    }
    return { choices: [{ message: { role: 'assistant', content: last.role === 'tool' ? 'It is 24C in Nairobi.' : 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 1, total_tokens: 7 } };
  },
};

async function serve(opts) {
  const engine = createStore();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    const response = await handle(request, engine, opts);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) return res.end();
    const reader = response.body.getReader();
    res.on('close', () => reader.cancel().catch(() => {}));
    for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

const baseOpts = () => ({
  db: createD1(), adminKey: 'admin-test', apiKey: 'api-test', attestorKey: 'att-test', callbackToken: 'cb-test', encryptionKey: ENC_KEY, ai: fakeAi,
  fetch: async (url, init) => { if (String(url).includes('.invalid')) throw new TypeError('fetch failed'); return fetch(url, init); }, // unreachable host, like DNS failing
});

test('e2e script: every check passes against the real Worker code (all 13 sections)', { timeout: 120_000 }, async () => {
  const { server, url } = await serve(baseOpts());
  try {
    const lines = [];
    const { results, failed } = await runE2E({ baseUrl: url, adminKey: 'admin-test', apiKey: 'api-test', attestorKey: 'att-test', callbackToken: 'cb-test', skipSdk: true, log: (l) => lines.push(l) });
    assert.deepEqual(failed.map((f) => `[${f.section}] ${f.name}`), [], lines.filter((l) => l.includes('FAIL') || l.includes('got:')).join('\n'));
    assert.ok(results.length > 150, `ran ${results.length} checks`);
    assert.ok(results.filter((r) => r.skipped).length <= 1); // only the optional SDK check may be skipped
  } finally { server.close(); }
});

test('e2e script: sections that need optional keys are skipped cleanly, not failed', { timeout: 120_000 }, async () => {
  const { server, url } = await serve({ ...baseOpts(), ai: undefined });
  try {
    const { failed, results } = await runE2E({ baseUrl: url, adminKey: 'admin-test', skipSdk: true, log: () => {} });
    assert.deepEqual(failed.map((f) => `[${f.section}] ${f.name}`), []);
    assert.ok(results.some((r) => r.skipped && r.section.includes('Workers AI')));
    assert.ok(results.some((r) => r.skipped && r.section.includes('Ramp')));
  } finally { server.close(); }
});

test('e2e script: a wrong ADMIN_KEY stops with a clear failure instead of crashing', { timeout: 30_000 }, async () => {
  const { server, url } = await serve(baseOpts());
  try {
    const { failed } = await runE2E({ baseUrl: url, adminKey: 'wrong', skipSdk: true, log: () => {} });
    assert.ok(failed.some((f) => f.name.includes('ADMIN_KEY')));
  } finally { server.close(); }
});

test('register: creates a verified developer with a working sandbox key; production key on request; duplicate email explained', async () => {
  const { server, url } = await serve(baseOpts());
  try {
    const out = await register({ baseUrl: url, adminKey: 'admin-test', name: 'Kaelen Technologies', email: 'owner@example.test', production: true, log: () => {} });
    assert.match(out.sandbox_key, /^nx_test_/);
    assert.match(out.production_key, /^nx_live_/);
    const me = await (await fetch(`${url}/v1/me`, { headers: { 'x-api-key': out.sandbox_key } })).json();
    assert.equal(me.developer.kyc, 'verified');
    assert.equal(me.key.env, 'sandbox');
    await assert.rejects(register({ baseUrl: url, adminKey: 'admin-test', name: 'x', email: 'owner@example.test', log: () => {} }), /already exists/);
  } finally { server.close(); }
});
