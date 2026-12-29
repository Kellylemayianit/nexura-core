// OpenAI chat format <-> provider formats. Pure functions: no network, no storage.
// Internal shape everywhere is the OpenAI chat shape; the Anthropic adapter translates at the edge.
import { ApiError } from './errors.js';

export const ROLES = ['system', 'developer', 'user', 'assistant', 'tool'];
const MAX_MESSAGES = 200;
export const MAX_TEXT_CHARS = 200_000; // text only; images are bounded by the request body limit
const MAX_TOOLS = 128;
const MAX_TOOL_CALLS = 64;

const bad = (msg) => new ApiError(400, 'BAD_REQUEST', msg);
const rid = () => `call_${Math.random().toString(36).slice(2, 12)}`;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Rough token count when a provider reports none: about 4 characters per token.
export const estimateTokens = (chars) => Math.ceil(chars / 4);
export const charsOf = (messages) => messages.reduce((n, m) => n + textOf(m.content).length + (m.tool_calls ?? []).reduce((k, t) => k + t.function.arguments.length, 0), 0);

// Plain text of a message content (string, or an array of parts).
export const textOf = (c) => (Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text ?? '' : '')).join('') : c ?? '');

function validateParts(parts, where) {
  let chars = 0;
  for (const p of parts) {
    if (!isObj(p)) throw bad(`${where}: each content part must be an object`);
    if (p.type === 'text') {
      if (typeof p.text !== 'string') throw bad(`${where}: text parts need a string "text"`);
      chars += p.text.length;
    } else if (p.type === 'image_url') {
      const url = p.image_url?.url;
      if (typeof url !== 'string' || !(url.startsWith('https://') || /^data:image\/(png|jpe?g|gif|webp);base64,/.test(url))) {
        throw bad(`${where}: image_url.url must be an https URL or a base64 data URL (png, jpeg, gif, webp)`);
      }
    } else {
      throw bad(`${where}: unsupported content part type "${p.type}" (supported: text, image_url)`);
    }
  }
  return chars;
}

// Validate and normalise an OpenAI-style chat request. Returns only fields we forward.
export function validateRequest(body) {
  const { messages } = body;
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) throw bad(`messages must be a list of 1 to ${MAX_MESSAGES} items`);
  let chars = 0;
  messages.forEach((m, i) => {
    const where = `messages[${i}]`;
    if (!isObj(m) || !ROLES.includes(m.role)) throw bad(`${where}: role must be one of ${ROLES.join(', ')}`);
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) chars += validateParts(m.content, where);
    else if (!(m.content === null || m.content === undefined) || m.role !== 'assistant' || !m.tool_calls) throw bad(`${where}: content must be a string or a list of parts`);
    if (m.role === 'tool') {
      if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) throw bad(`${where}: tool messages need tool_call_id`);
      if (Array.isArray(m.content) && m.content.some((p) => p?.type !== 'text')) throw bad(`${where}: tool message content can only contain text`);
    }
    if (m.tool_calls !== undefined) {
      if (m.role !== 'assistant') throw bad(`${where}: only assistant messages can carry tool_calls`);
      if (!Array.isArray(m.tool_calls) || !m.tool_calls.length || m.tool_calls.length > MAX_TOOL_CALLS) throw bad(`${where}: tool_calls must be a list of 1 to ${MAX_TOOL_CALLS}`);
      for (const tc of m.tool_calls) {
        if (!isObj(tc) || typeof tc.id !== 'string' || !tc.id || tc.type !== 'function' || !isObj(tc.function) || typeof tc.function.name !== 'string' || typeof tc.function.arguments !== 'string') {
          throw bad(`${where}: each tool call needs id, type "function" and function {name, arguments (JSON string)}`);
        }
        chars += tc.function.arguments.length;
      }
    }
  });
  if (chars > MAX_TEXT_CHARS) throw new ApiError(413, 'BODY_TOO_LARGE', `message text is limited to ${MAX_TEXT_CHARS} characters in total`);

  const out = { messages };
  const num = (k, lo, hi) => {
    if (body[k] === undefined || body[k] === null) return;
    if (typeof body[k] !== 'number' || !(body[k] >= lo && body[k] <= hi)) throw bad(`${k} must be a number from ${lo} to ${hi}`);
    out[k] = body[k];
  };
  num('temperature', 0, 2); num('top_p', 0, 1); num('presence_penalty', -2, 2); num('frequency_penalty', -2, 2);
  const maxTok = body.max_tokens ?? body.max_completion_tokens;
  if (maxTok !== undefined && maxTok !== null) {
    if (!Number.isInteger(maxTok) || maxTok < 1 || maxTok > 100_000) throw bad('max_tokens must be an integer from 1 to 100000');
    out.max_tokens = maxTok;
  }
  if (body.seed !== undefined && body.seed !== null) {
    if (!Number.isInteger(body.seed)) throw bad('seed must be an integer');
    out.seed = body.seed;
  }
  if (body.stop !== undefined && body.stop !== null) {
    const stop = Array.isArray(body.stop) ? body.stop : [body.stop];
    if (stop.length > 4 || stop.some((s) => typeof s !== 'string' || !s || s.length > 100)) throw bad('stop must be up to 4 short strings');
    out.stop = stop;
  }
  if (body.n !== undefined && body.n !== 1) throw bad('only n = 1 is supported');
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || !body.tools.length || body.tools.length > MAX_TOOLS) throw bad(`tools must be a list of 1 to ${MAX_TOOLS}`);
    for (const t of body.tools) {
      if (!isObj(t) || t.type !== 'function' || !isObj(t.function) || typeof t.function.name !== 'string' || !/^[\w.-]{1,64}$/.test(t.function.name)) throw bad('each tool must be {type: "function", function: {name, description?, parameters?}} with a name of letters, digits, _ . -');
      if (t.function.parameters !== undefined && !isObj(t.function.parameters)) throw bad('tool parameters must be a JSON schema object');
    }
    out.tools = body.tools;
  }
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    const ok = ['auto', 'none', 'required'].includes(tc) || (isObj(tc) && tc.type === 'function' && typeof tc.function?.name === 'string');
    if (!ok) throw bad('tool_choice must be "auto", "none", "required" or {type: "function", function: {name}}');
    out.tool_choice = tc;
  }
  if (body.parallel_tool_calls !== undefined) {
    if (typeof body.parallel_tool_calls !== 'boolean') throw bad('parallel_tool_calls must be a boolean');
    out.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (body.response_format !== undefined) {
    const rf = body.response_format;
    const ok = isObj(rf) && (['text', 'json_object'].includes(rf.type) || (rf.type === 'json_schema' && isObj(rf.json_schema) && typeof rf.json_schema.name === 'string'));
    if (!ok) throw bad('response_format must be {type: "text"|"json_object"} or {type: "json_schema", json_schema: {name, schema}}');
    out.response_format = rf;
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw bad('stream must be a boolean');
  out.stream = body.stream === true;
  out.include_usage = body.stream_options?.include_usage === true;
  return out;
}

// The parts of the request that change the answer. Used for the cache key and the log's request hash.
export const semantic = (req) => ({
  messages: req.messages, temperature: req.temperature, max_tokens: req.max_tokens, top_p: req.top_p, stop: req.stop, seed: req.seed,
  presence_penalty: req.presence_penalty, frequency_penalty: req.frequency_penalty, tools: req.tools, tool_choice: req.tool_choice,
  parallel_tool_calls: req.parallel_tool_calls, response_format: req.response_format,
});

// ---------- OpenAI-compatible upstream ----------

export function openaiBody(req, model, { stream }) {
  const b = { model, messages: req.messages };
  for (const k of ['temperature', 'top_p', 'max_tokens', 'stop', 'seed', 'presence_penalty', 'frequency_penalty', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format']) {
    if (req[k] !== undefined) b[k] = req[k];
  }
  if (stream) { b.stream = true; b.stream_options = { include_usage: true }; } // usage chunk lets us meter exactly
  return b;
}

export function fromOpenAIResponse(j) {
  const c = j?.choices?.[0];
  if (!c) return null;
  const content = c.message?.content;
  const message = { role: 'assistant', content: content === null || content === undefined ? null : String(textOf(content)) };
  if (Array.isArray(c.message?.tool_calls) && c.message.tool_calls.length) message.tool_calls = c.message.tool_calls;
  return { message, finish_reason: c.finish_reason ?? null, usage: { input_tokens: j.usage?.prompt_tokens ?? 0, output_tokens: j.usage?.completion_tokens ?? 0 } };
}

// ---------- Anthropic ----------

const STOP_REASON = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', tool_use: 'tool_calls', refusal: 'content_filter' };

function imageBlock(url) {
  const m = url.match(/^data:(image\/[\w+.-]+);base64,(.+)$/s);
  return m ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } } : { type: 'image', source: { type: 'url', url } };
}

function partsToBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return (content ?? []).map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : imageBlock(p.image_url.url))).filter((b) => b.type !== 'text' || b.text);
}

export function toAnthropicRequest(req, model, { stream }) {
  const system = [];
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks); // Anthropic needs strictly alternating roles
    else out.push({ role, content: blocks });
  };
  for (const m of req.messages) {
    if (m.role === 'system' || m.role === 'developer') { const t = textOf(m.content); if (t) system.push(t); continue; }
    if (m.role === 'user') { push('user', partsToBlocks(m.content)); continue; }
    if (m.role === 'tool') { push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: textOf(m.content) }]); continue; }
    const blocks = partsToBlocks(m.content);
    for (const tc of m.tool_calls ?? []) {
      let input = {};
      try { input = JSON.parse(tc.function.arguments || '{}'); } catch { throw bad(`tool call ${tc.id}: arguments must be valid JSON`); }
      blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
    }
    push('assistant', blocks);
  }
  // A message that is just one piece of text stays a plain string, exactly as before.
  const compact = out.map((m) => (m.content.length === 1 && m.content[0].type === 'text' ? { role: m.role, content: m.content[0].text } : m));
  const body = { model, max_tokens: req.max_tokens ?? 1024, messages: compact };
  const sys = [...system];
  const rf = req.response_format;
  if (rf?.type === 'json_object') sys.push('Respond only with a single valid JSON object and nothing else.');
  if (rf?.type === 'json_schema') sys.push(`Respond only with a single valid JSON value that matches this JSON schema, and nothing else:\n${JSON.stringify(rf.json_schema.schema ?? {})}`);
  if (sys.length) body.system = sys.join('\n\n');
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.stop) body.stop_sequences = req.stop;
  if (req.tools && req.tool_choice !== 'none') {
    body.tools = req.tools.map((t) => ({ name: t.function.name, description: t.function.description ?? '', input_schema: t.function.parameters ?? { type: 'object', properties: {} } }));
    const tc = req.tool_choice;
    if (tc === 'required') body.tool_choice = { type: 'any' };
    else if (tc && typeof tc === 'object') body.tool_choice = { type: 'tool', name: tc.function.name };
    else body.tool_choice = { type: 'auto' };
    if (req.parallel_tool_calls === false) body.tool_choice.disable_parallel_tool_use = true;
  }
  if (stream) body.stream = true;
  return body;
}

export function fromAnthropicResponse(j) {
  if (!Array.isArray(j?.content)) return null;
  const text = j.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const calls = j.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  const message = { role: 'assistant', content: calls.length && !text ? null : text };
  if (calls.length) message.tool_calls = calls;
  return { message, finish_reason: STOP_REASON[j.stop_reason] ?? j.stop_reason ?? null, usage: { input_tokens: j.usage?.input_tokens ?? 0, output_tokens: j.usage?.output_tokens ?? 0 } };
}

// ---------- streaming translators: provider SSE event -> OpenAI chunks ----------

const chunk = (id, model, delta, finish = null) => ({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }] });

// Upstream is already OpenAI format: forward chunks, watch for errors, remember usage.
export class OpenAIStream {
  constructor() { this.usage = null; this.done = false; }
  feed(ev) {
    if (ev.data === '[DONE]') { this.done = true; return []; }
    let j;
    try { j = JSON.parse(ev.data); } catch { return []; }
    if (j.error) throw Object.assign(new Error(String(j.error.message ?? 'upstream error').slice(0, 200)), { upstream: true });
    if (j.usage) this.usage = { input_tokens: j.usage.prompt_tokens ?? 0, output_tokens: j.usage.completion_tokens ?? 0 };
    return [j];
  }
  finish() { return []; }
}

export class AnthropicStream {
  constructor(model) { this.id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`; this.model = model; this.usage = { input_tokens: 0, output_tokens: 0 }; this.tool = new Map(); this.nTools = 0; this.finish_reason = null; this.sentRole = false; this.done = false; }
  feed(ev) {
    let j;
    try { j = JSON.parse(ev.data); } catch { return []; }
    const out = [];
    switch (j.type) {
      case 'message_start':
        this.id = j.message?.id ? `chatcmpl-${j.message.id}` : this.id;
        this.usage.input_tokens = j.message?.usage?.input_tokens ?? 0;
        this.usage.output_tokens = j.message?.usage?.output_tokens ?? 0;
        this.sentRole = true;
        out.push(chunk(this.id, this.model, { role: 'assistant', content: '' }));
        break;
      case 'content_block_start':
        if (j.content_block?.type === 'tool_use') {
          const index = this.nTools++;
          this.tool.set(j.index, index);
          out.push(chunk(this.id, this.model, { tool_calls: [{ index, id: j.content_block.id, type: 'function', function: { name: j.content_block.name, arguments: '' } }] }));
        }
        break;
      case 'content_block_delta':
        if (j.delta?.type === 'text_delta' && j.delta.text) out.push(chunk(this.id, this.model, { content: j.delta.text }));
        else if (j.delta?.type === 'input_json_delta' && this.tool.has(j.index)) out.push(chunk(this.id, this.model, { tool_calls: [{ index: this.tool.get(j.index), function: { arguments: j.delta.partial_json ?? '' } }] }));
        break;
      case 'message_delta':
        this.finish_reason = STOP_REASON[j.delta?.stop_reason] ?? j.delta?.stop_reason ?? this.finish_reason;
        if (j.usage?.output_tokens !== undefined) this.usage.output_tokens = j.usage.output_tokens;
        break;
      case 'message_stop':
        this.done = true;
        break;
      case 'error':
        throw Object.assign(new Error(String(j.error?.message ?? 'upstream error').slice(0, 200)), { upstream: true });
      default: // ping, content_block_stop
    }
    return out;
  }
  finish() {
    const out = [];
    if (this.sentRole) out.push(chunk(this.id, this.model, {}, this.finish_reason ?? 'stop'));
    return out;
  }
}

// The final "usage" chunk OpenAI sends when stream_options.include_usage is true.
export const usageChunk = (id, model, usage) => ({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens } });

// Collects what a stream said, for the log hash and for usage when the provider sent none.
export class Accumulator {
  constructor() { this.text = ''; this.calls = new Map(); this.finish_reason = null; this.id = null; }
  add(c) {
    this.id ??= c.id;
    const ch = c.choices?.[0];
    if (!ch) return;
    if (ch.delta?.content && this.text.length < 2_000_000) this.text += ch.delta.content;
    for (const tc of ch.delta?.tool_calls ?? []) {
      const cur = this.calls.get(tc.index ?? 0) ?? { id: '', name: '', arguments: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      this.calls.set(tc.index ?? 0, cur);
    }
    if (ch.finish_reason) this.finish_reason = ch.finish_reason;
  }
  toolCalls() { return [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v); }
}

// ---------- OpenAI-format response (non-streaming) ----------
export function toOpenAIResponse({ id, model, message, finish_reason, usage, extra }) {
  return {
    id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message, finish_reason: finish_reason ?? 'stop' }],
    usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens },
    ...(extra ? { x_nexura: extra } : {}),
  };
}

// ---------- Workers AI ----------
// Workers AI answers in two shapes depending on the model: older "@cf/..." models return {response, tool_calls, usage};
// newer models return full OpenAI chat completions. Both are handled here.

function toolCallsFrom(list) {
  return (Array.isArray(list) ? list : []).map((tc) => {
    const fn = tc.function ?? tc;
    const args = fn.arguments;
    return { id: tc.id ?? rid(), type: 'function', function: { name: fn.name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) } };
  }).filter((tc) => tc.function.name);
}

export function workersAIInput(req, model, { stream }) {
  // Workers AI rejects "content": null (verified against the live API, error 5006) but accepts "". An assistant message
  // that only carries tool_calls has null content in the OpenAI format, so send an empty string instead.
  const flat = (m) => {
    if (Array.isArray(m.content) && m.content.every((p) => p.type === 'text')) return { ...m, content: textOf(m.content) };
    return m.content === null || m.content === undefined ? { ...m, content: '' } : m;
  };
  const input = { messages: req.messages.map(flat) };
  for (const k of ['max_tokens', 'temperature', 'top_p', 'seed', 'presence_penalty', 'frequency_penalty', 'stop', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format']) {
    if (req[k] !== undefined) input[k] = req[k];
  }
  if (stream) { input.stream = true; if (!model.startsWith('@cf/')) input.stream_options = { include_usage: true }; }
  return input;
}

export function fromWorkersAI(out, req) {
  if (!out || typeof out !== 'object') return null;
  if (Array.isArray(out.choices)) return fromOpenAIResponse(out);
  const calls = toolCallsFrom(out.tool_calls);
  const text = typeof out.response === 'string' ? out.response : null;
  if (text === null && !calls.length) return null;
  const message = { role: 'assistant', content: calls.length && !text ? null : text ?? '' };
  if (calls.length) message.tool_calls = calls;
  const u = out.usage;
  const usage = u ? { input_tokens: u.prompt_tokens ?? 0, output_tokens: u.completion_tokens ?? 0 } : { input_tokens: estimateTokens(charsOf(req.messages)), output_tokens: estimateTokens((text ?? '').length + calls.reduce((n, c) => n + c.function.arguments.length, 0)) };
  return { message, finish_reason: calls.length ? 'tool_calls' : 'stop', usage, usage_estimated: !u };
}

export class WorkersAIStream {
  // Workers AI streams overlap three formats in one stream (captured live, Dec 2026): OpenAI-style chunks that also carry
  // per-chunk (incremental) usage plus extra fields, a zero-usage chunk with empty choices, and a trailing legacy-style
  // event {"response":"","usage":{real totals}}. We forward only standard OpenAI fields, take the real totals from the
  // trailing event (or the sum of the per-chunk usage if it never comes), and never emit a chunk for the trailing event.
  constructor(model) { this.id = `chatcmpl-${rid().slice(5)}`; this.model = model; this.totals = null; this.sum = { input_tokens: 0, output_tokens: 0 }; this.mode = null; this.sentRole = false; this.nTools = 0; this.hadTools = false; this.done = false; }
  get usage() { return this.totals ?? (this.sum.input_tokens || this.sum.output_tokens ? { ...this.sum } : null); }
  feed(ev) {
    if (ev.data === '[DONE]') { this.done = true; return []; }
    let j;
    try { j = JSON.parse(ev.data); } catch { return []; }
    if (j.error) throw Object.assign(new Error(String(j.error.message ?? j.error).slice(0, 200)), { upstream: true });
    const u = j.usage ? { input_tokens: j.usage.prompt_tokens ?? 0, output_tokens: j.usage.completion_tokens ?? 0 } : null;
    const real = u && (u.input_tokens > 0 || u.output_tokens > 0);
    if (Array.isArray(j.choices) || j.object === 'chat.completion.chunk') { // OpenAI-style chunk
      this.mode = 'openai';
      if (!j.choices?.length) { if (real) this.totals = u; return []; } // usage-only chunk: never forwarded; we send our own at the end
      if (u) { this.sum.input_tokens += u.input_tokens; this.sum.output_tokens += u.output_tokens; }
      return [{ id: j.id ?? this.id, object: 'chat.completion.chunk', created: j.created ?? Math.floor(Date.now() / 1000), model: this.model, choices: j.choices.map((c) => ({ index: c.index ?? 0, delta: c.delta ?? {}, finish_reason: c.finish_reason ?? null })) }];
    }
    if (this.mode === 'openai') { if (real) this.totals = u; return []; } // the trailing totals event of an OpenAI-style stream
    this.mode ??= 'legacy'; // older models: {response: "..."} events
    if (real) this.totals = u;
    const out = [];
    const calls = toolCallsFrom(j.tool_calls);
    if (!this.sentRole && (typeof j.response === 'string' || calls.length)) { this.sentRole = true; out.push(chunk(this.id, this.model, { role: 'assistant', content: '' })); }
    if (typeof j.response === 'string' && j.response) out.push(chunk(this.id, this.model, { content: j.response }));
    for (const tc of calls) { this.hadTools = true; out.push(chunk(this.id, this.model, { tool_calls: [{ index: this.nTools++, id: tc.id, type: 'function', function: tc.function }] })); }
    return out;
  }
  finish() { return this.mode === 'legacy' && this.sentRole ? [chunk(this.id, this.model, {}, this.hadTools ? 'tool_calls' : 'stop')] : []; }
}
