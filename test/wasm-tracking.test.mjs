// Native sim core phase 2b-4: per-frame mask building on sim-core
// (sim-core/src/mask.rs). Boat windows (disk floor, auto shell, root and
// parent-fluid curl, stepCurlMask) and field islands (centroid, boat-mask
// allow test, root field holds) must give the same masks, holds and flow
// as the JS backend, frame after frame, while boats move and turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Boltzmann } from '../src/boltzmann.js';
import { setRootBackend } from '../src/sim-backend.js';
import { createWasmRootBackend } from '../src/sim-core-wasm.js';
import { trackBoats } from '../src/domainTrack.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');
const skip = existsSync(WASM) ? false : 'sim_core.wasm is not built (npm run build:wasm)';

const KEYS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fNW', 'fSE', 'fSW', 'rho', 'ux', 'uy', 'curl', 'barrier'];

function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6D2B79F5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function make(be, w, h, res, mode) {
	setRootBackend(be);
	try {
		const bm = new Boltzmann(w, h, res, 90, 7.5, undefined, 1);
		bm.domains.length = 0;
		bm.amrMode = mode;
		// No budget controller: τ stays put, so field islands get to open.
		bm.cellUpdateTarget = 0;
		return bm;
	} finally {
		setRootBackend(null);
	}
}

// A steady stream with a few vortex blobs: hot curl near the boats (growth,
// shells, trims) and two blobs in open water, where field islands open.
const VORTICES = [[0.3, 0.45, 0.08], [0.72, 0.5, 0.1], [0.8, 0.3, -0.09], [0.25, 0.7, -0.07]];
function seedFlow(bm, seed) {
	const r = rng(seed);
	for (let y = 0; y < bm.height; y++) {
		for (let x = 0; x < bm.width; x++) {
			let ux = 0.04, uy = 0;
			for (const [fx, fy, g] of VORTICES) {
				const dx = x - fx * bm.width, dy = y - fy * bm.height;
				const e = g * Math.exp(-(dx * dx + dy * dy) / 18);
				ux -= e * dy / 3;
				uy += e * dx / 3;
			}
			const c = bm.cells[x + y * bm.width];
			c.setEquil(ux + 0.002 * r(), uy - 0.002 * r(), 1 + 0.01 * r());
			c.barrier = r() < 0.002;
		}
	}
}

function all(bm) {
	const out = [];
	const walk = (d) => { out.push(d); for (const c of d.domains) walk(c); };
	for (const d of bm.domains) walk(d);
	return out;
}

function same(js, wa, what) {
	const dj = all(js), dw = all(wa);
	assert.equal(dw.length, dj.length, `${what}: window count`);
	for (let n = 0; n < dj.length; n++) {
		const a = dj[n], b = dw[n];
		assert.deepEqual([b.cx0, b.cy0, b.cx1, b.cy1], [a.cx0, a.cy0, a.cx1, a.cy1], `${what}: window ${n} rect`);
		assert.deepEqual(Array.from(b.mask || []), Array.from(a.mask || []), `${what}: window ${n} mask`);
		assert.deepEqual(Array.from(b._curlAbove || []), Array.from(a._curlAbove || []), `${what}: window ${n} above`);
		assert.deepEqual(Array.from(b._curlBelow || []), Array.from(a._curlBelow || []), `${what}: window ${n} below`);
		assert.deepEqual(b.disk, a.disk, `${what}: window ${n} disk`);
		for (let k = 0; k < a.cells.length; k++) {
			for (const key of KEYS) {
				if (!Object.is(a.cells[k][key], b.cells[k][key])) assert.fail(`${what}: window ${n} cell ${k} ${key}: js ${a.cells[k][key]} wasm ${b.cells[k][key]}`);
			}
		}
	}
	for (let k = 0; k < js.cells.length; k++) {
		for (const key of KEYS) {
			if (!Object.is(js.cells[k][key], wa.cells[k][key])) assert.fail(`${what}: root cell ${k} ${key}`);
		}
	}
	const sj = js._trackState, sw = wa._trackState;
	assert.deepEqual(Array.from(sw.above), Array.from(sj.above), `${what}: field above`);
	assert.deepEqual(Array.from(sw.below), Array.from(sj.below), `${what}: field below`);
	assert.equal(sw.domains.length, sj.domains.length, `${what}: field windows`);
}

for (const [mode, res] of [['auto', 1], ['fixed', 1], ['auto', 0.5]]) {
	test(`wasm boat and field masks match JS frame by frame (${mode}, resolution ${res})`, { skip }, async () => {
		const be = await createWasmRootBackend(readFileSync(WASM));
		// Count the sim-core mask calls, so the test fails if they stop running.
		const proto = Object.getPrototypeOf(be.createAmr());
		const orig = proto.sensorMask;
		let calls = 0;
		proto.sensorMask = function (...a) { calls++; return orig.apply(this, a); };
		const W = 150, H = 96;
		const js = make(null, W, H, res, mode);
		const wa = make(be, W, H, res, mode);
		seedFlow(js, 5);
		seedFlow(wa, 5);
		const boats = (f) => [
			{ x: -45 + f * 0.35, y: -6 + 4 * Math.sin(f * 0.1) },
			{ x: -40 + f * 0.25, y: 12 + f * 0.05 },
			{ x: -43 + f * 0.33, y: -3 + 4 * Math.sin(f * 0.1) },
		];
		const pj = boats(0), pw = boats(0);
		let fieldSeen = 0;
		for (let f = 0; f < 70; f++) {
			const b = boats(f);
			for (let i = 0; i < b.length; i++) {
				pj[i].x = b[i].x; pj[i].y = b[i].y;
				pw[i].x = b[i].x; pw[i].y = b[i].y;
			}
			trackBoats(js, pj);
			trackBoats(wa, pw);
			same(js, wa, `frame ${f} after tracking`);
			fieldSeen = Math.max(fieldSeen, js._trackState.domains.length);
			js.advance_frame();
			wa.advance_frame();
			if (f % 10 === 9) { seedFlow(js, 100 + f); seedFlow(wa, 100 + f); }
		}
		proto.sensorMask = orig;
		assert.ok(calls > 100, `sim-core mask calls: ${calls}`);
		assert.ok(all(js).some((d) => d.domains.length > 0), 'nested levels exist');
		assert.ok(fieldSeen > 0, 'a field island opened');
	});
}
