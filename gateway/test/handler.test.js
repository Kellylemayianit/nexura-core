import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, createStore } from '../src/handler.js';

const call = (path, { method = 'GET', body, headers = {}, store, opts } = {}) =>
  handle(new Request(`https://x.test${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }), store ?? createStore(), opts ?? { open: true });

test('health and root are open', async () => {
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/v1/health')).status, 200);
});

test('selftest over HTTP reports zero failures', async () => {
  const r = await call('/v1/selftest');
  const j = await r.json();
  assert.equal(j.failed, 0);
  assert.ok(j.total >= 10);
});

test('/api prefix is stripped (Vercel)', async () => {
  const r = await call('/api/v1/fsm');
  assert.equal(r.status, 200);
  assert.ok((await r.json()).transitions.length > 10);
});

test('full on-ramp through stateful endpoints', async () => {
  const store = createStore();
  const created = await (await call('/v1/intents', { method: 'POST', body: { kind: 'on_ramp', owner: 'amina', amount: 1000 }, store })).json();
  await call(`/v1/intents/${created.id}/start`, { method: 'POST', store });
  await call(`/v1/intents/${created.id}/attest`, { method: 'POST', body: { attestor: 'A', outcome: 'confirmed', amount: 1000 }, store });
  const done = await (await call(`/v1/intents/${created.id}/attest`, { method: 'POST', body: { attestor: 'B', outcome: 'confirmed', amount: 1000 }, store })).json();
  assert.equal(done.intent.state, 'SETTLED');
  const led = await (await call('/v1/ledger', { store })).json();
  assert.equal(led.balances.amina, 1000);
  assert.equal(led.invariantOk, true);
});

test('expiring an in-flight payout returns 409 INVALID_TRANSITION', async () => {
  const store = createStore();
  await call('/v1/faucet', { method: 'POST', body: { owner: 'a', amount: 500 }, store });
  const c = await (await call('/v1/intents', { method: 'POST', body: { kind: 'off_ramp', owner: 'a', amount: 200 }, store })).json();
  await call(`/v1/intents/${c.id}/start`, { method: 'POST', store });
  const r = await call(`/v1/intents/${c.id}/expire`, { method: 'POST', store });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error.code, 'INVALID_TRANSITION');
});

test('off-ramp without balance is rejected with 409', async () => {
  const r = await call('/v1/intents', { method: 'POST', body: { kind: 'off_ramp', owner: 'a', amount: 1 } });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error.code, 'INSUFFICIENT_BALANCE');
});

test('user key is enforced and accepted in a header only, never in the URL', async () => {
  const opts = { apiKey: 'secret' };
  assert.equal((await call('/v1/fsm', { opts })).status, 401);
  assert.equal((await call('/v1/fsm', { opts, headers: { 'x-api-key': 'secret' } })).status, 200);
  assert.equal((await call('/v1/fsm', { opts, headers: { authorization: 'Bearer secret' } })).status, 200);
  assert.equal((await call('/v1/fsm?key=secret', { opts })).status, 401);
});

test('with no keys configured the ramp routes fail closed (503), not open', async () => {
  const r = await call('/v1/fsm', { opts: {} });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'ROLE_NOT_CONFIGURED');
});

test('three roles, three keys: a user key cannot attest, mint or change params', async () => {
  const opts = { apiKey: 'u', attestorKey: 't', adminKey: 'a' };
  const store = createStore();
  const as = (key, header) => ({ [header]: key });
  const post = (path, body, headers) => call(path, { method: 'POST', body, headers, store, opts });
  assert.equal((await post('/v1/faucet', { owner: 'x', amount: 100 }, as('u', 'x-api-key'))).status, 401);
  assert.equal((await post('/v1/faucet', { owner: 'x', amount: 100 }, as('a', 'x-admin-key'))).status, 200);
  const i = await (await post('/v1/intents', { kind: 'on_ramp', owner: 'x', amount: 50 }, as('u', 'x-api-key'))).json();
  assert.equal((await post(`/v1/intents/${i.id}/start`, undefined, as('u', 'x-api-key'))).status, 200);
  assert.equal((await post(`/v1/intents/${i.id}/attest`, { attestor: 'A', outcome: 'confirmed' }, as('u', 'x-api-key'))).status, 401);
  assert.equal((await post(`/v1/intents/${i.id}/attest`, { attestor: 'A', outcome: 'confirmed' }, as('t', 'x-attestor-key'))).status, 200);
  assert.equal((await post(`/v1/intents/${i.id}/expire`, undefined, as('u', 'x-api-key'))).status, 401);
  assert.equal((await post('/v1/admin/params', { safetyBps: 5000 }, as('u', 'x-api-key'))).status, 401);
  assert.equal((await post('/v1/admin/params', { safetyBps: 5000 }, as('a', 'x-admin-key'))).status, 200);
});

test('Daraja callback: disabled without a token, 404 on a wrong token, accepted on the right one', async () => {
  const cb = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_1', ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 10 }] } } } };
  const post = (path, opts, store) => call(path, { method: 'POST', body: cb, opts, store });
  assert.equal((await post('/v1/callbacks/daraja/stk/abc', { apiKey: 'u' })).status, 503);
  assert.equal((await post('/v1/callbacks/daraja/stk', { callbackToken: 'abc', apiKey: 'u' })).status, 401); // the old token-less path is gone
  assert.equal((await post('/v1/callbacks/daraja/stk/wrong', { callbackToken: 'abc', apiKey: 'u' })).status, 404);
  assert.equal((await post('/v1/callbacks/daraja/stk/abc', { callbackToken: 'abc', apiKey: 'u' })).status, 200);
});

test('duplicate Daraja callback is detected, not re-processed', async () => {
  const store = createStore();
  const opts = { apiKey: 'u', callbackToken: 'tok' };
  const cb = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_9', ResultCode: 0 } } };
  await call('/v1/callbacks/daraja/stk/tok', { method: 'POST', body: cb, store, opts });
  await call('/v1/callbacks/daraja/stk/tok', { method: 'POST', body: cb, store, opts });
  const list = (await (await call('/v1/callbacks', { store, opts, headers: { 'x-api-key': 'u' } })).json()).callbacks;
  assert.equal(list.length, 2);
  assert.equal(list[0].duplicate, false);
  assert.equal(list[1].duplicate, true);
});

test('a callback flood cannot erase real events, and is rate limited', async () => {
  const store = createStore();
  const opts = { apiKey: 'u', callbackToken: 'tok', adminKey: 'a' };
  await call('/v1/intents', { method: 'POST', body: { kind: 'on_ramp', owner: 'x', amount: 5 }, store, opts, headers: { 'x-api-key': 'u' } });
  const codes = [];
  for (let n = 0; n < 250; n++) {
    codes.push((await call('/v1/callbacks/daraja/stk/tok', { method: 'POST', body: { Body: { stkCallback: { CheckoutRequestID: `fake${n}`, ResultCode: 0 } } }, store, opts })).status);
  }
  assert.equal(codes.filter((c) => c === 200).length, 120);
  assert.ok(codes.includes(429));
  const events = (await (await call('/v1/events', { store, opts, headers: { 'x-api-key': 'u' } })).json()).events;
  assert.ok(events.some((e) => e.type === 'ramp_intent_created'), 'the real event is still there');
});

test('hostile input gets clean 4xx answers and never leaks internals', async () => {
  const store = createStore();
  const hit = (path, init = {}) => call(path, { ...init, store });
  const nul = await hit('/v1/intents', { method: 'POST', body: null, headers: {} });
  const raw = (path, text) => handle(new Request(`https://x.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text }), store, { open: true });
  for (const bad of ['null', '[]', '"x"', '{nope']) {
    const r = await raw('/v1/intents', bad);
    assert.equal(r.status, 400, bad);
    assert.equal((await r.json()).error.code, 'BAD_JSON');
  }
  const i = await (await hit('/v1/intents', { method: 'POST', body: { kind: 'on_ramp', owner: 'x', amount: 5 } })).json();
  for (const action of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const r = await hit(`/v1/intents/${i.id}/${action}`, { method: 'POST' });
    assert.equal(r.status, 404, action);
    const text = await r.text();
    assert.ok(!/is not a function|\[object/.test(text), `${action} leaks no internals`);
  }
  assert.ok(nul.status === 400 || nul.status === 201); // body-less create is a validation error, not a crash
});

test('params: safetyBps is capped at 10000 and mintingPaused must be a real boolean', async () => {
  const store = createStore();
  const set = (body) => call('/v1/admin/params', { method: 'POST', body, store });
  assert.equal((await set({ safetyBps: 1_000_000 })).status, 400);
  assert.equal((await set({ safetyBps: 10_000 })).status, 200);
  const r = await set({ mintingPaused: 'false' });
  assert.equal(r.status, 400);
  assert.equal((await set({ mintingPaused: true })).status, 200);
  assert.equal((await set({ mintingPaused: false })).status, 200);
});

test('create-intent is idempotent with request_id: a retry never locks funds twice', async () => {
  const store = createStore();
  await call('/v1/faucet', { method: 'POST', body: { owner: 'x', amount: 100 }, store });
  const mk = (amount) => call('/v1/intents', { method: 'POST', body: { kind: 'off_ramp', owner: 'x', amount, request_id: 'order-1' }, store });
  const a = await (await mk(60)).json();
  const b = await (await mk(60)).json();
  assert.equal(b.id, a.id);
  assert.equal(b.replayed, true);
  const ledger = await (await call('/v1/ledger', { store })).json();
  assert.equal(ledger.escrow, 60);
  assert.equal((await mk(70)).status, 422);
});

test('unknown route is a clean 404', async () => {
  const r = await call('/nope');
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'NOT_FOUND');
});

// ---- Daraja callbacks are durable and the duplicate flag is exact (audit: "callback records live in memory") ----
import { createD1 } from './d1shim.js';

test('callbacks persist in the database: a second Worker instance sees them and flags the repeat as a duplicate', async () => {
  const db = createD1();
  const opts = { apiKey: 'u', callbackToken: 'tok', db };
  const cb = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_persist', ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 25 }] } } } };
  const instanceA = createStore();
  const instanceB = createStore(); // a different Worker instance with its own (empty) memory
  assert.equal((await call('/v1/callbacks/daraja/stk/tok', { method: 'POST', body: cb, store: instanceA, opts })).status, 200);
  assert.equal((await call('/v1/callbacks/daraja/stk/tok', { method: 'POST', body: cb, store: instanceB, opts })).status, 200);
  const list = (await (await call('/v1/callbacks', { store: instanceB, opts, headers: { 'x-api-key': 'u' } })).json()).callbacks;
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((c) => [c.checkoutRequestId, c.resultCode, c.amount, c.duplicate]), [['ws_CO_persist', 0, 25, false], ['ws_CO_persist', 0, 25, true]]);
});

test('six identical callbacks arriving at once: exactly one is "new", the rest are flagged duplicate', async () => {
  const db = createD1();
  const opts = { apiKey: 'u', callbackToken: 'tok', db };
  const cb = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_race', ResultCode: 1032 } } };
  const rs = await Promise.all(Array.from({ length: 6 }, () => call('/v1/callbacks/daraja/stk/tok', { method: 'POST', body: cb, store: createStore(), opts })));
  assert.deepEqual(rs.map((r) => r.status), Array(6).fill(200));
  const list = (await (await call('/v1/callbacks', { store: createStore(), opts, headers: { 'x-api-key': 'u' } })).json()).callbacks;
  assert.equal(list.filter((c) => c.duplicate === false).length, 1);
  assert.equal(list.length, 6);
});
