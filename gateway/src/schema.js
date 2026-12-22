// D1 schema. Applied automatically on first request (CREATE TABLE IF NOT EXISTS), so a fresh
// database needs no manual migration. The database itself enforces the rules that must never break:
//   - loy_members.balance can never go below zero (CHECK)
//   - one log entry per (scope, seq): concurrent writers cannot both claim the same slot (PRIMARY KEY)
//   - usage counters are updated in a single atomic statement (UPSERT)
export const SCHEMA = [
  // Small JSON documents: developers, key records, AI providers/routes, and the cache fallback.
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)`,

  `CREATE TABLE IF NOT EXISTS usage (
     dev TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, product TEXT NOT NULL,
     calls INTEGER NOT NULL DEFAULT 0, units INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (dev, env, day, product))`,

  // Tamper-evident hash chain (AI call logs and loyalty ledgers).
  `CREATE TABLE IF NOT EXISTS logs (
     scope TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, prev TEXT NOT NULL,
     payload TEXT NOT NULL, hash TEXT NOT NULL,
     PRIMARY KEY (scope, seq))`,

  `CREATE TABLE IF NOT EXISTS loy_programs (
     tenant TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, unit TEXT NOT NULL,
     total_issued INTEGER NOT NULL DEFAULT 0, total_redeemed INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     PRIMARY KEY (tenant, id))`,
  `CREATE TABLE IF NOT EXISTS loy_members (
     tenant TEXT NOT NULL, program TEXT NOT NULL, member TEXT NOT NULL,
     balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
     earned INTEGER NOT NULL DEFAULT 0, redeemed INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
     PRIMARY KEY (tenant, program, member))`,
  `CREATE TABLE IF NOT EXISTS loy_tx (
     tenant TEXT NOT NULL, program TEXT NOT NULL, seq INTEGER NOT NULL, member TEXT NOT NULL,
     ts TEXT NOT NULL, type TEXT NOT NULL, delta INTEGER NOT NULL, reference TEXT,
     PRIMARY KEY (tenant, program, seq))`,
  `CREATE INDEX IF NOT EXISTS loy_tx_member ON loy_tx (tenant, program, member, seq)`,
  `CREATE TABLE IF NOT EXISTS loy_idem (
     tenant TEXT NOT NULL, program TEXT NOT NULL, idem_key TEXT NOT NULL,
     req TEXT NOT NULL, result TEXT NOT NULL, created INTEGER NOT NULL,
     PRIMARY KEY (tenant, program, idem_key))`,

  // AI provider guards: one row per provider per minute/day window; updated by one atomic statement.
  `CREATE TABLE IF NOT EXISTS ai_limits (
     tenant TEXT NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL, bucket INTEGER NOT NULL,
     count INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (tenant, provider, kind, bucket))`,
  // Idempotency-Key records. The stored result is encrypted; rows expire after a few minutes.
  `CREATE TABLE IF NOT EXISTS ai_idem (
     tenant TEXT NOT NULL, idem_key TEXT NOT NULL, req TEXT NOT NULL, state TEXT NOT NULL,
     result TEXT, expires INTEGER NOT NULL,
     PRIMARY KEY (tenant, idem_key))`,

  // Daraja (M-Pesa) callbacks, received only. The duplicate flag is computed inside the INSERT, so it is exact
  // across Worker instances and restarts.
  `CREATE TABLE IF NOT EXISTS daraja_callbacks (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, checkout_request_id TEXT NOT NULL,
     result_code INTEGER, amount INTEGER, duplicate INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS daraja_cb_req ON daraja_callbacks (checkout_request_id)`,

  `CREATE TABLE IF NOT EXISTS recs_items (
     tenant TEXT NOT NULL, space TEXT NOT NULL, id TEXT NOT NULL, title TEXT, tags TEXT NOT NULL,
     PRIMARY KEY (tenant, space, id))`,
  `CREATE TABLE IF NOT EXISTS recs_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL, space TEXT NOT NULL,
     uid TEXT NOT NULL, item TEXT NOT NULL, type TEXT NOT NULL, ts INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS recs_events_space ON recs_events (tenant, space, id)`,
];

const ready = new WeakMap();

// Runs once per database handle per isolate. Safe to call on every request.
export function ensureSchema(db) {
  if (!ready.has(db)) {
    const p = db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => { ready.delete(db); throw e; });
    ready.set(db, p);
  }
  return ready.get(db);
}
