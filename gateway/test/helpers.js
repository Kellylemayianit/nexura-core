// Shared test harness. Not a test file itself.
import { handle, createStore } from '../src/handler.js';
import { createD1 } from './d1shim.js';

export const ENC_KEY = Buffer.alloc(32, 7).toString('base64');

export function platform(overrides = {}) {
  let t = Date.parse('2026-12-16T10:00:00Z');
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const d1 = createD1();
  const opts = { db: d1, adminKey: 'admin-secret', encryptionKey: ENC_KEY, now: clock.now, ...overrides };
  const engine = createStore();
  const call = (path, { method = 'GET', body, headers = {} } = {}) =>
    handle(new Request(`https://x.test${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), engine, opts);
  const admin = (path, o = {}) => call(path, { ...o, headers: { 'x-admin-key': 'admin-secret', ...(o.headers ?? {}) } });

  async function developer({ kyc = 'verified', kyb, env = 'sandbox', email = 'dev@example.com' } = {}) {
    const dev = await (await admin('/v1/admin/developers', { method: 'POST', body: { name: 'Test Dev', email } })).json();
    await admin(`/v1/admin/developers/${dev.id}`, { method: 'PATCH', body: { kyc, ...(kyb ? { kyb } : {}) } });
    const k = await (await admin(`/v1/admin/developers/${dev.id}/keys`, { method: 'POST', body: { env } })).json();
    return { dev, key: k.key, keyId: k.id, as: (path, o = {}) => call(path, { ...o, headers: { 'x-api-key': k.key, ...(o.headers ?? {}) } }) };
  }
  return { call, admin, developer, clock, opts, d1 };
}

// Scripted fetch for provider calls. Each step is a function (url, init) => Response, or throws.
export function scriptedFetch(...steps) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    const step = steps.shift();
    if (!step) throw new Error('unexpected extra fetch');
    return step(url, init);
  };
  f.calls = calls;
  return f;
}
export const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export const openaiOk = (text = 'hi', usage = { prompt_tokens: 5, completion_tokens: 7 }) => () => jsonRes({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage });
