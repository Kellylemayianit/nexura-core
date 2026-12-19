// OpenAI-compatible surface, tools, multi-part content, streaming, models.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platform, scriptedFetch, jsonRes, sseRes, anthropicEvent, oc, usageOnly, DONE, parseSse } from './helpers.js';
import { dumpAll } from './d1shim.js';

const msg = (content = 'Habari') => [{ role: 'user', content }];
const chatCompletions = (as, body, headers) => as('/v1/ai/chat/completions', { method: 'POST', body, ...(headers ? { headers } : {}) });
const addOpenai = (as, name = 'oa', extra = {}) => as(`/v1/ai/providers/${name}`, { method: 'PUT', body: { type: 'openai', api_key: 'sk-secret-1234', models: ['m1'], ...extra } });
const setDefaultRoute = (as, targets, extra = {}) => as('/v1/ai/routes/default', { method: 'PUT', body: { targets, ...extra } });
const okJson = (message, extra = {}) => () => jsonRes({ choices: [{ message, finish_reason: extra.finish ?? 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 5 } });
const getUsage = async (as) => (await (await as('/v1/usage')).json()).totals.find((t) => t.product === 'ai');
const logEntries = async (as) => (await (await as('/v1/ai/logs?limit=50')).json()).logs;

// ---------------------------------------------------------------- item 1: OpenAI-compatible endpoint

test('completions: standard OpenAI request and response, Bearer auth, default route (sandbox mock)', async () => {
  const p = platform();
  const { key } = await p.developer();
  const r = await p.call('/v1/ai/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: { model: 'default', messages: msg() } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.object, 'chat.completion');
  assert.match(j.id, /^chatcmpl-/);
  assert.equal(j.choices[0].message.role, 'assistant');
  assert.match(j.choices[0].message.content, /Habari/);
  assert.equal(j.choices[0].finish_reason, 'stop');
  assert.equal(j.usage.total_tokens, j.usage.prompt_tokens + j.usage.completion_tokens);
  assert.equal(r.headers.get('x-nexura-provider'), 'mock');
  assert.equal(j.x_nexura.log.seq, 1);
});

test('completions: "model" picks a route, a provider/model (model names may contain slashes), or fails clearly', async () => {
  const f = scriptedFetch(okJson({ role: 'assistant', content: 'one' }), okJson({ role: 'assistant', content: 'two' }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'oa', { models: ['meta/llama-3'] });
  await as('/v1/ai/routes/smart', { method: 'PUT', body: { targets: [{ provider: 'oa', model: 'meta/llama-3' }] } });
  assert.equal((await (await chatCompletions(as, { model: 'smart', messages: msg() })).json()).choices[0].message.content, 'one');
  assert.equal((await (await chatCompletions(as, { model: 'oa/meta/llama-3', messages: msg() })).json()).choices[0].message.content, 'two');
  assert.equal(f.calls[1].body.model, 'meta/llama-3'); // split at the FIRST slash only
  const miss = await chatCompletions(as, { model: 'gpt-4o', messages: msg() });
  assert.equal(miss.status, 404);
  const e = (await miss.json()).error;
  assert.equal(e.type, 'not_found_error');
  assert.equal(e.code, 'model_not_found');
  assert.match(e.message, /route|provider\/model/);
});

test('completions: errors use the OpenAI error shape; the legacy endpoint keeps the Nexura shape', async () => {
  const p = platform();
  const { as } = await p.developer();
  const bad = await chatCompletions(as, { model: 'default', messages: [{ role: 'robot', content: 'x' }] });
  assert.equal(bad.status, 400);
  const e = (await bad.json()).error;
  assert.deepEqual(Object.keys(e).sort(), ['code', 'message', 'param', 'type']);
  assert.equal(e.type, 'invalid_request_error');
  const legacy = await as('/v1/ai/chat', { method: 'POST', body: { messages: [{ role: 'robot', content: 'x' }] } });
  assert.equal((await legacy.json()).error.code, 'BAD_REQUEST');
});

test('both endpoints share one engine: one log chain, one usage meter; /chat rejects stream with a pointer', async () => {
  const p = platform();
  const { as } = await p.developer();
  await as('/v1/ai/chat', { method: 'POST', body: { messages: msg() } });
  await chatCompletions(as, { model: 'default', messages: msg() });
  const v = await (await as('/v1/ai/logs/verify')).json();
  assert.equal(v.ok, true);
  assert.equal(v.entries, 2);
  const s = await as('/v1/ai/chat', { method: 'POST', body: { messages: msg(), stream: true } });
  assert.equal(s.status, 400);
  assert.match((await s.json()).error.message, /chat\/completions/);
});

// ---------------------------------------------------------------- item 3: tools, response_format, multi-part, roles

const weather = { type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } };

test('tools, tool_choice and response_format pass to an OpenAI-compatible provider; tool_calls come back', async () => {
  const toolCalls = [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Nairobi"}' } }];
  const f = scriptedFetch(okJson({ role: 'assistant', content: null, tool_calls: toolCalls }, { finish: 'tool_calls' }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const body = { model: 'oa/m1', messages: msg('weather?'), tools: [weather], tool_choice: 'auto', response_format: { type: 'json_object' }, parallel_tool_calls: false };
  const j = await (await chatCompletions(as, body)).json();
  assert.deepEqual(f.calls[0].body.tools, [weather]);
  assert.equal(f.calls[0].body.tool_choice, 'auto');
  assert.deepEqual(f.calls[0].body.response_format, { type: 'json_object' });
  assert.equal(f.calls[0].body.parallel_tool_calls, false);
  assert.equal(j.choices[0].finish_reason, 'tool_calls');
  assert.equal(j.choices[0].message.content, null);
  assert.deepEqual(j.choices[0].message.tool_calls, toolCalls);
});

test('legacy /v1/ai/chat now carries tools too (tool_calls in the envelope)', async () => {
  const p = platform();
  const { as } = await p.developer();
  const j = await (await as('/v1/ai/chat', { method: 'POST', body: { messages: msg('x'), tools: [weather], tool_choice: 'required' } })).json();
  assert.equal(j.tool_calls[0].function.name, 'get_weather');
  assert.equal(j.content, '');
  assert.equal(j.finish_reason, 'tool_calls');
});

test('a full tool loop through the mock: forced tool call, then the tool result, then an answer', async () => {
  const p = platform();
  const { as } = await p.developer();
  const first = await (await chatCompletions(as, { model: 'default', messages: msg('weather?'), tools: [weather], tool_choice: 'required' })).json();
  const call = first.choices[0].message.tool_calls[0];
  const second = await (await chatCompletions(as, { model: 'default', tools: [weather], tool_choice: 'required', messages: [
    ...msg('weather?'), first.choices[0].message, { role: 'tool', tool_call_id: call.id, content: '{"temp":24}' } ] })).json();
  assert.equal(second.choices[0].finish_reason, 'stop'); // after a tool result the mock answers in text
  assert.match(second.choices[0].message.content, /mock/);
});

test('multi-part content: text and image parts reach an OpenAI-compatible provider as sent', async () => {
  const f = scriptedFetch(okJson({ role: 'assistant', content: 'a cat' }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const content = [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } }];
  await chatCompletions(as, { model: 'oa/m1', messages: [{ role: 'user', content }] });
  assert.deepEqual(f.calls[0].body.messages[0].content, content);
});

test('validation of tools, parts and roles', async () => {
  const p = platform();
  const { as } = await p.developer();
  const bad = async (body, re) => {
    const r = await chatCompletions(as, { model: 'default', ...body });
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    if (re) assert.match((await r.json()).error.message, re);
  };
  await bad({ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: {} }] }] }, /unsupported content part/);
  await bad({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://example.com/a.png' } }] }] }, /https URL or a base64 data URL/);
  await bad({ messages: [{ role: 'tool', content: 'x' }] }, /tool_call_id/);
  await bad({ messages: [{ role: 'user', content: 'x', tool_calls: [] }] }, /only assistant/);
  await bad({ messages: [{ role: 'assistant', content: null }] }, /content must be/);
  await bad({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'f' } }] }] }, /arguments/);
  await bad({ messages: msg(), tools: [{ type: 'function', function: { name: 'bad name!' } }] }, /name/);
  await bad({ messages: msg(), tool_choice: 'sometimes' }, /tool_choice/);
  await bad({ messages: msg(), response_format: { type: 'xml' } }, /response_format/);
  await bad({ messages: msg(), n: 2 }, /only n = 1/);
  await bad({ messages: msg(), stream: 'yes' }, /boolean/);
  // an assistant message that only calls a tool is valid
  const ok = await chatCompletions(as, { model: 'default', messages: [...msg(), { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'a', content: 'done' }] });
  assert.equal(ok.status, 200);
});

test('size limits: text is capped, images do not count as text, the body is capped', async () => {
  const p = platform();
  const { as } = await p.developer();
  assert.equal((await chatCompletions(as, { model: 'default', messages: msg('x'.repeat(200_001)) })).status, 413);
  const image = `data:image/png;base64,${'A'.repeat(1_500_000)}`; // 1.5 MB of image, well over the old 1 MB body limit
  const withImage = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: image } }] }];
  assert.equal((await chatCompletions(as, { model: 'default', messages: withImage })).status, 200);
  const huge = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(4_100_000)}` } }] }];
  const r = await chatCompletions(as, { model: 'default', messages: huge });
  assert.equal(r.status, 413);
});

test('the cache key includes tools, tool_choice and response_format (no wrong cache hits)', async () => {
  const f = scriptedFetch(okJson({ role: 'assistant', content: 'plain' }), okJson({ role: 'assistant', content: 'json' }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  await setDefaultRoute(as, [{ provider: 'oa', model: 'm1' }], { cache_ttl: 300 });
  const a = await (await chatCompletions(as, { model: 'default', messages: msg() })).json();
  const b = await (await chatCompletions(as, { model: 'default', messages: msg(), response_format: { type: 'json_object' } })).json();
  assert.equal(a.choices[0].message.content, 'plain');
  assert.equal(b.choices[0].message.content, 'json'); // not served from the first call's cache entry
  assert.equal(f.calls.length, 2);
  const again = await chatCompletions(as, { model: 'default', messages: msg() });
  assert.equal(again.headers.get('x-nexura-cached'), 'true');
  assert.equal(f.calls.length, 2);
});

// ---- Anthropic translation

test('Anthropic request: system, tool calls, tool results, images, tools and tool_choice are translated', async () => {
  const f = scriptedFetch(() => jsonRes({ content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Nairobi' } }], stop_reason: 'tool_use', usage: { input_tokens: 30, output_tokens: 12 } }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await as('/v1/ai/providers/an', { method: 'PUT', body: { type: 'anthropic', api_key: 'ak-777', models: ['claude-x'] } });
  const messages = [
    { role: 'system', content: 'Be brief' }, { role: 'developer', content: 'Use metric' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }, { type: 'image_url', image_url: { url: 'https://example.com/x.jpg' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Kisumu"}' } }, { id: 'c2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Mombasa"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '24C' }, { role: 'tool', tool_call_id: 'c2', content: '31C' },
  ];
  const j = await (await chatCompletions(as, { model: 'an/claude-x', messages, tools: [weather], tool_choice: { type: 'function', function: { name: 'get_weather' } }, stop: 'END', parallel_tool_calls: false, max_tokens: 99 })).json();
  const b = f.calls[0].body;
  assert.equal(b.system, 'Be brief\n\nUse metric');
  assert.equal(b.max_tokens, 99);
  assert.deepEqual(b.stop_sequences, ['END']);
  assert.deepEqual(b.messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
  assert.deepEqual(b.messages[0].content[2], { type: 'image', source: { type: 'url', url: 'https://example.com/x.jpg' } });
  assert.deepEqual(b.messages[1].content.map((x) => [x.type, x.id]), [['tool_use', 'c1'], ['tool_use', 'c2']]);
  assert.deepEqual(b.messages[1].content[0].input, { city: 'Kisumu' });
  assert.equal(b.messages.length, 3);
  assert.deepEqual(b.messages[2].content.map((x) => [x.type, x.tool_use_id, x.content]), [['tool_result', 'c1', '24C'], ['tool_result', 'c2', '31C']]); // merged into ONE user message
  assert.deepEqual(b.tools, [{ name: 'get_weather', description: 'Weather', input_schema: weather.function.parameters }]);
  assert.deepEqual(b.tool_choice, { type: 'tool', name: 'get_weather', disable_parallel_tool_use: true });
  // response: tool_use block -> OpenAI tool_calls
  assert.equal(j.choices[0].finish_reason, 'tool_calls');
  assert.equal(j.choices[0].message.content, 'Let me check.');
  assert.deepEqual(j.choices[0].message.tool_calls, [{ id: 'toolu_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Nairobi"}' } }]);
  assert.deepEqual(j.usage, { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 });
});

test('Anthropic: tool_choice none drops tools; response_format becomes an instruction; bad tool arguments are a 400', async () => {
  const f = scriptedFetch(() => jsonRes({ content: [{ type: 'text', text: '{}' }], stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 1 } }));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await as('/v1/ai/providers/an', { method: 'PUT', body: { type: 'anthropic', api_key: 'ak', models: ['c'] } });
  const j = await (await chatCompletions(as, { model: 'an/c', messages: msg(), tools: [weather], tool_choice: 'none', response_format: { type: 'json_schema', json_schema: { name: 's', schema: { type: 'object' } } } })).json();
  assert.equal(f.calls[0].body.tools, undefined);
  assert.match(f.calls[0].body.system, /JSON schema/);
  assert.equal(j.choices[0].finish_reason, 'length'); // max_tokens -> length
  const broken = await chatCompletions(as, { model: 'an/c', messages: [...msg(), { role: 'assistant', content: null, tool_calls: [{ id: 'z', type: 'function', function: { name: 'f', arguments: '{not json' } }] }] });
  assert.equal(broken.status, 400);
});

// ---------------------------------------------------------------- item 2: streaming

const hello = () => [oc({ role: 'assistant', content: '' }), oc({ content: 'Jam' }), oc({ content: 'bo' }), oc({}, 'stop'), usageOnly(11, 4), DONE];

test('stream (OpenAI-compatible): chunks pass through, ends with [DONE], usage chunk only if asked, upstream asked for usage', async () => {
  const f = scriptedFetch(() => sseRes(hello()), () => sseRes(hello()));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const r = await chatCompletions(as, { model: 'oa/m1', messages: msg(), stream: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  assert.equal(f.calls[0].body.stream, true);
  assert.deepEqual(f.calls[0].body.stream_options, { include_usage: true });
  const events = parseSse(await r.text());
  assert.equal(events.at(-1), '[DONE]');
  assert.equal(events.filter((e) => e !== '[DONE]').map((e) => e.choices[0]?.delta?.content ?? '').join(''), 'Jambo');
  assert.ok(!events.some((e) => e !== '[DONE]' && e.usage), 'usage chunk is hidden unless the client asked');
  const asked = parseSse(await (await chatCompletions(as, { model: 'oa/m1', messages: msg(), stream: true, stream_options: { include_usage: true } })).text());
  assert.deepEqual(asked.filter((e) => e !== '[DONE]').at(-1).usage, { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 });
});

test('stream: after it ends, the call is logged and metered once, from the provider usage; no content in the log', async () => {
  const f = scriptedFetch(() => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'top secret answer' }), oc({}, 'stop'), usageOnly(11, 4), DONE]));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const r = await chatCompletions(as, { model: 'oa/m1', messages: msg('a confidential prompt'), stream: true });
  await r.text();
  await p.settle();
  const u = await getUsage(as);
  assert.equal(u.units, 15);
  assert.equal(u.calls, 2); // the provider-setup call and the stream call each count once; usage is metered once
  const logs = await logEntries(as);
  const e = logs[0].payload;
  assert.equal(e.stream, true);
  assert.equal(e.status, 'ok');
  assert.equal(e.usage_source, 'provider');
  assert.deepEqual(e.usage, { input_tokens: 11, output_tokens: 4 });
  assert.ok(!dumpAll(p.d1).includes('top secret answer') && !dumpAll(p.d1).includes('a confidential prompt'));
  assert.equal((await (await as('/v1/ai/logs/verify')).json()).ok, true);
});

test('stream fallback happens only before the first byte: HTTP error, empty stream, or error event first', async () => {
  const f = scriptedFetch(
    () => jsonRes({}, 503),
    () => sseRes([DONE]), // 200 but no data at all
    () => sseRes(['data: {"error":{"message":"overloaded"}}\n\n']), // error before any content
    () => sseRes(hello()),
  );
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  for (const n of ['a', 'b', 'c', 'd']) await addOpenai(as, n);
  await setDefaultRoute(as, ['a', 'b', 'c', 'd'].map((n) => ({ provider: n, model: 'm' })));
  const r = await chatCompletions(as, { model: 'default', messages: msg(), stream: true });
  assert.equal(r.headers.get('x-nexura-provider'), 'd');
  assert.equal(parseSse(await r.text()).at(-1), '[DONE]');
  assert.equal(f.calls.length, 4);
  await p.settle();
  assert.equal((await logEntries(as))[0].payload.attempts, 4);
});

test('stream: an error after the first byte is NOT retried elsewhere; the client gets an error event; it is logged as an error', async () => {
  const f = scriptedFetch(() => sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'partial' })], { failAfter: 2 }), () => sseRes(hello()));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a'); await addOpenai(as, 'b');
  await setDefaultRoute(as, [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }]);
  const r = await chatCompletions(as, { model: 'default', messages: msg(), stream: true });
  const events = parseSse(await r.text());
  assert.equal(events.at(-1).error.code, 'stream_interrupted');
  assert.equal(events.filter((e) => e !== '[DONE]' && e.choices?.[0]?.delta?.content === 'partial').length, 1);
  assert.equal(f.calls.length, 1); // never moved to provider b mid-answer
  await p.settle();
  const e = (await logEntries(as))[0].payload;
  assert.equal(e.status, 'error');
  assert.equal(e.usage_source, 'estimated');
});

test('stream: when the client disconnects, the upstream is cancelled and the call is still logged and metered', async () => {
  const up = sseRes([oc({ role: 'assistant', content: '' }), oc({ content: 'one two three' })], { hang: true });
  const f = scriptedFetch(() => up);
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const r = await chatCompletions(as, { model: 'oa/m1', messages: msg('hello there my friend'), stream: true });
  const reader = r.body.getReader();
  await reader.read();
  await reader.cancel();
  await p.settle();
  assert.equal(up.state.cancelled, true);
  const e = (await logEntries(as))[0].payload;
  assert.equal(e.status, 'client_closed');
  assert.ok((await getUsage(as)).units > 0);
});

test('stream with tool calls (OpenAI): deltas pass through and the log holds hashes only', async () => {
  const f = scriptedFetch(() => sseRes([
    oc({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    oc({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }), oc({ tool_calls: [{ index: 0, function: { arguments: '"Nairobi"}' } }] }),
    oc({}, 'tool_calls'), usageOnly(20, 8), DONE,
  ]));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as);
  const text = await (await chatCompletions(as, { model: 'oa/m1', messages: msg(), tools: [weather], stream: true })).text();
  const events = parseSse(text).filter((e) => e !== '[DONE]');
  assert.equal(events.flatMap((e) => e.choices[0]?.delta?.tool_calls ?? []).map((t) => t.function.arguments ?? '').join(''), '{"city":"Nairobi"}');
  assert.equal(events.at(-1).choices[0].finish_reason, 'tool_calls');
  await p.settle();
  assert.ok(!dumpAll(p.d1).includes('Nairobi'));
  assert.equal((await logEntries(as))[0].payload.status, 'ok');
});

test('stream (Anthropic): events are translated to OpenAI chunks, tool_use arguments stream as deltas, usage is exact', async () => {
  const ev = (e) => anthropicEvent(e);
  const f = scriptedFetch(() => sseRes([
    ev({ type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 25, output_tokens: 1 } } }),
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking ' } }),
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'now.' } }),
    ev({ type: 'content_block_stop', index: 0 }),
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_7', name: 'get_weather', input: {} } }),
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } }),
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"Nairobi"}' } }),
    ev({ type: 'content_block_stop', index: 1 }),
    ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 18 } }),
    ev({ type: 'message_stop' }),
  ]));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await as('/v1/ai/providers/an', { method: 'PUT', body: { type: 'anthropic', api_key: 'ak', models: ['c'] } });
  const r = await chatCompletions(as, { model: 'an/c', messages: msg(), tools: [weather], stream: true, stream_options: { include_usage: true } });
  assert.equal(f.calls[0].body.stream, true);
  const events = parseSse(await r.text());
  assert.equal(events.at(-1), '[DONE]');
  const chunks = events.filter((e) => e !== '[DONE]');
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join(''), 'Checking now.');
  const calls = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls ?? []);
  assert.deepEqual(calls[0], { index: 0, id: 'toolu_7', type: 'function', function: { name: 'get_weather', arguments: '' } });
  assert.equal(calls.slice(1).map((c) => c.function.arguments).join(''), '{"city":"Nairobi"}');
  assert.equal(calls.every((c) => c.index === 0), true); // tool index counts tool calls, not content blocks
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason).choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 25, completion_tokens: 18, total_tokens: 43 });
  await p.settle();
  assert.equal((await getUsage(as)).units, 43);
});

test('stream (mock, sandbox): no provider needed; a forced tool call streams too', async () => {
  const p = platform();
  const { as } = await p.developer();
  const plain = parseSse(await (await chatCompletions(as, { model: 'default', messages: msg('Habari yako'), stream: true })).text());
  assert.match(plain.filter((e) => e !== '[DONE]').map((e) => e.choices[0]?.delta?.content ?? '').join(''), /Habari yako/);
  const tool = parseSse(await (await chatCompletions(as, { model: 'default', messages: msg(), tools: [weather], tool_choice: 'required', stream: true })).text());
  const names = tool.filter((e) => e !== '[DONE]').flatMap((e) => e.choices[0]?.delta?.tool_calls ?? []).map((t) => t.function.name).filter(Boolean);
  assert.deepEqual(names, ['get_weather']);
  await p.settle();
  assert.equal((await logEntries(as)).length, 2);
});

test('stream: a stream that fails on every target returns a JSON error (nothing was sent), and is logged', async () => {
  const f = scriptedFetch(() => jsonRes({}, 500), () => jsonRes({}, 429));
  const p = platform({ fetch: f });
  const { as } = await p.developer();
  await addOpenai(as, 'a'); await addOpenai(as, 'b');
  await setDefaultRoute(as, [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }]);
  const r = await chatCompletions(as, { model: 'default', messages: msg(), stream: true });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).error.code, 'all_providers_failed');
  assert.equal((await logEntries(as))[0].payload.status, 'error');
});

// ---------------------------------------------------------------- item 4: models

test('GET /v1/ai/models: OpenAI-style list + providers and the routes that use them, never secrets', async () => {
  const p = platform();
  const { as } = await p.developer();
  await addOpenai(as, 'oa', { models: ['m1', 'm2'] });
  await as('/v1/ai/routes/fast', { method: 'PUT', body: { targets: [{ provider: 'oa', model: 'm1' }, { provider: 'mock', model: 'mock-1' }], cache_ttl: 60 } });
  const r = await as('/v1/ai/models');
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(!text.includes('sk-secret') && !text.includes('1234') && !text.includes('secret"'));
  const j = JSON.parse(text);
  assert.equal(j.object, 'list');
  const ids = j.data.map((d) => d.id);
  assert.ok(ids.includes('fast') && ids.includes('oa/m1') && ids.includes('oa/m2') && ids.includes('mock/mock-1'));
  assert.deepEqual(j.data.find((d) => d.id === 'oa/m1').routes, ['fast']);
  assert.deepEqual(j.data.find((d) => d.id === 'oa/m2').routes, []);
  const prov = j.providers.find((x) => x.name === 'oa');
  assert.deepEqual(prov.models.map((m) => [m.id, m.routes]), [['m1', ['fast']], ['m2', []]]);
  assert.equal(j.providers.find((x) => x.name === 'mock').builtin, true);
  assert.deepEqual(j.routes[0].targets.map((t) => t.provider), ['oa', 'mock']);
});
