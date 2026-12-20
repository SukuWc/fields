// Native sim core phase 2c: cell lists built lazily from sim-core's index
// lists (classify's fluid / ghost cells and ghost locations, the domain and
// root stream sets, the root interior cells), and largestHeldCluster on
// sim-core. JS and WASM backends run trackBoats and advance_frame side by
// side; every frame, every list is read and compared, element by element and
// by deep equality (proxies must read exactly like the arrays JS builds).
// (Built on the harness of wasm-tracking.test.mjs.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProxy } from 'node:util/types';
import { Boltzmann } from '../src/boltzmann.js';
import { setRootBackend } from '../src/sim-backend.js';
import { createWasmRootBackend } from '../src/sim-core-wasm.js';
import { trackBoats } from '../src/domainTrack.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');
const skip = existsSync(WASM) ? false : 'sim_core.wasm is not built (npm run build:wasm)';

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
		bm.cellUpdateTarget = 0;
		return bm;
	} finally {
		setRootBackend(null);
	}
}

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

// A list as plain data: cell lists become indices into their grid.
function idx(grid, list) {
	if (!list) return list;
	return Array.from(list, (c) => (c && c.k !== undefined && grid.cells[c.k] === c ? c.k : grid.cells.indexOf(c)));
}

const stats = { lazy: 0, lists: 0 };

function sameList(a, b, ga, gb, what) {
	stats.lists++;
	if (isProxy(b)) stats.lazy++;
	assert.ok(Array.isArray(b), `${what}: is an array`);
	assert.equal(b == null ? b : b.length, a == null ? a : a.length, `${what}: length`);
	if (!a) return;
	assert.deepEqual(idx(gb, b), idx(ga, a), `${what}: cells`);
	assert.deepEqual(idx(gb, Array.from(b)), idx(ga, a), `${what}: iteration`);
	assert.deepEqual(idx(gb, b.slice()), idx(ga, a), `${what}: slice`);
	assert.deepEqual(idx(gb, [...b]), idx(ga, a), `${what}: spread`);
}

function same(js, wa, what) {
	const dj = all(js), dw = all(wa);
	assert.equal(dw.length, dj.length, `${what}: window count`);
	for (let n = 0; n < dj.length; n++) {
		const a = dj[n], b = dw[n];
		assert.deepEqual([b.cx0, b.cy0, b.cx1, b.cy1], [a.cx0, a.cy0, a.cx1, a.cy1], `${what}: window ${n} rect`);
		sameList(a.fluidCells, b.fluidCells, a, b, `${what}: window ${n} fluidCells`);
		sameList(a.ghostCells, b.ghostCells, a, b, `${what}: window ${n} ghostCells`);
		sameList(a.streamCells, b.streamCells, a, b, `${what}: window ${n} streamCells`);
		assert.deepEqual(b._ghostLoc, a._ghostLoc, `${what}: window ${n} ghost locations`);
		assert.deepEqual(Array.from(b._ghostLoc || []), Array.from(a._ghostLoc || []), `${what}: window ${n} ghost locations (iteration)`);
		assert.equal(b.ghostSnapshot.length, a.ghostSnapshot.length, `${what}: window ${n} snapshot size`);
		assert.deepEqual(Array.from(b._role || []), Array.from(a._role || []), `${what}: window ${n} roles`);
	}
	sameList(js.streamCells, wa.streamCells, js, wa, `${what}: root streamCells`);
	sameList(js.interiorCells, wa.interiorCells, js, wa, `${what}: root interiorCells`);
}

for (const [mode, res] of [['auto', 1], ['fixed', 1], ['auto', 0.5]]) {
	test(`wasm cell lists and field clusters match JS frame by frame (${mode}, resolution ${res})`, { skip }, async () => {
		const be = await createWasmRootBackend(readFileSync(WASM));
		const proto = Object.getPrototypeOf(be.createRootLattice(2, 2));
		const orig = proto.largestCluster;
		let clusterCalls = 0, clustersFound = 0;
		proto.largestCluster = function (...a) { clusterCalls++; const r = orig.apply(this, a); if (r) clustersFound++; return r; };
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
			let fieldSeen = 0;
			const lazy0 = stats.lazy;
			for (let f = 0; f < 70; f++) {
				const b = boats(f);
				trackBoats(js, b);
				trackBoats(wa, b.map((q) => ({ ...q })));
				same(js, wa, `frame ${f} after tracking`);
				fieldSeen = Math.max(fieldSeen, js._trackState.domains.length);
				js.advance_frame();
				wa.advance_frame();
				same(js, wa, `frame ${f} after the step`);
				if (f % 10 === 9) { seedFlow(js, 100 + f); seedFlow(wa, 100 + f); }
			}
			assert.ok(stats.lazy - lazy0 > 1000, `lazy lists read: ${stats.lazy - lazy0}`);
			assert.ok(clusterCalls > 10, `sim-core cluster calls: ${clusterCalls}`);
			assert.ok(fieldSeen > 0, 'a field island opened');
			assert.ok(clustersFound > 0, `clusters found: ${clustersFound}`);
		} finally {
			proto.largestCluster = orig;
		}
	});
}
