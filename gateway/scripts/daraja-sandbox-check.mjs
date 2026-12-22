#!/usr/bin/env node
// Daraja (M-Pesa) SANDBOX check. One file, no packages, Node 18+. No real money moves in the sandbox.
//
// It proves three things before we build the Daraja toolkit:
//   1. your Consumer Key and Secret work (OAuth token),
//   2. an STK Push request is accepted with your shortcode and passkey,
//   3. Safaricom's callback actually reaches your Nexura Worker (and is stored).
//
// Secrets come from environment variables, never from arguments, and are never printed:
//   DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET, DARAJA_PASSKEY     required
//   CALLBACK_TOKEN   required: the same secret you set on the Worker (it forms the callback URL)
//   API_KEY          optional but recommended: lets this script read /v1/callbacks to confirm delivery
//   DARAJA_SHORTCODE default 174379 (the sandbox shortcode)
//   DARAJA_PHONE     default 254708374149 (Safaricom's sandbox test number)
//   NEXURA_URL       default https://nexura-core.kaelentechnologies.workers.dev
//   DARAJA_BASE      default https://sandbox.safaricom.co.ke  (never point this at production)
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Daraja wants Nairobi time as YYYYMMDDHHmmss.
export function nairobiTimestamp(d = new Date()) {
  const s = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d);
  return s.replace(/\D/g, '');
}
export const stkPassword = (shortcode, passkey, timestamp) => Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

const RESULT_MEANING = { 0: 'success: the (simulated) payment went through', 1: 'insufficient balance', 1032: 'cancelled by the user', 1037: 'timed out waiting for the user', 2001: 'wrong PIN' };

export async function runDarajaCheck(cfg) {
  const { darajaBase = 'https://sandbox.safaricom.co.ke', consumerKey, consumerSecret, passkey, shortcode = '174379', phone = '254708374149', amount = 1, nexuraUrl, callbackToken, apiKey, waitMs = 90_000, log = console.log, _allowAnyHost = false } = cfg; // _allowAnyHost is for the local tests only
  const results = [];
  const check = (name, ok, got) => {
    results.push({ name, ok: Boolean(ok) });
    log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && got !== undefined ? `\n          got: ${(typeof got === 'string' ? got : JSON.stringify(got)).slice(0, 300)}` : ''}`);
    return Boolean(ok);
  };
  const post = async (url, headers, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  };

  log('\n== Daraja sandbox check (no real money)');
  if (!_allowAnyHost && !/sandbox/.test(darajaBase)) { check('refusing to run against a non-sandbox URL', false, darajaBase); return { results, failed: results.filter((r) => !r.ok) }; }
  const callbackUrl = `${nexuraUrl}/v1/callbacks/daraja/stk/${callbackToken}`;
  log(`  callback URL Safaricom will use: ${nexuraUrl}/v1/callbacks/daraja/stk/${'*'.repeat(8)}${String(callbackToken).slice(-4)}`);

  // 1. OAuth
  let token;
  try {
    const res = await fetch(`${darajaBase}/oauth/v1/generate?grant_type=client_credentials`, { headers: { authorization: `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64')}` }, signal: AbortSignal.timeout(60_000) });
    const j = await res.json().catch(() => null);
    token = j?.access_token;
    check('Safaricom accepts your Consumer Key and Secret (OAuth token)', res.status === 200 && typeof token === 'string' && token.length > 10, `HTTP ${res.status} ${j?.errorMessage ?? ''}`);
  } catch (e) { check('reach Safaricom OAuth', false, e.message); }
  if (!token) { log('\nStopped: without a token nothing else can be tested. Re-check the Consumer Key/Secret of the SANDBOX app.'); return { results, failed: results.filter((r) => !r.ok) }; }

  // 2. STK Push
  const timestamp = nairobiTimestamp();
  const password = stkPassword(shortcode, passkey, timestamp);
  const push = await post(`${darajaBase}/mpesa/stkpush/v1/processrequest`, { authorization: `Bearer ${token}` }, {
    BusinessShortCode: shortcode, Password: password, Timestamp: timestamp, TransactionType: 'CustomerPayBillOnline', Amount: amount,
    PartyA: phone, PartyB: shortcode, PhoneNumber: phone, CallBackURL: callbackUrl, AccountReference: 'NexuraSandbox', TransactionDesc: 'Nexura sandbox check',
  });
  const checkoutId = push.json?.CheckoutRequestID;
  check('STK Push accepted (shortcode + passkey are right)', push.status === 200 && push.json?.ResponseCode === '0' && Boolean(checkoutId), `HTTP ${push.status} ${push.json?.errorMessage ?? push.json?.ResponseDescription ?? push.text.slice(0, 120)}`);
  if (!checkoutId) { log('\nStopped: the push was not accepted. A wrong passkey or shortcode is the usual cause.'); return { results, failed: results.filter((r) => !r.ok) }; }
  log(`  CheckoutRequestID: ${checkoutId}`);

  // 3. Did the callback reach Nexura?
  if (!apiKey) {
    log('  SKIP  cannot confirm delivery: API_KEY not set. Check later with: GET /v1/callbacks (x-api-key header).');
  } else {
    log(`  waiting up to ${Math.round(waitMs / 1000)} s for Safaricom to call back...`);
    const end = Date.now() + waitMs;
    let seen = null;
    while (Date.now() < end && !seen) {
      const res = await fetch(`${nexuraUrl}/v1/callbacks`, { headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
      const list = res?.ok ? (await res.json()).callbacks : [];
      seen = list.find((c) => c.checkoutRequestId === checkoutId) ?? null;
      if (!seen) await sleep(3000);
    }
    check('Safaricom\'s callback reached your Worker and was stored', Boolean(seen), 'no callback arrived in time (see the notes below)');
    if (seen) {
      log(`        ResultCode ${seen.resultCode}: ${RESULT_MEANING[seen.resultCode] ?? 'see the Daraja docs'}${seen.amount ? `, amount ${seen.amount}` : ''}`);
      check('the callback was recorded once (not flagged duplicate)', seen.duplicate === false);
    }
  }

  // 4. Ask Safaricom for the status (informational)
  const q = await post(`${darajaBase}/mpesa/stkpushquery/v1/query`, { authorization: `Bearer ${token}` }, { BusinessShortCode: shortcode, Password: password, Timestamp: timestamp, CheckoutRequestID: checkoutId });
  check('STK Push status query answers', (q.status === 200 && q.json?.ResponseCode === '0') || q.json?.errorCode === '500.001.1001', `HTTP ${q.status} ${q.text.slice(0, 120)}`);
  if (q.json?.ResultDesc) log(`        Safaricom says: ${q.json.ResultDesc}`);

  const failed = results.filter((r) => !r.ok);
  log(`\n${'='.repeat(60)}\n${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.some((f) => f.name.includes('callback reached'))) {
    log('\nIf the callback did not arrive: the sandbox sometimes delays or skips callbacks. Wait a minute and run `GET /v1/callbacks`.');
    log('If it still never appears, confirm CALLBACK_TOKEN here matches the Worker\'s secret exactly (a wrong token is a silent 404).');
  }
  return { results, failed };
}

async function main() {
  const need = ['DARAJA_CONSUMER_KEY', 'DARAJA_CONSUMER_SECRET', 'DARAJA_PASSKEY', 'CALLBACK_TOKEN'];
  const missing = need.filter((n) => !process.env[n]);
  if (missing.length) {
    console.error(`Missing: ${missing.join(', ')}\nSet each one without showing it on screen, for example:\n  read -rs -p "Consumer key: " DARAJA_CONSUMER_KEY; export DARAJA_CONSUMER_KEY`);
    process.exit(2);
  }
  const { failed } = await runDarajaCheck({
    darajaBase: process.env.DARAJA_BASE ?? 'https://sandbox.safaricom.co.ke',
    consumerKey: process.env.DARAJA_CONSUMER_KEY, consumerSecret: process.env.DARAJA_CONSUMER_SECRET, passkey: process.env.DARAJA_PASSKEY,
    shortcode: process.env.DARAJA_SHORTCODE ?? '174379', phone: process.env.DARAJA_PHONE ?? '254708374149',
    nexuraUrl: (process.env.NEXURA_URL ?? 'https://nexura-core.kaelentechnologies.workers.dev').replace(/\/+$/, ''),
    callbackToken: process.env.CALLBACK_TOKEN, apiKey: process.env.API_KEY,
  });
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
