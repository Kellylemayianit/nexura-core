// Spine-lite: developer accounts, API keys, sandbox/production environments, usage metering.
//  - Keys are stored as SHA-256 hashes. The plaintext is shown once, at creation.
//  - Sandbox keys need KYC = verified. Production keys need KYB = verified. (Set by an admin for now.)
//  - Every product call is counted per developer, environment, day and product.
//  - Sandbox has a daily call quota. Production is metered, not capped.
// Counters live in D1 and are updated with single atomic statements, so they stay exact under load.
import { ApiError } from './errors.js';
import { sha256Hex, randomToken } from './crypto.js';

export const KYC_STATES = ['pending', 'verified', 'rejected'];
export const KYB_STATES = ['none', 'pending', 'verified', 'rejected'];
export const DEFAULT_SANDBOX_QUOTA = 1000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const iso = (ctx) => new Date(ctx.now()).toISOString();
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const publicKey = ({ hash, ...rest }) => rest;

export async function createDeveloper(ctx, { name, email } = {}) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new ApiError(400, 'BAD_REQUEST', 'name is required (max 100 chars)');
  if (typeof email !== 'string' || !EMAIL.test(email) || email.length > 200) throw new ApiError(400, 'BAD_REQUEST', 'a valid email is required');
  email = email.trim().toLowerCase();
  if (await ctx.docs.get(`devemail:${email}`)) throw new ApiError(409, 'DEVELOPER_EXISTS', 'a developer with this email already exists');
  const dev = { id: `dev_${randomToken(9)}`, name: name.trim(), email, kyc: 'pending', kyb: 'none', sandbox_daily_quota: DEFAULT_SANDBOX_QUOTA, created_at: iso(ctx) };
  await ctx.docs.put(`dev:${dev.id}`, dev);
  await ctx.docs.put(`devemail:${email}`, dev.id);
  return dev;
}

export async function getDeveloper(ctx, id) {
  const dev = await ctx.docs.get(`dev:${id}`);
  if (!dev) throw new ApiError(404, 'DEVELOPER_NOT_FOUND', 'no such developer');
  return dev;
}

export async function listDevelopers(ctx) {
  const out = [];
  for (const k of await ctx.docs.list('dev:', 1000)) out.push(await ctx.docs.get(k));
  return out.filter(Boolean);
}

export async function updateDeveloper(ctx, id, patch = {}) {
  const dev = await getDeveloper(ctx, id);
  if (patch.kyc !== undefined) {
    if (!KYC_STATES.includes(patch.kyc)) throw new ApiError(400, 'BAD_REQUEST', `kyc must be one of ${KYC_STATES.join(', ')}`);
    dev.kyc = patch.kyc;
  }
  if (patch.kyb !== undefined) {
    if (!KYB_STATES.includes(patch.kyb)) throw new ApiError(400, 'BAD_REQUEST', `kyb must be one of ${KYB_STATES.join(', ')}`);
    dev.kyb = patch.kyb;
  }
  if (patch.sandbox_daily_quota !== undefined) {
    if (!Number.isInteger(patch.sandbox_daily_quota) || patch.sandbox_daily_quota < 0 || patch.sandbox_daily_quota > 10_000_000) throw new ApiError(400, 'BAD_REQUEST', 'sandbox_daily_quota must be an integer from 0 to 10,000,000');
    dev.sandbox_daily_quota = patch.sandbox_daily_quota;
  }
  await ctx.docs.put(`dev:${id}`, dev);
  return dev;
}

export async function issueKey(ctx, devId, { env, label } = {}) {
  const dev = await getDeveloper(ctx, devId);
  if (env !== 'sandbox' && env !== 'production') throw new ApiError(400, 'BAD_REQUEST', 'env must be "sandbox" or "production"');
  if (env === 'sandbox' && dev.kyc !== 'verified') throw new ApiError(403, 'KYC_REQUIRED', 'sandbox keys need identity verification (kyc = verified)');
  if (env === 'production' && dev.kyb !== 'verified') throw new ApiError(403, 'KYB_REQUIRED', 'production keys need business verification (kyb = verified)');
  const plain = `nx_${env === 'production' ? 'live' : 'test'}_${randomToken(24)}`;
  const hash = await sha256Hex(plain);
  const rec = { id: `key_${randomToken(6)}`, dev_id: dev.id, env, label: typeof label === 'string' ? label.slice(0, 60) : '', prefix: plain.slice(0, 12), created_at: iso(ctx), revoked: false, hash };
  await ctx.docs.put(`key:${hash}`, rec);
  await ctx.docs.put(`devkey:${dev.id}:${rec.id}`, { hash });
  return { ...publicKey(rec), key: plain, note: 'Store this key now. It is not shown again.' };
}

export async function listKeys(ctx, devId) {
  await getDeveloper(ctx, devId);
  const out = [];
  for (const k of await ctx.docs.list(`devkey:${devId}:`, 200)) {
    const ref = await ctx.docs.get(k);
    const rec = ref && (await ctx.docs.get(`key:${ref.hash}`));
    if (rec) out.push(publicKey(rec));
  }
  return out;
}

export async function revokeKey(ctx, devId, keyId) {
  const ref = await ctx.docs.get(`devkey:${devId}:${keyId}`);
  const rec = ref && (await ctx.docs.get(`key:${ref.hash}`));
  if (!rec) throw new ApiError(404, 'KEY_NOT_FOUND', 'no such key for this developer');
  rec.revoked = true;
  await ctx.docs.put(`key:${ref.hash}`, rec);
  return publicKey(rec);
}

// Developer authentication for product routes. Header only (never the URL, so keys stay out of logs).
export async function authenticate(ctx, request) {
  const bearer = (request.headers.get('authorization') ?? '').match(/^Bearer\s+(\S+)$/i)?.[1];
  const raw = request.headers.get('x-api-key') ?? bearer;
  const unauthorized = () => new ApiError(401, 'UNAUTHORIZED', 'missing or invalid API key (send it as x-api-key or Authorization: Bearer)');
  if (!raw || !raw.startsWith('nx_')) throw unauthorized();
  const rec = await ctx.docs.get(`key:${await sha256Hex(raw)}`);
  if (!rec || rec.revoked) throw unauthorized();
  const dev = await ctx.docs.get(`dev:${rec.dev_id}`);
  if (!dev) throw unauthorized();
  if (rec.env === 'production' && dev.kyb !== 'verified') throw new ApiError(403, 'KYB_REQUIRED', 'production access needs business verification');
  if (rec.env === 'sandbox' && dev.kyc !== 'verified') throw new ApiError(403, 'KYC_REQUIRED', 'sandbox access needs identity verification');
  return { dev, key: rec, env: rec.env, tenant: `${dev.id}:${rec.env}` };
}

const bumpSql = `INSERT INTO usage (dev, env, day, product, calls, units) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (dev, env, day, product) DO UPDATE SET calls = calls + excluded.calls, units = units + excluded.units`;
const bump = (ctx, dev, env, day, product, calls, units) => ctx.db.prepare(bumpSql).bind(dev, env, day, product, calls, units);

// Count one call BEFORE running the product call. For sandbox keys the quota check and the increment
// are ONE atomic statement, so parallel requests can never overshoot the daily quota.
export async function meterCall(ctx, auth, product) {
  const day = dayOf(ctx.now());
  const { id: dev } = auth.dev;
  if (auth.env === 'sandbox') {
    const quota = auth.dev.sandbox_daily_quota ?? DEFAULT_SANDBOX_QUOTA;
    const quotaError = () => new ApiError(429, 'QUOTA_EXCEEDED', `sandbox daily quota of ${quota} calls reached; it resets at 00:00 UTC`, { quota, used: quota });
    if (quota <= 0) throw quotaError();
    const row = await ctx.db.prepare(
      `INSERT INTO usage (dev, env, day, product, calls, units) VALUES (?, ?, ?, '_all', 1, 0)
       ON CONFLICT (dev, env, day, product) DO UPDATE SET calls = calls + 1 WHERE calls < ? RETURNING calls`,
    ).bind(dev, auth.env, day, quota).first();
    if (!row) throw quotaError();
    await bump(ctx, dev, auth.env, day, product, 1, 0).run();
  } else {
    await ctx.db.batch([bump(ctx, dev, auth.env, day, '_all', 1, 0), bump(ctx, dev, auth.env, day, product, 1, 0)]);
  }
}

// Add billable units (for example AI tokens) after the call succeeded.
export async function meterUnits(ctx, auth, product, units) {
  if (!units) return;
  const day = dayOf(ctx.now());
  await ctx.db.batch([bump(ctx, auth.dev.id, auth.env, day, '_all', 0, units), bump(ctx, auth.dev.id, auth.env, day, product, 0, units)]);
}

export async function getUsage(ctx, devId, { days = 30 } = {}) {
  const span = Math.max(1, Math.min(days, 400));
  const cutoff = dayOf(ctx.now() - (span - 1) * 86400_000);
  const { results } = await ctx.db.prepare('SELECT env, day, product, calls, units FROM usage WHERE dev = ? AND day >= ? ORDER BY day, env, product').bind(devId, cutoff).all();
  const totals = {};
  const rows = results.map((r) => {
    if (r.product !== '_all') {
      const t = (totals[`${r.env}:${r.product}`] ??= { env: r.env, product: r.product, calls: 0, units: 0 });
      t.calls += r.calls;
      t.units += r.units;
    }
    return { date: `${r.day.slice(0, 4)}-${r.day.slice(4, 6)}-${r.day.slice(6)}`, env: r.env, product: r.product, calls: r.calls, units: r.units };
  });
  return { days, totals: Object.values(totals), rows };
}

// A replayed idempotent request is the same call, not a new one: take back the call counted on arrival.
export async function unmeterCall(ctx, auth, product) {
  const day = dayOf(ctx.now());
  const dec = (p) => ctx.db.prepare('UPDATE usage SET calls = MAX(calls - 1, 0) WHERE dev = ? AND env = ? AND day = ? AND product = ?').bind(auth.dev.id, auth.env, day, p);
  await ctx.db.batch([dec('_all'), dec(product)]);
}

// Caller-supplied meter units (header x-nexura-meter: label=amount). Nexura gives them no meaning: they are
// stored as their own counters (product "meter:<label>") next to the real ones, and never touch quotas or tokens.
export async function meterCustom(ctx, auth, pairs) {
  const day = dayOf(ctx.now());
  const stmts = pairs.filter((p) => p.amount > 0).map((p) => bump(ctx, auth.dev.id, auth.env, day, `meter:${p.label}`, 0, p.amount));
  if (stmts.length) await ctx.db.batch(stmts);
}
