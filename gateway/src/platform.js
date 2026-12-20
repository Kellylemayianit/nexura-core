// Router for the platform APIs: admin, developer self-service, and the product APIs.
// Returns a Response, or null when the path is not a platform path.
import { ApiError } from './errors.js';
import { json, readJson, AI_BODY_MAX } from './http.js';
import { safeEqual } from './crypto.js';
import * as spine from './spine.js';
import * as ai from './aigateway.js';
import * as loyalty from './loyalty.js';
import * as recs from './recs.js';
import { SqlKV } from './store.js';
import { ensureSchema } from './schema.js';

const intParam = (url, name, def, min, max) => {
  const raw = url.searchParams.get(name);
  if (raw === null) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, 'BAD_REQUEST', `${name} must be an integer from ${min} to ${max}`);
  return n;
};

async function adminAuth(ctx, request) {
  if (!ctx.adminKey) throw new ApiError(503, 'ADMIN_NOT_CONFIGURED', 'this deployment has no ADMIN_KEY');
  const given = request.headers.get('x-admin-key') ?? '';
  if (!(await safeEqual(given, ctx.adminKey))) throw new ApiError(401, 'UNAUTHORIZED', 'missing or wrong admin key (x-admin-key)');
}

async function admin(request, path, method, url, ctx) {
  await adminAuth(ctx, request);
  if (path === '/v1/admin/developers') {
    if (method === 'POST') return json(await spine.createDeveloper(ctx, await readJson(request)), 201);
    if (method === 'GET') return json({ developers: await spine.listDevelopers(ctx) });
  }
  let m = path.match(/^\/v1\/admin\/developers\/([\w-]+)$/);
  if (m) {
    if (method === 'GET') return json({ developer: await spine.getDeveloper(ctx, m[1]), keys: await spine.listKeys(ctx, m[1]) });
    if (method === 'PATCH') return json(await spine.updateDeveloper(ctx, m[1], await readJson(request)));
  }
  m = path.match(/^\/v1\/admin\/developers\/([\w-]+)\/keys$/);
  if (m && method === 'POST') return json(await spine.issueKey(ctx, m[1], await readJson(request)), 201);
  m = path.match(/^\/v1\/admin\/developers\/([\w-]+)\/keys\/([\w-]+)$/);
  if (m && method === 'DELETE') return json(await spine.revokeKey(ctx, m[1], m[2]));
  m = path.match(/^\/v1\/admin\/developers\/([\w-]+)\/usage$/);
  if (m && method === 'GET') return json(await spine.getUsage(ctx, m[1], { days: intParam(url, 'days', 30, 1, 400) }));
  throw new ApiError(404, 'NOT_FOUND', `no route for ${method} ${path}`);
}

// Errors on the OpenAI-compatible endpoint use OpenAI's error shape so SDKs can parse them.
const openaiType = (s) => (s === 401 ? 'authentication_error' : s === 403 ? 'permission_error' : s === 404 ? 'not_found_error' : s === 429 ? 'rate_limit_error' : s >= 500 ? 'api_error' : 'invalid_request_error');
async function asOpenAI(fn) {
  try { return await fn(); } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return json({ error: { message: e.message, type: openaiType(e.status), param: null, code: e.code.toLowerCase(), ...(e.extra ? { details: e.extra } : {}) } }, e.status, e.extra?.retry_after ? { 'retry-after': String(e.extra.retry_after) } : {});
  }
}

async function aiRoutes(request, path, method, url, ctx, auth) {
  if (method === 'POST' && path === '/v1/ai/chat/completions') {
    return asOpenAI(async () => {
      const out = await ai.completions(ctx, auth, await readJson(request, { max: AI_BODY_MAX }), request.headers);
      return out instanceof Response ? out : json(out.body, 200, out.headers);
    });
  }
  if (method === 'GET' && path === '/v1/ai/models') return json(await ai.models(ctx, auth));
  if (method === 'POST' && path === '/v1/ai/chat') {
    const out = await ai.chat(ctx, auth, await readJson(request, { max: AI_BODY_MAX }), request.headers);
    return json(out.body, 200, out.headers);
  }
  if (method === 'GET' && path === '/v1/ai/providers') return json({ providers: await ai.listProviders(ctx, auth) });
  if (method === 'GET' && path === '/v1/ai/routes') return json({ routes: await ai.listRoutes(ctx, auth) });
  if (method === 'GET' && path === '/v1/ai/logs') return json({ logs: await ai.logs(ctx, auth, intParam(url, 'limit', 50, 1, 200)) });
  if (method === 'GET' && path === '/v1/ai/logs/head') return json(await ai.logHead(ctx, auth));
  if (method === 'GET' && path === '/v1/ai/logs/verify') return json(await ai.verifyLogs(ctx, auth));
  let m = path.match(/^\/v1\/ai\/providers\/([\w-]+)$/);
  if (m && method === 'PUT') return json(await ai.putProvider(ctx, auth, m[1], await readJson(request)));
  if (m && method === 'DELETE') return json(await ai.deleteProvider(ctx, auth, m[1]));
  m = path.match(/^\/v1\/ai\/routes\/([\w-]+)$/);
  if (m && method === 'PUT') return json(await ai.putRoute(ctx, auth, m[1], await readJson(request)));
  if (m && method === 'DELETE') return json(await ai.deleteRoute(ctx, auth, m[1]));
  return null;
}

async function loyaltyRoutes(request, path, method, url, ctx, auth) {
  if (path === '/v1/loyalty/programs') {
    if (method === 'POST') return json(await loyalty.createProgram(ctx, auth, await readJson(request)), 201);
    if (method === 'GET') return json({ programs: await loyalty.listPrograms(ctx, auth) });
  }
  if (method === 'POST' && path === '/v1/loyalty/splits') return json(loyalty.computeSplits(await readJson(request)));
  const m = path.match(/^\/v1\/loyalty\/programs\/([\w-]+)(?:\/(earn|redeem|adjust|verify)|\/members\/([^/]+))?$/);
  if (m) {
    const [, id, action, member] = m;
    if (!action && !member && method === 'GET') return json(await loyalty.getProgram(ctx, auth, id));
    if (member && method === 'GET') return json(await loyalty.getMember(ctx, auth, id, decodeURIComponent(member)));
    if (action === 'verify' && method === 'GET') return json(await loyalty.verifyProgram(ctx, auth, id));
    if (action && action !== 'verify' && method === 'POST') return json(await loyalty[action](ctx, auth, id, await readJson(request)));
  }
  return null;
}

async function recsRoutes(request, path, method, url, ctx, auth) {
  const space = url.searchParams.get('space') ?? 'default';
  const limit = intParam(url, 'limit', 10, 1, 100);
  if (path === '/v1/recs/items' && method === 'PUT') return json(await recs.putItems(ctx, auth, space, await readJson(request)));
  if (path === '/v1/recs/events' && method === 'POST') return json(await recs.addEvents(ctx, auth, space, await readJson(request)), 201);
  if (path === '/v1/recs/popular' && method === 'GET') return json(await recs.trending(ctx, auth, space, { limit }));
  if (path === '/v1/recs/stats' && method === 'GET') return json(await recs.stats(ctx, auth, space));
  let m = path.match(/^\/v1\/recs\/items\/([^/]+)$/);
  if (m && method === 'DELETE') return json(await recs.deleteItem(ctx, auth, space, decodeURIComponent(m[1])));
  m = path.match(/^\/v1\/recs\/items\/([^/]+)\/similar$/);
  if (m && method === 'GET') return json(await recs.similar(ctx, auth, space, decodeURIComponent(m[1]), { limit }));
  m = path.match(/^\/v1\/recs\/users\/([^/]+)$/);
  if (m && method === 'GET') return json(await recs.forUser(ctx, auth, space, decodeURIComponent(m[1]), { limit, excludeSeen: url.searchParams.get('exclude_seen') !== 'false' }));
  return null;
}

const PRODUCTS = [
  ['/v1/ai/', 'ai', aiRoutes],
  ['/v1/loyalty/', 'loyalty', loyaltyRoutes],
  ['/v1/recs/', 'recs', recsRoutes],
];

export async function platformRoute(request, { path, method, url }, ctx) {
  const isAdmin = path === '/v1/admin/developers' || path.startsWith('/v1/admin/developers/');
  const product = PRODUCTS.find(([prefix]) => path.startsWith(prefix));
  const isSelf = path === '/v1/me' || path === '/v1/usage';
  if (!isAdmin && !product && !isSelf) return null;
  if (!ctx.db) throw new ApiError(503, 'STORAGE_NOT_CONFIGURED', 'this deployment has no database (D1 binding DB) for the platform APIs');
  await ensureSchema(ctx.db);
  ctx.docs ??= new SqlKV(ctx.db, ctx.now);
  ctx.cache ??= ctx.docs;
  ctx.waitUntil ??= (promise) => { promise.catch(() => {}); };

  if (isAdmin) return admin(request, path, method, url, ctx);

  const auth = await spine.authenticate(ctx, request);
  if (isSelf && method === 'GET') {
    if (path === '/v1/usage') return json(await spine.getUsage(ctx, auth.dev.id, { days: intParam(url, 'days', 30, 1, 400) }));
    const { id, name, email, kyc, kyb, sandbox_daily_quota } = auth.dev;
    return json({ developer: { id, name, email, kyc, kyb, sandbox_daily_quota }, key: { id: auth.key.id, env: auth.env, label: auth.key.label } });
  }
  if (product) {
    const [, name, handler] = product;
    await spine.meterCall(ctx, auth, name);
    const res = await handler(request, path, method, url, ctx, auth);
    if (res) return res;
  }
  throw new ApiError(404, 'NOT_FOUND', `no route for ${method} ${path}`);
}
