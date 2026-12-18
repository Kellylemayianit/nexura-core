import test from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers.js';
import { recommendForUser, similarItems, popular } from '../src/recs.js';

// Tiny catalog. Pattern: people who like "bongo-1" also like "bongo-2"; "gospel-1" is a different crowd.
const items = {
  'bongo-1': { id: 'bongo-1', tags: ['bongo', 'swahili'] },
  'bongo-2': { id: 'bongo-2', tags: ['bongo', 'swahili'] },
  'bongo-3': { id: 'bongo-3', tags: ['bongo'] },
  'gospel-1': { id: 'gospel-1', tags: ['gospel'] },
  'gospel-2': { id: 'gospel-2', tags: ['gospel'] },
  'orphan': { id: 'orphan', tags: [] },
};
const ev = (u, i, t = 'like') => ({ u, i, t, ts: 1 });
const doc = {
  items,
  events: [
    ev('u1', 'bongo-1'), ev('u1', 'bongo-2'), ev('u1', 'bongo-3', 'view'),
    ev('u2', 'bongo-1'), ev('u2', 'bongo-2'),
    ev('u3', 'gospel-1'), ev('u3', 'gospel-2'),
    ev('u4', 'gospel-1', 'purchase'),
  ],
};

test('people who liked X also liked Y: co-engagement drives the order', () => {
  const r = recommendForUser(doc, 'newbie-with-bongo', {});
  assert.equal(r.personalized, false); // unknown user: popular fallback
  const withHistory = { ...doc, events: [...doc.events, ev('u9', 'bongo-1')] };
  const rec = recommendForUser(withHistory, 'u9');
  assert.equal(rec.personalized, true);
  assert.equal(rec.results[0].item, 'bongo-2');
  assert.match(rec.results[0].reason, /^similar_to:bongo-1$/);
  assert.ok(!rec.results.some((x) => x.item === 'bongo-1'), 'already-seen items are excluded');
  const idx = (id) => rec.results.findIndex((x) => x.item === id);
  assert.ok(idx('bongo-2') < idx('gospel-2') || idx('gospel-2') === -1, 'same-crowd item outranks other-crowd item');
});

test('similar items: co-engagement plus tags, never the item itself', () => {
  const s = similarItems(doc, 'bongo-1');
  assert.equal(s[0].item, 'bongo-2');
  assert.ok(!s.some((x) => x.item === 'bongo-1'));
  assert.ok(s.find((x) => x.item === 'bongo-3'), 'shares a tag and a user');
  assert.ok(!s.some((x) => x.item === 'orphan'), 'no signal, not returned');
});

test('cold start: an item with no events still gets recommended through tags', () => {
  const d = { items: { ...items, 'bongo-new': { id: 'bongo-new', tags: ['bongo', 'swahili'] } }, events: [...doc.events, ev('u9', 'bongo-1')] };
  const rec = recommendForUser(d, 'u9', { limit: 10 });
  const fresh = rec.results.find((x) => x.item === 'bongo-new');
  assert.ok(fresh);
  assert.ok(['matching_tags', 'popular'].includes(fresh.reason) || fresh.reason.startsWith('similar_to'));
});

test('dislikes are never shown again', () => {
  const d = { ...doc, events: [...doc.events, ev('u9', 'bongo-1'), ev('u9', 'bongo-2', 'dislike')] };
  const rec = recommendForUser(d, 'u9');
  assert.ok(!rec.results.some((x) => x.item === 'bongo-2'));
});

test('popular ranks by engagement; ties break by id (deterministic)', () => {
  const p = popular(doc, { limit: 3 });
  // gospel-1: like(3) + purchase(5) = 8 beats bongo-1: like(3) + like(3) = 6, because a purchase counts more.
  assert.deepEqual(p.map((x) => [x.item, x.score]), [['gospel-1', 8], ['bongo-1', 6], ['bongo-2', 6]]);
  assert.deepEqual(popular(doc, { limit: 6 }), popular(doc, { limit: 6 }));
  const tie = popular({ items: { b: { id: 'b', tags: [] }, a: { id: 'a', tags: [] } }, events: [] }, {});
  assert.deepEqual(tie.map((x) => x.item), ['a', 'b']);
});

test('over HTTP: load catalog, send events, get recommendations, separate spaces', async () => {
  const p = platform();
  const { as } = await p.developer();
  const put = await as('/v1/recs/items', { method: 'PUT', body: { items: Object.values(items) } });
  assert.equal((await put.json()).items, 6);
  const sent = await (await as('/v1/recs/events', { method: 'POST', body: { events: [
    { user: 'u1', item: 'bongo-1', type: 'like' }, { user: 'u1', item: 'bongo-2', type: 'like' },
    { user: 'u2', item: 'bongo-1', type: 'like' }, { user: 'u2', item: 'bongo-2', type: 'like' },
    { user: 'u3', item: 'ghost', type: 'view' },
  ] } })).json();
  assert.equal(sent.accepted, 4);
  assert.equal(sent.rejected[0].item, 'ghost');
  await as('/v1/recs/events', { method: 'POST', body: { events: [{ user: 'new', item: 'bongo-1', type: 'purchase' }] } });
  const r = await (await as('/v1/recs/users/new?limit=3')).json();
  assert.equal(r.results[0].item, 'bongo-2');
  const sim = await (await as('/v1/recs/items/bongo-1/similar')).json();
  assert.equal(sim.results[0].item, 'bongo-2');
  assert.equal((await (await as('/v1/recs/stats')).json()).events, 5);
  assert.equal((await (await as('/v1/recs/stats?space=other')).json()).items, 0);
  assert.equal((await as('/v1/recs/items/ghost/similar')).status, 404);
  assert.equal((await as('/v1/recs/users/new?limit=0')).status, 400);
});

test('validation: bad event type, bad item list', async () => {
  const p = platform();
  const { as } = await p.developer();
  assert.equal((await as('/v1/recs/items', { method: 'PUT', body: { items: [] } })).status, 400);
  await as('/v1/recs/items', { method: 'PUT', body: { items: [{ id: 'a' }] } });
  assert.equal((await as('/v1/recs/events', { method: 'POST', body: { events: [{ user: 'u', item: 'a', type: 'teleport' }] } })).status, 400);
});
