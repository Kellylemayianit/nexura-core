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
import { meterUnits, meterCustom, unmeterCall } from './spine.js';
import { json, cors } from './http.js';
import { SseParser, sseData, SSE_DONE, readWithTimeout } from './aistream.js';
import {
  validateRequest, semantic, textOf, openaiBody, fromOpenAIResponse, toAnthropicRequest, fromAnthropicResponse,
  OpenAIStream, AnthropicStream, WorkersAIStream, Accumulator, usageChunk, toOpenAIResponse,
  workersAIInput, fromWorkersAI, estimateTokens, charsOf,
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
  constructor(kind, status, message, retryAfter = null) { super(message); this.kind = kind; this.status = status; this.retryAfter = retryAfter; }
}
// Retry-After is either seconds or an HTTP date. Result is milliseconds, capped at one hour.
function retryAfterMs(res, now) {
  const v = res?.headers?.get?.('retry-after');
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.min(Math.max(n, 0), 3600) * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.min(Math.max(t - now, 0), 3_600_000) : null;
}
const timeoutOf = (ctx, p) => p.timeout_ms ?? ctx.timeoutMs ?? 30_000;
const isOpenAI = (p) => p.type === 'openai' || p.type === 'google';
const GOOGLE_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai'; // Google's OpenAI-compatible endpoint
const PROVIDER_TYPES = ['openai', 'anthropic', 'google', 'workers-ai'];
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

const publicProvider = ({ secret, ...rest }, now) => ({ ...rest, cooldown_until: rest.cooldown_until && rest.cooldown_until > now ? new Date(rest.cooldown_until).toISOString() : null });

async function loadProviders(ctx, auth) {
  const out = [];
  for (const k of await ctx.docs.list(`ai:prov:${auth.tenant}:`, 50)) out.push(await ctx.docs.get(k));
  return out.filter(Boolean).sort((a, b) => (a.created_at + a.name < b.created_at + b.name ? -1 : 1));
}

const intIn = (v, lo, hi, what) => {
  if (v === undefined || v === null) return undefined;
  if (!Number.isInteger(v) || v < lo || v > hi) throw new ApiError(400, 'BAD_REQUEST', `${what} must be an integer from ${lo} to ${hi}`);
  return v;
};

export async function putProvider(ctx, auth, name, body) {
  if (!NAME.test(name) || name === 'mock') throw new ApiError(400, 'BAD_REQUEST', 'provider name must be lowercase letters, digits, - or _ (and not "mock")');
  if (!PROVIDER_TYPES.includes(body.type)) throw new ApiError(400, 'BAD_REQUEST', `type must be one of: ${PROVIDER_TYPES.join(', ')} ("openai" works with any OpenAI-compatible API)`);
  const keyless = body.type === 'workers-ai';
  if (keyless && body.api_key !== undefined) throw new ApiError(400, 'BAD_REQUEST', 'workers-ai needs no api_key: it uses the AI binding of this deployment');
  if (!keyless && (typeof body.api_key !== 'string' || !body.api_key.trim() || body.api_key.length > 500)) throw new ApiError(400, 'BAD_REQUEST', 'api_key is required');
  if (!Array.isArray(body.models) || !body.models.length || body.models.length > 20 || body.models.some((m) => typeof m !== 'string' || !m || m.length > 100)) throw new ApiError(400, 'BAD_REQUEST', 'models must be a list of 1 to 20 model names');
  if (keyless && !ctx.ai) throw new ApiError(503, 'WORKERS_AI_NOT_CONFIGURED', 'this deployment has no AI binding (add "ai": {"binding": "AI"} to wrangler.jsonc)');
  if (!keyless && !ctx.encryptionKey) throw new ApiError(503, 'ENCRYPTION_NOT_CONFIGURED', 'this deployment has no ENCRYPTION_KEY, so provider keys cannot be stored');
  const limits = {
    rpm: intIn(body.rpm, 1, 1_000_000, 'rpm'), rpd: intIn(body.rpd, 1, 100_000_000, 'rpd'),
    timeout_ms: intIn(body.timeout_ms, 1000, 120_000, 'timeout_ms'), idle_timeout_ms: intIn(body.idle_timeout_ms, 1000, 300_000, 'idle_timeout_ms'),
  };
  const existing = await ctx.docs.get(`ai:prov:${auth.tenant}:${name}`);
  if (!existing && (await loadProviders(ctx, auth)).length >= MAX_PROVIDERS) throw new ApiError(409, 'LIMIT_REACHED', `at most ${MAX_PROVIDERS} providers per environment`);
  const rec = {
    name, type: body.type, models: body.models,
    base_url: body.type === 'openai' && body.base_url ? validateBaseUrl(body.base_url) : undefined,
    ...(keyless ? {} : { secret: await encryptSecret(body.api_key.trim(), ctx.encryptionKey), key_hint: `...${body.api_key.trim().slice(-4)}` }),
    ...limits,
    last_status: existing?.last_status ?? null, last_status_at: existing?.last_status_at ?? null, cooldown_until: existing?.cooldown_until ?? null,
    created_at: existing?.created_at ?? iso(ctx), updated_at: iso(ctx),
  };
  await ctx.docs.put(`ai:prov:${auth.tenant}:${name}`, rec);
  return publicProvider(rec, ctx.now());
}

export async function listProviders(ctx, auth) {
  const list = (await loadProviders(ctx, auth)).map((p) => publicProvider(p, ctx.now()));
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
  if (isOpenAI(p)) {
    const base = p.type === 'google' ? GOOGLE_BASE : p.base_url ?? 'https://api.openai.com/v1';
    return { url: `${base}/chat/completions`, headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: openaiBody(req, model, { stream }) };
  }
  return { url: 'https://api.anthropic.com/v1/messages', headers: { 'content-type': 'application/json', 'x-api-key': secret, 'anthropic-version': '2023-06-01' }, body: toAnthropicRequest(req, model, { stream }) };
}

async function callWorkersAI(ctx, p, { model, req }) {
  if (!ctx.ai) throw new ProviderFail('network', 0, 'the Workers AI binding is not configured');
  let timer;
  try {
    const out = await Promise.race([
      ctx.ai.run(model, workersAIInput(req, model, { stream: false })),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutOf(ctx, p)); }),
    ]);
    const r = fromWorkersAI(out, req);
    if (!r) throw new ProviderFail('http', 502, 'malformed Workers AI response');
    return r;
  } catch (e) {
    if (e instanceof ProviderFail) throw e;
    throw new ProviderFail(e?.name === 'TimeoutError' ? 'timeout' : 'network', 0, clip(e?.message ?? e));
  } finally {
    clearTimeout(timer);
  }
}

async function callProvider(ctx, p, secret, { model, req }) {
  if (p.type === 'mock') return mockResult(req, model);
  if (p.type === 'workers-ai') return callWorkersAI(ctx, p, { model, req });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutOf(ctx, p));
  try {
    const u = upstream(p, secret, model, req, false);
    const res = await ctx.fetch(u.url, { method: 'POST', signal: ctl.signal, headers: u.headers, body: JSON.stringify(u.body) });
    if (!res.ok) { await res.text().catch(() => ''); throw new ProviderFail('http', res.status, `provider returned HTTP ${res.status}`, retryAfterMs(res, ctx.now())); }
    const r = (isOpenAI(p) ? fromOpenAIResponse : fromAnthropicResponse)(await res.json());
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
  const ttfb = timeoutOf(ctx, p);
  const timer = setTimeout(() => ac.abort(), ttfb);
  try {
    let res;
    if (p.type === 'mock') res = mockStream(req, model);
    else if (p.type === 'workers-ai') {
      if (!ctx.ai) throw new ProviderFail('network', 0, 'the Workers AI binding is not configured');
      let t2;
      const out = await Promise.race([
        ctx.ai.run(model, workersAIInput(req, model, { stream: true })),
        new Promise((_, reject) => { t2 = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ttfb); }),
      ]).finally(() => clearTimeout(t2));
      if (!(out instanceof ReadableStream)) throw new ProviderFail('http', 502, 'Workers AI did not return a stream');
      res = { body: out };
    } else {
      const u = upstream(p, secret, model, req, true);
      const send = (body) => ctx.fetch(u.url, { method: 'POST', signal: ac.signal, headers: u.headers, body: JSON.stringify(body) });
      let r = await send(u.body);
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        // Some OpenAI-compatible APIs reject stream_options. Retry once without it (usage is then estimated).
        if (r.status === 400 && u.body.stream_options && /stream_options|include_usage/i.test(text)) {
          const { stream_options: _drop, ...rest } = u.body;
          r = await send(rest);
          if (!r.ok) { await r.text().catch(() => ''); throw new ProviderFail('http', r.status, `provider returned HTTP ${r.status}`, retryAfterMs(r, ctx.now())); }
        } else {
          throw new ProviderFail('http', r.status, `provider returned HTTP ${r.status}`, retryAfterMs(r, ctx.now()));
        }
      }
      res = r;
    }
    if (!res.body) throw new ProviderFail('network', 0, 'provider sent no body');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const parser = new SseParser();
    const translator = p.type === 'anthropic' ? new AnthropicStream(model) : p.type === 'workers-ai' ? new WorkersAIStream(model) : new OpenAIStream();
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

// ---- provider guards: local rpm/rpd limits (atomic) and cool-down after a 429 ----
// Only providers that set rpm/rpd cost any extra database writes. Cool-down and last_status live in the provider
// record we already read, and are written only when they change.
async function takeSlot(ctx, auth, provider, kind, bucket, limit) {
  const row = await ctx.db.prepare(
    'INSERT INTO ai_limits (tenant, provider, kind, bucket, count) VALUES (?, ?, ?, ?, 1) ON CONFLICT (tenant, provider, kind, bucket) DO UPDATE SET count = count + 1 WHERE count < ? RETURNING count',
  ).bind(auth.tenant, provider, kind, bucket, limit).first();
  if (row?.count === 1) { // first call of a new window: tidy old windows
    ctx.waitUntil(ctx.db.prepare('DELETE FROM ai_limits WHERE tenant = ? AND provider = ? AND kind = ? AND bucket < ?').bind(auth.tenant, provider, kind, bucket - 1).run());
  }
  return row;
}

// null = go ahead, otherwise {retryAfter} in seconds.
async function guard(ctx, auth, p) {
  const now = ctx.now();
  if (p.cooldown_until && p.cooldown_until > now) return { retryAfter: Math.ceil((p.cooldown_until - now) / 1000) };
  if (p.rpm) {
    const bucket = Math.floor(now / 60_000);
    if (!(await takeSlot(ctx, auth, p.name, 'm', bucket, p.rpm))) return { retryAfter: Math.ceil(((bucket + 1) * 60_000 - now) / 1000) };
  }
  if (p.rpd) {
    const bucket = Math.floor(now / 86_400_000);
    if (!(await takeSlot(ctx, auth, p.name, 'd', bucket, p.rpd))) return { retryAfter: Math.ceil(((bucket + 1) * 86_400_000 - now) / 1000) };
  }
  return null;
}

async function noteResult(ctx, auth, p, status, retryAfter) {
  const cooldown = status === 'http_429' ? ctx.now() + (retryAfter ?? 30_000) : null; // honours Retry-After, else 30 s
  const changed = p.last_status !== status || (status === 'ok' ? Boolean(p.cooldown_until) : cooldown !== null);
  if (!changed) return;
  Object.assign(p, { last_status: status, last_status_at: iso(ctx), cooldown_until: cooldown });
  try { await ctx.docs.put(`ai:prov:${auth.tenant}:${p.name}`, p); } catch { /* status is informational */ }
}

// Try each target in order. `attempt(p, t, secret)` does the work for one target.
async function tryTargets(ctx, auth, targets, attempt) {
  const providers = await providerMap(ctx, auth);
  const attempts = [];
  let rejected = null;
  let sent = false;
  let wait = Infinity;
  for (const t of targets) {
    const p = providers.get(t.provider);
    if (!p) { attempts.push({ provider: t.provider, model: t.model, error: 'provider_missing' }); continue; }
    const g = p.type === 'mock' ? null : await guard(ctx, auth, p);
    if (g) { attempts.push({ provider: p.name, model: t.model, error: 'rate_limited_local' }); wait = Math.min(wait, g.retryAfter); continue; } // never sent
    sent = true;
    try {
      const secret = p.type === 'mock' || p.type === 'workers-ai' ? null : await decryptSecret(p.secret, ctx.encryptionKey ?? '');
      const value = await attempt(p, t, secret);
      attempts.push({ provider: p.name, model: t.model, status: 'ok' });
      if (p.type !== 'mock') await noteResult(ctx, auth, p, 'ok');
      return { ok: { p, t, value }, attempts };
    } catch (e) {
      if (e instanceof ApiError) throw e; // a bad request detected while translating is not a provider failure
      if (e instanceof ProviderFail) {
        const label = e.kind === 'http' ? `http_${e.status}` : e.kind;
        attempts.push({ provider: p.name, model: t.model, error: label });
        await noteResult(ctx, auth, p, label, e.retryAfter);
        if (!shouldFallThrough(e)) { rejected = e; break; }
      } else {
        attempts.push({ provider: p.name, model: t.model, error: 'key_unavailable' });
      }
    }
  }
  return { ok: null, attempts, rejected, limited: !sent && Number.isFinite(wait) ? { retryAfter: wait } : null };
}

async function logFailure(ctx, auth, s, attempts, rejected, limited) {
  await hashlog.append(ctx.db, scope(auth), { call_id: s.callId, route: s.routeName, provider: null, model: null, cached: false, status: 'error', latency_ms: ctx.now() - s.t0, usage: zeroUsage, request_hash: s.requestHash, response_hash: null, attempts: attempts.length }, ctx.now);
  if (limited) throw new ApiError(429, 'RATE_LIMITED_LOCAL', 'every provider on this route is at its limit or cooling down; nothing was sent. Retry later.', { attempts, retry_after: limited.retryAfter });
  if (rejected) throw new ApiError(400, 'PROVIDER_REJECTED', `the provider rejected the request (HTTP ${rejected.status}); fix the request, retrying will not help`, { attempts });
  throw new ApiError(502, 'ALL_PROVIDERS_FAILED', 'every provider on this route failed', { attempts });
}

// x-nexura-meter: "label=amount[,label=amount]" (max 3). The caller meters its own units; Nexura gives them no meaning.
function parseMeter(value) {
  if (value === null || value === undefined || value === '') return [];
  const parts = value.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length > 3) throw new ApiError(400, 'BAD_REQUEST', 'x-nexura-meter takes at most 3 label=amount pairs');
  return parts.map((part) => {
    const m = part.match(/^([a-z][a-z0-9_-]{0,23})=(\d+(?:\.\d+)?)$/);
    const amount = m ? Math.round(Number(m[2])) : NaN;
    if (!m || amount > 1_000_000_000) throw new ApiError(400, 'BAD_REQUEST', 'x-nexura-meter must look like label=amount (for example seconds=12.5); label: lowercase letters, digits, - _; amount up to 1,000,000,000');
    return { label: m[1], amount };
  });
}

// Shared setup: validate, resolve the route, hash the request.
async function prepare(ctx, auth, body, selector, headers, endpoint) {
  const meter = parseMeter(headers?.get('x-nexura-meter'));
  const req = validateRequest(body);
  const { routeName, targets, cacheTtl } = await resolveTargets(ctx, auth, selector);
  const requestHash = await sha256Hex(stableStringify(semantic(req)));
  const fingerprint = await sha256Hex(stableStringify({ endpoint, selector, requestHash, cache: body.cache ?? null }));
  return { req, routeName, targets, cacheTtl, t0: ctx.now(), callId: `call_${randomToken(9)}`, requestHash, selector, meter, fingerprint };
}

// ---- Idempotency-Key: a retry returns the stored result and is not run, logged or metered again ----
// Non-streaming only. The stored answer is encrypted at rest and expires (default 10 minutes).
async function idempotent(ctx, auth, headers, s, run) {
  const raw = headers?.get('idempotency-key');
  if (raw === null || raw === undefined) return run();
  if (s.req.stream) throw new ApiError(400, 'BAD_REQUEST', 'Idempotency-Key is not supported on streaming requests');
  if (!/^[\x21-\x7e]{1,255}$/.test(raw)) throw new ApiError(400, 'BAD_REQUEST', 'Idempotency-Key must be 1 to 255 visible characters');
  if (!ctx.encryptionKey) throw new ApiError(503, 'ENCRYPTION_NOT_CONFIGURED', 'this deployment has no ENCRYPTION_KEY, so idempotent results cannot be stored');
  const key = await sha256Hex(raw);
  const now = ctx.now();
  const mine = await ctx.db.prepare(
    `INSERT INTO ai_idem (tenant, idem_key, req, state, result, expires) VALUES (?, ?, ?, 'pending', NULL, ?)
     ON CONFLICT (tenant, idem_key) DO UPDATE SET req = excluded.req, state = 'pending', result = NULL, expires = excluded.expires WHERE ai_idem.expires <= ? RETURNING state`,
  ).bind(auth.tenant, key, s.fingerprint, now + (ctx.idempotencyTtl ?? 600) * 1000, now).first();
  if (!mine) {
    const row = await ctx.db.prepare('SELECT req, state, result FROM ai_idem WHERE tenant = ? AND idem_key = ?').bind(auth.tenant, key).first();
    if (row) {
      if (row.req !== s.fingerprint) throw new ApiError(422, 'IDEMPOTENCY_MISMATCH', 'this Idempotency-Key was already used with a different request');
      if (row.state === 'done') {
        const saved = JSON.parse(await decryptSecret(row.result, ctx.encryptionKey));
        await unmeterCall(ctx, auth, 'ai'); // same call, not a new one
        return { body: saved.body, headers: { ...saved.headers, 'x-nexura-idempotent-replay': 'true' } };
      }
      throw new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS', 'a request with this Idempotency-Key is still running; retry shortly', { retry_after: 1 });
    }
  }
  try {
    const out = await run();
    await ctx.db.prepare("UPDATE ai_idem SET state = 'done', result = ? WHERE tenant = ? AND idem_key = ?").bind(await encryptSecret(JSON.stringify({ body: out.body, headers: out.headers }), ctx.encryptionKey), auth.tenant, key).run();
    if (Math.random() < 0.05) ctx.waitUntil(ctx.db.prepare('DELETE FROM ai_idem WHERE tenant = ? AND expires <= ?').bind(auth.tenant, ctx.now()).run()); // tidy expired rows now and then
    return out;
  } catch (e) {
    await ctx.db.prepare("DELETE FROM ai_idem WHERE tenant = ? AND idem_key = ? AND state = 'pending'").bind(auth.tenant, key).run().catch(() => {}); // a failed call must not poison the key
    throw e;
  }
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

  const { ok, attempts, rejected, limited } = await tryTargets(ctx, auth, targets, (p, t, secret) => callProvider(ctx, p, secret, { model: t.model, req }));
  if (!ok) return logFailure(ctx, auth, s, attempts, rejected, limited);
  const { p, t, value: r } = ok;
  if (ttl > 0) await cachePut(ctx, cacheKey, { provider: p.name, model: t.model, message: r.message, finish_reason: r.finish_reason }, ttl);
  const latency = ctx.now() - s.t0;
  const entry = await hashlog.append(ctx.db, scope(auth), { call_id: s.callId, route: routeName, provider: p.name, model: t.model, cached: false, status: 'ok', latency_ms: latency, usage: r.usage, usage_source: r.usage_estimated ? 'estimated' : 'provider', request_hash: s.requestHash, response_hash: await hashOfResponse(r.message), attempts: attempts.length }, ctx.now);
  await meterUnits(ctx, auth, 'ai', r.usage.input_tokens + r.usage.output_tokens);
  return { callId: s.callId, routeName, provider: p.name, model: t.model, message: r.message, finish_reason: r.finish_reason, usage: r.usage, cached: false, latency, attempts, log: { seq: entry.seq, hash: entry.hash } };
}

// Streaming call. Falls back to the next target only until the first chunk is ready; after that the
// target is committed. Logging and metering happen once, after the stream ends, errors, or the client leaves.
async function executeStream(ctx, auth, s) {
  const { req, routeName, targets } = s;
  const { ok, attempts, rejected, limited } = await tryTargets(ctx, auth, targets, async (p, t, secret) => {
    const ac = new AbortController();
    try { return { ...(await openStream(ctx, p, secret, { model: t.model, req, ac })), ac }; } catch (e) { ac.abort(); throw e; }
  });
  if (!ok) return logFailure(ctx, auth, s, attempts, rejected, limited);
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
      if (status === 'ok') await meterCustom(ctx, auth, s.meter);
    } catch (e) {
      console.error('stream finalize failed', e);
    }
  };
  const later = (status) => ctx.waitUntil(finalize(status));

  // Returns how many chunks were actually sent to the client.
  let usageForwarded = false; // did a real usage chunk already reach the client?
  const send = (controller, chunks) => {
    let sent = 0;
    for (const c of chunks) {
      acc.add(c);
      if (c.choices?.length === 0 && c.usage) { // usage-only chunk: forward only if the client asked
        if (!req.include_usage) continue;
        usageForwarded = true;
      }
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
          const r = await readWithTimeout(reader, p.idle_timeout_ms ?? STREAM_IDLE_MS);
          if (closed) return; // the client left while we were waiting
          if (r.done) {
            const tail = parser.flush().flatMap((ev) => translator.feed(ev));
            send(controller, [...tail, ...translator.finish()]);
            if (req.include_usage && !usageForwarded) controller.enqueue(sseData(usageChunk(acc.id ?? translator.id, t.model, translator.usage ?? { input_tokens: estimateTokens(charsOf(req.messages)), output_tokens: estimateTokens(acc.text.length) })));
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

// POST /v1/ai/chat : Nexura envelope (unchanged contract; now also takes tools, multi-part content, Idempotency-Key).
// Returns {body, headers}.
export async function chat(ctx, auth, body, headers) {
  if (body.stream === true) throw new ApiError(400, 'BAD_REQUEST', 'streaming is available on POST /v1/ai/chat/completions');
  const s = await prepare(ctx, auth, body, body, headers, 'chat');
  return idempotent(ctx, auth, headers, s, async () => {
    const r = await execute(ctx, auth, s, body.cache);
    await meterCustom(ctx, auth, s.meter);
    return {
      body: {
        id: r.callId, route: r.routeName, provider: r.provider, model: r.model,
        content: r.message.content ?? '', ...(r.message.tool_calls ? { tool_calls: r.message.tool_calls } : {}),
        finish_reason: r.finish_reason, usage: r.usage, cached: r.cached, latency_ms: r.latency, attempts: r.attempts, log: r.log,
      },
      headers: {},
    };
  });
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
// Returns a Response (stream) or {body, headers}.
export async function completions(ctx, auth, body, headers) {
  const selector = await selectorFor(ctx, auth, body.model);
  const s = await prepare(ctx, auth, body, selector, headers, 'completions');
  if (s.req.stream) {
    if (headers?.get('idempotency-key') != null) throw new ApiError(400, 'BAD_REQUEST', 'Idempotency-Key is not supported on streaming requests');
    return executeStream(ctx, auth, s);
  }
  return idempotent(ctx, auth, headers, s, async () => {
    const r = await execute(ctx, auth, s, undefined);
    await meterCustom(ctx, auth, s.meter);
    return {
      body: toOpenAIResponse({ id: `chatcmpl-${r.callId}`, model: r.model, message: r.message, finish_reason: r.finish_reason, usage: r.usage, extra: { route: r.routeName, provider: r.provider, cached: r.cached, attempts: r.attempts, log: r.log } }),
      headers: nexuraHeaders(r),
    };
  });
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
