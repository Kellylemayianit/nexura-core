// Recommendation engine: no ML service, no training job. Item-to-item collaborative filtering
// (people who engaged with X also engaged with Y), blended with tag similarity for cold start and
// popularity as the fallback. Computed on request, so it suits pilot-scale catalogs
// (up to 5,000 items and 20,000 events per space). Deterministic: same data in, same answer out.
import { ApiError } from './errors.js';

const WEIGHTS = { view: 1, like: 3, purchase: 5, dislike: -3 };
const MAX_ITEMS = 5000;
const MAX_EVENTS = 20_000; // D1 free plan reads 5M rows/day; every recommendation reads this space's events
const ID = /^[\w.@+:-]{1,64}$/;
const SPACE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const round = (n) => Math.round(n * 10000) / 10000;

const needSpace = (space) => { if (!SPACE.test(space)) throw new ApiError(400, 'BAD_REQUEST', 'space must be lowercase letters, digits, - or _'); return space; };
const CHUNK = 80; // statements per D1 batch

async function inChunks(db, stmts) {
  for (let i = 0; i < stmts.length; i += CHUNK) await db.batch(stmts.slice(i, i + CHUNK));
}

async function load(ctx, auth, space) {
  needSpace(space);
  const items = {};
  const { results: its } = await ctx.db.prepare('SELECT id, title, tags FROM recs_items WHERE tenant = ? AND space = ?').bind(auth.tenant, space).all();
  for (const r of its) items[r.id] = { id: r.id, title: r.title ?? undefined, tags: JSON.parse(r.tags) };
  const { results: evs } = await ctx.db.prepare('SELECT uid, item, type, ts FROM recs_events WHERE tenant = ? AND space = ? ORDER BY id').bind(auth.tenant, space).all();
  return { items, events: evs.map((e) => ({ u: e.uid, i: e.item, t: e.type, ts: e.ts })) };
}

export async function putItems(ctx, auth, space, { items } = {}) {
  needSpace(space);
  if (!Array.isArray(items) || !items.length || items.length > 500) throw new ApiError(400, 'BAD_REQUEST', 'items must be a list of 1 to 500');
  const clean = items.map((it) => {
    if (!it || typeof it.id !== 'string' || !ID.test(it.id)) throw new ApiError(400, 'BAD_REQUEST', 'each item needs an id (1 to 64 chars)');
    const tags = it.tags ?? [];
    if (!Array.isArray(tags) || tags.length > 30 || tags.some((t) => typeof t !== 'string' || !t || t.length > 40)) throw new ApiError(400, 'BAD_REQUEST', 'tags must be up to 30 short strings');
    return { id: it.id, title: typeof it.title === 'string' ? it.title.slice(0, 200) : null, tags: JSON.stringify([...new Set(tags.map((t) => t.toLowerCase()))]) };
  });
  const { results } = await ctx.db.prepare('SELECT id FROM recs_items WHERE tenant = ? AND space = ?').bind(auth.tenant, space).all();
  const have = new Set(results.map((r) => r.id));
  const added = new Set(clean.filter((c) => !have.has(c.id)).map((c) => c.id));
  if (have.size + added.size > MAX_ITEMS) throw new ApiError(409, 'LIMIT_REACHED', `at most ${MAX_ITEMS} items per space`);
  await inChunks(ctx.db, clean.map((c) => ctx.db.prepare(
    'INSERT INTO recs_items (tenant, space, id, title, tags) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant, space, id) DO UPDATE SET title = excluded.title, tags = excluded.tags',
  ).bind(auth.tenant, space, c.id, c.title, c.tags)));
  return { items: have.size + added.size };
}

export async function deleteItem(ctx, auth, space, id) {
  needSpace(space);
  const row = await ctx.db.prepare('SELECT id FROM recs_items WHERE tenant = ? AND space = ? AND id = ?').bind(auth.tenant, space, id).first();
  if (!row) throw new ApiError(404, 'ITEM_NOT_FOUND', 'no such item');
  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM recs_events WHERE tenant = ? AND space = ? AND item = ?').bind(auth.tenant, space, id),
    ctx.db.prepare('DELETE FROM recs_items WHERE tenant = ? AND space = ? AND id = ?').bind(auth.tenant, space, id),
  ]);
  return { deleted: id };
}

export async function addEvents(ctx, auth, space, { events } = {}) {
  needSpace(space);
  if (!Array.isArray(events) || !events.length || events.length > 500) throw new ApiError(400, 'BAD_REQUEST', 'events must be a list of 1 to 500');
  const { results } = await ctx.db.prepare('SELECT id FROM recs_items WHERE tenant = ? AND space = ?').bind(auth.tenant, space).all();
  const known = new Set(results.map((r) => r.id));
  const ok = [];
  const rejected = [];
  for (const e of events) {
    if (!e || typeof e.user !== 'string' || !ID.test(e.user) || typeof e.item !== 'string' || !Object.hasOwn(WEIGHTS, e.type)) throw new ApiError(400, 'BAD_REQUEST', `each event needs user, item and type (${Object.keys(WEIGHTS).join('|')})`);
    if (!known.has(e.item)) { rejected.push({ item: e.item, reason: 'unknown item' }); continue; }
    ok.push(ctx.db.prepare('INSERT INTO recs_events (tenant, space, uid, item, type, ts) VALUES (?, ?, ?, ?, ?, ?)').bind(auth.tenant, space, e.user, e.item, e.type, Number.isFinite(e.ts) ? e.ts : ctx.now()));
  }
  await inChunks(ctx.db, ok);
  // keep only the newest MAX_EVENTS per space
  await ctx.db.prepare(
    'DELETE FROM recs_events WHERE tenant = ? AND space = ? AND id <= (SELECT id FROM recs_events WHERE tenant = ? AND space = ? ORDER BY id DESC LIMIT 1 OFFSET ?)',
  ).bind(auth.tenant, space, auth.tenant, space, MAX_EVENTS).run();
  return { accepted: ok.length, rejected };
}

export async function stats(ctx, auth, space) {
  needSpace(space);
  const a = await ctx.db.prepare('SELECT COUNT(*) AS n FROM recs_items WHERE tenant = ? AND space = ?').bind(auth.tenant, space).first();
  const b = await ctx.db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT uid) AS u FROM recs_events WHERE tenant = ? AND space = ?').bind(auth.tenant, space).first();
  return { items: a.n, events: b.n, users: b.u };
}

// ---- pure scoring (no storage), exported for tests ----

function index(doc) {
  const userItems = new Map(); // user -> Map(item -> weight)
  for (const e of doc.events) {
    if (!doc.items[e.i]) continue;
    const ui = userItems.get(e.u) ?? userItems.set(e.u, new Map()).get(e.u);
    ui.set(e.i, Math.max(-6, Math.min(10, (ui.get(e.i) ?? 0) + WEIGHTS[e.t])));
  }
  const itemUsers = new Map(); // item -> Map(user -> positive weight)
  for (const [u, items] of userItems) {
    for (const [i, w] of items) {
      if (w <= 0) continue;
      (itemUsers.get(i) ?? itemUsers.set(i, new Map()).get(i)).set(u, w);
    }
  }
  const norm = new Map();
  for (const [i, users] of itemUsers) norm.set(i, Math.sqrt([...users.values()].reduce((n, w) => n + w * w, 0)));
  return { userItems, itemUsers, norm };
}

const jaccard = (a, b) => {
  if (!a.length || !b.length) return 0;
  const A = new Set(a);
  const inter = b.filter((t) => A.has(t)).length;
  return inter / (A.size + new Set(b).size - inter);
};

function cosines(ix, itemId) {
  const out = new Map();
  const users = ix.itemUsers.get(itemId);
  if (!users) return out;
  for (const [u, wi] of users) {
    for (const [j, wj] of ix.userItems.get(u)) {
      if (j === itemId || wj <= 0) continue;
      out.set(j, (out.get(j) ?? 0) + wi * wj);
    }
  }
  for (const [j, dot] of out) out.set(j, dot / (ix.norm.get(itemId) * ix.norm.get(j)));
  return out;
}

export function popular(doc, { limit = 10 } = {}) {
  const ix = index(doc);
  const rows = Object.values(doc.items).map((it) => {
    const users = ix.itemUsers.get(it.id);
    return { it, score: users ? [...users.values()].reduce((n, w) => n + w, 0) : 0 };
  });
  rows.sort((a, b) => b.score - a.score || (a.it.id < b.it.id ? -1 : 1));
  return rows.slice(0, limit).map(({ it, score }) => ({ item: it.id, title: it.title, tags: it.tags, score: round(score), reason: 'popular' }));
}

export function similarItems(doc, itemId, { limit = 10 } = {}) {
  const src = doc.items[itemId];
  if (!src) throw new ApiError(404, 'ITEM_NOT_FOUND', 'no such item');
  const ix = index(doc);
  const cos = cosines(ix, itemId);
  const rows = Object.values(doc.items).filter((it) => it.id !== itemId).map((it) => {
    const c = cos.get(it.id) ?? 0;
    const tg = jaccard(src.tags, it.tags);
    return { it, score: 0.75 * c + 0.25 * tg, reason: c > 0 ? 'co_engagement' : tg > 0 ? 'matching_tags' : null };
  }).filter((r) => r.score > 0);
  rows.sort((a, b) => b.score - a.score || (a.it.id < b.it.id ? -1 : 1));
  return rows.slice(0, limit).map(({ it, score, reason }) => ({ item: it.id, title: it.title, tags: it.tags, score: round(score), reason }));
}

export function recommendForUser(doc, userId, { limit = 10, excludeSeen = true } = {}) {
  const ix = index(doc);
  const mine = ix.userItems.get(userId) ?? new Map();
  const liked = [...mine].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 50);
  if (!liked.length) return { personalized: false, results: popular(doc, { limit: limit + mine.size }).filter((r) => !mine.has(r.item)).slice(0, limit) };

  const cf = new Map(); // candidate -> {score, from, best}
  for (const [i, w] of liked) {
    for (const [j, c] of cosines(ix, i)) {
      const cur = cf.get(j) ?? { score: 0, from: i, best: 0 };
      cur.score += w * c;
      if (w * c > cur.best) { cur.best = w * c; cur.from = i; }
      cf.set(j, cur);
    }
  }
  const maxCf = Math.max(0, ...[...cf.values()].map((v) => v.score)) || 1;
  const totalW = liked.reduce((n, [, w]) => n + w, 0);
  const pop = new Map(popular(doc, { limit: MAX_ITEMS }).map((r) => [r.item, r.score]));
  const maxPop = Math.max(0, ...pop.values()) || 1;

  const rows = [];
  for (const it of Object.values(doc.items)) {
    const seen = mine.has(it.id);
    if (mine.get(it.id) <= 0) continue; // disliked: never show
    if (excludeSeen && seen) continue;
    const c = cf.get(it.id);
    const tag = liked.reduce((n, [i, w]) => n + w * jaccard(doc.items[i].tags, it.tags), 0) / totalW;
    const score = 0.7 * ((c?.score ?? 0) / maxCf) + 0.25 * tag + 0.05 * ((pop.get(it.id) ?? 0) / maxPop);
    if (score <= 0) continue;
    rows.push({ it, score, reason: c ? `similar_to:${c.from}` : tag > 0 ? 'matching_tags' : 'popular' });
  }
  rows.sort((a, b) => b.score - a.score || (a.it.id < b.it.id ? -1 : 1));
  return { personalized: true, results: rows.slice(0, limit).map(({ it, score, reason }) => ({ item: it.id, title: it.title, tags: it.tags, score: round(score), reason })) };
}

export async function forUser(ctx, auth, space, userId, opts) {
  if (!ID.test(userId)) throw new ApiError(400, 'BAD_REQUEST', 'invalid user id');
  return { user: userId, ...recommendForUser(await load(ctx, auth, space), userId, opts) };
}
export async function similar(ctx, auth, space, itemId, opts) {
  return { item: itemId, results: similarItems(await load(ctx, auth, space), itemId, opts) };
}
export async function trending(ctx, auth, space, opts) {
  return { results: popular(await load(ctx, auth, space), opts) };
}
