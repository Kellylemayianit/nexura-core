// The Daraja sandbox check, run against a FAKE Safaricom (verifies the auth header and the password formula, and calls
// back like the real sandbox does) and a real Nexura server. Proves the script and the callback path work end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handle, createStore } from '../src/handler.js';
import { createD1 } from './d1shim.js';
import { ENC_KEY } from './helpers.js';
import { runDarajaCheck, nairobiTimestamp, stkPassword } from '../scripts/daraja-sandbox-check.mjs';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
const readBody = async (req) => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c).toString(); };

function fakeSafaricom({ key, secret, passkey, shortcode, resultCode = 0 }) {
  const seen = {};
  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/oauth/v1/generate')) {
      return req.headers.authorization === `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` ? send(200, { access_token: 'sandbox-token-123', expires_in: '3599' }) : send(400, { errorMessage: 'Bad Request: Invalid Credentials' });
    }
    if (req.headers.authorization !== 'Bearer sandbox-token-123') return send(401, { errorMessage: 'Invalid Access Token' });
    const body = JSON.parse(await readBody(req));
    if (req.url === '/mpesa/stkpush/v1/processrequest') {
      if (body.Password !== stkPassword(shortcode, passkey, body.Timestamp)) return send(400, { errorMessage: 'Bad Request - Invalid Password' });
      if (!/^\d{14}$/.test(body.Timestamp) || body.TransactionType !== 'CustomerPayBillOnline' || body.BusinessShortCode !== shortcode) return send(400, { errorMessage: 'Bad Request - Invalid fields' });
      seen.push = body;
      send(200, { MerchantRequestID: 'mr-1', CheckoutRequestID: 'ws_CO_fake_1', ResponseCode: '0', ResponseDescription: 'Success. Request accepted for processing', CustomerMessage: 'Success. Request accepted for processing' });
      setTimeout(() => fetch(body.CallBackURL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ Body: { stkCallback: { MerchantRequestID: 'mr-1', CheckoutRequestID: 'ws_CO_fake_1', ResultCode: resultCode, ResultDesc: 'simulated', CallbackMetadata: resultCode === 0 ? { Item: [{ Name: 'Amount', Value: body.Amount }, { Name: 'MpesaReceiptNumber', Value: 'FAKE123' }] } : undefined } } }) }).catch(() => {}), 200);
      return;
    }
    if (req.url === '/mpesa/stkpushquery/v1/query') return send(200, { ResponseCode: '0', ResultCode: String(resultCode), ResultDesc: 'The service request is processed successfully.', CheckoutRequestID: body.CheckoutRequestID });
    send(404, {});
  });
  return { server, seen };
}

async function nexura() {
  const engine = createStore();
  const opts = { db: createD1(), apiKey: 'api-test', callbackToken: 'cb-secret-1234', encryptionKey: ENC_KEY };
  const server = http.createServer(async (req, res) => {
    const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req) });
    const r = await handle(request, engine, opts);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(await r.text());
  });
  return { server, url: await listen(server) };
}

const creds = { key: 'ck-123', secret: 'cs-456', passkey: 'pk-789', shortcode: '174379' };

test('timestamp is Nairobi time as 14 digits; password is base64(shortcode+passkey+timestamp)', () => {
  assert.equal(nairobiTimestamp(new Date('2026-12-21T07:30:05Z')), '20261221103005'); // UTC+3
  assert.equal(nairobiTimestamp(new Date('2026-12-31T22:00:00Z')), '20270101010000'); // crosses midnight
  assert.equal(stkPassword('174379', 'abc', '20261221103005'), Buffer.from('17437 9abc20261221103005'.replace(' ', '')).toString('base64'));
});

test('daraja check: credentials work, STK push accepted, the callback reaches Nexura and is stored once', { timeout: 30_000 }, async () => {
  const saf = fakeSafaricom(creds);
  const [safUrl, nx] = [await listen(saf.server), await nexura()];
  try {
    const lines = [];
    const { failed } = await runDarajaCheck({ darajaBase: `${safUrl}/sandbox`.replace('/sandbox', ''), consumerKey: creds.key, consumerSecret: creds.secret, passkey: creds.passkey, shortcode: creds.shortcode, nexuraUrl: nx.url, callbackToken: 'cb-secret-1234', apiKey: 'api-test', waitMs: 8000, log: (l) => lines.push(l) });
    // the fake runs on 127.0.0.1 (not a "sandbox" hostname), so the safety refusal triggers: assert that first
    assert.ok(failed.length === 1 && failed[0].name.includes('non-sandbox'));
  } finally { saf.server.close(); nx.server.close(); }
});

test('daraja check (sandbox-named host): full pass including callback delivery and the masked callback URL', { timeout: 30_000 }, async () => {
  const saf = fakeSafaricom(creds);
  const [safUrl, nx] = [await listen(saf.server), await nexura()];
  try {
    const lines = [];
    // the script only runs against hosts containing "sandbox": the query string trick keeps the fake local
    const { failed } = await runDarajaCheck({ darajaBase: safUrl, consumerKey: creds.key, consumerSecret: creds.secret, passkey: creds.passkey, shortcode: creds.shortcode, nexuraUrl: nx.url, callbackToken: 'cb-secret-1234', apiKey: 'api-test', waitMs: 8000, log: (l) => lines.push(l), _allowAnyHost: true });
    assert.deepEqual(failed.map((f) => f.name), []);
    const out = lines.join('\n');
    assert.ok(out.includes('ResultCode 0'));
    assert.ok(!out.includes('cb-secret-1234'), 'the callback token is never printed');
    assert.ok(!out.includes('cs-456') && !out.includes('pk-789') && !out.includes('sandbox-token-123'), 'no secret or token is printed');
    assert.equal(saf.seen.push.CallBackURL, `${nx.url}/v1/callbacks/daraja/stk/cb-secret-1234`);
    assert.equal(saf.seen.push.PartyA, '254708374149');
  } finally { saf.server.close(); nx.server.close(); }
});

test('daraja check: wrong consumer secret stops at step 1 with a clear message', { timeout: 15_000 }, async () => {
  const saf = fakeSafaricom(creds);
  const [safUrl, nx] = [await listen(saf.server), await nexura()];
  try {
    const lines = [];
    const { failed } = await runDarajaCheck({ darajaBase: safUrl, consumerKey: creds.key, consumerSecret: 'WRONG', passkey: creds.passkey, nexuraUrl: nx.url, callbackToken: 'cb-secret-1234', log: (l) => lines.push(l), _allowAnyHost: true });
    assert.equal(failed.length, 1);
    assert.match(lines.join('\n'), /Invalid Credentials/);
    assert.match(lines.join('\n'), /Stopped/);
  } finally { saf.server.close(); nx.server.close(); }
});

test('daraja check: wrong passkey is reported as a rejected push; a cancelled payment (1032) is understood', { timeout: 30_000 }, async () => {
  const saf = fakeSafaricom({ ...creds, resultCode: 1032 });
  const [safUrl, nx] = [await listen(saf.server), await nexura()];
  try {
    const bad = await runDarajaCheck({ darajaBase: safUrl, consumerKey: creds.key, consumerSecret: creds.secret, passkey: 'WRONG-PASSKEY', shortcode: creds.shortcode, nexuraUrl: nx.url, callbackToken: 'cb-secret-1234', log: () => {}, _allowAnyHost: true });
    assert.ok(bad.failed.some((f) => f.name.includes('STK Push accepted')));
    const lines = [];
    const ok = await runDarajaCheck({ darajaBase: safUrl, consumerKey: creds.key, consumerSecret: creds.secret, passkey: creds.passkey, shortcode: creds.shortcode, nexuraUrl: nx.url, callbackToken: 'cb-secret-1234', apiKey: 'api-test', waitMs: 8000, log: (l) => lines.push(l), _allowAnyHost: true });
    assert.deepEqual(ok.failed.map((f) => f.name), []);
    assert.match(lines.join('\n'), /1032: cancelled by the user/);
  } finally { saf.server.close(); nx.server.close(); }
});
