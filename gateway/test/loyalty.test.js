import test from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers.js';
import { computeSplits } from '../src/loyalty.js';

async function salon(as) {
  const r = await as('/v1/loyalty/programs', { method: 'POST', body: { name: 'Glow Salon Rewards' } });
  assert.equal(r.status, 201);
  return (await r.json()).id;
}
const post = (as, id, action, body) => as(`/v1/loyalty/programs/${id}/${action}`, { method: 'POST', body });

test('program id is derived from the name; duplicates are refused', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  assert.equal(id, 'glow-salon-rewards');
  assert.equal((await as('/v1/loyalty/programs', { method: 'POST', body: { name: 'Glow Salon Rewards' } })).status, 409);
});

test('earn, redeem, balance and history', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  await post(as, id, 'earn', { member: 'amina@x.com', points: 500, reference: 'visit-1' });
  const r = await (await post(as, id, 'redeem', { member: 'amina@x.com', points: 200, reference: 'free-wash' })).json();
  assert.equal(r.balance, 300);
  const m = await (await as(`/v1/loyalty/programs/${id}/members/amina%40x.com`)).json();
  assert.equal(m.balance, 300);
  assert.equal(m.lifetime_earned, 500);
  assert.equal(m.lifetime_redeemed, 200);
  assert.deepEqual(m.recent.map((e) => e.delta), [-200, 500]);
  const prog = await (await as(`/v1/loyalty/programs/${id}`)).json();
  assert.equal(prog.total_issued, 500);
  assert.equal(prog.total_redeemed, 200);
});

test('a member who has never earned reads as zero', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  const m = await (await as(`/v1/loyalty/programs/${id}/members/ghost`)).json();
  assert.equal(m.balance, 0);
});

test('redeeming more than the balance is refused and changes nothing', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  await post(as, id, 'earn', { member: 'a', points: 100 });
  const r = await post(as, id, 'redeem', { member: 'a', points: 101 });
  assert.equal(r.status, 409);
  const e = (await r.json()).error;
  assert.equal(e.code, 'INSUFFICIENT_POINTS');
  assert.deepEqual(e.details, { balance: 100, requested: 101 });
  assert.equal((await (await as(`/v1/loyalty/programs/${id}/members/a`)).json()).balance, 100);
});

test('idempotency: a retry does not double-credit; reusing a key with different data is 422', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  const body = { member: 'a', points: 50, idempotency_key: 'order-77' };
  const first = await (await post(as, id, 'earn', body)).json();
  const retry = await (await post(as, id, 'earn', body)).json();
  assert.equal(first.replayed, false);
  assert.equal(retry.replayed, true);
  assert.equal(retry.entry.hash, first.entry.hash);
  assert.equal((await (await as(`/v1/loyalty/programs/${id}/members/a`)).json()).balance, 50);
  const clash = await post(as, id, 'earn', { ...body, points: 60 });
  assert.equal(clash.status, 422);
});

test('points must be positive integers; members must be sane', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  for (const points of [0, -5, 1.5, '10', 2_000_000_000]) assert.equal((await post(as, id, 'earn', { member: 'a', points })).status, 400, String(points));
  assert.equal((await post(as, id, 'earn', { member: 'bad member!', points: 5 })).status, 400);
  assert.equal((await post(as, 'nope', 'earn', { member: 'a', points: 5 })).status, 404);
});

test('adjust needs a reason and cannot push a balance below zero', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  await post(as, id, 'earn', { member: 'a', points: 40 });
  assert.equal((await post(as, id, 'adjust', { member: 'a', points: -10 })).status, 400);
  assert.equal((await post(as, id, 'adjust', { member: 'a', points: -41, reason: 'fix' })).status, 409);
  const ok = await (await post(as, id, 'adjust', { member: 'a', points: -15, reason: 'duplicate visit' })).json();
  assert.equal(ok.balance, 25);
});

test('the ledger verifies, and editing history is detected', async () => {
  const p = platform();
  const { as } = await p.developer();
  const id = await salon(as);
  for (const n of [10, 20, 30]) await post(as, id, 'earn', { member: 'a', points: n });
  const ok = await (await as(`/v1/loyalty/programs/${id}/verify`)).json();
  assert.equal(ok.ok, true);
  assert.equal(ok.entries, 3);
  p.d1.raw.prepare("UPDATE logs SET payload = json_set(payload, '$.delta', 9999) WHERE seq = 1").run();
  const bad = await (await as(`/v1/loyalty/programs/${id}/verify`)).json();
  assert.equal(bad.ok, false);
  assert.equal(bad.brokenAt, 1);
});

test('split: parts always sum to the total, remainder goes to the largest fractions', () => {
  const r = computeSplits({ amount: 100, parties: [{ id: 'owner', bps: 3334 }, { id: 'stylist', bps: 3333 }, { id: 'platform', bps: 3333 }] });
  assert.equal(r.allocations.reduce((n, a) => n + a.amount, 0), 100);
  assert.deepEqual(r.allocations.map((a) => a.amount), [34, 33, 33]);
  const odd = computeSplits({ amount: 1, parties: [{ id: 'a', bps: 5000 }, { id: 'b', bps: 5000 }] });
  assert.deepEqual(odd.allocations.map((a) => a.amount), [1, 0]);
  const big = computeSplits({ amount: 999_999_999_999, parties: [{ id: 'a', bps: 3333 }, { id: 'b', bps: 6667 }] });
  assert.equal(big.allocations[0].amount + big.allocations[1].amount, 999_999_999_999);
});

test('split validation, over HTTP', async () => {
  const p = platform();
  const { as } = await p.developer();
  const bad = (body) => as('/v1/loyalty/splits', { method: 'POST', body });
  assert.equal((await bad({ amount: 100, parties: [{ id: 'a', bps: 5000 }] })).status, 400);
  assert.equal((await bad({ amount: 0, parties: [{ id: 'a', bps: 10000 }] })).status, 400);
  assert.equal((await bad({ amount: 10, parties: [{ id: 'a', bps: 5000 }, { id: 'a', bps: 5000 }] })).status, 400);
  const ok = await bad({ amount: 10, parties: [{ id: 'a', bps: 10000 }] });
  assert.equal((await ok.json()).allocations[0].amount, 10);
});

test('programs and balances are isolated per developer and per environment', async () => {
  const p = platform();
  const a = await p.developer({ email: 'a@x.com', kyb: 'verified' });
  const b = await p.developer({ email: 'b@x.com' });
  await salon(a.as);
  assert.equal((await b.as('/v1/loyalty/programs/glow-salon-rewards')).status, 404);
  // same developer, production key: separate data from sandbox
  const live = await (await p.admin(`/v1/admin/developers/${a.dev.id}/keys`, { method: 'POST', body: { env: 'production' } })).json();
  const asLive = (path, o = {}) => p.call(path, { ...o, headers: { 'x-api-key': live.key } });
  assert.equal((await asLive('/v1/loyalty/programs/glow-salon-rewards')).status, 404);
});
