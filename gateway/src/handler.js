// One framework-free request handler (standard Request/Response). It runs unchanged on
// Cloudflare Workers, Vercel Functions, Deno and Node 18+.

import { createStore, createIntent, getIntent, act, attest, faucet, setParams, ledger, emit, EngineError } from './engine.js';
import { transitionsList } from './fsm.js';
import { runScenario, scenarioNames, selfTest } from './simulate.js';
import { cors, json, readJson } from './http.js';
import { ApiError } from './errors.js';
import { safeEqual } from './crypto.js';
import { ensureSchema } from './schema.js';
import { platformRoute } from './platform.js';

const readBody = readJson; // strict: bad or non-object JSON is a clean 400

const info = (opts = {}) => ({
  name: 'nexura-gateway',
  note: 'Ramp routes are a simulation: no real money, no real chain. Product APIs (/v1/ai, /v1/loyalty, /v1/recs) need a developer API key.',
  storage: opts.db ? 'd1' : 'none',
  cache: opts.db ? (opts.cache?.kind ?? 'd1') : 'none',
  try_first: ['GET /v1/selftest', 'GET /v1/simulate/onramp_happy', 'GET /v1/scenarios', 'GET /v1/fsm'],
  endpoints: [
    'GET  /v1/health', 'GET  /v1/fsm', 'GET  /v1/scenarios', 'GET  /v1/simulate/:name', 'GET  /v1/selftest',
    'POST /v1/faucet {owner, amount}', 'GET  /v1/ledger', 'POST /v1/admin/params {reserve, safetyBps, mintingPaused}',
    'POST /v1/intents {kind, owner, amount}', 'GET  /v1/intents/:id',
    'POST /v1/intents/:id/(start|cancel|expire|mint|reverse|refund)',
    'POST /v1/intents/:id/attest {attestor: A|B, outcome: confirmed|failed|ambiguous, amount}',
    'GET  /v1/events', 'POST /v1/callbacks/daraja/stk/:token (needs CALLBACK_TOKEN)',
    'GET  /v1/me', 'GET  /v1/usage',
    'POST /v1/ai/chat', 'POST /v1/ai/chat/completions (OpenAI format, streaming)', 'GET  /v1/ai/models', 'GET|PUT|DELETE /v1/ai/providers/:name', 'GET|PUT|DELETE /v1/ai/routes/:name', 'GET  /v1/ai/logs[/verify|/head]',
    'POST /v1/loyalty/programs', 'POST /v1/loyalty/programs/:id/(earn|redeem|adjust)', 'GET  /v1/loyalty/programs/:id/members/:member', 'POST /v1/loyalty/splits',
    'PUT  /v1/recs/items', 'POST /v1/recs/events', 'GET  /v1/recs/users/:id', 'GET  /v1/recs/items/:id/similar', 'GET  /v1/recs/popular',
    'ADMIN /v1/admin/developers (x-admin-key)',
  ],
});

export async function handle(request, store, opts = {}) {
  const url = new URL(request.url);
  let path = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/'; // Vercel may prefix /api
  if (path.length > 1) path = path.replace(/\/+$/, '');
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

  try {
    if (method === 'GET' && (path === '/' || path === '/v1/health')) return json({ ok: true, ...info(opts) });

    // Platform APIs (admin, developer self-service, AI gateway, loyalty, recommendations) use developer keys.
    const platformCtx = { db: opts.db, cache: opts.cache, ai: opts.ai, idempotencyTtl: opts.idempotencyTtl, waitUntil: opts.waitUntil, now: opts.now ?? Date.now, fetch: opts.fetch ?? globalThis.fetch, adminKey: opts.adminKey, encryptionKey: opts.encryptionKey, timeoutMs: opts.timeoutMs };
    const platform = await platformRoute(request, { path, method, url }, platformCtx);
    if (platform) return platform;

    // ---- Ramp simulation. Three roles with three separate keys, all sent in headers (never in the URL):
    //   user     x-api-key (or Authorization: Bearer)   read, create intents, start, cancel
    //   attestor x-attestor-key                          POST /attest
    //   admin    x-admin-key                             params, faucet, and the money-moving actions
    // A role whose key is not configured answers 503 (fail closed). opts.open = true skips this (tests/local only).
    const need = async (configured, given, label) => {
      if (!configured) {
        if (opts.open === true) return;
        throw new ApiError(503, 'ROLE_NOT_CONFIGURED', `the ${label} key is not configured on this deployment`);
      }
      if (!given || !(await safeEqual(given, configured))) throw new ApiError(401, 'UNAUTHORIZED', `missing or wrong ${label} key`);
    };
    const bearer = (request.headers.get('authorization') ?? '').match(/^Bearer\s+(\S+)$/i)?.[1];
    const asUser = () => need(opts.apiKey, request.headers.get('x-api-key') ?? bearer, 'API');
    const asAttestor = () => need(opts.attestorKey, request.headers.get('x-attestor-key'), 'attestor');
    const asAdmin = () => need(opts.adminKey, request.headers.get('x-admin-key'), 'admin');

    // Daraja callback: Safaricom cannot send headers, so the secret is a path segment. No token configured = disabled.
    const cb = path.match(/^\/v1\/callbacks\/daraja\/stk\/([\w-]+)$/);
    if (cb && method === 'POST') {
      if (!opts.callbackToken) throw new ApiError(503, 'CALLBACK_NOT_CONFIGURED', 'Daraja callbacks are disabled until CALLBACK_TOKEN is set');
      if (!(await safeEqual(cb[1], opts.callbackToken))) return json({ error: { code: 'NOT_FOUND', message: `no route for ${method} ${path}` } }, 404);
      const t = (opts.now ?? Date.now)();
      store.callbackHits = (store.callbackHits ?? []).filter((x) => t - x < 60_000);
      if (store.callbackHits.length >= 120) return json({ error: { code: 'RATE_LIMITED', message: 'too many callbacks; retry shortly' } }, 429, { 'retry-after': '30' });
      store.callbackHits.push(t);
      const b = await readBody(request);
      const sc = b?.Body?.stkCallback;
      if (!sc || typeof sc.CheckoutRequestID !== 'string' || !sc.CheckoutRequestID || sc.CheckoutRequestID.length > 100) throw new EngineError('BAD_CALLBACK', 'missing Body.stkCallback.CheckoutRequestID', 400);
      const amount = (Array.isArray(sc.CallbackMetadata?.Item) ? sc.CallbackMetadata.Item : []).find((i) => i?.Name === 'Amount')?.Value;
      const at = new Date(t).toISOString();
      // Receive only. Never credit from this payload: verify, dedupe, confirm via status(), then attest.
      if (opts.db) { // durable: survives restarts and is exact across Worker instances
        await ensureSchema(opts.db);
        await opts.db.prepare('INSERT INTO daraja_callbacks (at, checkout_request_id, result_code, amount, duplicate) VALUES (?, ?, ?, ?, EXISTS(SELECT 1 FROM daraja_callbacks WHERE checkout_request_id = ?))')
          .bind(at, sc.CheckoutRequestID, Number.isInteger(sc.ResultCode) ? sc.ResultCode : null, Number.isFinite(amount) ? Math.round(amount) : null, sc.CheckoutRequestID).run();
        if (Math.random() < 0.02) await opts.db.prepare('DELETE FROM daraja_callbacks WHERE id <= (SELECT id FROM daraja_callbacks ORDER BY id DESC LIMIT 1 OFFSET 10000)').run(); // keep the newest 10,000
      } else {
        const duplicate = store.seenCallbacks.has(sc.CheckoutRequestID);
        store.seenCallbacks.add(sc.CheckoutRequestID);
        if (store.seenCallbacks.size > 10_000) store.seenCallbacks.delete(store.seenCallbacks.values().next().value);
        store.callbackLog.push({ at, checkoutRequestId: sc.CheckoutRequestID, resultCode: sc.ResultCode, amount, duplicate });
        if (store.callbackLog.length > 1000) store.callbackLog.shift();
      }
      return json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }

    const ADMIN_ACTIONS = new Set(['expire', 'mint', 'reverse', 'refund', 'quarantine', 'release', 'reject']);
    let m = path.match(/^\/v1\/intents\/([\w-]+)\/(\w+)$/);
    if (m && method === 'POST') {
      const [, id, action] = m;
      if (action === 'attest') { await asAttestor(); return json(attest(store, id, await readBody(request))); }
      if (ADMIN_ACTIONS.has(action)) { await asAdmin(); return json(act(store, id, action)); }
      await asUser();
      return json(act(store, id, action)); // start, cancel; unknown actions are a clean 404
    }
    if (method === 'POST' && (path === '/v1/faucet' || path === '/v1/admin/params')) {
      await asAdmin();
      const b = await readBody(request);
      return path === '/v1/faucet' ? json(faucet(store, b.owner, b.amount)) : json({ params: setParams(store, b) });
    }

    await asUser();
    if (method === 'GET' && path === '/v1/fsm') return json({ transitions: transitionsList() });
    if (method === 'GET' && path === '/v1/scenarios') return json({ scenarios: scenarioNames() });
    if (method === 'GET' && path === '/v1/selftest') return json(selfTest());
    m = path.match(/^\/v1\/simulate\/([\w-]+)$/);
    if (m && (method === 'GET' || method === 'POST')) return json(runScenario(m[1]));
    if (method === 'GET' && path === '/v1/ledger') return json(ledger(store));
    if (method === 'GET' && path === '/v1/events') return json({ events: store.events });
    if (method === 'GET' && path === '/v1/callbacks') {
      if (!opts.db) return json({ callbacks: store.callbackLog });
      await ensureSchema(opts.db);
      const { results } = await opts.db.prepare('SELECT at, checkout_request_id, result_code, amount, duplicate FROM daraja_callbacks ORDER BY id DESC LIMIT 200').all();
      return json({ callbacks: results.reverse().map((r) => ({ at: r.at, checkoutRequestId: r.checkout_request_id, resultCode: r.result_code, amount: r.amount, duplicate: r.duplicate === 1 })) });
    }
    if (method === 'POST' && path === '/v1/intents') return json(createIntent(store, await readBody(request)), 201);
    m = path.match(/^\/v1\/intents\/([\w-]+)$/);
    if (m && method === 'GET') return json(JSON.parse(JSON.stringify(getIntent(store, m[1]))));

    return json({ error: { code: 'NOT_FOUND', message: `no route for ${method} ${path}` } }, 404);
  } catch (e) {
    if (e && e.code && e.status) return json({ error: { code: e.code, message: e.message, ...(e.extra ? { details: e.extra } : {}) } }, e.status, e.extra?.retry_after ? { 'retry-after': String(e.extra.retry_after) } : {});
    console.error('internal error', e); // details stay in the server log, never in the response
    return json({ error: { code: 'INTERNAL', message: 'internal error' } }, 500);
  }
}

export { createStore };
