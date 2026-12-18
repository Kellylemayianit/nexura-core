// Two small stores over the platform's storage:
//   SqlKV   : JSON documents in a D1 table (strongly consistent). Used for developers, keys, AI config.
//   KVCache : Workers KV, used ONLY for the AI response cache (fast, cheap, may be a little stale).
// Counters, ledgers, logs and recommendation data are real D1 tables (see schema.js), not documents.

export class SqlKV {
  constructor(db, now = () => Date.now()) { this.kind = 'd1'; this.db = db; this.now = now; }
  async get(key) {
    const row = await this.db.prepare('SELECT v, exp FROM kv WHERE k = ?').bind(key).first();
    if (!row || (row.exp && row.exp <= this.now())) return null;
    return JSON.parse(row.v);
  }
  async put(key, value, { ttl } = {}) {
    await this.db.prepare('INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp')
      .bind(key, JSON.stringify(value), ttl ? this.now() + ttl * 1000 : null).run();
  }
  async delete(key) { await this.db.prepare('DELETE FROM kv WHERE k = ?').bind(key).run(); }
  async list(prefix, limit = 1000) {
    const { results } = await this.db.prepare('SELECT k, exp FROM kv WHERE k >= ? AND k < ? ORDER BY k LIMIT ?').bind(prefix, `${prefix}\uffff`, limit).all();
    return results.filter((r) => !r.exp || r.exp > this.now()).map((r) => r.k);
  }
}

export class KVCache {
  constructor(kv) { this.kind = 'kv'; this.kv = kv; }
  async get(key) { return (await this.kv.get(key, 'json')) ?? null; }
  async put(key, value, { ttl } = {}) {
    // Workers KV needs a TTL of at least 60 seconds.
    await this.kv.put(key, JSON.stringify(value), ttl ? { expirationTtl: Math.max(60, Math.floor(ttl)) } : undefined);
  }
  async delete(key) { await this.kv.delete(key); }
}
