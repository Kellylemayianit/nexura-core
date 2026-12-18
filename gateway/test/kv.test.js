import test from 'node:test';
import assert from 'node:assert/strict';
import { KVCache, SqlKV } from '../src/store.js';
import worker from '../src/worker.js';
import { createD1, dumpAll } from './d1shim.js';
import { ensureSchema } from '../src/schema.js';
import { ENC_KEY } from './helpers.js';

// Minimal stand-in for a Cloudflare KV namespace (same method shapes as the real binding).
function fakeKV() {
  const m = new Map();
  return { m, async get(k, type) { const v = m.get(k); return v === undefined ? null : type === 'json' ? JSON.parse(v) : v; }, async put(k, v, opts) { m.set(k, v); m.lastOpts = opts; }, async delete(k) { m.delete(k); } };
}

test('KVCache: json round trip, delete, TTL floor of 60s', async () => {
  const kv = fakeKV();
  const c = new KVCache(kv);
  await c.put('a', { n: 1 }, { ttl: 5 });
  assert.deepEqual(await c.get('a'), { n: 1 });
  assert.equal(kv.m.lastOpts.expirationTtl, 60);
  assert.equal(await c.get('missing'), null);
  await c.delete('a');
  assert.equal(await c.get('a'), null);
});

test('SqlKV: documents, prefix listing, TTL expiry', async () => {
  let t = 1000;
  const db = createD1();
  await ensureSchema(db);
  const s = new SqlKV(db, () => t);
  await s.put('dev:1', { a: 1 });
  await s.put('dev:2', { a: 2 });
  await s.put('devemail:x', 'dev:1');
  await s.put('tmp', 1, { ttl: 10 });
  assert.deepEqual(await s.list('dev:'), ['dev:1', 'dev:2']);
  assert.equal(await s.get('tmp'), 1);
  t += 11_000;
  assert.equal(await s.get('tmp'), null);
  await s.delete('dev:1');
  assert.deepEqual(await s.list('dev:'), ['dev:2']);
});

test('Worker entry: D1 + KV bindings, full flow; legacy routes locked without API_KEY', async () => {
  const env = { DB: createD1(), NEXURA_CACHE: fakeKV(), ADMIN_KEY: 'adm', ENCRYPTION_KEY: ENC_KEY };
  const req = (path, o = {}) => worker.fetch(new Request(`https://w.test${path}`, { ...o, headers: { 'content-type': 'application/json', ...(o.headers ?? {}) } }), env);
  const root = await (await req('/')).json();
  assert.equal(root.storage, 'd1');
  assert.equal(root.cache, 'kv');
  assert.equal((await req('/v1/selftest')).status, 401); // API_KEY unset => locked, not open

  const dev = await (await req('/v1/admin/developers', { method: 'POST', headers: { 'x-admin-key': 'adm' }, body: JSON.stringify({ name: 'K', email: 'k@x.com' }) })).json();
  await req(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', headers: { 'x-admin-key': 'adm' }, body: JSON.stringify({ kyc: 'verified' }) });
  const k = await (await req(`/v1/admin/developers/${dev.id}/keys`, { method: 'POST', headers: { 'x-admin-key': 'adm' }, body: JSON.stringify({ env: 'sandbox' }) })).json();
  const chat = (extra = {}) => req('/v1/ai/chat', { method: 'POST', headers: { 'x-api-key': k.key }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...extra }) });
  await req('/v1/ai/routes/default', { method: 'PUT', headers: { 'x-api-key': k.key }, body: JSON.stringify({ targets: [{ provider: 'mock', model: 'mock-1' }], cache_ttl: 120 }) });
  assert.equal((await (await chat()).json()).cached, false);
  assert.equal((await (await chat()).json()).cached, true); // served from the KV cache
  assert.ok([...env.NEXURA_CACHE.m.keys()].some((x) => x.startsWith('ai:cache:')));
  assert.ok(!dumpAll(env.DB).includes(k.key), 'no plaintext key in the database');
});

test('Without a D1 binding the platform APIs say so (503), they do not silently lose data', async () => {
  const r = await worker.fetch(new Request('https://w.test/v1/me', { headers: { 'x-api-key': 'nx_test_x' } }), {});
  assert.equal(r.status, 503);
});
