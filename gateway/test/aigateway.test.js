import test from 'node:test';
import assert from 'node:assert/strict';
import { platform, scriptedFetch, jsonRes, openaiOk } from './helpers.js';
import { dumpAll } from './d1shim.js';

const chatBody = (extra = {}) => ({ messages: [{ role: 'user', content: 'Habari, what is M-Pesa?' }], ...extra });
const addOpenai = (as, name = 'oa', extra = {}) =>
  as(`/v1/ai/providers/${name}`, { method: 'PUT', body: { type: 'openai', api_key: 'sk-secret-1234', models: ['gpt-x'], ...extra } });

test('sandbox works with no provider and no key: built-in mock, tokens metered, call logged', async () => {
  const p = platform();
  const { as } = await p.developer();
  const r = await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.provider, 'mock');
  assert.match(j.content, /mock/);
  assert.equal(j.cached, false);
  assert.equal(j.log.seq, 1);
  const u = await (await as('/v1/usage')).json();
  assert.ok(u.totals.find((t) => t.product === 'ai').units > 0);
});

test('production with no provider configured is a clear 400', async () => {
  const p = platform();
  const { as } = await p.developer({ kyb: 'verified', env: 'production' });
  const r = await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'NO_PROVIDER');
});

test('provider keys are encrypted at rest and never returned', async () => {
  const p = platform();
  const { as } = await p.developer();
  const r = await addOpenai(as);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.key_hint, '...1234');
  assert.ok(!JSON.stringify(j).includes('sk-secret'));
  assert.ok(!j.secret);
  assert.ok(!dumpAll(p.d1).includes('sk-secret-1234'));
  const list = await (await as('/v1/ai/providers')).json();
  assert.ok(!JSON.stringify(list).includes('sk-secret'));
});

test('storing a provider key without ENCRYPTION_KEY is refused (503)', async () => {
  const p = platform({ encryptionKey: undefined });
  const { as } = await p.developer();
  const r = await addOpenai(as);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'ENCRYPTION_NOT_CONFIGURED');
});

test('base_url must be public https (no localhost / private ranges / http)', async () => {
  const p = platform();
  const { as } = await p.developer();
  for (const bad of ['http://api.example.com/v1', 'https://localhost/v1', 'https://169.254.169.254/x', 'https://10.0.0.5/v1', 'https://192.168.1.2']) {
    assert.equal((await addOpenai(as, 'x', { base_url: bad })).status, 400, bad);
  }
  assert.equal((await addOpenai(as, 'ok', { base_url: 'https://openrouter.ai/api/v1' })).status, 200);
});

test('OpenAI-compatible call: right URL, bearer key, normalized answer', async () => {
  const f = scriptedFetch(openaiOk('Karibu!', { prompt_tokens: 9, completion_tokens: 3 }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'oa', { base_url: 'https://openrouter.ai/api/v1/' });
  const j = await (await as('/v1/ai/chat', { method: 'POST', body: chatBody({ temperature: 0.2, max_tokens: 50 }) })).json();
  assert.equal(j.content, 'Karibu!');
  assert.deepEqual(j.usage, { input_tokens: 9, output_tokens: 3 });
  assert.equal(f.calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer sk-secret-1234');
  assert.equal(f.calls[0].body.model, 'gpt-x');
  assert.equal(f.calls[0].body.temperature, 0.2);
});

test('Anthropic call: system prompt split out, x-api-key header, text blocks joined', async () => {
  const f = scriptedFetch(() => jsonRes({ content: [{ type: 'text', text: 'Jambo ' }, { type: 'text', text: 'rafiki' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await as('/v1/ai/providers/an', { method: 'PUT', body: { type: 'anthropic', api_key: 'ak-777', models: ['claude-x'] } });
  const j = await (await as('/v1/ai/chat', { method: 'POST', body: { provider: 'an', messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'hi' }] } })).json();
  assert.equal(j.content, 'Jambo rafiki');
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(c.init.headers['x-api-key'], 'ak-777');
  assert.equal(c.body.system, 'Be brief');
  assert.deepEqual(c.body.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(c.body.max_tokens, 1024);
});

test('fallback: 429 then network error then success; attempts show what happened', async () => {
  const f = scriptedFetch(() => jsonRes({}, 429), () => { throw new TypeError('connection reset'); }, openaiOk('third time lucky'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  for (const n of ['a', 'b', 'c']) await addOpenai(as, n);
  await as('/v1/ai/routes/default', { method: 'PUT', body: { targets: [{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }, { provider: 'c', model: 'm3' }] } });
  const j = await (await as('/v1/ai/chat', { method: 'POST', body: chatBody() })).json();
  assert.equal(j.provider, 'c');
  assert.deepEqual(j.attempts.map((a) => a.error ?? a.status), ['http_429', 'network', 'ok']);
});

test('a 400 from the provider stops the chain (retrying would not help)', async () => {
  const f = scriptedFetch(() => jsonRes({ error: 'bad' }, 400));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a');
  await addOpenai(as, 'b');
  const r = await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'PROVIDER_REJECTED');
  assert.equal(f.calls.length, 1);
});

test('all providers failing returns 502 with attempts, and the failure is logged', async () => {
  const f = scriptedFetch(() => jsonRes({}, 500), () => jsonRes({}, 503));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a');
  await addOpenai(as, 'b');
  const r = await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  assert.equal(r.status, 502);
  const e = (await r.json()).error;
  assert.equal(e.code, 'ALL_PROVIDERS_FAILED');
  assert.equal(e.details.attempts.length, 2);
  const logs = (await (await as('/v1/ai/logs')).json()).logs;
  assert.equal(logs[0].payload.status, 'error');
});

test('cache: second identical call is a hit with no provider call and no tokens; it expires', async () => {
  const f = scriptedFetch(openaiOk('cached answer'), openaiOk('fresh answer'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a');
  await as('/v1/ai/routes/default', { method: 'PUT', body: { targets: [{ provider: 'a', model: 'm' }], cache_ttl: 60 } });
  const first = await (await as('/v1/ai/chat', { method: 'POST', body: chatBody() })).json();
  const second = await (await as('/v1/ai/chat', { method: 'POST', body: chatBody() })).json();
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(second.content, 'cached answer');
  assert.deepEqual(second.usage, { input_tokens: 0, output_tokens: 0 });
  assert.equal(f.calls.length, 1);
  const bypass = await (await as('/v1/ai/chat', { method: 'POST', body: chatBody({ cache: false }) })).json();
  assert.equal(bypass.cached, false);
});

test('cache expires after its TTL', async () => {
  const f = scriptedFetch(openaiOk('one'), openaiOk('two'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a');
  await as('/v1/ai/routes/default', { method: 'PUT', body: { targets: [{ provider: 'a', model: 'm' }], cache_ttl: 60 } });
  await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  p.clock.advance(61_000);
  const again = await (await as('/v1/ai/chat', { method: 'POST', body: chatBody() })).json();
  assert.equal(again.cached, false);
  assert.equal(again.content, 'two');
});

test('log chain verifies, matches the head, and holds no prompt or answer text', async () => {
  const p = platform();
  const { as } = await p.developer();
  for (let i = 0; i < 3; i++) await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  const v = await (await as('/v1/ai/logs/verify')).json();
  assert.equal(v.ok, true);
  assert.equal(v.entries, 3);
  const head = await (await as('/v1/ai/logs/head')).json();
  assert.equal(head.hash, v.head);
  const logs = await (await as('/v1/ai/logs')).json();
  const text = JSON.stringify(logs);
  assert.ok(!text.includes('M-Pesa') && !text.includes('mock:'));
  assert.equal(logs.logs[0].prev, logs.logs[1].hash);
});

test('tampering with a past log entry is detected', async () => {
  const p = platform();
  const { as } = await p.developer();
  for (let i = 0; i < 3; i++) await as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  p.d1.raw.prepare("UPDATE logs SET payload = json_set(payload, '$.usage.output_tokens', 1) WHERE seq = 2").run();
  const v = await (await as('/v1/ai/logs/verify')).json();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 2);
  assert.equal(v.reason, 'entry was modified');
});

test('tenants are isolated: logs, providers and routes belong to one developer + environment', async () => {
  const p = platform();
  const a = await p.developer({ email: 'a@x.com' });
  const b = await p.developer({ email: 'b@x.com' });
  await addOpenai(a.as, 'mine');
  assert.equal((await (await b.as('/v1/ai/providers')).json()).providers.some((x) => x.name === 'mine'), false);
  await a.as('/v1/ai/chat', { method: 'POST', body: chatBody() });
  assert.equal((await (await b.as('/v1/ai/logs/head')).json()).seq, 0);
});

test('validation: bad messages, bad route target', async () => {
  const p = platform();
  const { as } = await p.developer();
  assert.equal((await as('/v1/ai/chat', { method: 'POST', body: {} })).status, 400);
  assert.equal((await as('/v1/ai/chat', { method: 'POST', body: { messages: [{ role: 'robot', content: 'x' }] } })).status, 400);
  assert.equal((await as('/v1/ai/chat', { method: 'POST', body: chatBody({ temperature: 5 }) })).status, 400);
  assert.equal((await as('/v1/ai/routes/r', { method: 'PUT', body: { targets: [{ provider: 'ghost', model: 'm' }] } })).status, 404);
  assert.equal((await as('/v1/ai/chat', { method: 'POST', body: chatBody({ route: 'nope' }) })).status, 404);
});
