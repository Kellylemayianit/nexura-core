import test from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers.js';
import { dumpAll } from './d1shim.js';
import { handle, createStore } from '../src/handler.js';

test('admin routes need the admin key; 503 if none configured', async () => {
  const p = platform();
  assert.equal((await p.call('/v1/admin/developers')).status, 401);
  assert.equal((await p.call('/v1/admin/developers', { headers: { 'x-admin-key': 'wrong' } })).status, 401);
  assert.equal((await p.admin('/v1/admin/developers')).status, 200);
  const none = platform({ adminKey: undefined });
  assert.equal((await none.call('/v1/admin/developers')).status, 503);
});

test('platform routes answer 503 when the deployment has no storage', async () => {
  const r = await handle(new Request('https://x.test/v1/ai/providers'), createStore(), {});
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'STORAGE_NOT_CONFIGURED');
});

test('create developer: validation and duplicate email', async () => {
  const p = platform();
  assert.equal((await p.admin('/v1/admin/developers', { method: 'POST', body: { name: 'A', email: 'nope' } })).status, 400);
  assert.equal((await p.admin('/v1/admin/developers', { method: 'POST', body: { name: 'A', email: 'A@Example.com' } })).status, 201);
  const dup = await p.admin('/v1/admin/developers', { method: 'POST', body: { name: 'B', email: 'a@example.com' } });
  assert.equal(dup.status, 409);
});

test('keys are gated: sandbox needs KYC, production needs KYB', async () => {
  const p = platform();
  const dev = await (await p.admin('/v1/admin/developers', { method: 'POST', body: { name: 'A', email: 'a@x.com' } })).json();
  const issue = (env) => p.admin(`/v1/admin/developers/${dev.id}/keys`, { method: 'POST', body: { env } });
  assert.equal((await issue('sandbox')).status, 403);
  await p.admin(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', body: { kyc: 'verified' } });
  const sb = await issue('sandbox');
  assert.equal(sb.status, 201);
  assert.match((await sb.json()).key, /^nx_test_/);
  const prod = await issue('production');
  assert.equal(prod.status, 403);
  assert.equal((await prod.json()).error.code, 'KYB_REQUIRED');
  await p.admin(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', body: { kyb: 'verified' } });
  const live = await issue('production');
  assert.equal(live.status, 201);
  assert.match((await live.json()).key, /^nx_live_/);
});

test('the plaintext key is never stored', async () => {
  const p = platform();
  const { key } = await p.developer();
  assert.ok(!dumpAll(p.d1).includes(key));
});

test('authentication: missing, wrong, revoked, query-string key', async () => {
  const p = platform();
  const { key, dev, keyId, as } = await p.developer();
  assert.equal((await p.call('/v1/me')).status, 401);
  assert.equal((await p.call('/v1/me', { headers: { 'x-api-key': 'nx_test_wrong' } })).status, 401);
  assert.equal((await p.call(`/v1/me?key=${key}`)).status, 401);
  assert.equal((await p.call('/v1/me', { headers: { authorization: `Bearer ${key}` } })).status, 200);
  const me = await (await as('/v1/me')).json();
  assert.equal(me.developer.id, dev.id);
  assert.equal(me.key.env, 'sandbox');
  assert.equal((await p.admin(`/v1/admin/developers/${dev.id}/keys/${keyId}`, { method: 'DELETE' })).status, 200);
  assert.equal((await as('/v1/me')).status, 401);
});

test('withdrawing KYB blocks an existing production key', async () => {
  const p = platform();
  const { dev, as } = await p.developer({ kyb: 'verified', env: 'production' });
  assert.equal((await as('/v1/me')).status, 200);
  await p.admin(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', body: { kyb: 'rejected' } });
  const r = await as('/v1/me');
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'KYB_REQUIRED');
});

test('metering counts calls per product; /v1/usage reports them', async () => {
  const p = platform();
  const { as } = await p.developer();
  await as('/v1/loyalty/programs', { method: 'POST', body: { name: 'Salon' } });
  await as('/v1/loyalty/programs');
  await as('/v1/recs/stats');
  const u = await (await as('/v1/usage')).json();
  const get = (product) => u.totals.find((t) => t.product === product);
  assert.equal(get('loyalty').calls, 2);
  assert.equal(get('recs').calls, 1);
});

test('sandbox daily quota returns 429 and resets the next UTC day; production is not capped', async () => {
  const p = platform();
  const { dev, as } = await p.developer();
  await p.admin(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', body: { sandbox_daily_quota: 2 } });
  assert.equal((await as('/v1/recs/stats')).status, 200);
  assert.equal((await as('/v1/recs/stats')).status, 200);
  const blocked = await as('/v1/recs/stats');
  assert.equal(blocked.status, 429);
  const body = await blocked.json();
  assert.equal(body.error.code, 'QUOTA_EXCEEDED');
  assert.deepEqual(body.error.details, { quota: 2, used: 2 });
  p.clock.advance(24 * 3600 * 1000);
  assert.equal((await as('/v1/recs/stats')).status, 200);

  const live = await p.developer({ kyb: 'verified', env: 'production', email: 'live@x.com' });
  await p.admin(`/v1/admin/developers/${live.dev.id}`, { method: 'PATCH', body: { sandbox_daily_quota: 1 } });
  for (let i = 0; i < 5; i++) assert.equal((await live.as('/v1/recs/stats')).status, 200);
});

test('bad JSON bodies are a 400, not a crash', async () => {
  const p = platform();
  const { key } = await p.developer();
  const r = await handle(new Request('https://x.test/v1/loyalty/programs', { method: 'POST', headers: { 'x-api-key': key }, body: '{nope' }), createStore(), p.opts);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'BAD_JSON');
});
