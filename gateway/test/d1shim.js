// A D1-shaped database backed by Node's built-in SQLite (the same engine family D1 uses).
// Lets the tests run the real SQL: upserts, RETURNING, CHECK constraints, transactional batches.
// Needs Node 22+ (node:sqlite).
import { DatabaseSync } from 'node:sqlite';

export function createD1() {
  const sql = new DatabaseSync(':memory:');
  const plain = (row) => (row ? { ...row } : row);
  const run = (query, args) => {
    const st = sql.prepare(query);
    if (st.columns().length) {
      const results = st.all(...args).map(plain);
      return { results, meta: { changes: results.length } };
    }
    const r = st.run(...args);
    return { results: [], meta: { changes: Number(r.changes) } };
  };
  const stmt = (query, args = []) => ({
    query,
    args,
    bind: (...a) => stmt(query, a.map((v) => (v === undefined ? null : v))),
    first: async () => run(query, args).results[0] ?? null,
    all: async () => run(query, args),
    run: async () => run(query, args),
  });
  return {
    raw: sql,
    prepare: (q) => stmt(q),
    // D1 batch semantics: one transaction; if any statement throws, everything rolls back.
    batch: async (stmts) => {
      sql.exec('BEGIN');
      try {
        const out = stmts.map((s) => run(s.query, s.args));
        sql.exec('COMMIT');
        return out;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

// Everything stored, as one string (to prove secrets never land in the database).
export function dumpAll(d1) {
  const tables = d1.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  return tables.map((t) => JSON.stringify(d1.raw.prepare(`SELECT * FROM ${t}`).all())).join('\n');
}
