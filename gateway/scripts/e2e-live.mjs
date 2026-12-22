#!/usr/bin/env node
// Nexura end-to-end check and fresh registration. One file, no packages, Node 18+ (built-in fetch).
//
//   node e2e-live.mjs test                                   run every check against a deployment (default command)
//   node e2e-live.mjs register --name "Kaelen" --email you@example.com [--production]
//                                                            create a fresh developer account and print its key(s) once
//
// Secrets come from environment variables, never from arguments (arguments end up in shell history):
//   ADMIN_KEY         required
//   NEXURA_URL        default https://nexura-core.kaelentechnologies.workers.dev
//   API_KEY, ATTESTOR_KEY, CALLBACK_TOKEN   optional: switch on the ramp-simulation and Daraja-callback checks
//   WORKERS_AI_MODEL  default @cf/meta/llama-3.3-70b-instruct-fp8-fast
//   SKIP_WORKERS_AI=1  skip the real Workers AI checks      SKIP_SDK=1  skip the OpenAI SDK check
//
// The test creates its own throwaway developers ("e2e-...@example.test"). It never prints their keys.
import { pathToFileURL } from 'node:url';

const DEFAULT_URL = 'https://nexura-core.kaelentechnologies.workers.dev';
const DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runE2E(cfg) {
  const { baseUrl, adminKey, apiKey, attestorKey, callbackToken, model = DEFAULT_MODEL, skipWorkersAi = false, skipSdk = false, log = console.log } = cfg;
  const results = [];
  let current = '';

  const check = (name, ok, got) => {
    results.push({ section: current, name, ok: Boolean(ok) });
    const detail = !ok && got !== undefined ? `\n          got: ${(typeof got === 'string' ? got : JSON.stringify(got)).slice(0, 300)}` : '';
    log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail}`);
    return Boolean(ok);
  };
  const skip = (name, why) => { results.push({ section: current, name, ok: true, skipped: true }); log(`  SKIP  ${name}  (${why})`); };
  const section = async (title, fn) => {
    current = title;
    log(`\n== ${title}`);
    try { await fn(); } catch (e) { check(`this section crashed: ${e.message}`, false); }
  };

  const call = async (method, path, { key, admin: ak, headers = {}, body, timeout = 90_000 } = {}) => {
    const h = { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
    if (key) h['x-api-key'] = key;
    if (ak) h['x-admin-key'] = ak;
    const res = await fetch(baseUrl + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  };
  const admin = (m, p, o = {}) => call(m, p, { ...o, admin: adminKey });
  const sse = async (path, { key, body, headers = {} }) => {
    const res = await fetch(baseUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    if (!res.ok) return { status: res.status, headers: res.headers, json: safeJson(text), events: [] };
    const events = text.split('\n\n').map((b) => b.trim()).filter(Boolean).map((b) => b.replace(/^data: /, '')).map((d) => (d === '[DONE]' ? d : safeJson(d)));
    return { status: res.status, headers: res.headers, events, chunks: events.filter((e) => e && e !== '[DONE]') };
  };
  const safeJson = (t) => { try { return JSON.parse(t); } catch { return null; } };
  const waitFor = async (fn, ms = 10_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(400); } };

  const stamp = Date.now().toString(36);
  const MARK = `E2E-SECRET-MARKER-${stamp}`; // must never appear in any log
  const msg = (t = 'Reply with the single word: pong') => [{ role: 'user', content: t }];
  const weather = { type: 'function', function: { name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };
  const A = {}; // developer A (the main test account)
  const B = {}; // developer B (quota and isolation)
  const usageOf = async (key, product) => (await call('GET', '/v1/usage', { key })).json?.totals?.find((t) => t.product === product);

  // ------------------------------------------------------------------------------------------------
  await section('1. Deployment is up', async () => {
    const root = await call('GET', '/');
    check('root answers 200', root.status === 200, root.status);
    check('storage is d1 (database connected)', root.json?.storage === 'd1', root.json?.storage);
    check('AI endpoints are listed (current version is deployed)', (root.json?.endpoints ?? []).join(' ').includes('/v1/ai/chat/completions'));
    check('/v1/health is open', (await call('GET', '/v1/health')).status === 200);
  });

  await section('2. Access control (before registering)', async () => {
    check('no key => 401 on /v1/me', (await call('GET', '/v1/me')).status === 401);
    check('made-up nx_ key => 401', (await call('GET', '/v1/me', { key: 'nx_test_notarealkey' })).status === 401);
    check('admin route without the admin key => 401', (await call('GET', '/v1/admin/developers')).status === 401);
    check('admin route with a wrong admin key => 401', (await call('GET', '/v1/admin/developers', { admin: 'wrong-key' })).status === 401);
    const ok = await admin('GET', '/v1/admin/developers');
    if (!check('YOUR ADMIN_KEY is accepted', ok.status === 200, ok.json ?? ok.status)) throw new Error('ADMIN_KEY was rejected: nothing else can be tested');
  });

  await section('3. Register developers (KYC / KYB gating, keys)', async () => {
    const email = `e2e-${stamp}-a@example.test`;
    const created = await admin('POST', '/v1/admin/developers', { body: { name: 'E2E Developer A', email } });
    check('create developer => 201', created.status === 201 && created.json?.id, created.json);
    A.id = created.json?.id;
    check('new developer starts unverified (kyc pending, kyb none)', created.json?.kyc === 'pending' && created.json?.kyb === 'none', created.json);
    check('duplicate email => 409', (await admin('POST', '/v1/admin/developers', { body: { name: 'dup', email } })).status === 409);
    check('bad email => 400', (await admin('POST', '/v1/admin/developers', { body: { name: 'x', email: 'nope' } })).status === 400);
    const early = await admin('POST', `/v1/admin/developers/${A.id}/keys`, { body: { env: 'sandbox' } });
    check('sandbox key before KYC => 403 KYC_REQUIRED', early.status === 403 && early.json?.error?.code === 'KYC_REQUIRED', early.json);
    check('mark KYC verified', (await admin('PATCH', `/v1/admin/developers/${A.id}`, { body: { kyc: 'verified' } })).status === 200);
    const k = await admin('POST', `/v1/admin/developers/${A.id}/keys`, { body: { env: 'sandbox', label: 'e2e' } });
    check('issue sandbox key => 201, starts nx_test_', k.status === 201 && String(k.json?.key).startsWith('nx_test_'), k.json?.error ?? k.status);
    A.key = k.json?.key;
    A.keyId = k.json?.id;
    const prodEarly = await admin('POST', `/v1/admin/developers/${A.id}/keys`, { body: { env: 'production' } });
    check('production key before KYB => 403 KYB_REQUIRED', prodEarly.status === 403 && prodEarly.json?.error?.code === 'KYB_REQUIRED', prodEarly.json);
    const got = await admin('GET', `/v1/admin/developers/${A.id}`);
    check('developer record lists the key without its secret', got.json?.keys?.length === 1 && !JSON.stringify(got.json).includes(A.key), got.json);
    check('developer appears in the admin list', (await admin('GET', '/v1/admin/developers')).json?.developers?.some((d) => d.id === A.id));
    const me = await call('GET', '/v1/me', { key: A.key });
    check('/v1/me works with x-api-key', me.status === 200 && me.json?.key?.env === 'sandbox' && me.json?.developer?.id === A.id, me.json);
    check('/v1/me works with Authorization: Bearer', (await call('GET', '/v1/me', { headers: { authorization: `Bearer ${A.key}` } })).status === 200);
    check('a key in the URL is NOT accepted', (await call('GET', `/v1/me?key=${A.key}`)).status === 401);
  });
  if (!A.key) { log('\nCannot continue without a developer key.'); return summary(); }

  // ------------------------------------------------------------------------------------------------
  await section('4. AI gateway (sandbox: built-in mock provider, no keys needed)', async () => {
    const legacy = await call('POST', '/v1/ai/chat', { key: A.key, body: { messages: msg(`hello ${MARK}`) } });
    check('POST /v1/ai/chat works (Nexura envelope)', legacy.status === 200 && legacy.json?.provider === 'mock' && typeof legacy.json?.content === 'string', legacy.json);
    check('...and reports its log position', Number.isInteger(legacy.json?.log?.seq));

    const oai = await call('POST', '/v1/ai/chat/completions', { headers: { authorization: `Bearer ${A.key}` }, body: { model: 'default', messages: msg('hello') } });
    check('POST /v1/ai/chat/completions returns the OpenAI shape', oai.status === 200 && oai.json?.object === 'chat.completion' && oai.json?.choices?.[0]?.message?.role === 'assistant' && oai.json?.usage?.total_tokens > 0, oai.json);
    check('...with Nexura headers', oai.headers.get('x-nexura-provider') === 'mock' && Boolean(oai.headers.get('x-nexura-call-id')));

    const models = await call('GET', '/v1/ai/models', { key: A.key });
    check('GET /v1/ai/models lists the mock model', models.status === 200 && models.json?.object === 'list' && models.json?.data?.some((m) => m.id === 'mock/mock-1'), models.json);

    const miss = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'gpt-4o', messages: msg() } });
    check('unknown model => 404 in OpenAI error shape', miss.status === 404 && miss.json?.error?.code === 'model_not_found' && miss.json?.error?.type === 'not_found_error', miss.json);
    const bad = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'default', messages: [{ role: 'user', content: [{ type: 'input_audio' }] }] } });
    check('unsupported content part => 400', bad.status === 400 && bad.json?.error?.type === 'invalid_request_error', bad.json);
    const img = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'default', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] } });
    check('multi-part content (text + image) is accepted', img.status === 200, img.json);

    const forced = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'default', messages: msg('weather in Nairobi?'), tools: [weather], tool_choice: 'required' } });
    const call1 = forced.json?.choices?.[0]?.message?.tool_calls?.[0];
    check('tools: a forced tool call comes back as tool_calls', forced.status === 200 && call1?.function?.name === 'get_weather' && forced.json?.choices?.[0]?.finish_reason === 'tool_calls', forced.json);
    const turn2 = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'default', tools: [weather], messages: [...msg('weather in Nairobi?'), forced.json?.choices?.[0]?.message, { role: 'tool', tool_call_id: call1?.id, content: '{"temp_c":24}' }] } });
    check('tools: sending the tool result back gives a final answer', turn2.status === 200 && turn2.json?.choices?.[0]?.finish_reason === 'stop', turn2.json);

    const st = await sse('/v1/ai/chat/completions', { key: A.key, body: { model: 'default', messages: msg('stream please'), stream: true } });
    check('streaming: 200, event-stream, ends with [DONE]', st.status === 200 && st.events.at(-1) === '[DONE]' && (st.headers.get('content-type') ?? '').includes('text/event-stream'), st.status);
    check('streaming: content arrives in pieces', st.chunks?.filter((c) => c.choices?.[0]?.delta?.content).length >= 2);
    check('streaming: usage chunk hidden unless asked', !st.chunks?.some((c) => c.usage));
    const st2 = await sse('/v1/ai/chat/completions', { key: A.key, body: { model: 'default', messages: msg('stream please'), stream: true, stream_options: { include_usage: true } } });
    check('streaming: usage chunk present when asked', st2.chunks?.at(-1)?.usage?.total_tokens > 0, st2.chunks?.at(-1));
    const streamLogged = await waitFor(async () => (await call('GET', '/v1/ai/logs?limit=20', { key: A.key })).json?.logs?.find((l) => l.payload?.stream && l.payload?.status === 'ok'));
    check('streaming: the call is logged after the stream ends', Boolean(streamLogged));

    const before = await usageOf(A.key, 'ai');
    const h = { 'idempotency-key': `e2e-${stamp}` };
    const i1 = await call('POST', '/v1/ai/chat/completions', { key: A.key, headers: h, body: { model: 'default', messages: msg('charge me once') } });
    const mid = await usageOf(A.key, 'ai');
    const i2 = await call('POST', '/v1/ai/chat/completions', { key: A.key, headers: h, body: { model: 'default', messages: msg('charge me once') } });
    const after = await usageOf(A.key, 'ai');
    check('Idempotency-Key: the retry returns the SAME result, flagged as a replay', i2.headers.get('x-nexura-idempotent-replay') === 'true' && i2.json?.id === i1.json?.id, i2.json);
    check('Idempotency-Key: the retry is not metered again', mid.units === after.units && mid.calls === after.calls, { mid, after, before });
    const diff = await call('POST', '/v1/ai/chat/completions', { key: A.key, headers: h, body: { model: 'default', messages: msg('a different request') } });
    check('Idempotency-Key reused with a different request => 422', diff.status === 422, diff.json);
    check('Idempotency-Key on a stream => 400', (await call('POST', '/v1/ai/chat/completions', { key: A.key, headers: h, body: { model: 'default', messages: msg(), stream: true } })).status === 400);

    await call('POST', '/v1/ai/chat/completions', { key: A.key, headers: { 'x-nexura-meter': 'seconds=12.4,frames=100' }, body: { model: 'default', messages: msg('meter me') } });
    const secs = await usageOf(A.key, 'meter:seconds');
    check('x-nexura-meter: your own units are recorded (seconds=12.4 => 12)', secs?.units === 12, secs);
    check('x-nexura-meter: a bad header => 400', (await call('POST', '/v1/ai/chat/completions', { key: A.key, headers: { 'x-nexura-meter': 'Bad Label=1' }, body: { model: 'default', messages: msg() } })).status === 400);

    // providers + routes + fallback, with no real key: a provider that cannot be reached, then the mock
    check('provider with an http:// URL is refused', (await call('PUT', '/v1/ai/providers/bad1', { key: A.key, body: { type: 'openai', api_key: 'k', models: ['m'], base_url: 'http://example.com/v1' } })).status === 400);
    check('provider pointing at a private address is refused', (await call('PUT', '/v1/ai/providers/bad2', { key: A.key, body: { type: 'openai', api_key: 'k', models: ['m'], base_url: 'https://169.254.169.254/v1' } })).status === 400);
    const put = await call('PUT', '/v1/ai/providers/unreachable', { key: A.key, body: { type: 'openai', api_key: 'sk-e2e-not-a-real-key-1234', models: ['m'], base_url: 'https://nexura-e2e-unreachable.invalid/v1', timeout_ms: 5000 } });
    check('provider saved; the key is never returned (only its last 4)', put.status === 200 && put.json?.key_hint === '...1234' && !put.text.includes('sk-e2e-not-a-real'), put.json);
    check('provider list never shows the key', !(await call('GET', '/v1/ai/providers', { key: A.key })).text.includes('sk-e2e-not-a-real'));
    const rt = await call('PUT', '/v1/ai/routes/e2e-fallback', { key: A.key, body: { targets: [{ provider: 'unreachable', model: 'm' }, { provider: 'mock', model: 'mock-1' }] } });
    check('route with an ordered fallback list saved', rt.status === 200, rt.json);
    const fb = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'e2e-fallback', messages: msg('fallback test') } });
    check('FALLBACK: the unreachable provider failed, the next one answered', fb.status === 200 && fb.json?.x_nexura?.provider === 'mock' && fb.json?.x_nexura?.attempts?.[0]?.error && fb.json?.x_nexura?.attempts?.[1]?.status === 'ok', fb.json?.x_nexura?.attempts ?? fb.json);
    const prov = (await call('GET', '/v1/ai/providers', { key: A.key })).json?.providers?.find((p) => p.name === 'unreachable');
    check('provider status is visible (last_status is an error)', prov && prov.last_status && prov.last_status !== 'ok', prov);
    check('route list shows the route', (await call('GET', '/v1/ai/routes', { key: A.key })).json?.routes?.some((r) => r.name === 'e2e-fallback'));
    check('unknown provider in a route => 404', (await call('PUT', '/v1/ai/routes/x', { key: A.key, body: { targets: [{ provider: 'ghost', model: 'm' }] } })).status === 404);
    check('delete route', (await call('DELETE', '/v1/ai/routes/e2e-fallback', { key: A.key })).status === 200);
    check('delete provider', (await call('DELETE', '/v1/ai/providers/unreachable', { key: A.key })).status === 200);

    const logs = await call('GET', '/v1/ai/logs?limit=200', { key: A.key });
    check('tamper-evident log lists the calls', logs.status === 200 && logs.json?.logs?.length >= 10, logs.json?.logs?.length);
    check('PRIVACY: the log never contains the prompts or answers', !logs.text.includes(MARK) && !logs.text.includes('pong') && !logs.text.includes('Nairobi'));
    const ver = await call('GET', '/v1/ai/logs/verify', { key: A.key });
    const head = await call('GET', '/v1/ai/logs/head', { key: A.key });
    check('log hash chain verifies', ver.json?.ok === true && ver.json?.entries >= 10, ver.json);
    check('log head matches the chain', head.json?.hash === ver.json?.head && head.json?.seq === ver.json?.entries, { head: head.json, ver: ver.json });
  });

  // ------------------------------------------------------------------------------------------------
  await section(`5. AI gateway with REAL Workers AI (${model})`, async () => {
    if (skipWorkersAi) return skip('Workers AI checks', 'SKIP_WORKERS_AI is set');
    const put = await call('PUT', '/v1/ai/providers/wai', { key: A.key, body: { type: 'workers-ai', models: [model] } });
    if (put.status === 503) return skip('Workers AI checks', 'no AI binding on this deployment');
    check('Workers AI provider added (no api key involved)', put.status === 200 && put.json?.key_hint === undefined, put.json);
    const m = `wai/${model}`;
    const plain = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: m, max_tokens: 24, messages: msg(`Reply with the single word: pong. ${MARK}`) } });
    check('real model answers (non-streaming)', plain.status === 200 && typeof plain.json?.choices?.[0]?.message?.content === 'string' && plain.json.choices[0].message.content.length > 0, plain.json);
    check('...with real token usage', plain.json?.usage?.total_tokens > 0, plain.json?.usage);

    const tools = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: m, max_tokens: 80, messages: msg('What is the weather in Nairobi? Use the tool.'), tools: [weather] } });
    check('real model accepts tools', tools.status === 200, tools.json);
    const tc = tools.json?.choices?.[0]?.message?.tool_calls?.[0];
    if (tc) {
      check('real tool call is in OpenAI shape (id, function.name, JSON arguments)', tc.id && tc.function?.name === 'get_weather' && Boolean(JSON.parse(tc.function.arguments)), tc);
      const t2 = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: m, max_tokens: 60, tools: [weather], messages: [...msg('What is the weather in Nairobi? Use the tool.'), tools.json.choices[0].message, { role: 'tool', tool_call_id: tc.id, content: '{"temp_c":24}' }] } });
      check('real tool-result turn works (assistant content null is handled)', t2.status === 200 && Boolean(t2.json?.choices?.[0]?.message?.content), t2.json);
    } else {
      skip('real tool-result turn', 'the model chose to answer without calling the tool');
    }

    const st = await sse('/v1/ai/chat/completions', { key: A.key, body: { model: m, max_tokens: 24, messages: msg('Count: one two three'), stream: true, stream_options: { include_usage: true } } });
    check('real streaming works and ends with [DONE]', st.status === 200 && st.events?.at(-1) === '[DONE]', st.status);
    const text = (st.chunks ?? []).map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
    check('real streaming delivered text', text.length > 0, text);
    check('real streaming ended with a usage chunk', st.chunks?.at(-1)?.usage?.total_tokens > 0, st.chunks?.at(-1));
    const logged = await waitFor(async () => (await call('GET', '/v1/ai/logs?limit=20', { key: A.key })).json?.logs?.find((l) => l.payload?.provider === 'wai' && l.payload?.stream));
    check('real stream logged with its usage source', Boolean(logged) && ['provider', 'estimated'].includes(logged.payload.usage_source), logged?.payload);

    // provider guard: a local rate limit of 1 per minute, then the route falls back to the unlimited copy
    await call('PUT', '/v1/ai/providers/wai-limited', { key: A.key, body: { type: 'workers-ai', models: [model], rpm: 1 } });
    await call('PUT', '/v1/ai/routes/e2e-guard', { key: A.key, body: { targets: [{ provider: 'wai-limited', model }, { provider: 'wai', model }] } });
    const g1 = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'e2e-guard', max_tokens: 16, messages: msg('say ok') } });
    const g2 = await call('POST', '/v1/ai/chat/completions', { key: A.key, body: { model: 'e2e-guard', max_tokens: 16, messages: msg('say ok') } });
    check('GUARD: first call uses the limited provider', g1.json?.x_nexura?.attempts?.[0]?.provider === 'wai-limited' && g1.json?.x_nexura?.attempts?.[0]?.status === 'ok', g1.json?.x_nexura?.attempts ?? g1.json);
    check('GUARD: second call skips it locally (nothing sent) and falls back', g2.status === 200 && g2.json?.x_nexura?.attempts?.[0]?.error === 'rate_limited_local' && g2.json?.x_nexura?.attempts?.[1]?.status === 'ok', g2.json?.x_nexura?.attempts ?? g2.json);
    const prov = (await call('GET', '/v1/ai/providers', { key: A.key })).json?.providers?.find((p) => p.name === 'wai');
    check('provider status visible: last_status ok', prov?.last_status === 'ok', prov);
    await call('DELETE', '/v1/ai/routes/e2e-guard', { key: A.key });
    await call('DELETE', '/v1/ai/providers/wai-limited', { key: A.key });
    const logs = await call('GET', '/v1/ai/logs?limit=200', { key: A.key });
    check('PRIVACY: real prompts and answers are not in the log', !logs.text.includes(MARK) && !logs.text.includes('pong'));
    check('log hash chain still verifies after real calls', (await call('GET', '/v1/ai/logs/verify', { key: A.key })).json?.ok === true);
  });

  // ------------------------------------------------------------------------------------------------
  await section('6. Loyalty ledger', async () => {
    const prog = await call('POST', '/v1/loyalty/programs', { key: A.key, body: { name: 'E2E Salon', id: 'e2e-salon' } });
    check('create program => 201', prog.status === 201 && prog.json?.id === 'e2e-salon', prog.json);
    check('duplicate program => 409', (await call('POST', '/v1/loyalty/programs', { key: A.key, body: { name: 'E2E Salon', id: 'e2e-salon' } })).status === 409);
    check('program list shows it', (await call('GET', '/v1/loyalty/programs', { key: A.key })).json?.programs?.some((p) => p.id === 'e2e-salon'));
    const base = '/v1/loyalty/programs/e2e-salon';
    const e1 = await call('POST', `${base}/earn`, { key: A.key, body: { member: 'amina', points: 500, idempotency_key: 'visit-1', reference: 'visit' } });
    check('earn 500', e1.status === 200 && e1.json?.balance === 500, e1.json);
    const e2 = await call('POST', `${base}/earn`, { key: A.key, body: { member: 'amina', points: 500, idempotency_key: 'visit-1', reference: 'visit' } });
    check('retry with the same idempotency_key does NOT double-credit', e2.json?.replayed === true && e2.json?.balance === 500 && e2.json?.entry?.hash === e1.json?.entry?.hash, e2.json);
    check('same key, different amount => 422', (await call('POST', `${base}/earn`, { key: A.key, body: { member: 'amina', points: 999, idempotency_key: 'visit-1', reference: 'visit' } })).status === 422);
    check('redeem 200 => balance 300', (await call('POST', `${base}/redeem`, { key: A.key, body: { member: 'amina', points: 200 } })).json?.balance === 300);
    const over = await call('POST', `${base}/redeem`, { key: A.key, body: { member: 'amina', points: 301 } });
    check('overspend refused: 409 INSUFFICIENT_POINTS', over.status === 409 && over.json?.error?.code === 'INSUFFICIENT_POINTS', over.json);
    check('adjust without a reason => 400', (await call('POST', `${base}/adjust`, { key: A.key, body: { member: 'amina', points: -10 } })).status === 400);
    check('adjust -50 with a reason => 250', (await call('POST', `${base}/adjust`, { key: A.key, body: { member: 'amina', points: -50, reason: 'duplicate visit' } })).json?.balance === 250);
    for (const points of [0, -5, 1.5]) check(`invalid points (${points}) => 400`, (await call('POST', `${base}/earn`, { key: A.key, body: { member: 'amina', points } })).status === 400);
    const mem = await call('GET', `${base}/members/amina`, { key: A.key });
    check('member shows balance, totals and history', mem.json?.balance === 250 && mem.json?.lifetime_earned === 500 && mem.json?.lifetime_redeemed === 250 && mem.json?.recent?.length === 3, mem.json);
    check('unknown program => 404', (await call('GET', '/v1/loyalty/programs/nope', { key: A.key })).status === 404);
    const ver = await call('GET', `${base}/verify`, { key: A.key });
    check('ledger hash chain verifies (3 entries)', ver.json?.ok === true && ver.json?.entries === 3, ver.json);
    const sp = await call('POST', '/v1/loyalty/splits', { key: A.key, body: { amount: 100, parties: [{ id: 'owner', bps: 3334 }, { id: 'stylist', bps: 3333 }, { id: 'platform', bps: 3333 }] } });
    check('revenue split always sums exactly (100 => 34/33/33)', sp.json?.allocations?.map((a) => a.amount).join('/') === '34/33/33', sp.json);
    check('split with bps not adding to 10000 => 400', (await call('POST', '/v1/loyalty/splits', { key: A.key, body: { amount: 100, parties: [{ id: 'a', bps: 5000 }] } })).status === 400);
    const par = await Promise.all(Array.from({ length: 6 }, () => call('POST', `${base}/earn`, { key: A.key, body: { member: 'race', points: 10 } })));
    check('6 parallel earns all land (no lost updates)', par.every((r) => r.status === 200) && (await call('GET', `${base}/members/race`, { key: A.key })).json?.balance === 60, par.map((r) => r.status));
    check('ledger still verifies after the parallel writes', (await call('GET', `${base}/verify`, { key: A.key })).json?.ok === true);
  });

  await section('7. Recommendations', async () => {
    const put = await call('PUT', '/v1/recs/items', { key: A.key, body: { items: [{ id: 'a', tags: ['bongo'] }, { id: 'b', tags: ['bongo'] }, { id: 'c', tags: ['gospel'] }] } });
    check('load 3 items', put.status === 200 && put.json?.items === 3, put.json);
    const ev = await call('POST', '/v1/recs/events', { key: A.key, body: { events: [{ user: 'u1', item: 'a', type: 'like' }, { user: 'u1', item: 'b', type: 'like' }, { user: 'u2', item: 'a', type: 'purchase' }, { user: 'u3', item: 'ghost', type: 'view' }] } });
    check('events accepted; unknown item rejected', ev.json?.accepted === 3 && ev.json?.rejected?.[0]?.item === 'ghost', ev.json);
    const r = await call('GET', '/v1/recs/users/u2?limit=3', { key: A.key });
    check('personalised: u2 bought a => b is recommended', r.json?.personalized === true && r.json?.results?.[0]?.item === 'b', r.json);
    check('...and says why', String(r.json?.results?.[0]?.reason).startsWith('similar_to'));
    check('new user gets popular items', (await call('GET', '/v1/recs/users/stranger', { key: A.key })).json?.personalized === false);
    check('similar items: a => b first', (await call('GET', '/v1/recs/items/a/similar', { key: A.key })).json?.results?.[0]?.item === 'b');
    check('popular list', (await call('GET', '/v1/recs/popular', { key: A.key })).json?.results?.length >= 1);
    check('stats count items and events', (await call('GET', '/v1/recs/stats', { key: A.key })).json?.events === 3);
    check('a different ?space= is a separate catalogue', (await call('GET', '/v1/recs/stats?space=other', { key: A.key })).json?.items === 0);
    check('delete an item', (await call('DELETE', '/v1/recs/items/c', { key: A.key })).status === 200);
    check('similar for a deleted item => 404', (await call('GET', '/v1/recs/items/c/similar', { key: A.key })).status === 404);
    check('bad event type => 400', (await call('POST', '/v1/recs/events', { key: A.key, body: { events: [{ user: 'u', item: 'a', type: 'teleport' }] } })).status === 400);
  });

  await section('8. Usage and invoicing view', async () => {
    const u = await call('GET', '/v1/usage', { key: A.key });
    const get = (p) => u.json?.totals?.find((t) => t.product === p);
    check('developer sees calls per product', get('ai')?.calls > 0 && get('loyalty')?.calls > 0 && get('recs')?.calls > 0, u.json?.totals);
    check('AI tokens are metered as units', get('ai')?.units > 0);
    check('your own meter units are listed', get('meter:seconds')?.units === 12 && get('meter:frames')?.units === 100, u.json?.totals);
    const au = await admin('GET', `/v1/admin/developers/${A.id}/usage?days=7`);
    check('admin sees the same developer usage (for invoicing)', au.status === 200 && au.json?.totals?.some((t) => t.product === 'ai'), au.json);
    check('/v1/usage rejects a bad days value', (await call('GET', '/v1/usage?days=0', { key: A.key })).status === 400);
  });

  await section('9. Quota and isolation (a second developer)', async () => {
    const created = await admin('POST', '/v1/admin/developers', { body: { name: 'E2E Developer B', email: `e2e-${stamp}-b@example.test` } });
    B.id = created.json?.id;
    await admin('PATCH', `/v1/admin/developers/${B.id}`, { body: { kyc: 'verified', sandbox_daily_quota: 3 } });
    B.key = (await admin('POST', `/v1/admin/developers/${B.id}/keys`, { body: { env: 'sandbox' } })).json?.key;
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await call('GET', '/v1/recs/stats', { key: B.key })).status);
    check('sandbox quota: 3 calls pass, the 4th is 429', codes.join(',') === '200,200,200,429', codes);
    const over = await call('GET', '/v1/recs/stats', { key: B.key });
    check('...with a clear QUOTA_EXCEEDED error', over.json?.error?.code === 'QUOTA_EXCEEDED' && over.json?.error?.details?.quota === 3, over.json);
    await admin('PATCH', `/v1/admin/developers/${B.id}`, { body: { sandbox_daily_quota: 1000 } });
    check('raising the quota restores access', (await call('GET', '/v1/recs/stats', { key: B.key })).status === 200);
    check('ISOLATION: B cannot see A\'s loyalty program', (await call('GET', '/v1/loyalty/programs/e2e-salon', { key: B.key })).status === 404);
    check('ISOLATION: B has its own empty AI log chain', (await call('GET', '/v1/ai/logs/head', { key: B.key })).json?.seq === 0);
    check('ISOLATION: B\'s programs list is empty', (await call('GET', '/v1/loyalty/programs', { key: B.key })).json?.programs?.length === 0);
  });

  await section('10. Production environment (separate keys, separate data)', async () => {
    check('mark KYB verified (a manual business check)', (await admin('PATCH', `/v1/admin/developers/${A.id}`, { body: { kyb: 'verified' } })).status === 200);
    const k = await admin('POST', `/v1/admin/developers/${A.id}/keys`, { body: { env: 'production', label: 'e2e-prod' } });
    check('production key issued, starts nx_live_', k.status === 201 && String(k.json?.key).startsWith('nx_live_'), k.json?.error ?? k.status);
    A.prodKey = k.json?.key;
    A.prodKeyId = k.json?.id;
    check('/v1/me shows environment production', (await call('GET', '/v1/me', { key: A.prodKey })).json?.key?.env === 'production');
    const none = await call('POST', '/v1/ai/chat/completions', { key: A.prodKey, body: { model: 'default', messages: msg() } });
    check('production has NO built-in mock: no provider => 400', none.status === 400 && none.json?.error?.code === 'no_provider', none.json);
    check('ISOLATION: sandbox loyalty program is invisible in production', (await call('GET', '/v1/loyalty/programs/e2e-salon', { key: A.prodKey })).status === 404);
    check('production can have its own program', (await call('POST', '/v1/loyalty/programs', { key: A.prodKey, body: { name: 'Prod Program', id: 'prod-one' } })).status === 201);
    if (!skipWorkersAi) {
      const wp = await call('PUT', '/v1/ai/providers/wai', { key: A.prodKey, body: { type: 'workers-ai', models: [model] } });
      if (wp.status === 200) {
        const r = await call('POST', '/v1/ai/chat/completions', { key: A.prodKey, body: { model: `wai/${model}`, max_tokens: 16, messages: msg() } });
        check('production AI call through Workers AI works', r.status === 200 && r.json?.usage?.total_tokens > 0, r.json);
      }
    }
    const totals = (await call('GET', '/v1/usage', { key: A.prodKey })).json?.totals ?? [];
    const prodAi = totals.find((t) => t.env === 'production' && t.product === 'ai');
    const sandboxAi = totals.find((t) => t.env === 'sandbox' && t.product === 'ai');
    check('usage keeps production and sandbox as separate lines (so you can bill them differently)', prodAi && sandboxAi && prodAi.calls !== sandboxAi.calls, totals);
    await admin('PATCH', `/v1/admin/developers/${A.id}`, { body: { kyb: 'rejected' } });
    const blocked = await call('GET', '/v1/me', { key: A.prodKey });
    check('withdrawing KYB blocks the production key at once', blocked.status === 403 && blocked.json?.error?.code === 'KYB_REQUIRED', blocked.json);
    await admin('PATCH', `/v1/admin/developers/${A.id}`, { body: { kyb: 'verified' } });
    check('restoring KYB restores it', (await call('GET', '/v1/me', { key: A.prodKey })).status === 200);
    check('revoke the production key', (await admin('DELETE', `/v1/admin/developers/${A.id}/keys/${A.prodKeyId}`)).status === 200);
    check('a revoked key is dead immediately', (await call('GET', '/v1/me', { key: A.prodKey })).status === 401);
  });

  await section('11. Ramp simulation and Daraja callback (needs API_KEY, ATTESTOR_KEY, CALLBACK_TOKEN)', async () => {
    if (!apiKey) return skip('ramp simulation', 'API_KEY not provided');
    const st = await call('GET', '/v1/selftest', { key: apiKey });
    check('built-in self-test: zero failures', st.status === 200 && st.json?.failed === 0, st.json);
    check('state-machine table is served', (await call('GET', '/v1/fsm', { key: apiKey })).json?.transitions?.length > 20);
    check('scenario list is served', (await call('GET', '/v1/scenarios', { key: apiKey })).json?.scenarios?.length > 0);
    check('a scenario replays', (await call('GET', '/v1/simulate/onramp_happy', { key: apiKey })).status === 200);
    check('the developer key is NOT accepted on ramp routes', (await call('GET', '/v1/fsm', { key: A.key })).status === 401);
    check('faucet needs the admin key (user key refused)', (await call('POST', '/v1/faucet', { key: apiKey, body: { owner: 'e2e', amount: 10 } })).status === 401);
    check('safetyBps above 10000 is refused', (await admin('POST', '/v1/admin/params', { body: { safetyBps: 1_000_000 } })).status === 400);
    check('mintingPaused "false" (a string) is refused', (await admin('POST', '/v1/admin/params', { body: { mintingPaused: 'false' } })).status === 400);
    check('valid params accepted', (await admin('POST', '/v1/admin/params', { body: { safetyBps: 9500, mintingPaused: false } })).status === 200);
    const raw = await fetch(`${baseUrl}/v1/intents`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey }, body: 'null' });
    check('hostile input (null body) => clean 400, no internals', raw.status === 400 && !(await raw.text()).includes('Cannot destructure'));
    const hostile = await call('POST', '/v1/intents/int_1/__proto__', { key: apiKey });
    check('hostile action name => 404, no internals', hostile.status === 404 && !hostile.text.includes('not a function'), hostile.text);
    const owner = `e2e-${stamp}`;
    const rid = `req-${stamp}`;
    const i1 = await call('POST', '/v1/intents', { key: apiKey, body: { kind: 'on_ramp', owner, amount: 100, request_id: rid } });
    const i2 = await call('POST', '/v1/intents', { key: apiKey, body: { kind: 'on_ramp', owner, amount: 100, request_id: rid } });
    check('create intent is idempotent with request_id', i1.status === 201 && i2.json?.id === i1.json?.id && i2.json?.replayed === true, i2.json);
    check('start the intent', (await call('POST', `/v1/intents/${i1.json?.id}/start`, { key: apiKey })).status === 200);
    if (attestorKey) {
      const att = (who) => call('POST', `/v1/intents/${i1.json?.id}/attest`, { headers: { 'x-attestor-key': attestorKey }, body: { attestor: who, outcome: 'confirmed', amount: 100 } });
      check('a user key cannot attest', (await call('POST', `/v1/intents/${i1.json?.id}/attest`, { key: apiKey, body: { attestor: 'A', outcome: 'confirmed', amount: 100 } })).status === 401);
      await att('A');
      const second = await att('B');
      check('two attestors confirm => settled', second.status === 200 && second.json?.intent?.state === 'SETTLED', second.json);
    } else skip('attestation', 'ATTESTOR_KEY not provided');
    check('ledger is readable', (await call('GET', '/v1/ledger', { key: apiKey })).status === 200);
    check('events are readable', (await call('GET', '/v1/events', { key: apiKey })).json?.events?.length > 0);
    if (!callbackToken) return skip('Daraja callback', 'CALLBACK_TOKEN not provided');
    const cb = { Body: { stkCallback: { CheckoutRequestID: `ws_CO_e2e_${stamp}`, ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1 }] } } } };
    check('callback with a WRONG token => 404', (await call('POST', '/v1/callbacks/daraja/stk/wrong-token', { body: cb })).status === 404);
    check('callback WITHOUT a token is not a route', [401, 404].includes((await call('POST', '/v1/callbacks/daraja/stk', { body: cb })).status));
    check('callback with the right token is accepted', (await call('POST', `/v1/callbacks/daraja/stk/${callbackToken}`, { body: cb })).status === 200);
    await call('POST', `/v1/callbacks/daraja/stk/${callbackToken}`, { body: cb });
    const list = (await call('GET', '/v1/callbacks', { key: apiKey })).json?.callbacks?.filter((c) => c.checkoutRequestId === `ws_CO_e2e_${stamp}`);
    check('callbacks are logged separately and the repeat is flagged duplicate', list?.length === 2 && list[0].duplicate === false && list[1].duplicate === true, list);
  });

  await section('12. Real OpenAI SDK (optional)', async () => {
    if (skipSdk) return skip('OpenAI SDK check', 'SKIP_SDK is set');
    let OpenAI;
    try { ({ default: OpenAI } = await import('openai')); } catch { return skip('OpenAI SDK check', 'run "npm install openai" in this folder to enable it'); }
    const client = new OpenAI({ apiKey: A.key, baseURL: `${baseUrl}/v1/ai`, maxRetries: 0 });
    const list = await client.models.list();
    check('SDK: models.list() works', list.data.some((m) => m.id === 'mock/mock-1'));
    const plain = await client.chat.completions.create({ model: 'mock-1', messages: msg('hello sdk') });
    check('SDK: chat.completions.create() works', Boolean(plain.choices[0].message.content));
    const stream = client.chat.completions.stream({ model: 'mock-1', messages: msg('weather?'), tools: [weather], tool_choice: 'required', stream_options: { include_usage: true } });
    const final = await stream.finalChatCompletion();
    check('SDK: a STREAMED tool call is assembled correctly', final.choices[0].message.tool_calls?.[0]?.function?.name === 'get_weather' && final.choices[0].finish_reason === 'tool_calls', final.choices[0]);
    check('SDK: usage arrives with the stream', final.usage?.total_tokens > 0, final.usage);
    let err;
    try { await client.chat.completions.create({ model: 'nope', messages: msg() }); } catch (e) { err = e; }
    check('SDK: errors parse as NotFoundError with a code', err?.status === 404 && err?.code === 'model_not_found', err?.message);
  });

  await section('13. Revocation', async () => {
    check('revoke developer A\'s sandbox key', (await admin('DELETE', `/v1/admin/developers/${A.id}/keys/${A.keyId}`)).status === 200);
    check('the revoked key stops working immediately', (await call('GET', '/v1/me', { key: A.key })).status === 401);
  });

  return summary();

  function summary() {
    const failed = results.filter((r) => !r.ok);
    const skipped = results.filter((r) => r.skipped).length;
    log(`\n${'='.repeat(60)}\n${results.length - skipped - failed.length} passed, ${failed.length} failed, ${skipped} skipped   (${results.length} checks)`);
    if (failed.length) { log('\nFAILED:'); for (const f of failed) log(`  - [${f.section}] ${f.name}`); }
    log(failed.length ? '\nNOT ready: fix the failures above.' : '\nAll checks passed. Test developers were created as e2e-*@example.test (harmless; ask to have them purged).');
    return { results, failed };
  }
}

// ---------------------------------------------------------------------------------------------------
// register: create a fresh developer account and print its key(s) ONCE.
export async function register({ baseUrl, adminKey, name, email, production = false, log = console.log }) {
  const send = async (method, path, body) => {
    const res = await fetch(baseUrl + path, { method, headers: { 'content-type': 'application/json', 'x-admin-key': adminKey }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  };
  const created = await send('POST', '/v1/admin/developers', { name, email });
  if (created.status === 409) throw new Error(`A developer with ${email} already exists. Use a different email (for example you+nexura2@gmail.com).`);
  if (created.status !== 201) throw new Error(`Could not create the developer (HTTP ${created.status}): ${created.text.slice(0, 200)}`);
  const id = created.json.id;
  await send('PATCH', `/v1/admin/developers/${id}`, { kyc: 'verified' });
  const sandbox = await send('POST', `/v1/admin/developers/${id}/keys`, { env: 'sandbox', label: 'owner' });
  const out = { id, name, email, sandbox_key: sandbox.json?.key };
  if (production) {
    await send('PATCH', `/v1/admin/developers/${id}`, { kyb: 'verified' });
    out.production_key = (await send('POST', `/v1/admin/developers/${id}/keys`, { env: 'production', label: 'owner' })).json?.key;
  }
  log('\nDeveloper registered. These keys are shown ONCE. Save them in your password manager now.');
  log('Never paste them into a chat, an email or the repository.\n');
  log(`  developer id : ${out.id}\n  name         : ${out.name}\n  email        : ${out.email}\n  sandbox key  : ${out.sandbox_key}`);
  if (out.production_key) log(`  production key: ${out.production_key}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------
async function main() {
  const [cmd = 'test', ...rest] = process.argv.slice(2);
  const arg = (n) => { const i = rest.indexOf(`--${n}`); return i === -1 ? undefined : rest[i + 1]; };
  const baseUrl = (process.env.NEXURA_URL ?? DEFAULT_URL).replace(/\/+$/, '');
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) { console.error('ADMIN_KEY is not set.\nSet it without showing it on screen:\n  read -rs -p "Admin key: " ADMIN_KEY; export ADMIN_KEY'); process.exit(2); }
  if (cmd === 'register') {
    const name = arg('name');
    const email = arg('email');
    if (!name || !email) { console.error('Usage: node e2e-live.mjs register --name "Your Name" --email you@example.com [--production]'); process.exit(2); }
    try { await register({ baseUrl, adminKey, name, email, production: rest.includes('--production') }); } catch (e) { console.error(`\n${e.message}`); process.exit(1); }
    return;
  }
  console.log(`Testing ${baseUrl}`);
  const { failed } = await runE2E({ baseUrl, adminKey, apiKey: process.env.API_KEY, attestorKey: process.env.ATTESTOR_KEY, callbackToken: process.env.CALLBACK_TOKEN, model: process.env.WORKERS_AI_MODEL || DEFAULT_MODEL, skipWorkersAi: process.env.SKIP_WORKERS_AI === '1', skipSdk: process.env.SKIP_SDK === '1' });
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
