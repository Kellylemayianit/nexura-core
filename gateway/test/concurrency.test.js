// These tests fire requests IN PARALLEL. They are the reason the platform state lives in D1 and not KV:
// KV cannot do any of this safely. Each test would fail on a read-then-write store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers.js';

const post = (as, path, body) => as(path, { method: 'POST', body });
async function program(as) {
  await post(as, '/v1/loyalty/programs', { name: 'Race' });
  return '/v1/loyalty/programs/race';
}

test('parallel earns on one member: every credit lands, none are lost, the ledger verifies', async () => {
  const p = platform();
  const { as } = await p.developer();
  const base = await program(as);
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => post(as, `${base}/earn`, { member: 'amina', points: 10, reference: `v${i}` })));
  assert.deepEqual(rs.map((r) => r.status), Array(12).fill(200));
  assert.equal((await (await as(`${base}/members/amina`)).json()).balance, 120);
  const v = await (await as(`${base}/verify`)).json();
  assert.equal(v.ok, true);
  assert.equal(v.entries, 12);
  assert.equal((await (await as(base)).json()).total_issued, 120);
});

test('parallel redeems cannot overspend: balance 100, five redeems of 40 => exactly two succeed', async () => {
  const p = platform();
  const { as } = await p.developer();
  const base = await program(as);
  await post(as, `${base}/earn`, { member: 'a', points: 100 });
  const rs = await Promise.all(Array.from({ length: 5 }, () => post(as, `${base}/redeem`, { member: 'a', points: 40 })));
  const codes = rs.map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 200, 409, 409, 409]);
  assert.equal((await (await as(`${base}/members/a`)).json()).balance, 20);
  assert.equal((await (await as(`${base}/verify`)).json()).ok, true);
});

test('the same idempotency_key sent 6 times in parallel credits exactly once', async () => {
  const p = platform();
  const { as } = await p.developer();
  const base = await program(as);
  const rs = await Promise.all(Array.from({ length: 6 }, () => post(as, `${base}/earn`, { member: 'a', points: 50, idempotency_key: 'order-1' })));
  assert.deepEqual(rs.map((r) => r.status), Array(6).fill(200));
  const bodies = await Promise.all(rs.map((r) => r.json()));
  assert.equal(new Set(bodies.map((b) => b.entry.hash)).size, 1);
  assert.equal(bodies.filter((b) => b.replayed === false).length, 1);
  assert.equal((await (await as(`${base}/members/a`)).json()).balance, 50);
});

test('the database itself refuses a negative balance (CHECK), even if application code were wrong', async () => {
  const p = platform();
  const { as } = await p.developer();
  const base = await program(as);
  await post(as, `${base}/earn`, { member: 'a', points: 5 });
  assert.throws(() => p.d1.raw.prepare("UPDATE loy_members SET balance = balance - 6 WHERE member = 'a'").run(), /CHECK constraint failed/);
});

test('sandbox quota is exact under parallel load: quota 5, 20 parallel calls => exactly 5 succeed', async () => {
  const p = platform();
  const { dev, as } = await p.developer();
  await p.admin(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', body: { sandbox_daily_quota: 5 } });
  const rs = await Promise.all(Array.from({ length: 20 }, () => as('/v1/recs/stats')));
  const codes = rs.map((r) => r.status);
  assert.equal(codes.filter((c) => c === 200).length, 5);
  assert.equal(codes.filter((c) => c === 429).length, 15);
});

test('parallel AI calls: the log chain stays intact (no forked or duplicate sequence numbers)', async () => {
  const p = platform();
  const { as } = await p.developer();
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => post(as, '/v1/ai/chat', { messages: [{ role: 'user', content: `q${i}` }] })));
  assert.deepEqual(rs.map((r) => r.status), Array(10).fill(200));
  const v = await (await as('/v1/ai/logs/verify')).json();
  assert.equal(v.ok, true);
  assert.equal(v.entries, 10);
  const u = await (await as('/v1/usage')).json();
  assert.equal(u.totals.find((t) => t.product === 'ai').calls, 11); // 10 chats + the verify call: no lost counter updates
});

test('a failed ledger write leaves nothing behind (atomic): overspend attempt changes no row', async () => {
  const p = platform();
  const { as } = await p.developer();
  const base = await program(as);
  await post(as, `${base}/earn`, { member: 'a', points: 10 });
  const before = { tx: p.d1.raw.prepare('SELECT COUNT(*) n FROM loy_tx').get().n, logs: p.d1.raw.prepare('SELECT COUNT(*) n FROM logs').get().n };
  assert.equal((await post(as, `${base}/redeem`, { member: 'a', points: 11 })).status, 409);
  assert.deepEqual({ tx: p.d1.raw.prepare('SELECT COUNT(*) n FROM loy_tx').get().n, logs: p.d1.raw.prepare('SELECT COUNT(*) n FROM logs').get().n }, before);
});
