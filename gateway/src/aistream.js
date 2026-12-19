// Server-Sent Events helpers. Zero dependencies; works on Workers and Node.
const enc = new TextEncoder();

// Incremental SSE parser: feed it text as it arrives, get complete events back.
// Handles events split across network chunks, CRLF, multi-line data and ": comment" keepalives.
export class SseParser {
  constructor() { this.buf = ''; }
  push(text) {
    this.buf += text.replace(/\r\n/g, '\n');
    const out = [];
    let i;
    while ((i = this.buf.indexOf('\n\n')) !== -1) {
      const ev = parseBlock(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 2);
      if (ev) out.push(ev);
    }
    return out;
  }
  flush() {
    const ev = this.buf.trim() ? parseBlock(this.buf) : null;
    this.buf = '';
    return ev ? [ev] : [];
  }
}

function parseBlock(block) {
  let event = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const c = line.indexOf(':');
    const field = c === -1 ? line : line.slice(0, c);
    const value = c === -1 ? '' : line.slice(c + 1).replace(/^ /, '');
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
  }
  return data.length ? { event, data: data.join('\n') } : null;
}

export const sseData = (obj) => enc.encode(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);
export const SSE_DONE = enc.encode('data: [DONE]\n\n');

// reader.read() with an idle limit. On timeout the caller cancels the reader.
export async function readWithTimeout(reader, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('idle timeout'), { name: 'TimeoutError' })), ms); });
  try { return await Promise.race([reader.read(), timeout]); } finally { clearTimeout(timer); }
}
