// Shared test harness. Not a test file itself.
import { handle, createStore } from '../src/handler.js';
import { createD1 } from './d1shim.js';

export const ENC_KEY = Buffer.alloc(32, 7).toString('base64');

export function platform(overrides = {}) {
  let t = Date.parse('2026-12-16T10:00:00Z');
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const d1 = createD1();
  const pending = [];
  const opts = { db: d1, adminKey: 'admin-secret', encryptionKey: ENC_KEY, now: clock.now, waitUntil: (pr) => pending.push(pr.catch(() => {})), ...overrides };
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
  // settle(): wait for work scheduled with waitUntil (stream logging and metering happen after the response ends)
  const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  return { call, admin, developer, clock, opts, d1, settle };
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

// A scripted upstream SSE response. Events are objects (sent as "data: <json>") or raw strings.
// hang: never finish after the last event. failAfter: error the connection after N events.
// res.state.cancelled tells you whether the gateway closed the upstream connection.
export function sseRes(events, { hang = false, failAfter = null, status = 200 } = {}) {
  const state = { cancelled: false };
  const enc = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream({
    async pull(c) {
      if (failAfter !== null && i >= failAfter) { c.error(new Error('connection reset')); return; }
      if (i >= events.length) { if (hang) await new Promise(() => {}); c.close(); return; }
      const e = events[i++];
      c.enqueue(enc.encode(typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`));
    },
    cancel() { state.cancelled = true; },
  });
  const res = new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
  res.state = state;
  return res;
}
// Anthropic frames each event with "event: <type>".
export const anthropicEvent = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
// An OpenAI streaming chunk.
export const oc = (delta, finish = null, extra = {}) => ({ id: 'chatcmpl-up', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
export const usageOnly = (p, c) => ({ id: 'chatcmpl-up', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [], usage: { prompt_tokens: p, completion_tokens: c, total_tokens: p + c } });
export const DONE = 'data: [DONE]\n\n';
// Parse an SSE body into its data payloads (objects, or "[DONE]").
export const parseSse = (text) => text.split('\n\n').map((b) => b.trim()).filter(Boolean).map((b) => b.replace(/^data: /, '')).map((d) => (d === '[DONE]' ? d : JSON.parse(d)));

// A scripted stand-in for the Workers AI binding (env.AI). Each step is (model, input) => result, or throws.
export function scriptedAi(...steps) {
  const calls = [];
  const ai = {
    async run(model, input) {
      calls.push({ model, input });
      const step = steps.shift();
      if (!step) throw new Error('unexpected extra AI call');
      return step(model, input);
    },
  };
  ai.calls = calls;
  return ai;
}
