// AI gateway: one endpoint in front of many model providers.
//  - Bring your own keys. Provider keys are stored encrypted (AES-256-GCM) and never returned.
//  - Routes: ordered fallback across providers/models.
//  - Optional exact-match response cache.
//  - Every call is written to a tamper-evident log (hashes only, never prompts or answers).
//  - Sandbox has a free built-in "mock" provider, so nothing needs a key to try it.
// Not supported yet: streaming.
import { ApiError } from './errors.js';
import { sha256Hex, stableStringify, randomToken, encryptSecret, decryptSecret } from './crypto.js';
import * as hashlog from './hashlog.js';
import { meterUnits } from './spine.js';
import { json, cors } from './http.js';
import { SseParser, sseData, SSE_DONE, readWithTimeout } from './aistream.js';
import {
  validateRequest, semantic, textOf, openaiBody, fromOpenAIResponse, toAnthropicRequest, fromAnthropicResponse,
  OpenAIStream, AnthropicStream, Accumulator, usageChunk, toOpenAIResponse,
} from './aiformat.js';

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_PROVIDERS = 10;
const MOCK = { name: 'mock', type: 'mock', models: ['mock-1'] };

const scope = (auth) => `ai:${auth.tenant}`;
const iso = (ctx) => new Date(ctx.now()).toISOString();
// The cache is an optimisation: if it fails (for example KV free-tier limits), the call still works.
const cacheGet = async (ctx, key) => { try { return await ctx.cache.get(key); } catch { return null; } };
const cachePut = async (ctx, key, value, ttl) => { try { await ctx.cache.put(key, value, { ttl }); } catch { /* ignore */ } };

class ProviderFail extends Error {
  constructor(kind, status, message) { super(message); this.kind = kind; this.status = status; }
}
const shouldFallThrough = (e) => e.kind !== 'http' || e.status === 401 || e.status === 403 || e.status === 404 || e.status === 408 || e.status === 429 || e.status >= 500;

function validateBaseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new ApiError(400, 'BAD_REQUEST', 'base_url must be a valid URL'); }
  const h = u.hostname.toLowerCase();
  const privateHost = h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.startsWith('[') ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  if (u.protocol !== 'https:' || privateHost) throw new ApiError(400, 'BAD_REQUEST', 'base_url must be a public https URL');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

const publicProvider = ({ secret, ...rest }) => rest;

async function loadProviders(ctx, auth) {
  const out = [];
  for (const k of await ctx.docs.list(`ai:prov:${auth.tenant}:`, 50)) out.push(await ctx.docs.get(k));
  return out.filter(Boolean).sort((a, b) => (a.created_at + a.name < b.created_at + b.name ? -1 : 1));
}

export async function putProvider(ctx, auth, name, body) {
  if (!NAME.test(name) || name === 'mock') throw new ApiError(400, 'BAD_REQUEST', 'provider name must be lowercase letters, digits, - or _ (and not "mock")');
  if (body.type !== 'openai' && body.type !== 'anthropic') throw new ApiError(400, 'BAD_REQUEST', 'type must be "openai" (any OpenAI-compatible API) or "anthropic"');
  if (typeof body.api_key !== 'string' || !body.api_key.trim() || body.api_key.length > 500) throw new ApiError(400, 'BAD_REQUEST', 'api_key is required');
  if (!Array.isArray(body.models) || !body.models.length || body.models.length > 20 || body.models.some((m) => typeof m !== 'string' || !m || m.length > 100)) throw new ApiError(400, 'BAD_REQUEST', 'models must be a list of 1 to 20 model names');
  if (!ctx.encryptionKey) throw new ApiError(503, 'ENCRYPTION_NOT_CONFIGURED', 'this deployment has no ENCRYPTION_KEY, so provider keys cannot be stored');
  const existing = await ctx.docs.get(`ai:prov:${auth.tenant}:${name}`);
  if (!existing && (await loadProviders(ctx, auth)).length >= MAX_PROVIDERS) throw new ApiError(409, 'LIMIT_REACHED', `at most ${MAX_PROVIDERS} providers per environment`);
  const rec = {
    name, type: body.type, models: body.models,
    base_url: body.type === 'openai' && body.base_url ? validateBaseUrl(body.base_url) : undefined,
    secret: await encryptSecret(body.api_key.trim(), ctx.encryptionKey),
    key_hint: `...${body.api_key.trim().slice(-4)}`,
    created_at: existing?.created_at ?? iso(ctx), updated_at: iso(ctx),
  };
  await ctx.docs.put(`ai:prov:${auth.tenant}:${name}`, rec);
  return publicProvider(rec);
}

export async function listProviders(ctx, auth) {
  const list = (await loadProviders(ctx, auth)).map(publicProvider);
  return auth.env === 'sandbox' ? [{ ...MOCK, builtin: true }, ...list] : list;
}

export async function deleteProvider(ctx, auth, name) {
  if (!(await ctx.docs.get(`ai:prov:${auth.tenant}:${name}`))) throw new ApiError(404, 'PROVIDER_NOT_FOUND', 'no such provider');
  await ctx.docs.delete(`ai:prov:${auth.tenant}:${name}`);
  return { deleted: name };
}

export async function putRoute(ctx, auth, name, body) {
  if (!NAME.test(name)) throw new ApiError(400, 'BAD_REQUEST', 'route name must be lowercase letters, digits, - or _');
  if (!Array.isArray(body.targets) || !body.targets.length || body.targets.length > 8) throw new ApiError(400, 'BAD_REQUEST', 'targets must be a list of 1 to 8 {provider, model}');
  const known = new Set((await loadProviders(ctx, auth)).map((p) => p.name));
  if (auth.env === 'sandbox') known.add('mock');
  for (const t of body.targets) {
    if (!t || typeof t.provider !== 'string' || typeof t.model !== 'string' || !t.model) throw new ApiError(400, 'BAD_REQUEST', 'each target needs provider and model');
    if (!known.has(t.provider)) throw new ApiError(404, 'PROVIDER_NOT_FOUND', `provider "${t.provider}" is not configured`);
  }
  const ttl = body.cache_ttl ?? 0;
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > 86400) throw new ApiError(400, 'BAD_REQUEST', 'cache_ttl must be 0 to 86400 seconds');
  const rec = { name, targets: body.targets.map((t) => ({ provider: t.provider, model: t.model })), cache_ttl: ttl, updated_at: iso(ctx) };
  await ctx.docs.put(`ai:route:${auth.tenant}:${name}`, rec);
  return rec;
}

export async function listRoutes(ctx, auth) {
  const out = [];
  for (const k of await ctx.docs.list(`ai:route:${auth.tenant}:`, 100)) out.push(await ctx.docs.get(k));
  return out.filter(Boolean);
}

export async function deleteRoute(ctx, auth, name) {
  if (!(await ctx.docs.get(`ai:route:${auth.tenant}:${name}`))) throw new ApiError(404, 'ROUTE_NOT_FOUND', 'no such route');
  await ctx.docs.delete(`ai:route:${auth.tenant}:${name}`);
  return { deleted: name };
}

async function resolveTargets(ctx, auth, body) {
  const providers = await loadProviders(ctx, auth);
  if (body.provider !== undefined) {
    const p = body.provider === 'mock' && auth.env === 'sandbox' ? MOCK : providers.find((x) => x.name === body.provider);
    if (!p) throw new ApiError(404, 'PROVIDER_NOT_FOUND', `provider "${body.provider}" is not configured`);
    return { routeName: 'direct', targets: [{ provider: p.name, model: body.model ?? p.models[0] }], cacheTtl: 0 };
  }
  const routeName = body.route ?? 'default';
  const route = await ctx.docs.get(`ai:route:${auth.tenant}:${routeName}`);
  if (route) return { routeName, targets: route.targets, cacheTtl: route.cache_ttl ?? 0 };
  if (routeName !== 'default') throw new ApiError(404, 'ROUTE_NOT_FOUND', `route "${routeName}" does not exist`);
  if (providers.length) return { routeName, targets: providers.map((p) => ({ provider: p.name, model: body.model ?? p.models[0] })), cacheTtl: 0 };
  if (auth.env === 'sandbox') return { routeName, targets: [{ provider: 'mock', model: 'mock-1' }], cacheTtl: 0 };
  throw new ApiError(400, 'NO_PROVIDER', 'no providers configured; add one with PUT /v1/ai/providers/:name');
}

// ---------------------------------------------------------------------------------------------
// Engine shared by POST /v1/ai/chat (Nexura envelope) and POST /v1/ai/chat/completions (OpenAI format).
// Internally everything is the OpenAI chat shape. Nexura never inspects what a call is for.
// ---------------------------------------------------------------------------------------------

const clip = (s) => String(s).slice(0, 200);
const STREAM_IDLE_MS = 60_000; // longest silence allowed between two chunks of a stream
const estimateTokens = (chars) => Math.ceil(chars / 4);
const charsOf = (messages) => messages.reduce((n, m) => n + textOf(m.content).length + (m.tool_calls ?? []).reduce((k, t) => k + t.function.arguments.length, 0), 0);
const hashOfResponse = (message) => sha256Hex(message.tool_calls?.length ? stableStringify({ content: message.content, tool_calls: message.tool_calls }) : message.content ?? '');
const zeroUsage = { input_tokens: 0, output_tokens: 0 };

// ----- built-in mock provider (sandbox): deterministic, supports tools and streaming -----
function mockResult(req, model) {
  const last = [...req.messages].reverse().find((m) => m.role === 'user');
  const said = last ? textOf(last.content) || '[image]' : '';
  const afterTool = req.messages[req.messages.length - 1]?.role === 'tool';
  const forced = req.tools?.length && !afterTool && (req.tool_choice === 'required' || typeof req.tool_choice === 'object');
  const inTok = req.messages.reduce((n, m) => n + textOf(m.content).split(/\s+/).filter(Boolean).length, 0);
  if (forced) {
    const name = typeof req.tool_choice === 'object' ? req.tool_choice.function.name : req.tools[0].function.name;
    const message = { role: 'assistant', content: null, tool_calls: [{ id: 'call_mock_1', type: 'function', function: { name, arguments: '{}' } }] };
    return { message, finish_reason: 'tool_calls', usage: { input_tokens: inTok, output_tokens: 3 } };
  }
  const content = `[mock:${model}] You said: ${said.slice(0, 200)}`;
  return { message: { role: 'assistant', content }, finish_reason: 'stop', usage: { input_tokens: inTok, output_tokens: content.split(/\s+/).length } };
}

function mockStream(req, model) {
  const r = mockResult(req, model);
  const id = 'chatcmpl-mock';
  const mk = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }] });
  const events = [mk({ role: 'assistant', content: '' })];
  if (r.message.tool_calls) events.push(mk({ tool_calls: [{ index: 0, id: r.message.tool_calls[0].id, type: 'function', function: { name: r.message.tool_calls[0].function.name, arguments: '' } }] }), mk({ tool_calls: [{ index: 0, function: { arguments: r.message.tool_calls[0].function.arguments } }] }));
  else for (const w of r.message.content.split(/(?<= )/)) events.push(mk({ content: w }));
  events.push(mk({}, r.finish_reason), { id, object: 'chat.completion.chunk', created: 0, model, choices: [], usage: { prompt_tokens: r.usage.input_tokens, completion_tokens: r.usage.output_tokens, total_tokens: r.usage.input_tokens + r.usage.output_tokens } });
  const body = new ReadableStream({
    async start(c) { for (const e of events) { c.enqueue(sseData(e)); await Promise.resolve(); } c.enqueue(SSE_DONE); c.close(); },
  });
  return new Response(body, { status: 200 });
}

// ----- upstream request for a real provider -----
function upstream(p, secret, model, req, stream) {
  if (p.type === 'openai') {
    return { url: `${p.base_url ?? 'https://api.openai.com/v1'}/chat/completions`, headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: openaiBody(req, model, { stream }) };
  }
  return { url: 'https://api.anthropic.com/v1/messages', headers: { 'content-type': 'application/json', 'x-api-key': secret, 'anthropic-version': '2023-06-01' }, body: toAnthropicRequest(req, model, { stream }) };
}

async function callProvider(ctx, p, secret, { model, req }) {
  if (p.type === 'mock') return mockResult(req, model);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ctx.timeoutMs ?? 30_000);
  try {
    const u = upstream(p, secret, model, req, false);
    const res = await ctx.fetch(u.url, { method: 'POST', signal: ctl.signal, headers: u.headers, body: JSON.stringify(u.body) });
    if (!res.ok) { await res.text().catch(() => ''); throw new ProviderFail('http', res.status, `provider returned HTTP ${res.status}`); }
    const r = (p.type === 'openai' ? fromOpenAIResponse : fromAnthropicResponse)(await res.json());
    if (!r) throw new ProviderFail('http', 502, 'malformed provider response');
    return r;
  } catch (e) {
    if (e instanceof ProviderFail) throw e;
    if (e instanceof ApiError) throw e;
    throw new ProviderFail(e?.name === 'AbortError' ? 'timeout' : 'network', 0, clip(e?.message ?? e));
  } finally {
    clearTimeout(timer);
  }
}

// Open an upstream stream and read until the first translated chunk exists. Anything that goes wrong
// before that is a normal failure (the caller may fall back to the next target).
async function openStream(ctx, p, secret, { model, req, ac }) {
  const ttfb = ctx.timeoutMs ?? 30_000;
  const timer = setTimeout(() => ac.abort(), ttfb);
  try {
    let res;
    if (p.type === 'mock') res = mockStream(req, model);
    else {
      const u = upstream(p, secret, model, req, true);
      res = await ctx.fetch(u.url, { method: 'POST', signal: ac.signal, headers: u.headers, body: JSON.stringify(u.body) });
      if (!res.ok) { await res.text().catch(() => ''); throw new ProviderFail('http', res.status, `provider returned HTTP ${res.status}`); }
    }
    if (!res.body) throw new ProviderFail('network', 0, 'provider sent no body');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const parser = new SseParser();
    const translator = p.type === 'anthropic' ? new AnthropicStream(model) : new OpenAIStream();
    const first = [];
    try {
      while (!first.length) {
        const r = await readWithTimeout(reader, ttfb);
        if (r.done) { for (const ev of parser.flush()) first.push(...translator.feed(ev)); break; }
        for (const ev of parser.push(dec.decode(r.value, { stream: true }))) first.push(...translator.feed(ev));
      }
    } catch (e) {
      reader.cancel().catch(() => {});
      if (e?.upstream) throw new ProviderFail('http', 502, 'provider reported an error before streaming');
      throw e;
    }
    if (!first.length) { reader.cancel().catch(() => {}); throw new ProviderFail('network', 0, 'stream ended before any data'); }
    return { reader, dec, parser, translator, first };
  } catch (e) {
    if (e instanceof ProviderFail) throw e;
    throw new ProviderFail(e?.name === 'AbortError' || e?.name === 'TimeoutError' ? 'timeout' : 'network', 0, clip(e?.message ?? e));
  } finally {
    clearTimeout(timer);
  }
}

async function providerMap(ctx, auth) {
  const providers = new Map((await loadProviders(ctx, auth)).map((p) => [p.name, p]));
  if (auth.env === 'sandbox') providers.set('mock', MOCK);
  return providers;
}

// Try each target in order. `attempt(p, t, secret)` does the work for one target.
async function tryTargets(ctx, auth, targets, attempt) {
  const providers = await providerMap(ctx, auth);
  const attempts = [];
  let rejected = null;
  for (const t of targets) {
    const p = providers.get(t.provider);
    if (!p) { attempts.push({ provider: t.provider, model: t.model, error: 'provider_missing' }); continue; }
    try {
      const secret = p.type === 'mock' ? null : await decryptSecret(p.secret, ctx.encryptionKey ?? '');
      const value = await attempt(p, t, secret);
      attempts.push({ provider: p.name, model: t.model, status: 'ok' });
      return { ok: { p, t, value }, attempts };
    } catch (e) {
      if (e instanceof ApiError) throw e; // a bad request detected while translating is not a provider failure
      if (e instanceof ProviderFail) {
        attempts.push({ provider: p.name, model: t.model, error: e.kind === 'http' ? `http_${e.status}` : e.kind });
        if (!shouldFallThrough(e)) { rejected = e; break; }
      } else {
        attempts.push({ provider: p.name, model: t.model, error: 'key_unavailable' });
      }
    }
  }
  return { ok: null, attempts, rejected };
}

async function logFailure(ctx, auth, s, attempts, rejected) {
  await hashlog.append(ctx.db, scope(auth), { call_id: s.callId, route: s.routeName, provider: null, model: null, cached: false, status: 'error', latency_ms: ctx.now() - s.t0, usage: zeroUsage, request_hash: s.requestHash, response_hash: null, attempts: attempts.length }, ctx.now);
  if (rejected) throw new ApiError(400, 'PROVIDER_REJECTED', `the provider rejected the request (HTTP ${rejected.status}); fix the request, retrying will not help`, { attempts });
  throw new ApiError(502, 'ALL_PROVIDERS_FAILED', 'every provider on this route failed', { attempts });
}

// Shared setup: validate, resolve the route, hash the request.
async function prepare(ctx, auth, body, selector) {
  const req = validateRequest(body);
  const { routeName, targets, cacheTtl } = await resolveTargets(ctx, auth, selector);
  return { req, routeName, targets, cacheTtl, t0: ctx.now(), callId: `call_${randomToken(9)}`, requestHash: await sha256Hex(stableStringify(semantic(req))), selector };
}

// Non-streaming call. Returns a plain result; the two public endpoints shape it differently.
async function execute(ctx, auth, s, cacheOverride) {
  const { req, routeName, targets, cacheTtl } = s;
  const ttl = cacheOverride === false ? 0 : cacheOverride === true ? cacheTtl || 3600 : cacheTtl;
  const cacheKey = `ai:cache:${auth.tenant}:${await sha256Hex(stableStringify({ routeName, targets, ...semantic(req) }))}`;

  if (ttl > 0) {
    const hit = await cacheGet(ctx, cacheKey);
    if (hit) {
      const message = hit.message ?? { role: 'assistant', content: hit.content ?? '' };
      const entry = await hashlog.append(ctx.db, scope(auth), { call_id: s.callId, route: routeName, provider: hit.provider, model: hit.model, cached: true, status: 'ok', latency_ms: ctx.now() - s.t0, usage: zeroUsage, request_hash: s.requestHash, response_hash: await hashOfResponse(message), attempts: 0 }, ctx.now);
      return { callId: s.callId, routeName, provider: hit.provider, model: hit.model, message, finish_reason: hit.finish_reason, usage: zeroUsage, cached: true, latency: ctx.now() - s.t0, attempts: [], log: { seq: entry.seq, hash: entry.hash } };
    }
  }

  const { ok, attempts, rejected } = await tryTargets(ctx, auth, targets, (p, t, secret) => callProvider(ctx, p, secret, { model: t.model, req }));
  if (!ok) return logFailure(ctx, auth, s, attempts, rejected);
  const { p, t, value: r } = ok;
  if (ttl > 0) await cachePut(ctx, cacheKey, { provider: p.name, model: t.model, message: r.message, finish_reason: r.finish_reason }, ttl);
  const latency = ctx.now() - s.t0;
  const entry = await hashlog.append(ctx.db, scope(auth), { call_id: s.callId, route: routeName, provider: p.name, model: t.model, cached: false, status: 'ok', latency_ms: latency, usage: r.usage, request_hash: s.requestHash, response_hash: await hashOfResponse(r.message), attempts: attempts.length }, ctx.now);
  await meterUnits(ctx, auth, 'ai', r.usage.input_tokens + r.usage.output_tokens);
  return { callId: s.callId, routeName, provider: p.name, model: t.model, message: r.message, finish_reason: r.finish_reason, usage: r.usage, cached: false, latency, attempts, log: { seq: entry.seq, hash: entry.hash } };
}

// Streaming call. Falls back to the next target only until the first chunk is ready; after that the
// target is committed. Logging and metering happen once, after the stream ends, errors, or the client leaves.
async function executeStream(ctx, auth, s) {
  const { req, routeName, targets } = s;
  const { ok, attempts, rejected } = await tryTargets(ctx, auth, targets, async (p, t, secret) => {
    const ac = new AbortController();
    try { return { ...(await openStream(ctx, p, secret, { model: t.model, req, ac })), ac }; } catch (e) { ac.abort(); throw e; }
  });
  if (!ok) return logFailure(ctx, auth, s, attempts, rejected);
  const { p, t, value: opened } = ok;
  const { reader, dec, parser, translator, first } = opened;
  const upstreamAc = opened.ac;
  const enc = new TextEncoder();
  const acc = new Accumulator();
  let finalized = false;
  let closed = false; // set once the stream is over or the client has left

  const finalize = async (status) => {
    if (finalized) return;
    finalized = true;
    try {
      const calls = acc.toolCalls();
      const estOut = estimateTokens(acc.text.length + calls.reduce((n, c) => n + c.arguments.length, 0));
      const provided = translator.usage;
      const usage = provided ? { input_tokens: provided.input_tokens, output_tokens: Math.max(provided.output_tokens, status === 'ok' ? 0 : estOut) } : { input_tokens: estimateTokens(charsOf(req.messages)), output_tokens: estOut };
      const message = { role: 'assistant', content: acc.text || null, ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })) } : {}) };
      await hashlog.append(ctx.db, scope(auth), { call_id: s.callId, route: routeName, provider: p.name, model: t.model, cached: false, status, stream: true, latency_ms: ctx.now() - s.t0, usage, usage_source: provided ? 'provider' : 'estimated', request_hash: s.requestHash, response_hash: await hashOfResponse(message), attempts: attempts.length }, ctx.now);
      await meterUnits(ctx, auth, 'ai', usage.input_tokens + usage.output_tokens);
    } catch (e) {
      console.error('stream finalize failed', e);
    }
  };
  const later = (status) => ctx.waitUntil(finalize(status));

  // Returns how many chunks were actually sent to the client.
  const send = (controller, chunks) => {
    let sent = 0;
    for (const c of chunks) {
      acc.add(c);
      if (c.choices?.length === 0 && c.usage) { if (!req.include_usage) continue; } // usage-only chunk: forward only if the client asked
      controller.enqueue(sseData(c));
      sent++;
    }
    return sent;
  };

  const body = new ReadableStream({
    start(controller) { send(controller, first); },
    // A ReadableStream only calls pull() again after we enqueue something, so keep reading until we
    // have sent at least one chunk (an upstream read can yield nothing to forward) or the stream ends.
    async pull(controller) {
      for (;;) {
        if (closed) return;
        try {
          const r = await readWithTimeout(reader, STREAM_IDLE_MS);
          if (closed) return; // the client left while we were waiting
          if (r.done) {
            const tail = parser.flush().flatMap((ev) => translator.feed(ev));
            send(controller, [...tail, ...translator.finish()]);
            if (req.include_usage && p.type === 'anthropic') controller.enqueue(sseData(usageChunk(acc.id ?? translator.id, t.model, translator.usage)));
            controller.enqueue(SSE_DONE);
            closed = true;
            controller.close();
            later('ok');
            return;
          }
          if (send(controller, parser.push(dec.decode(r.value, { stream: true })).flatMap((ev) => translator.feed(ev))) > 0) return;
        } catch (e) {
          if (closed) return;
          closed = true;
          upstreamAc.abort();
          reader.cancel().catch(() => {});
          controller.enqueue(sseData({ error: { message: 'the upstream stream failed', type: 'upstream_error', code: 'stream_interrupted' } }));
          controller.close();
          later('error');
          return;
        }
      }
    },
    cancel() { // the client went away: stop paying for tokens nobody will read
      closed = true;
      upstreamAc.abort();
      reader.cancel().catch(() => {});
      later('client_closed');
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', 'x-nexura-call-id': s.callId, 'x-nexura-route': routeName, 'x-nexura-provider': p.name, ...cors() } });
}

const nexuraHeaders = (r) => ({ 'x-nexura-call-id': r.callId, 'x-nexura-route': r.routeName, 'x-nexura-provider': r.provider, 'x-nexura-cached': String(r.cached) });

// POST /v1/ai/chat : Nexura envelope (unchanged contract; now also accepts tools and multi-part content).
export async function chat(ctx, auth, body) {
  if (body.stream === true) throw new ApiError(400, 'BAD_REQUEST', 'streaming is available on POST /v1/ai/chat/completions');
  const s = await prepare(ctx, auth, body, body);
  const r = await execute(ctx, auth, s, body.cache);
  return {
    id: r.callId, route: r.routeName, provider: r.provider, model: r.model,
    content: r.message.content ?? '', ...(r.message.tool_calls ? { tool_calls: r.message.tool_calls } : {}),
    finish_reason: r.finish_reason, usage: r.usage, cached: r.cached, latency_ms: r.latency, attempts: r.attempts, log: r.log,
  };
}

// Which route or provider/model a "model" string means on the OpenAI-compatible endpoint.
async function selectorFor(ctx, auth, model) {
  if (typeof model !== 'string' || !model || model === 'default') return { route: 'default' };
  if (await ctx.docs.get(`ai:route:${auth.tenant}:${model}`)) return { route: model };
  const slash = model.indexOf('/');
  if (slash > 0) return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
  if (auth.env === 'sandbox' && model.startsWith('mock')) return { provider: 'mock', model };
  throw new ApiError(404, 'MODEL_NOT_FOUND', `model "${model}" is not a route or a provider/model; use a route name, "provider/model", or "default"`);
}

// POST /v1/ai/chat/completions : standard OpenAI chat completions, streaming or not.
export async function completions(ctx, auth, body) {
  const selector = await selectorFor(ctx, auth, body.model);
  const s = await prepare(ctx, auth, body, selector);
  if (s.req.stream) return executeStream(ctx, auth, s);
  const r = await execute(ctx, auth, s, undefined);
  const out = toOpenAIResponse({ id: `chatcmpl-${r.callId}`, model: r.model, message: r.message, finish_reason: r.finish_reason, usage: r.usage, extra: { route: r.routeName, provider: r.provider, cached: r.cached, attempts: r.attempts, log: r.log } });
  return json(out, 200, nexuraHeaders(r));
}

// GET /v1/ai/models : OpenAI-style list plus which providers and routes exist. Never returns secrets.
export async function models(ctx, auth) {
  const providers = await listProviders(ctx, auth);
  const routes = await listRoutes(ctx, auth);
  const usedBy = (provider, model) => routes.filter((r) => r.targets.some((t) => t.provider === provider && t.model === model)).map((r) => r.name);
  return {
    object: 'list',
    data: [
      ...routes.map((r) => ({ id: r.name, object: 'model', created: 0, owned_by: 'nexura-route', targets: r.targets, cache_ttl: r.cache_ttl })),
      ...providers.flatMap((p) => p.models.map((m) => ({ id: `${p.name}/${m}`, object: 'model', created: 0, owned_by: p.name, routes: usedBy(p.name, m) }))),
    ],
    providers: providers.map((p) => ({ name: p.name, type: p.type, builtin: p.builtin === true, base_url: p.base_url, models: p.models.map((m) => ({ id: m, routes: usedBy(p.name, m) })) })),
    routes: routes.map((r) => ({ name: r.name, targets: r.targets, cache_ttl: r.cache_ttl })),
  };
}

export const logs = (ctx, auth, limit) => hashlog.read(ctx.db, scope(auth), { limit });
export const logHead = (ctx, auth) => hashlog.head(ctx.db, scope(auth));
export const verifyLogs = (ctx, auth) => hashlog.verify(ctx.db, scope(auth));
