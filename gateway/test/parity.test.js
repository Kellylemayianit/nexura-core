// The ramp state machine exists twice: Go (the chain) and JavaScript (this gateway).
// This test reads the Go table straight from the source and fails if the two ever differ.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transitionsList } from '../src/fsm.js';

const goSource = readFileSync(fileURLToPath(new URL('../../x/ramp/types/fsm.go', import.meta.url)), 'utf8');
const snake = (camel) => camel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

function goTransitions() {
  const block = goSource.slice(goSource.indexOf('var transitions = map[key]State{'));
  const body = block.slice(0, block.indexOf('\n}\n'));
  const rows = [...body.matchAll(/\{Kind(\w+),\s*State(\w+),\s*Ev(\w+)\}:\s*State(\w+),/g)];
  return rows.map(([, k, f, e, t]) => `${snake(k).toLowerCase()}|${snake(f)}|${snake(e)}|${snake(t)}`).sort();
}
const jsTransitions = () => transitionsList().map((t) => `${t.kind}|${t.from}|${t.event}|${t.to}`).sort();

test('Go and JavaScript transition tables are identical', () => {
  const go = goTransitions();
  const js = jsTransitions();
  assert.ok(go.length > 20, `parsed ${go.length} Go transitions`);
  assert.deepEqual(go.filter((x) => !js.includes(x)), [], 'in Go but not in JavaScript');
  assert.deepEqual(js.filter((x) => !go.includes(x)), [], 'in JavaScript but not in Go');
});
