// Items 5-9: Google and Workers AI providers, provider guards, Idempotency-Key, timeouts, caller meter units.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platform, scriptedFetch, scriptedAi, jsonRes, sseRes, oc, usageOnly, DONE, parseSse } from './helpers.js';
import { dumpAll } from './d1shim.js';

const msg = (content = 'Habari') => [{ role: 'user', content }];
const completions = (as, body, headers) => as('/v1/ai/chat/completions', { method: 'POST', body, ...(headers ? { headers } : {}) });
const addOpenai = (as, name = 'oa', extra = {}) => as(`/v1/ai/providers/${name}`, { method: 'PUT', body: { type: 'openai', api_key: 'sk-secret-1234', models: ['m'], ...extra } });
const route = (as, names, extra = {}) => as('/v1/ai/routes/default', { method: 'PUT', body: { targets: names.map((n) => ({ provider: n, model: 'm' })), ...extra } });
const okText = (text = 'hi', usage = { prompt_tokens: 7, completion_tokens: 5 }) => () => jsonRes({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage });
const weather = { type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } };
const aiUsage = async (as) => (await (await as('/v1/usage')).json()).totals.find((t) => t.product === 'ai');
const logs = async (as) => (await (await as('/v1/ai/logs?limit=50')).json()).logs;
const providers = async (as) => (await (await as('/v1/ai/providers')).json()).providers;
const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
// a fetch that answers by host, so tests can tell providers apart even when calls interleave
const byHost = (hosts) => { const calls = []; const f = async (url, init) => { calls.push(url); const h = Object.keys(hosts).find((k) => url.includes(k)); return hosts[h](url, init); }; f.calls = calls; f.count = (h) => calls.filter((u) => u.includes(h)).length; return f; };

// ================================================================ item 5: Google + Workers AI

test('google: type "google" needs no base_url, hits Google\'s OpenAI-compatible endpoint; tools and streaming pass', async () => {
  const f = scriptedFetch(okText('g1'), () => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'gem' }), oc({}, 'stop'), usageOnly(5, 2), DONE]));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  const put = await as('/v1/ai/providers/g', { method: 'PUT', body: { type: 'google', api_key: 'AIza-key-9999', models: ['gemini-x'], base_url: 'https://evil.example.com/v1' } });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).base_url, undefined); // the URL is fixed for google; a supplied one is ignored
  const a = await (await completions(as, { model: 'g/gemini-x', messages: msg(), tools: [weather] })).json();
  assert.equal(a.choices[0].message.content, 'g1');
  assert.equal(f.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer AIza-key-9999');
  assert.deepEqual(f.calls[0].body.tools, [weather]);
  const s = parseSse(await (await completions(as, { model: 'g/gemini-x', messages: msg(), stream: true })).text());
  assert.equal(s.at(-1), '[DONE]');
  assert.equal(f.calls[1].body.stream, true);
});

test('workers-ai: refused without the AI binding (503) and with an api_key (400)', async () => {
  const p = platform(); // no ai binding
  const { as } = await p.developer();
  const r = await as('/v1/ai/providers/w', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.1-8b-instruct'] } });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'WORKERS_AI_NOT_CONFIGURED');
  const p2 = platform({ ai: scriptedAi() });
  const d2 = await p2.developer();
  const bad = await d2.as('/v1/ai/providers/w', { method: 'PUT', body: { type: 'workers-ai', api_key: 'nope', models: ['m'] } });
  assert.equal(bad.status, 400);
  const ok = await d2.as('/v1/ai/providers/w', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.1-8b-instruct'] } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).key_hint, undefined); // nothing secret exists for this type
});

test('workers-ai (older model shape): {response, usage} becomes an OpenAI completion; text parts are flattened for the model', async () => {
  const ai = scriptedAi(() => ({ response: 'Habari yako!', usage: { prompt_tokens: 6, completion_tokens: 3 } }));
  const p = platform({ ai });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.1-8b-instruct'] } });
  const j = await (await completions(as, { model: 'wai/@cf/meta/llama-3.1-8b-instruct', max_tokens: 50, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi ' }, { type: 'text', text: 'there' }] }] })).json();
  assert.equal(j.choices[0].message.content, 'Habari yako!');
  assert.deepEqual(j.usage, { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 });
  assert.equal(ai.calls[0].model, '@cf/meta/llama-3.1-8b-instruct');
  assert.equal(ai.calls[0].input.messages[0].content, 'Hi there');
  assert.equal(ai.calls[0].input.max_tokens, 50);
  assert.equal((await logs(as))[0].payload.usage_source, 'provider');
});

test('workers-ai: tool_calls in the older shape (object arguments) become OpenAI tool_calls; missing usage is estimated and marked', async () => {
  const ai = scriptedAi(() => ({ response: null, tool_calls: [{ name: 'get_weather', arguments: { city: 'Nairobi' } }] }));
  const p = platform({ ai });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.1-8b-instruct'] } });
  const j = await (await completions(as, { model: 'wai/@cf/meta/llama-3.1-8b-instruct', messages: msg('weather?'), tools: [weather] })).json();
  assert.equal(j.choices[0].finish_reason, 'tool_calls');
  assert.equal(j.choices[0].message.content, null);
  const tc = j.choices[0].message.tool_calls[0];
  assert.equal(tc.type, 'function');
  assert.match(tc.id, /^call_/);
  assert.equal(tc.function.name, 'get_weather');
  assert.equal(tc.function.arguments, '{"city":"Nairobi"}');
  assert.deepEqual(ai.calls[0].input.tools, [weather]);
  assert.equal((await logs(as))[0].payload.usage_source, 'estimated');
  assert.ok((await aiUsage(as)).units > 0);
});

test('workers-ai: a tool-calling history is sent with content "" (the live API rejects null) and the tool result turn works', async () => {
  const ai = scriptedAi(() => ({ choices: [{ message: { role: 'assistant', content: 'It is 24C.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 6 } }));
  const p = platform({ ai });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'] } });
  const call = { id: 'chatcmpl-tool-1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Nairobi"}' } };
  const j = await (await completions(as, { model: 'wai/@cf/meta/llama-3.3-70b-instruct-fp8-fast', tools: [weather], messages: [
    ...msg('weather in Nairobi?'), { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: '{"temp_c":24}' } ] })).json();
  assert.equal(j.choices[0].message.content, 'It is 24C.');
  const sent = ai.calls[0].input.messages;
  assert.equal(sent[1].content, ''); // not null
  assert.deepEqual(sent[1].tool_calls, [call]);
  assert.equal(sent[2].tool_call_id, call.id);
  assert.ok(sent.every((m) => typeof m.content === 'string'));
});

test('workers-ai (newer model shape): full OpenAI choices pass through untouched', async () => {
  const ai = scriptedAi(() => ({ choices: [{ message: { role: 'assistant', content: 'from a new model' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
  const p = platform({ ai });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['xiaomi/mimo-v2.6-pro'] } });
  const j = await (await completions(as, { model: 'wai/xiaomi/mimo-v2.6-pro', messages: msg() })).json();
  assert.equal(j.choices[0].message.content, 'from a new model');
  assert.equal(j.usage.total_tokens, 6);
});

test('workers-ai streaming (older shape): {response} events become OpenAI chunks; usage chunk on request; no stream_options for @cf models', async () => {
  const ai = scriptedAi(() => sseRes([{ response: 'Jam' }, { response: 'bo' }, { response: '', p: 'padding' }, { usage: { prompt_tokens: 9, completion_tokens: 2 } }, DONE]).body);
  const p = platform({ ai });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.1-8b-instruct'] } });
  const events = parseSse(await (await completions(as, { model: 'wai/@cf/meta/llama-3.1-8b-instruct', messages: msg(), stream: true, stream_options: { include_usage: true } })).text());
  assert.equal(ai.calls[0].input.stream, true);
  assert.equal(ai.calls[0].input.stream_options, undefined);
  const chunks = events.filter((e) => e !== '[DONE]');
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join(''), 'Jambo');
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason).choices[0].finish_reason, 'stop');
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 });
  await p.settle();
  assert.equal((await logs(as))[0].payload.usage_source, 'provider');
});

test('workers-ai streaming (newer shape): OpenAI chunks pass through and stream_options is requested', async () => {
  const ai = scriptedAi(() => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'new' }), oc({}, 'stop'), usageOnly(3, 1), DONE]).body);
  const p = platform({ ai });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['xiaomi/mimo-v2.6-pro'] } });
  const events = parseSse(await (await completions(as, { model: 'wai/xiaomi/mimo-v2.6-pro', messages: msg(), stream: true })).text());
  assert.deepEqual(ai.calls[0].input.stream_options, { include_usage: true });
  assert.equal(events.filter((e) => e !== '[DONE]').map((c) => c.choices[0]?.delta?.content ?? '').join(''), 'new');
  await p.settle();
  assert.equal((await aiUsage(as)).units, 4);
});

test('workers-ai failing (capacity error) falls back to the next provider', async () => {
  const ai = scriptedAi(() => { throw new Error('3040: Capacity temporarily exceeded, please try again.'); });
  const f = scriptedFetch(okText('rescued'));
  const p = platform({ ai, fetch: f });
  const { as } = await p.developer();
  await as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.1-8b-instruct'] } });
  await addOpenai(as, 'oa');
  await as('/v1/ai/routes/default', { method: 'PUT', body: { targets: [{ provider: 'wai', model: '@cf/meta/llama-3.1-8b-instruct' }, { provider: 'oa', model: 'm' }] } });
  const j = await (await completions(as, { model: 'default', messages: msg() })).json();
  assert.equal(j.choices[0].message.content, 'rescued');
  assert.deepEqual(j.x_nexura.attempts.map((a) => a.error ?? a.status), ['network', 'ok']);
});

test('stream_options rejected by an OpenAI-compatible API: retried once without it (usage then estimated)', async () => {
  const f = scriptedFetch(
    () => new Response('{"error":{"message":"Unknown parameter: stream_options"}}', { status: 400 }),
    () => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'ok' }), oc({}, 'stop'), DONE]),
  );
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const text = await (await completions(as, { model: 'oa/m', messages: msg(), stream: true })).text();
  assert.equal(parseSse(text).at(-1), '[DONE]');
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[0].body.stream_options);
  assert.equal(f.calls[1].body.stream_options, undefined);
  await p.settle();
  assert.equal((await logs(as))[0].payload.usage_source, 'estimated');
});

// ================================================================ item 6: provider guards

test('guards: rpm limit skips the provider locally (nothing sent) and uses the next; the window resets', async () => {
  const f = byHost({ 'a.example': okText('from a'), 'b.example': okText('from b') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1', rpm: 2 });
  await addOpenai(as, 'b', { base_url: 'https://b.example.com/v1' });
  await route(as, ['a', 'b']);
  const ask = async () => (await completions(as, { model: 'default', messages: msg() })).json();
  assert.equal((await ask()).choices[0].message.content, 'from a');
  assert.equal((await ask()).choices[0].message.content, 'from a');
  const third = await ask();
  assert.equal(third.choices[0].message.content, 'from b');
  assert.deepEqual(third.x_nexura.attempts.map((a) => a.error ?? a.status), ['rate_limited_local', 'ok']);
  assert.equal(f.count('a.example'), 2); // the third request never reached provider a
  p.clock.advance(60_000);
  assert.equal((await ask()).choices[0].message.content, 'from a');
});

test('guards: when every target is limited the answer is 429 with Retry-After, logged, and nothing was sent', async () => {
  const f = byHost({ 'a.example': okText('x') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1', rpm: 1 });
  await route(as, ['a']);
  await completions(as, { model: 'default', messages: msg() });
  const r = await completions(as, { model: 'default', messages: msg() });
  assert.equal(r.status, 429);
  const e = (await r.json()).error;
  assert.equal(e.code, 'rate_limited_local');
  assert.equal(e.type, 'rate_limit_error');
  assert.ok(e.details.retry_after >= 1 && e.details.retry_after <= 60);
  assert.equal(r.headers.get('retry-after'), String(e.details.retry_after));
  assert.equal(f.count('a.example'), 1);
  assert.equal((await logs(as))[0].payload.status, 'error');
});

test('guards: rpd limit resets at UTC midnight', async () => {
  const f = byHost({ 'a.example': okText('x') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1', rpd: 2 });
  await route(as, ['a']);
  const ask = () => completions(as, { model: 'default', messages: msg() });
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);
  p.clock.advance(24 * 3600 * 1000);
  assert.equal((await ask()).status, 200);
});

test('guards: the limit is atomic under parallel load (rpm 3, ten parallel calls => exactly three reach the provider)', async () => {
  const f = byHost({ 'a.example': okText('a'), 'b.example': okText('b') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1', rpm: 3 });
  await addOpenai(as, 'b', { base_url: 'https://b.example.com/v1' });
  await route(as, ['a', 'b']);
  const rs = await Promise.all(Array.from({ length: 10 }, () => completions(as, { model: 'default', messages: msg() })));
  assert.deepEqual(rs.map((r) => r.status), Array(10).fill(200));
  assert.equal(f.count('a.example'), 3);
  assert.equal(f.count('b.example'), 7);
});

test('guards: a 429 starts a cool-down that honours Retry-After; the provider is skipped, then retried; status is exposed', async () => {
  let aStatus = 429;
  const f = byHost({
    'a.example': () => (aStatus === 429 ? new Response('{}', { status: 429, headers: { 'retry-after': '120' } }) : okText('a back')()),
    'b.example': okText('from b'),
  });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1' });
  await addOpenai(as, 'b', { base_url: 'https://b.example.com/v1' });
  await route(as, ['a', 'b']);
  const ask = async () => (await completions(as, { model: 'default', messages: msg() })).json();
  const first = await ask();
  assert.deepEqual(first.x_nexura.attempts.map((a) => a.error ?? a.status), ['http_429', 'ok']);
  const a1 = (await providers(as)).find((x) => x.name === 'a');
  assert.equal(a1.last_status, 'http_429');
  assert.equal(new Date(a1.cooldown_until).getTime(), p.clock.now() + 120_000);
  const second = await ask(); // inside the cool-down: skipped without being called
  assert.deepEqual(second.x_nexura.attempts.map((a) => a.error ?? a.status), ['rate_limited_local', 'ok']);
  assert.equal(f.count('a.example'), 1);
  p.clock.advance(121_000);
  aStatus = 200;
  const third = await ask();
  assert.equal(third.choices[0].message.content, 'a back');
  const a2 = (await providers(as)).find((x) => x.name === 'a');
  assert.equal(a2.last_status, 'ok');
  assert.equal(a2.cooldown_until, null);
});

test('guards: Retry-After as an HTTP date, and a default of 30 s when the header is missing', async () => {
  const dateStr = new Date(Date.parse('2026-12-16T10:00:00Z') + 45_000).toUTCString();
  const f = byHost({ 'a.example': () => new Response('{}', { status: 429, headers: { 'retry-after': dateStr } }), 'c.example': () => new Response('{}', { status: 429 }), 'b.example': okText('b') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1' });
  await addOpenai(as, 'c', { base_url: 'https://c.example.com/v1' });
  await addOpenai(as, 'b', { base_url: 'https://b.example.com/v1' });
  await route(as, ['a', 'c', 'b']);
  await completions(as, { model: 'default', messages: msg() });
  const list = await providers(as);
  const until = (n) => new Date(list.find((x) => x.name === n).cooldown_until).getTime() - p.clock.now();
  assert.equal(until('a'), 45_000);
  assert.equal(until('c'), 30_000);
});

test('guards: costs nothing for providers without limits; last_status is written only when it changes', async () => {
  const f = byHost({ 'a.example': okText('x') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a', { base_url: 'https://a.example.com/v1' });
  await route(as, ['a']);
  await completions(as, { model: 'default', messages: msg() });
  const t1 = (await providers(as)).find((x) => x.name === 'a').last_status_at;
  p.clock.advance(5000);
  await completions(as, { model: 'default', messages: msg() });
  await completions(as, { model: 'default', messages: msg() });
  assert.equal((await providers(as)).find((x) => x.name === 'a').last_status_at, t1); // unchanged => no rewrite
  assert.equal(p.d1.raw.prepare('SELECT COUNT(*) n FROM ai_limits').get().n, 0);
});

test('provider settings are validated', async () => {
  const p = platform();
  const { as } = await p.developer();
  for (const bad of [{ rpm: 0 }, { rpm: 1.5 }, { rpd: -1 }, { timeout_ms: 10 }, { timeout_ms: 500_000 }, { idle_timeout_ms: 5 }]) {
    assert.equal((await addOpenai(as, 'x', bad)).status, 400, JSON.stringify(bad));
  }
  const ok = await (await addOpenai(as, 'x', { rpm: 10, rpd: 1000, timeout_ms: 5000, idle_timeout_ms: 20_000 })).json();
  assert.deepEqual([ok.rpm, ok.rpd, ok.timeout_ms, ok.idle_timeout_ms], [10, 1000, 5000, 20_000]);
});

// ================================================================ item 7: Idempotency-Key

test('idempotency: a retry returns the stored result; not run, not logged, not metered again', async () => {
  const f = scriptedFetch(okText('the one answer', { prompt_tokens: 10, completion_tokens: 6 }), okText('should never be used'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const send = () => completions(as, { model: 'oa/m', messages: msg('charge once') }, { 'idempotency-key': 'order-42' });
  const first = await send();
  assert.equal(first.headers.get('x-nexura-idempotent-replay'), null);
  const before = await aiUsage(as);
  const second = await send();
  assert.equal(second.headers.get('x-nexura-idempotent-replay'), 'true');
  assert.deepEqual(await second.json(), await first.json());
  assert.equal(f.calls.length, 1);
  const after = await aiUsage(as);
  assert.deepEqual([after.calls, after.units], [before.calls, before.units]); // the replay did not count as a new call
  assert.equal((await logs(as)).length, 1);
});

test('idempotency: same key with a different request is 422; a different key runs again', async () => {
  const f = scriptedFetch(okText('one'), okText('two'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  await completions(as, { model: 'oa/m', messages: msg('A') }, { 'idempotency-key': 'k1' });
  const clash = await completions(as, { model: 'oa/m', messages: msg('B') }, { 'idempotency-key': 'k1' });
  assert.equal(clash.status, 422);
  assert.equal((await clash.json()).error.code, 'idempotency_mismatch');
  const other = await (await completions(as, { model: 'oa/m', messages: msg('A') }, { 'idempotency-key': 'k2' })).json();
  assert.equal(other.choices[0].message.content, 'two');
});

test('idempotency: a failed call does not poison the key; the retry runs for real', async () => {
  const f = scriptedFetch(() => jsonRes({}, 500), okText('second time lucky'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const h = { 'idempotency-key': 'retry-me' };
  assert.equal((await completions(as, { model: 'oa/m', messages: msg() }, h)).status, 502);
  const again = await completions(as, { model: 'oa/m', messages: msg() }, h);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).choices[0].message.content, 'second time lucky');
});

test('idempotency: parallel requests with one key run the upstream call once', async () => {
  const f = scriptedFetch(okText('only once'), okText('never'), okText('never'), okText('never'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const rs = await Promise.all(Array.from({ length: 4 }, () => completions(as, { model: 'oa/m', messages: msg('same') }, { 'idempotency-key': 'race' })));
  assert.equal(f.calls.length, 1);
  const codes = rs.map((r) => r.status);
  assert.ok(codes.includes(200));
  assert.ok(codes.every((c) => c === 200 || c === 409));
  const later = await completions(as, { model: 'oa/m', messages: msg('same') }, { 'idempotency-key': 'race' });
  assert.equal(later.headers.get('x-nexura-idempotent-replay'), 'true');
  assert.equal(f.calls.length, 1);
});

test('idempotency: results expire; the answer is encrypted at rest; streaming and bad keys are refused; /chat honours it too', async () => {
  const f = scriptedFetch(okText('top secret reply'), okText('fresh'), okText('chat answer'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const h = { 'idempotency-key': 'exp' };
  await completions(as, { model: 'oa/m', messages: msg() }, h);
  assert.ok(!dumpAll(p.d1).includes('top secret reply'), 'stored result is encrypted');
  p.clock.advance(601_000);
  assert.equal((await (await completions(as, { model: 'oa/m', messages: msg() }, h)).json()).choices[0].message.content, 'fresh');
  assert.equal((await completions(as, { model: 'oa/m', messages: msg(), stream: true }, h)).status, 400);
  assert.equal((await completions(as, { model: 'oa/m', messages: msg() }, { 'idempotency-key': 'has space' })).status, 400);
  const c1 = await as('/v1/ai/chat', { method: 'POST', body: { provider: 'oa', messages: msg() }, headers: { 'idempotency-key': 'chat-1' } });
  const c2 = await as('/v1/ai/chat', { method: 'POST', body: { provider: 'oa', messages: msg() }, headers: { 'idempotency-key': 'chat-1' } });
  assert.equal(c2.headers.get('x-nexura-idempotent-replay'), 'true');
  assert.equal((await c2.json()).content, (await c1.json()).content);
  assert.equal(f.calls.length, 3);
  const noKey = platform({ encryptionKey: undefined, fetch: f });
  const d2 = await noKey.developer();
  assert.equal((await completions(d2.as, { model: 'default', messages: msg() }, { 'idempotency-key': 'z' })).status, 503);
});

// ================================================================ item 8: timeouts

test('timeout_ms: a provider that never answers is abandoned after its own limit and the next target is used', async () => {
  const f = byHost({ 'slow.example': hang, 'b.example': okText('b') });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'slow', { base_url: 'https://slow.example.com/v1', timeout_ms: 1000 });
  await addOpenai(as, 'b', { base_url: 'https://b.example.com/v1' });
  await route(as, ['slow', 'b']);
  const t0 = Date.now();
  const j = await (await completions(as, { model: 'default', messages: msg() })).json();
  assert.ok(Date.now() - t0 < 5000, 'did not wait for the 30 s default');
  assert.deepEqual(j.x_nexura.attempts.map((a) => a.error ?? a.status), ['timeout', 'ok']);
});

test('timeout_ms also limits time-to-first-chunk on streams; idle_timeout_ms limits silence mid-stream', async () => {
  const f = byHost({
    'slow.example': hang,
    'b.example': () => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'then silence' })], { hang: true }),
  });
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'slow', { base_url: 'https://slow.example.com/v1', timeout_ms: 1000 });
  await addOpenai(as, 'b', { base_url: 'https://b.example.com/v1', idle_timeout_ms: 1000 });
  await route(as, ['slow', 'b']);
  const r = await completions(as, { model: 'default', messages: msg(), stream: true });
  assert.equal(r.headers.get('x-nexura-provider'), 'b'); // slow was abandoned before the first chunk
  const events = parseSse(await r.text()); // b goes quiet: the gateway ends the stream with an error event after 1 s
  assert.equal(events.at(-1).error.code, 'stream_interrupted');
  await p.settle();
  assert.equal((await logs(as))[0].payload.status, 'error');
});

// ================================================================ item 9: caller-supplied meter units

test('x-nexura-meter: the caller meters its own units next to the real ones; Nexura gives them no meaning', async () => {
  const p = platform();
  const { as } = await p.developer();
  const r = await completions(as, { model: 'default', messages: msg() }, { 'x-nexura-meter': 'seconds=12.4, frames=100' });
  assert.equal(r.status, 200);
  const totals = (await (await as('/v1/usage')).json()).totals;
  const get = (name) => totals.find((t) => t.product === name);
  assert.deepEqual([get('meter:seconds').calls, get('meter:seconds').units], [0, 12]);
  assert.deepEqual([get('meter:frames').calls, get('meter:frames').units], [0, 100]);
  assert.ok(get('ai').units > 0 && get('ai').units < 100); // tokens untouched
  await as('/v1/ai/chat', { method: 'POST', body: { messages: msg() }, headers: { 'x-nexura-meter': 'seconds=8' } });
  assert.equal((await (await as('/v1/usage')).json()).totals.find((t) => t.product === 'meter:seconds').units, 20);
});

test('x-nexura-meter: bad headers are a 400 and meter nothing; failed calls and replays are not metered', async () => {
  const f = scriptedFetch(() => jsonRes({}, 500), okText('ok'));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  for (const bad of ['Seconds=1', 'a=1,b=2,c=3,d=4', 'x=-5', 'x=abc', 'x=5000000000', 'x']) {
    assert.equal((await completions(as, { model: 'default', messages: msg() }, { 'x-nexura-meter': bad })).status, 400, bad);
  }
  await addOpenai(as);
  assert.equal((await completions(as, { model: 'oa/m', messages: msg() }, { 'x-nexura-meter': 'secs=9' })).status, 502); // provider fails
  const h = { 'x-nexura-meter': 'secs=9', 'idempotency-key': 'm1' };
  await completions(as, { model: 'oa/m', messages: msg() }, h);
  await completions(as, { model: 'oa/m', messages: msg() }, h); // replay
  const totals = (await (await as('/v1/usage')).json()).totals;
  assert.equal(totals.find((t) => t.product === 'meter:secs').units, 9); // once: not for the failure, not for the replay
});

test('x-nexura-meter on a stream is recorded when the stream ends successfully', async () => {
  const p = platform();
  const { as } = await p.developer();
  const r = await completions(as, { model: 'default', messages: msg(), stream: true }, { 'x-nexura-meter': 'seconds=30' });
  await r.text();
  await p.settle();
  assert.equal((await (await as('/v1/usage')).json()).totals.find((t) => t.product === 'meter:seconds').units, 30);
});

// ================================================================ Workers AI: the REAL stream shape (captured live, Dec 2026)
// One stream mixes three formats: OpenAI-style chunks that also carry incremental per-chunk usage and extra fields,
// a zero-usage chunk with empty choices, and a trailing legacy-style event holding the real totals.
const liveShapedStream = ({ withTotals = true } = {}) => {
  const base = { id: 'chatcmpl-up1', object: 'chat.completion.chunk', created: 1798337912, model: '@cf/meta/llama-3.3-70b-instruct-sd', response: '', tool_calls: [], p: 'abcdefgh' };
  const u = (pt, ct, n) => ({ prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct, neurons: n });
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }], usage: u(40, 0, 1.1) },
    { ...base, response: 'four', choices: [{ index: 0, delta: { content: 'four' }, finish_reason: null }], usage: u(0, 1, 0.1) },
    { ...base, response: ' five six', choices: [{ index: 0, delta: { content: ' five six' }, finish_reason: 'stop' }], usage: u(0, 3, 0.4) },
    { ...base, choices: [], usage: u(0, 0, 0) },
    ...(withTotals ? [{ response: '', tool_calls: [], usage: u(40, 4, 1.88), p: 'abcd' }] : []),
    DONE,
  ];
};
const addWai = (as) => as('/v1/ai/providers/wai', { method: 'PUT', body: { type: 'workers-ai', models: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'] } });
const WAI = 'wai/@cf/meta/llama-3.3-70b-instruct-fp8-fast';

test('workers-ai live stream shape: clean OpenAI chunks, no stray role chunk, exact usage as the LAST chunk when asked', async () => {
  const ai = scriptedAi(() => sseRes(liveShapedStream()).body);
  const p = platform({ ai });
  const { as } = await p.developer();
  await addWai(as);
  const events = parseSse(await (await completions(as, { model: WAI, messages: msg(), stream: true, stream_options: { include_usage: true } })).text());
  assert.equal(events.at(-1), '[DONE]');
  const chunks = events.filter((e) => e !== '[DONE]');
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 }); // the real totals, not the zero-usage chunk
  assert.equal(chunks.at(-1).choices.length, 0);
  assert.equal(chunks.filter((c) => c.choices[0]?.delta?.role === 'assistant').length, 1); // exactly one role chunk, and it is first
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join(''), 'four five six');
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason).choices[0].finish_reason, 'stop');
  assert.equal(chunks.filter((c) => c.usage).length, 1); // usage appears once, at the end
  for (const c of chunks) {
    assert.deepEqual(Object.keys(c).filter((k) => !['id', 'object', 'created', 'model', 'choices', 'usage'].includes(k)), [], 'no Workers AI extras (response, p, tool_calls, neurons) leak to the client');
    assert.equal(c.model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast'); // the requested model, not the provider's internal variant
  }
  await p.settle();
  const entry = (await logs(as))[0].payload;
  assert.deepEqual(entry.usage, { input_tokens: 40, output_tokens: 4 });
  assert.equal(entry.usage_source, 'provider');
  assert.equal(entry.model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.equal((await aiUsage(as)).units, 44);
});

test('workers-ai live stream shape: no usage chunk unless asked, and the last chunk is then the finish chunk', async () => {
  const ai = scriptedAi(() => sseRes(liveShapedStream()).body);
  const p = platform({ ai });
  const { as } = await p.developer();
  await addWai(as);
  const chunks = parseSse(await (await completions(as, { model: WAI, messages: msg(), stream: true })).text()).filter((e) => e !== '[DONE]');
  assert.ok(!chunks.some((c) => c.usage));
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  await p.settle();
  assert.equal((await aiUsage(as)).units, 44); // metering is exact even when the client does not ask for usage
});

test('workers-ai live stream shape: if the trailing totals event never arrives, the per-chunk usage is summed', async () => {
  const ai = scriptedAi(() => sseRes(liveShapedStream({ withTotals: false })).body);
  const p = platform({ ai });
  const { as } = await p.developer();
  await addWai(as);
  const chunks = parseSse(await (await completions(as, { model: WAI, messages: msg(), stream: true, stream_options: { include_usage: true } })).text()).filter((e) => e !== '[DONE]');
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 });
  await p.settle();
  assert.equal((await logs(as))[0].payload.usage_source, 'provider');
});

test('a provider that never sends usage still gets a usage chunk (estimated, and marked) when the client asks', async () => {
  const f = scriptedFetch(() => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'no usage here' }), oc({}, 'stop'), DONE]));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const chunks = parseSse(await (await completions(as, { model: 'oa/m', messages: msg('hello'), stream: true, stream_options: { include_usage: true } })).text()).filter((e) => e !== '[DONE]');
  assert.ok(chunks.at(-1).usage.total_tokens > 0);
  assert.equal(chunks.at(-1).choices.length, 0);
  await p.settle();
  assert.equal((await logs(as))[0].payload.usage_source, 'estimated');
});
