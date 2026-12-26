// Measured room wind (src/room-wind.js, scene-state.js state.rw / rwn / mw)
// and the Preferences "Mark wind" overlay (scene-build.js markWindGuides,
// settings-registry.js show_mark_wind, player-prefs.js persistence).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  averageWindVectors,
  boundaryRoomWind,
  compassWind,
  mathFromToCompass,
  measuredRoomWind,
} from '../src/room-wind.js';
import { ConstantWind, windSample } from '../src/wind.js';
import { SimCore } from '../src/host.js';
import { Room, roundJson } from '../apps/server/room.js';
import { parseServerMessage } from '../src/wire-codec.js';
import { buildGuides, markWindGuides, markWindLines } from '../src/scene-build.js';
import { MARK_RADIUS } from '../src/mark.js';
import { SPEECH_LINE_H, SPEECH_PAD_X, SPEECH_PAD_Y, SPEECH_RADIUS, SPEECH_TAIL_H, SPEECH_TAIL_W, SPEECH_TIP_GAP_PX, speechBubblePath, speechBubbleSize, tipOffsetPx, traceSpeechBubble } from '../src/speech-bubble.js';
import { WIND_ARROW_FILL, WIND_ARROW_PATH, WIND_ARROW_PX, WIND_ARROW_VIEW, windTowardDeg } from '../src/wind-arrow.js';
import { View } from '../src/view.js';
import { setting, settingDefault, isReplayDisplaySetting } from '../src/settings-registry.js';
import { playerPrefIds } from '../src/player-prefs.js';
import { installPlayerPrefs, PREFS_KEY } from '../src/player-prefs.js';
import { roomWindValues } from '../src/instrument-readout.js';
import { roomWindReadout } from '../src/minimap.js';

const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;
// A wind sample (vx, vy downwind) for wind FROM compass `from` at `mps`.
const fromCompass = (from, mps) => new ConstantWind(90 - from, mps).getWind(0, 0);
const quiet = (fn) => { const l = console.log, i = console.info, w = console.warn; console.log = console.info = console.warn = () => {}; try { return fn(); } finally { console.log = l; console.info = i; console.warn = w; } };

test('compass conversion: math from-angle → compass from-angle', () => {
  assert.equal(mathFromToCompass(90), 0); // from +Y = from north
  assert.equal(mathFromToCompass(0), 90); // from +X = from east
  assert.equal(mathFromToCompass(180), 270);
  assert.equal(mathFromToCompass(270), 180);
  assert.equal(mathFromToCompass(-270), 0);
  assert.ok(near(mathFromToCompass(90.5), 359.5));
});

test('compassWind turns one sample into [from compass °, m/s]', () => {
  for (const [from, mps] of [[0, 4.5], [45, 3], [180, 6], [271, 2.2]]) {
    const w = compassWind(fromCompass(from, mps));
    assert.ok(near(w[0] % 360, from, 1e-6), `${from} → ${w[0]}`);
    assert.ok(near(w[1], mps, 1e-9));
  }
  assert.equal(compassWind(null), null);
  assert.equal(compassWind({ vx: NaN, vy: 0 }), null);
});

test('vector average: vx / vy averaged separately, non-finite samples skipped', () => {
  assert.deepEqual(averageWindVectors([{ vx: 1, vy: 2 }, { vx: 3, vy: 4 }, null, { vx: NaN, vy: 1 }]), { vx: 2, vy: 3, n: 2 });
  assert.equal(averageWindVectors([]), null);
  assert.equal(averageWindVectors([null, { vx: Infinity, vy: 0 }]), null);
});

test('measured room wind: averaging math (not angle averaging)', () => {
  // 350° and 10° at the same speed average to 0° (north), not 180°.
  const pts = [[0, 0], [1, 0]];
  const samples = [fromCompass(350, 5), fromCompass(10, 5)];
  const r = measuredRoomWind(pts, (x) => samples[x]);
  assert.equal(r.n, 2);
  assert.ok(near(((r.rw[0] + 180) % 360) - 180, 0, 1e-6), JSON.stringify(r.rw));
  assert.ok(near(r.rw[1], 5 * Math.cos(10 * Math.PI / 180), 1e-9), 'vector mean is shorter');
  assert.ok(near(r.marks[0][0], 350, 1e-6) && near(r.marks[1][0], 10, 1e-6));
  // Opposite winds cancel; a 4 / 6 m/s pair from the same side averages 5.
  const same = measuredRoomWind(pts, (x) => [fromCompass(200, 4), fromCompass(200, 6)][x]);
  assert.ok(near(same.rw[0], 200, 1e-6) && near(same.rw[1], 5, 1e-9));
  // Equals windSample of the mean vector, exactly.
  const s3 = [fromCompass(30, 3), fromCompass(60, 4), fromCompass(100, 2)];
  const r3 = measuredRoomWind([[0, 0], [1, 0], [2, 0]], (x) => s3[x]);
  const mean = windSample((s3[0].vx + s3[1].vx + s3[2].vx) / 3, (s3[0].vy + s3[1].vy + s3[2].vy) / 3);
  assert.ok(near(r3.rw[1], mean.speed) && near(r3.rw[0], mathFromToCompass(mean.direction)));
});

test('measured room wind: zero-mark and no-finite-sample fallback', () => {
  const fb = boundaryRoomWind({ wind_direction: 90, wind_speed: 4.5 });
  assert.deepEqual(fb, [0, 4.5]);
  assert.deepEqual(measuredRoomWind([], () => { throw new Error('not sampled'); }, fb), { rw: [0, 4.5], n: 0, marks: [] });
  const r = measuredRoomWind([[0, 0], [NaN, 1]], () => ({ vx: NaN, vy: NaN }), fb);
  assert.deepEqual(r.rw, [0, 4.5]);
  assert.equal(r.n, 0);
  assert.deepEqual(r.marks, [null, null]);
  assert.equal(measuredRoomWind([], () => null, null).rw, null);
  assert.equal(boundaryRoomWind({}), null);
});

test('scene state: no marks → boundary wind (rwn 0, no mw)', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, windAngle: 90, windSpeed: 4.5 });
  quiet(() => { core.command({ type: 'restart', scenario: 0 }); for (let i = 0; i < 3; i++) core.tick({ dt: 1 / 30, held: [], present: true, view: {} }); });
  const st = quiet(() => core.tick({ dt: 1 / 30, held: [], present: true, view: {} })).state;
  assert.equal(core.sim.marks.length, 0);
  assert.equal(st.rwn, 0);
  assert.equal(st.mw, undefined);
  assert.deepEqual(st.rw, boundaryRoomWind(core.map));
});

test('scene state: marks → vector average of the field wind at every mark', () => {
  const core = new SimCore({ mapW: 100, mapH: 200, windAngle: 90, windSpeed: 4.5 });
  quiet(() => { core.command({ type: 'restart', scenario: 13 }); for (let i = 0; i < 60; i++) core.tick({ dt: 1 / 30, held: [], present: false }); });
  const st = quiet(() => core.tick({ dt: 1 / 30, held: [], present: true, view: {} })).state;
  assert.equal(core.sim.marks.length, 3);
  assert.equal(st.rwn, 3);
  assert.equal(st.mk.length, 3);
  assert.equal(st.mw.length, 3);
  const samples = st.mk.map((p) => core.map.get_wind(p[0], p[1]));
  const want = compassWind(averageWindVectors(samples));
  assert.deepEqual(st.rw, want);
  for (let i = 0; i < 3; i++) {
    const w = compassWind(samples[i]);
    assert.ok(near(st.mw[i][0], w[0] % 360, 0.051) && near(st.mw[i][1], w[1], 0.0051), JSON.stringify([st.mw[i], w]));
  }
  // The readouts and the minimap read this value.
  assert.deepEqual(roomWindValues(st).rws, want[1]);
  assert.equal(roomWindReadout(st).measured, true);
  assert.ok(roomWindReadout(st).label.startsWith('Measured room wind (average of 3 marks) from'), roomWindReadout(st).label);
});

test('scene state: sampling is read-only (same physics with and without presenting)', () => {
  const run = (present) => {
    const core = new SimCore({ mapW: 100, mapH: 200, windAngle: 90, windSpeed: 4.5 });
    quiet(() => { core.command({ type: 'restart', scenario: 13 }); for (let i = 0; i < 45; i++) core.tick({ dt: 1 / 30, held: [], present, view: {} }); });
    const b = core.sim.players[0].physics_model;
    const p = b.getPosition();
    return [p.x, p.y, b.getAngle(), core.map.get_wind(3, 7).vx];
  };
  assert.deepEqual(run(true), run(false));
});

test('server room: measured wind and per-mark samples reach a client without the lattice', () => {
  const room = new Room('measured-wind-test', { lockstep: true, fieldHz: 0 });
  const a = { got: [], send(m) { this.got.push(parseServerMessage(m)); } };
  const tick = () => room.message(a, { type: 'tick', req: { dt: 1 / 30, held: [], present: true, view: {} } });
  quiet(() => {
    room.join(a); room.message(a, { type: 'init', opts: { mapW: 100, mapH: 200, windAngle: 90, windSpeed: 4.5 } });
    room.message(a, { type: 'command', id: 1, c: { type: 'restart', scenario: 13 } });
    for (let i = 0; i < 20; i++) tick();
  });
  const st = a.got.filter((m) => m.type === 'frame').pop().frame.state;
  const m = room.core.map;
  const want = compassWind(averageWindVectors(st.mk.map((p) => m.get_wind(p[0], p[1]))));
  assert.equal(st.rwn, 3);
  // rw is exact (markExact): identical to the host value, not 4-decimal rounded.
  assert.ok(near(st.rw[0], want[0], 1e-3) && near(st.rw[1], want[1], 1e-4), JSON.stringify([st.rw, want]));
  assert.equal(st.mw.length, 3);
  assert.ok(roundJson({ rw: st.rw }).length > 0);
  room.stop();
});

test('overlay: per-mark speech bubble anchored on the buoy, two lines (arrow + direction, speed)', () => {
  const g = markWindGuides([[10, 20], [0, 0], [5, 5]], [[270, 4.26], null, [359, 3]]);
  assert.equal(g.length, 2, 'one bubble per mark with a sample');
  assert.ok(g.every((x) => x.type === 'label' && x.badge && x.bubble), 'no line segments: the arrow is in the bubble');
  // Anchored at the buoy centre (not offset in world m) with the buoy radius.
  assert.deepEqual(g.map((l) => [l.x, l.y, l.anchorR]), [[10, 20, MARK_RADIUS], [5, 5, MARK_RADIUS]]);
  // Line 1: arrow + direction; line 2: speed.
  assert.deepEqual(g.map((l) => l.lines.map((x) => x.text)), [['-90°', '4.3 m/s'], ['-1°', '3.0 m/s']]);
  assert.deepEqual(g[0].lines.map((x) => x.role), ['wind', 'wind']);
  assert.equal(g[0].lines[1].arrow, undefined, 'the arrow is on line 1 only');
  // Arrow turned to where the wind blows to, like the minimap (from + 180°).
  assert.deepEqual(g.map((l) => l.lines[0].arrow), [90, 179]);
  for (const from of [0, 5.4, 90, 181, 270, 359.7]) {
    const lbl = markWindGuides([[0, 0]], [[from, 4]])[0].lines[0];
    assert.equal(lbl.arrow, Math.round(roomWindReadout({ rw: [from, 4] }).towardDeg) % 360, `from ${from}`);
  }
  assert.deepEqual(markWindLines([180, 5], 3).map((l) => [l.text, l.id]), [['180°', 'mw3'], ['5.0 m/s', 'mw3']]);
  assert.deepEqual(markWindGuides(null, null), []);
});

test('speech bubble: body sized for two lines, tail below, one closed outline (no seam)', () => {
  const { w, h, bodyH } = speechBubbleSize(60, 2);
  assert.equal(w, 60 + 2 * SPEECH_PAD_X);
  assert.equal(bodyH, 2 * SPEECH_LINE_H + 2 * SPEECH_PAD_Y);
  assert.equal(h, bodyH + SPEECH_TAIL_H);
  const ops = speechBubblePath(w, bodyH, h);
  // One subpath: a single move at the start, closed at the end, no other M.
  assert.equal(ops[0][0], 'M');
  assert.equal(ops.filter((o) => o[0] === 'M').length, 1);
  assert.equal(ops[ops.length - 1][0], 'Z');
  // The tail is part of the same outline: base corners on the body's bottom
  // edge, tip at the bottom centre of the texture, pointing down.
  const lines = ops.filter((o) => o[0] === 'L');
  assert.equal(lines.length, 3);
  const [b1, tip, b2] = lines;
  assert.ok(Math.abs(tip[1] - w / 2) < 1e-9 && Math.abs(tip[2] - (h - 0.5)) < 1e-9, JSON.stringify(tip));
  assert.ok(b1[2] === bodyH - 0.5 && b2[2] === bodyH - 0.5, 'tail base on the bottom edge');
  assert.ok(Math.abs(b1[1] - b2[1] - SPEECH_TAIL_W) < 1e-9 && b1[1] > tip[1] && b2[1] < tip[1], 'centred, symmetric');
  assert.ok(tip[2] > b1[2], 'tip below the body: points down to the mark');
  // Tracing draws exactly one path with the tail vertices.
  const calls = [];
  const ctx = { beginPath: () => calls.push('b'), moveTo: () => calls.push('m'), lineTo: () => calls.push('l'), arcTo: () => calls.push('a'), closePath: () => calls.push('z') };
  traceSpeechBubble(ctx, ops);
  assert.equal(calls.join(''), 'bmaalllaaz');
  // Narrow content still leaves room for the tail between the corners.
  assert.ok(speechBubbleSize(0, 2).w >= SPEECH_TAIL_W + 2 * SPEECH_RADIUS);
});

test('speech bubble: tail tip pinned above the buoy at every zoom', () => {
  // worldPerPx: m per screen px. The tip is the buoy's screen radius plus a
  // fixed gap above the buoy centre: in world terms always MARK_RADIUS plus
  // SPEECH_TIP_GAP_PX px, so it never floats off or covers the buoy.
  for (const wpp of [1 / 70, 1 / 30, 1 / 10, 0.5, 2]) {
    const px = tipOffsetPx(MARK_RADIUS, wpp);
    assert.ok(Math.abs(px - (MARK_RADIUS / wpp + SPEECH_TIP_GAP_PX)) < 1e-9);
    const worldAboveCentre = px * wpp;
    assert.ok(worldAboveCentre >= MARK_RADIUS, 'tip outside the buoy');
    assert.ok(Math.abs((worldAboveCentre - MARK_RADIUS) / wpp - SPEECH_TIP_GAP_PX) < 1e-9, 'same pixel gap at every zoom');
  }
  assert.equal(tipOffsetPx(undefined, 0.1), SPEECH_TIP_GAP_PX);
  assert.equal(tipOffsetPx(MARK_RADIUS, 0), SPEECH_TIP_GAP_PX);
  // The renderer uses it for bubbles (label.anchorR) and paints bubbles for wind lines.
  const renderer = fs.readFileSync(new URL('../src/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /label\.anchorR !== undefined \? tipOffsetPx\(label\.anchorR, s\)/);
  assert.match(renderer, /lines\.every\(\(l\) => l\.role === 'wind'\)\) return paintWindBubbleTexture/);
  assert.match(renderer, /traceSpeechBubble\(ctx, speechBubblePath\(width, bodyH, height\)\)/);
});

test('overlay arrow is the minimap arrow: same path, fill, size and rotation', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const svg = /<svg class="mm-wind-arrow" viewBox="([^"]+)"[^>]*><path d="([^"]+)"/.exec(html);
  assert.ok(svg, 'minimap arrow svg');
  assert.equal(svg[1], '-8 -8 16 16');
  assert.equal(svg[2], WIND_ARROW_PATH);
  assert.equal(WIND_ARROW_VIEW, 16);
  const css = /#minimap \.mm-wind-arrow \{([^}]*)\}/.exec(html)[1];
  assert.match(css, new RegExp('width: ' + WIND_ARROW_PX + 'px'));
  assert.match(css, new RegExp('fill: ' + WIND_ARROW_FILL));
  assert.equal(WIND_ARROW_FILL, '#7fd3ff');
  assert.equal(windTowardDeg(270), 90);
  assert.equal(windTowardDeg(-10), 170);
  const renderer = fs.readFileSync(new URL('../src/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /new Path2D\(WIND_ARROW_PATH\)/);
  assert.match(renderer, /ctx\.fillStyle = WIND_ARROW_FILL/);
});

test('overlay: drawn only with show_mark_wind on (off by default)', () => {
  const state = { mk: [[0, 0]], mw: [[90, 4]] };
  const view = new View();
  assert.equal(view.show_mark_wind, false);
  const has = (v) => buildGuides(state, {}, v).some((g) => g.type === 'label' && g.lines[0].id === 'mw0');
  assert.equal(has(view), false);
  view.input_show_mark_wind(true);
  assert.equal(has(view), true);
});

test('preference: show_mark_wind is a Preferences checkbox, off by default, replay display', () => {
  assert.equal(setting('show_mark_wind').panel, 'player');
  assert.equal(setting('show_mark_wind').scope, 'player');
  assert.equal(settingDefault('show_mark_wind'), false);
  assert.ok(playerPrefIds().includes('show_mark_wind'));
  assert.ok(isReplayDisplaySetting('show_mark_wind'));
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="show_mark_wind"[^>]*type="checkbox">Mark wind</);
  const controls = fs.readFileSync(new URL('../src/controls.js', import.meta.url), 'utf8');
  assert.match(controls, /input_show_mark_wind/);
});

test('preference: persisted in fields.playerPrefs localStorage, not the URL', () => {
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
  const listeners = {};
  const inside = new Set();
  const mkDoc = () => {
    const el = { id: 'show_mark_wind', tagName: 'INPUT', type: 'checkbox', defaultChecked: false, checked: false, _on: {}, addEventListener(t, fn) { (el._on[t] ||= []).push(fn); }, dispatchEvent() { return true; } };
    inside.clear(); inside.add(el);
    for (const k of Object.keys(listeners)) delete listeners[k];
    return {
      el,
      getElementById: (id) => (id === 'show_mark_wind' ? el : id === 'settings' ? { contains: (e) => inside.has(e) } : null),
      addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
      toggle() { el.checked = !el.checked; for (const t of ['input', 'change']) for (const fn of listeners[t] || []) fn({ type: t, target: el, isTrusted: true }); },
    };
  };
  const saved = { localStorage: globalThis.localStorage, location: globalThis.location, history: globalThis.history };
  globalThis.localStorage = storage;
  globalThis.location = { pathname: '/play/', search: '', hash: '', href: '/play/' };
  globalThis.history = { state: null, replaceState() { throw new Error('URL written'); }, pushState() { throw new Error('URL written'); } };
  try {
    const d = mkDoc();
    installPlayerPrefs(d);
    d.toggle();
    assert.equal(JSON.parse(storage.getItem(PREFS_KEY)).show_mark_wind, true);
    assert.equal(PREFS_KEY, 'fields.playerPrefs');
    const again = mkDoc();
    installPlayerPrefs(again);
    assert.equal(again.el.checked, true);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  }
});
