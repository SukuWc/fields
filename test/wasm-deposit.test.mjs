// Native sim core phase 2b-4b: energy deposit and gust kernel on sim-core
// (sim-core/src/deposit.rs). apply_energy, apply_energy_segment and
// injectEllipticalKernel must leave the same root populations, fine
// populations and pending fine injections as the JS backend, while boats'
// windows move and nests and field islands come and go.
// (Built on the harness of wasm-tracking.test.mjs.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Boltzmann } from '../src/boltzmann.js';
import { setRootBackend } from '../src/sim-backend.js';
import { createWasmRootBackend } from '../src/sim-core-wasm.js';
import { injectEllipticalKernel } from '../src/gusts.js';
import { trackBoats } from '../src/domainTrack.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');
const skip = existsSync(WASM) ? false : 'sim_core.wasm is not built (npm run build:wasm)';

const KEYS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fNW', 'fSE', 'fNW', 'fSW', 'rho', 'ux', 'uy', 'barrier'];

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
			if (!Object.is(js.cells[k][key], wa.cells[k][key])) assert.fail(`${what}: root cell ${k} ${key} js ${js.cells[k][key]} wasm ${wa.cells[k][key]}`);
		}
	}
	const sj = js._trackState, sw = wa._trackState;
	assert.deepEqual(Array.from(sw.above), Array.from(sj.above), `${what}: field above`);
	assert.deepEqual(Array.from(sw.below), Array.from(sj.below), `${what}: field below`);
	assert.equal(sw.domains.length, sj.domains.length, `${what}: field windows`);
}

function pend(bm) {
	return all(bm).map((d) => d.pendingInjections.map((e) => [e.fi, e.fj, e.fx, e.fy]));
}
function clearPend(bm) { for (const d of all(bm)) d.pendingInjections.length = 0; }

// Populations after the deposits: root and every window, plus the pending
// fine injections in order. (curl is a derived field, recomputed per step.)
const PKEYS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fNW', 'fSE', 'fSW', 'rho', 'ux', 'uy', 'barrier'];
function sameDeposit(js, wa, what, stats) {
	const pj = pend(js), pw = pend(wa);
	assert.deepEqual(pw, pj, `${what}: pending injections`);
	for (const l of pj) stats.fine += l.length;
	const dj = all(js), dw = all(wa);
	assert.equal(dw.length, dj.length, `${what}: window count`);
	const grids = [[js.cells, wa.cells, 'root'], ...dj.map((d, n) => [d.cells, dw[n].cells, `window ${n}`])];
	for (const [a, b, g] of grids) {
		for (let k = 0; k < a.length; k++) {
			for (const key of PKEYS) {
				if (!Object.is(a[k][key], b[k][key])) assert.fail(`${what}: ${g} cell ${k} ${key}: js ${a[k][key]} wasm ${b[k][key]}`);
			}
		}
	}
}

for (const [mode, res] of [['auto', 1], ['fixed', 1], ['auto', 0.5]]) {
	test(`wasm energy deposit and gust kernels match JS frame by frame (${mode}, resolution ${res})`, { skip }, async () => {
		const be = await createWasmRootBackend(readFileSync(WASM));
		const proto = Object.getPrototypeOf(be.createRootLattice(2, 2));
		const orig = proto.deposit;
		let calls = 0;
		proto.deposit = function (...a) { calls++; return orig.apply(this, a); };
		try {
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
			const r = rng(11);
			const stats = { fine: 0, gust: 0, nested: false };
			// Map extent in world units.
			const hw = W / 2 / res, hh = H / 2 / res;
			for (let f = 0; f < 50; f++) {
				const b = boats(f);
				trackBoats(js, b);
				trackBoats(wa, b.map((q) => ({ ...q })));
				same(js, wa, `frame ${f} after tracking`);
				stats.nested = stats.nested || all(js).some((d) => d.domains.length > 0);
				// Sail segments: along each boat, across levels, and some off the map.
				for (let s = 0; s < 6; s++) {
					const q = b[s % 3];
					const far = s === 5;
					const x0 = far ? (r() - 0.5) * 2.4 * hw : q.x + (r() - 0.5) * 6 / res;
					const y0 = far ? (r() - 0.5) * 2.4 * hh : q.y + (r() - 0.5) * 6 / res;
					const x1 = x0 + (r() - 0.5) * 10 / res, y1 = y0 + (r() - 0.5) * 10 / res;
					const fx = (r() - 0.5) * 0.01, fy = (r() - 0.5) * 0.01;
					js.apply_energy_segment(x0, y0, x1, y1, fx, fy);
					wa.apply_energy_segment(x0, y0, x1, y1, fx, fy);
					sameDeposit(js, wa, `frame ${f} segment ${s}`, stats);
				}
				// Point samples, some outside the map and on barriers, with and
				// without dropIfBlocked (the nearest-ring fallback).
				for (let s = 0; s < 8; s++) {
					const q = b[s % 3];
					const wx = s < 4 ? q.x + (r() - 0.5) * 30 / res : (r() - 0.5) * 2.2 * hw;
					const wy = s < 4 ? q.y + (r() - 0.5) * 30 / res : (r() - 0.5) * 2.2 * hh;
					const opts = s % 2 ? { dropIfBlocked: true } : undefined;
					const fx = 0.002 * (r() - 0.5), fy = 0.002 * (r() - 0.5);
					js.apply_energy(wx, wy, fx, fy, opts);
					wa.apply_energy(wx, wy, fx, fy, opts);
					sameDeposit(js, wa, `frame ${f} point ${s}`, stats);
				}
				// Gust columns: default and large sigma, near boats and in open water.
				for (let s = 0; s < 2; s++) {
					const q = b[(f + s) % 3];
					const cx = s ? 40 / res + (r() - 0.5) * 20 : q.x + (r() - 0.5) * 10;
					const cy = s ? (r() - 0.5) * 60 / res : q.y + (r() - 0.5) * 10;
					const ang = r() * 2 * Math.PI;
					const al = { x: Math.cos(ang), y: Math.sin(ang) }, cr = { x: -al.y, y: al.x };
					const as = s ? 10 : 2.5, cs = s ? 12 : 12.5;
					const amp = 0.003 * (0.2 + r());
					const nj = injectEllipticalKernel(js, cx, cy, amp * al.x, amp * al.y, al, cr, as, cs);
					const nw = injectEllipticalKernel(wa, cx, cy, amp * al.x, amp * al.y, al, cr, as, cs);
					assert.equal(nw, nj, `frame ${f} gust ${s}: sample count`);
					stats.gust += nj;
					sameDeposit(js, wa, `frame ${f} gust ${s}`, stats);
				}
				js.advance_frame();
				wa.advance_frame();
				same(js, wa, `frame ${f} after the step`);
				// The step consumed the pending injections.
				clearPend(js);
				clearPend(wa);
				if (f % 10 === 9) { seedFlow(js, 100 + f); seedFlow(wa, 100 + f); }
			}
			assert.ok(calls > 500, `sim-core deposit calls: ${calls}`);
			assert.ok(stats.fine > 1000, `fine kicks: ${stats.fine}`);
			assert.ok(stats.gust > 1000, `gust samples: ${stats.gust}`);
			assert.ok(stats.nested, 'nested levels exist');
		} finally {
			proto.deposit = orig;
		}
	});
}
