// Conformance check: the real OpenAI SDK -> HTTP -> Nexura Worker code (handler + D1 stand-in) -> scripted upstream providers.
// The SDK is NOT a dependency of this repo. Run it without saving it:
//   cd gateway && npm install --no-save openai && node scripts/sdk-conformance.mjs
// It streams a tool-calling conversation with a failing first provider (fallback), then prints what Nexura
// returned, metered and logged. It never contacts a real provider.
import http from 'node:http';
import OpenAI from 'openai';
import { handle, createStore } from '../src/handler.js';
import { platform, scriptedFetch, jsonRes, sseRes, oc, usageOnly, DONE } from '../test/helpers.js';

const weather = { type: 'function', function: { name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };

// Upstream script: provider "nv" is down (503) -> fallback to "orr", which streams a tool call; then the next turn streams text.
const upstream = scriptedFetch(
  () => jsonRes({}, 503),
  () => sseRes([
    oc({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    oc({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
    oc({ tool_calls: [{ index: 0, function: { arguments: '"Nairobi"}' } }] }),
    oc({}, 'tool_calls'), usageOnly(40, 12), DONE,
  ]),
  () => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'It is ' }), oc({ content: '24C in Nairobi.' }), oc({}, 'stop'), usageOnly(70, 9), DONE]),
);
const p = platform({ fetch: upstream });
const dev = await p.developer();
for (const n of ['nv', 'orr']) await dev.as(`/v1/ai/providers/${n}`, { method: 'PUT', body: { type: 'openai', api_key: `key-${n}-0000`, base_url: n === 'nv' ? 'https://integrate.api.nvidia.com/v1' : 'https://openrouter.ai/api/v1', models: ['some/model'] } });
await dev.as('/v1/ai/routes/agent', { method: 'PUT', body: { targets: [{ provider: 'nv', model: 'some/model' }, { provider: 'orr', model: 'some/model' }] } });

// A real HTTP server around the Worker's fetch handler.
const engine = createStore();
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
  const response = await handle(request, engine, p.opts);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return res.end();
  const reader = response.body.getReader();
  res.on('close', () => reader.cancel().catch(() => {}));
  for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseURL = `http://127.0.0.1:${server.address().port}/v1/ai`;

const client = new OpenAI({ apiKey: dev.key, baseURL, maxRetries: 0 });
const out = {};

// 1. models.list through the SDK
const models = await client.models.list();
out.models = models.data.map((m) => m.id);

// 2. streaming tool-calling conversation, using the SDK's own accumulator
const messages = [{ role: 'user', content: 'Weather in Nairobi?' }];
const turn1 = client.chat.completions.stream({ model: 'agent', messages, tools: [weather], stream_options: { include_usage: true } });
const final1 = await turn1.finalChatCompletion();
const call = final1.choices[0].message.tool_calls[0];
out.turn1 = { finish: final1.choices[0].finish_reason, tool: call.function.name, args: call.function.arguments, usage: final1.usage };

messages.push(final1.choices[0].message, { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ temp_c: 24 }) });
const turn2 = client.chat.completions.stream({ model: 'agent', messages, tools: [weather], stream_options: { include_usage: true } });
const textParts = [];
turn2.on('content', (delta) => textParts.push(delta));
const final2 = await turn2.finalChatCompletion();
out.turn2 = { finish: final2.choices[0].finish_reason, text: final2.choices[0].message.content, streamedDeltas: textParts.length, usage: final2.usage };

// 3. non-streaming through the SDK (sandbox mock via the default route is not used: provider is configured, so use the mock explicitly)
const plain = await client.chat.completions.create({ model: 'mock-1', messages: [{ role: 'user', content: 'Habari' }] });
out.nonStream = plain.choices[0].message.content;

// 4. SDK error parsing
try { await client.chat.completions.create({ model: 'nope', messages: [{ role: 'user', content: 'x' }] }); } catch (e) { out.error = { name: e.constructor.name, status: e.status, code: e.code, type: e.type }; }

// 5. what Nexura recorded
await p.settle();
out.upstreamCalls = upstream.calls.map((c) => ({ url: c.url, stream: c.body?.stream, tools: c.body?.tools?.length }));
const usage = await (await dev.as('/v1/usage')).json();
out.usage = usage.totals.find((t) => t.product === 'ai');
const logs = (await (await dev.as('/v1/ai/logs')).json()).logs;
out.log = logs.slice().reverse().map((l) => ({ stream: l.payload.stream ?? false, status: l.payload.status, provider: l.payload.provider, attempts: l.payload.attempts, usage: l.payload.usage }));
out.logVerify = (await (await dev.as('/v1/ai/logs/verify')).json()).ok;
const rawLog = JSON.stringify(logs);
out.promptOrAnswerInLog = ['Nairobi', 'Weather in', '24C', 'get_weather'].some((w) => rawLog.includes(w));
server.close();
console.log(JSON.stringify(out, null, 2));
