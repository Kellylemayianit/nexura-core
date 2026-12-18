// Loyalty ledger: closed-loop points per program, plus a revenue-split calculator.
//  - Integer points only. The database refuses any balance below zero (CHECK constraint).
//  - Every change is ONE atomic transaction: member balance + history row + hash-chain entry +
//    program totals + idempotency record. All of it commits, or none of it does.
//  - Concurrent writers are safe: the log's (scope, seq) primary key serialises them, and the loser retries.
//  - Idempotency keys: retrying the same request returns the original result, never double-credits.
//  - Closed-loop on purpose: no transfers between members and no cash-out. Points are not money.
import { ApiError } from './errors.js';
import { sha256Hex, stableStringify } from './crypto.js';
import * as hashlog from './hashlog.js';

const { MAX_TRIES, backoff } = hashlog;

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MEMBER = /^[\w.@+:-]{1,64}$/;
const MAX_POINTS = 1_000_000_000;
const MAX_BALANCE = 1_000_000_000_000;

const scope = (a, id) => `loy:${a.tenant}:${id}`;
const iso = (ctx) => new Date(ctx.now()).toISOString();
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const programOut = (r) => ({ id: r.id, name: r.name, unit: r.unit, total_issued: r.total_issued, total_redeemed: r.total_redeemed, created_at: r.created_at });

async function needProgram(ctx, auth, id) {
  const r = await ctx.db.prepare('SELECT * FROM loy_programs WHERE tenant = ? AND id = ?').bind(auth.tenant, id).first();
  if (!r) throw new ApiError(404, 'PROGRAM_NOT_FOUND', 'no such program');
  return programOut(r);
}

export async function createProgram(ctx, auth, body) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) throw new ApiError(400, 'BAD_REQUEST', 'name is required (max 100 chars)');
  const id = body.id ?? slug(body.name);
  if (!ID.test(id)) throw new ApiError(400, 'BAD_REQUEST', 'id must be lowercase letters, digits, - or _');
  const { c } = await ctx.db.prepare('SELECT COUNT(*) AS c FROM loy_programs WHERE tenant = ?').bind(auth.tenant).first();
  if (c >= 100) throw new ApiError(409, 'LIMIT_REACHED', 'at most 100 programs per environment');
  const unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim().slice(0, 20) : 'points';
  const prog = { id, name: body.name.trim(), unit, total_issued: 0, total_redeemed: 0, created_at: iso(ctx) };
  try {
    await ctx.db.prepare('INSERT INTO loy_programs (tenant, id, name, unit, created_at) VALUES (?, ?, ?, ?, ?)').bind(auth.tenant, id, prog.name, unit, prog.created_at).run();
  } catch {
    throw new ApiError(409, 'PROGRAM_EXISTS', 'a program with this id already exists');
  }
  return prog;
}

export async function listPrograms(ctx, auth) {
  const { results } = await ctx.db.prepare('SELECT * FROM loy_programs WHERE tenant = ? ORDER BY created_at, id LIMIT 100').bind(auth.tenant).all();
  return results.map(programOut);
}

export const getProgram = (ctx, auth, id) => needProgram(ctx, auth, id);

async function mutate(ctx, auth, programId, { type, member, points, reference, reason, idempotency_key }) {
  const prog = await needProgram(ctx, auth, programId);
  if (typeof member !== 'string' || !MEMBER.test(member)) throw new ApiError(400, 'BAD_REQUEST', 'member must be 1 to 64 characters: letters, digits and . _ @ + : -');
  if (!Number.isInteger(points) || Math.abs(points) > MAX_POINTS || points === 0 || (type !== 'adjust' && points < 0)) {
    throw new ApiError(400, 'BAD_REQUEST', type === 'adjust' ? 'points must be a non-zero integer (negative to deduct)' : 'points must be a positive integer');
  }
  if (reference !== undefined && (typeof reference !== 'string' || reference.length > 100)) throw new ApiError(400, 'BAD_REQUEST', 'reference must be a string up to 100 chars');
  if (type === 'adjust' && (typeof reason !== 'string' || !reason.trim() || reason.length > 200)) throw new ApiError(400, 'BAD_REQUEST', 'adjust needs a reason (max 200 chars)');
  if (idempotency_key !== undefined && (typeof idempotency_key !== 'string' || !idempotency_key || idempotency_key.length > 100)) throw new ApiError(400, 'BAD_REQUEST', 'idempotency_key must be a string up to 100 chars');

  const { db } = ctx;
  const reqHash = await sha256Hex(stableStringify({ type, member, points, reference: reference ?? null, reason: reason ?? null }));
  const idemHash = idempotency_key ? await sha256Hex(idempotency_key) : null;
  const replay = async () => {
    if (!idemHash) return null;
    const row = await db.prepare('SELECT req, result FROM loy_idem WHERE tenant = ? AND program = ? AND idem_key = ?').bind(auth.tenant, programId, idemHash).first();
    if (!row) return null;
    if (row.req !== reqHash) throw new ApiError(422, 'IDEMPOTENCY_MISMATCH', 'this idempotency_key was already used with different parameters');
    return { ...JSON.parse(row.result), replayed: true };
  };
  const already = await replay();
  if (already) return already;

  const delta = type === 'redeem' ? -points : points;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    await backoff(attempt);
    // Read the log head FIRST, then the balance: if anything commits after the head read, our insert
    // of the next sequence number collides and we retry with fresh state.
    const head = await hashlog.head(db, scope(auth, programId));
    const row = await db.prepare('SELECT balance FROM loy_members WHERE tenant = ? AND program = ? AND member = ?').bind(auth.tenant, programId, member).first();
    const balance = row?.balance ?? 0;
    const next = balance + delta;
    if (next < 0) throw new ApiError(409, 'INSUFFICIENT_POINTS', `member has ${balance} ${prog.unit}, cannot deduct ${-delta}`, { balance, requested: -delta });
    if (next > MAX_BALANCE) throw new ApiError(400, 'BAD_REQUEST', 'balance limit exceeded');

    const { entry, stmt: logStmt } = await hashlog.prepareAppend(db, scope(auth, programId), { type, member, delta, reference: reference ?? null, reason: reason ?? null, balance_after: next }, ctx.now, head);
    const result = { program: programId, member, type, delta, balance: next, entry: { seq: entry.seq, hash: entry.hash }, replayed: false };
    const now = iso(ctx);
    const stmts = [
      db.prepare('INSERT INTO loy_members (tenant, program, member, balance, earned, redeemed, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0, ?, ?) ON CONFLICT (tenant, program, member) DO NOTHING').bind(auth.tenant, programId, member, now, now),
      db.prepare('UPDATE loy_members SET balance = balance + ?, earned = earned + ?, redeemed = redeemed + ?, updated_at = ? WHERE tenant = ? AND program = ? AND member = ?').bind(delta, Math.max(delta, 0), Math.max(-delta, 0), now, auth.tenant, programId, member),
      db.prepare('INSERT INTO loy_tx (tenant, program, seq, member, ts, type, delta, reference) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(auth.tenant, programId, entry.seq, member, entry.ts, type, delta, reference ?? null),
      logStmt,
      db.prepare('UPDATE loy_programs SET total_issued = total_issued + ?, total_redeemed = total_redeemed + ? WHERE tenant = ? AND id = ?').bind(Math.max(delta, 0), Math.max(-delta, 0), auth.tenant, programId),
    ];
    if (idemHash) stmts.push(db.prepare('INSERT INTO loy_idem (tenant, program, idem_key, req, result, created) VALUES (?, ?, ?, ?, ?, ?)').bind(auth.tenant, programId, idemHash, reqHash, JSON.stringify(result), ctx.now()));
    try {
      await db.batch(stmts); // atomic: all of it commits or none of it does
      return result;
    } catch {
      const won = await replay(); // an identical concurrent request may have committed first
      if (won) return won;
      // otherwise another write took our sequence number: loop, re-read, decide again
    }
  }
  throw new ApiError(503, 'BUSY', 'the ledger is busy; retry this request (use an idempotency_key)');
}

export const earn = (ctx, auth, id, body) => mutate(ctx, auth, id, { ...body, type: 'earn' });
export const redeem = (ctx, auth, id, body) => mutate(ctx, auth, id, { ...body, type: 'redeem' });
export const adjust = (ctx, auth, id, body) => mutate(ctx, auth, id, { ...body, type: 'adjust' });

export async function getMember(ctx, auth, programId, member) {
  const prog = await needProgram(ctx, auth, programId);
  if (!MEMBER.test(member)) throw new ApiError(400, 'BAD_REQUEST', 'invalid member id');
  const m = await ctx.db.prepare('SELECT * FROM loy_members WHERE tenant = ? AND program = ? AND member = ?').bind(auth.tenant, programId, member).first();
  const { results } = await ctx.db.prepare('SELECT seq, ts, type, delta, reference FROM loy_tx WHERE tenant = ? AND program = ? AND member = ? ORDER BY seq DESC LIMIT 100').bind(auth.tenant, programId, member).all();
  return {
    program: programId, unit: prog.unit, id: member,
    balance: m?.balance ?? 0, lifetime_earned: m?.earned ?? 0, lifetime_redeemed: m?.redeemed ?? 0,
    ...(m ? { created_at: m.created_at, updated_at: m.updated_at } : {}),
    recent: results,
  };
}

export async function verifyProgram(ctx, auth, programId) {
  await needProgram(ctx, auth, programId);
  return hashlog.verify(ctx.db, scope(auth, programId));
}

// Revenue split in basis points (10000 = 100%). Uses BigInt so large amounts stay exact, and the
// leftover units go to the largest fractional remainders, so the parts always sum to the total.
export function computeSplits({ amount, parties } = {}) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 1e12) throw new ApiError(400, 'BAD_REQUEST', 'amount must be a positive integer in minor units (for example cents)');
  if (!Array.isArray(parties) || !parties.length || parties.length > 50) throw new ApiError(400, 'BAD_REQUEST', 'parties must be a list of 1 to 50 {id, bps}');
  const seen = new Set();
  let total = 0;
  for (const p of parties) {
    if (!p || typeof p.id !== 'string' || !p.id || seen.has(p.id)) throw new ApiError(400, 'BAD_REQUEST', 'each party needs a unique id');
    if (!Number.isInteger(p.bps) || p.bps < 1 || p.bps > 10000) throw new ApiError(400, 'BAD_REQUEST', 'bps must be an integer from 1 to 10000');
    seen.add(p.id);
    total += p.bps;
  }
  if (total !== 10000) throw new ApiError(400, 'BAD_REQUEST', `bps must add up to 10000 (got ${total})`);
  const rows = parties.map((p, index) => {
    const num = BigInt(amount) * BigInt(p.bps);
    return { id: p.id, index, base: num / 10000n, rem: num % 10000n };
  });
  let leftover = BigInt(amount) - rows.reduce((n, r) => n + r.base, 0n);
  [...rows].sort((a, b) => (a.rem === b.rem ? a.index - b.index : a.rem > b.rem ? -1 : 1)).forEach((r) => {
    if (leftover > 0n) { r.base += 1n; leftover -= 1n; }
  });
  return { amount, allocations: rows.map((r) => ({ id: r.id, amount: Number(r.base) })) };
}
