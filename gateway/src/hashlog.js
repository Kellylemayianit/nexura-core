// Tamper-evident append-only log in D1. Each entry includes the hash of the previous one, so changing
// or deleting any past entry breaks every hash after it. The (scope, seq) primary key makes appends
// safe under concurrency: if two writers race for the same slot, one fails and retries on the next.
// Publish the head hash somewhere outside your control (later: the Nexura chain) to make it provable.
import { sha256Hex, stableStringify } from './crypto.js';
import { ApiError } from './errors.js';

const GENESIS = 'GENESIS';
export const MAX_TRIES = 30;
// Small random wait before retrying a contended write, growing with the attempt number.
export const backoff = (attempt) => (attempt === 0 ? null : new Promise((r) => setTimeout(r, Math.random() * Math.min(attempt, 10) * 3)));

export async function head(db, scope) {
  const r = await db.prepare('SELECT seq, hash FROM logs WHERE scope = ? ORDER BY seq DESC LIMIT 1').bind(scope).first();
  return r ? { seq: r.seq, hash: r.hash } : { seq: 0, hash: GENESIS };
}

// Build the next entry and the statement that inserts it, so callers can put it in a batch
// together with other writes (one atomic transaction).
export async function prepareAppend(db, scope, payload, now = Date.now, knownHead) {
  const h = knownHead ?? (await head(db, scope));
  const body = { seq: h.seq + 1, ts: new Date(now()).toISOString(), prev: h.hash, payload };
  const hash = await sha256Hex(stableStringify(body));
  const entry = { ...body, hash };
  const stmt = db.prepare('INSERT INTO logs (scope, seq, ts, prev, payload, hash) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(scope, entry.seq, entry.ts, entry.prev, JSON.stringify(payload), hash);
  return { entry, stmt };
}

export async function append(db, scope, payload, now = Date.now) {
  for (let i = 0; i < MAX_TRIES; i++) {
    await backoff(i);
    const { entry, stmt } = await prepareAppend(db, scope, payload, now);
    try { await stmt.run(); return entry; } catch { /* slot taken by a concurrent writer: re-read the head and retry */ }
  }
  throw new ApiError(503, 'BUSY', 'could not append to the log right now; retry');
}

const toEntry = (r) => ({ seq: r.seq, ts: r.ts, prev: r.prev, payload: JSON.parse(r.payload), hash: r.hash });

export async function read(db, scope, { limit = 50 } = {}) {
  const { results } = await db.prepare('SELECT seq, ts, prev, payload, hash FROM logs WHERE scope = ? ORDER BY seq DESC LIMIT ?').bind(scope, limit).all();
  return results.map(toEntry); // newest first
}

export async function verify(db, scope) {
  const h = await head(db, scope);
  let prev = GENESIS;
  let expected = 1;
  for (;;) {
    const { results } = await db.prepare('SELECT seq, ts, prev, payload, hash FROM logs WHERE scope = ? AND seq >= ? ORDER BY seq LIMIT 500').bind(scope, expected).all();
    if (!results.length) break;
    for (const r of results) {
      const e = toEntry(r);
      const fail = (reason) => ({ ok: false, entries: h.seq, head: h.hash, brokenAt: expected, reason });
      if (e.seq !== expected) return fail('entry missing');
      if (e.prev !== prev) return fail('chain link broken');
      const { hash, ...body } = e;
      if ((await sha256Hex(stableStringify(body))) !== hash) return fail('entry was modified');
      prev = hash;
      expected++;
    }
  }
  if (expected - 1 !== h.seq || prev !== h.hash) return { ok: false, entries: h.seq, head: h.hash, brokenAt: expected, reason: 'head does not match last entry' };
  return { ok: true, entries: h.seq, head: h.hash };
}
