// Pending penalty count on the boat name badge (scene-build.js line.pen,
// drawn by renderer.js as a red count chip after the name).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGuides } from '../src/scene-build.js';
import { View } from '../src/view.js';

const STATICS = {
  defs: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Cleo' }, {}],
  bodies: [],
  hulls: [2.2, 2.2, 2.2, 2.2],
  marks: [],
};

function state(extra = {}) {
  return {
    t: 1000,
    boats: [
      { id: 'b0', x: 0, y: 0, ha: 0 },
      { id: 'b1', x: 10, y: 0, ha: 0 },
      { id: 'b2', x: 20, y: 0, ha: 0 },
      { id: 'b3', x: 30, y: 0, ha: 0 },
    ],
    bt: [],
    ...extra,
  };
}

function nameLines(guides) {
  return guides
    .filter((g) => g.type === 'label' && g.lines && g.lines[0] && g.lines[0].id === 'name')
    .map((g) => g.lines[0]);
}

test('no pending penalties: name badges carry no penalty count', () => {
  const lines = nameLines(buildGuides(state(), STATICS, new View()));
  assert.deepEqual(lines.map((l) => l.text), ['Alice', 'Bob', 'Cleo']);
  for (const l of lines) assert.equal(l.pen, undefined);
  // A pen entry with c = 0 (e.g. only a turn in progress) adds nothing either.
  const zero = nameLines(buildGuides(state({ pen: { boats: [{ i: 'b0', c: 0, t: { sh: 0, pd: 10, dir: 1, left: 350 } }], cleared: [] } }), STATICS, new View()));
  for (const l of zero) assert.equal(l.pen, undefined);
});

test('1+ pending penalties: the count rides in that boat\'s name badge', () => {
  const s = state({ pen: { boats: [{ i: 'b1', c: 1 }, { i: 'b2', c: 3 }], cleared: [] } });
  const lines = nameLines(buildGuides(s, STATICS, new View()));
  assert.deepEqual(lines.map((l) => [l.text, l.pen]), [['Alice', undefined], ['Bob', 1], ['Cleo', 3]]);
});

test('finished boat: finish place in the name badge, no pending penalty count', () => {
  // Finishing empties her pending queue (rules.js finishBoatPenalties), so
  // she is not in state.pen; her place comes from state.fp.
  const s = state({ fp: [['b3', 2], ['b0', 1]] });
  const lines = nameLines(buildGuides(s, STATICS, new View()));
  const fin = lines.find((l) => l.text === 'Boat 3');
  assert.ok(fin, JSON.stringify(lines));
  assert.equal(fin.place, 2);
  assert.equal(fin.pen, undefined);
  assert.equal(lines.find((l) => l.text === 'Alice').place, 1);
});

test('Boat names off hides the name badges and their penalty counts', () => {
  const view = new View();
  view.input_show_boat_names(false);
  const s = state({ pen: { boats: [{ i: 'b1', c: 2 }], cleared: [] } });
  assert.deepEqual(nameLines(buildGuides(s, STATICS, view)), []);
});
