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

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ROLES = ['system', 'user', 'assistant'];
const MAX_PROVIDERS = 10;
const MAX_CHARS = 200_000;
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

function validateChat(body) {
  const { messages, temperature, max_tokens } = body;
  if (!Array.isArray(messages) || !messages.length || messages.length > 100) throw new ApiError(400, 'BAD_REQUEST', 'messages must be a list of 1 to 100 items');
  let chars = 0;
  for (const m of messages) {
    if (!m || !ROLES.includes(m.role) || typeof m.content !== 'string') throw new ApiError(400, 'BAD_REQUEST', 'each message needs role (system|user|assistant) and string content');
    chars += m.content.length;
  }
  if (chars > MAX_CHARS) throw new ApiError(413, 'BODY_TOO_LARGE', `messages are limited to ${MAX_CHARS} characters in total`);
  if (temperature !== undefined && (typeof temperature !== 'number' || temperature < 0 || temperature > 2)) throw new ApiError(400, 'BAD_REQUEST', 'temperature must be a number from 0 to 2');
  if (max_tokens !== undefined && (!Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 100_000)) throw new ApiError(400, 'BAD_REQUEST', 'max_tokens must be an integer from 1 to 100000');
}

const clip = (s) => String(s).slice(0, 200);
const textOf = (c) => (Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('') : c ?? '');

async function callProvider(ctx, p, secret, { model, messages, temperature, max_tokens }) {
  if (p.type === 'mock') {
    const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const content = `[mock:${model}] You said: ${last.slice(0, 200)}`;
    return { content, finish_reason: 'stop', usage: { input_tokens: messages.reduce((n, m) => n + m.content.split(/\s+/).length, 0), output_tokens: content.split(/\s+/).length } };
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ctx.timeoutMs ?? 30_000);
  try {
    let res;
    if (p.type === 'openai') {
      res = await ctx.fetch(`${p.base_url ?? 'https://api.openai.com/v1'}/chat/completions`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ model, messages, ...(temperature !== undefined && { temperature }), ...(max_tokens && { max_tokens }) }),
      });
    } else {
      res = await ctx.fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': secret, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model, max_tokens: max_tokens ?? 1024,
          ...(temperature !== undefined && { temperature }),
          system: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n') || undefined,
          messages: messages.filter((m) => m.role !== 'system'),
        }),
      });
    }
    if (!res.ok) { await res.text().catch(() => ''); throw new ProviderFail('http', res.status, `provider returned HTTP ${res.status}`); }
    const j = await res.json();
    if (p.type === 'openai') {
      const c = j.choices?.[0];
      if (!c) throw new ProviderFail('http', 502, 'malformed provider response');
      return { content: String(textOf(c.message?.content)), finish_reason: c.finish_reason ?? null, usage: { input_tokens: j.usage?.prompt_tokens ?? 0, output_tokens: j.usage?.completion_tokens ?? 0 } };
    }
    if (!Array.isArray(j.content)) throw new ProviderFail('http', 502, 'malformed provider response');
    return { content: j.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), finish_reason: j.stop_reason ?? null, usage: { input_tokens: j.usage?.input_tokens ?? 0, output_tokens: j.usage?.output_tokens ?? 0 } };
  } catch (e) {
    if (e instanceof ProviderFail) throw e;
    throw new ProviderFail(e?.name === 'AbortError' ? 'timeout' : 'network', 0, clip(e?.message ?? e));
  } finally {
    clearTimeout(timer);
  }
}

export async function chat(ctx, auth, body) {
  validateChat(body);
  const { messages, temperature, max_tokens } = body;
  const { routeName, targets, cacheTtl } = await resolveTargets(ctx, auth, body);
  const t0 = ctx.now();
  const callId = `call_${randomToken(9)}`;
  const requestHash = await sha256Hex(stableStringify({ messages, temperature, max_tokens }));
  const ttl = body.cache === false ? 0 : body.cache === true ? cacheTtl || 3600 : cacheTtl;
  const cacheKey = `ai:cache:${auth.tenant}:${await sha256Hex(stableStringify({ routeName, targets, messages, temperature, max_tokens }))}`;

  if (ttl > 0) {
    const hit = await cacheGet(ctx, cacheKey);
    if (hit) {
      const entry = await hashlog.append(ctx.db, scope(auth), { call_id: callId, route: routeName, provider: hit.provider, model: hit.model, cached: true, status: 'ok', latency_ms: ctx.now() - t0, usage: { input_tokens: 0, output_tokens: 0 }, request_hash: requestHash, response_hash: await sha256Hex(hit.content), attempts: 0 }, ctx.now);
      return { id: callId, route: routeName, ...hit, usage: { input_tokens: 0, output_tokens: 0 }, cached: true, latency_ms: ctx.now() - t0, attempts: [], log: { seq: entry.seq, hash: entry.hash } };
    }
  }

  const providers = new Map((await loadProviders(ctx, auth)).map((p) => [p.name, p]));
  if (auth.env === 'sandbox') providers.set('mock', MOCK);
  const attempts = [];
  let rejected = null;

  let success = null;
  for (const t of targets) {
    const p = providers.get(t.provider);
    if (!p) { attempts.push({ provider: t.provider, model: t.model, error: 'provider_missing' }); continue; }
    try {
      const secret = p.type === 'mock' ? null : await decryptSecret(p.secret, ctx.encryptionKey ?? '');
      const r = await callProvider(ctx, p, secret, { model: t.model, messages, temperature, max_tokens });
      attempts.push({ provider: p.name, model: t.model, status: 'ok' });
      success = { p, t, r };
      break;
    } catch (e) {
      if (e instanceof ProviderFail) {
        attempts.push({ provider: p.name, model: t.model, error: e.kind === 'http' ? `http_${e.status}` : e.kind });
        if (!shouldFallThrough(e)) { rejected = e; break; }
      } else {
        attempts.push({ provider: p.name, model: t.model, error: 'key_unavailable' });
      }
    }
  }

  if (success) {
    const { p, t, r } = success;
    const result = { provider: p.name, model: t.model, content: r.content, finish_reason: r.finish_reason, usage: r.usage };
    if (ttl > 0) await cachePut(ctx, cacheKey, result, ttl);
    const latency = ctx.now() - t0;
    const entry = await hashlog.append(ctx.db, scope(auth), { call_id: callId, route: routeName, provider: p.name, model: t.model, cached: false, status: 'ok', latency_ms: latency, usage: r.usage, request_hash: requestHash, response_hash: await sha256Hex(r.content), attempts: attempts.length }, ctx.now);
    await meterUnits(ctx, auth, 'ai', r.usage.input_tokens + r.usage.output_tokens);
    return { id: callId, route: routeName, ...result, cached: false, latency_ms: latency, attempts, log: { seq: entry.seq, hash: entry.hash } };
  }

  await hashlog.append(ctx.db, scope(auth), { call_id: callId, route: routeName, provider: null, model: null, cached: false, status: 'error', latency_ms: ctx.now() - t0, usage: { input_tokens: 0, output_tokens: 0 }, request_hash: requestHash, response_hash: null, attempts: attempts.length }, ctx.now);
  if (rejected) throw new ApiError(400, 'PROVIDER_REJECTED', `the provider rejected the request (HTTP ${rejected.status}); fix the request, retrying will not help`, { attempts });
  throw new ApiError(502, 'ALL_PROVIDERS_FAILED', 'every provider on this route failed', { attempts });
}

export const logs = (ctx, auth, limit) => hashlog.read(ctx.db, scope(auth), { limit });
export const logHead = (ctx, auth) => hashlog.head(ctx.db, scope(auth));
export const verifyLogs = (ctx, auth) => hashlog.verify(ctx.db, scope(auth));
