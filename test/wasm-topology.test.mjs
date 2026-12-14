// Native sim core phase 2b: refinement-domain topology on sim-core
// (sim-core/src/topo.rs). The constructor's fill, _classifyNodes with the
// ghost plan, a slide (storage shift plus the parent fill of the uncovered
// strip) and setMask's enterers must leave a WASM domain bit-identical to
// the JS one, on noisy flow, odd masks and a nested level. Freed windows
// release their sim-core memory and stop pointing into it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Boltzmann } from '../src/boltzmann.js';
import { setRootBackend } from '../src/sim-backend.js';
import { createWasmRootBackend } from '../src/sim-core-wasm.js';
import { resetTracking } from '../src/domainTrack.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');
const skip = existsSync(WASM) ? false : 'sim_core.wasm is not built (npm run build:wasm)';

const KEYS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fNW', 'fSE', 'fSW', 'rho', 'ux', 'uy', 'barrier'];

// Mulberry32: the same noise on both lattices.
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

function make(be, w, h) {
	setRootBackend(be);
	try {
		const bm = new Boltzmann(w, h, 1, 90, 7.5, undefined, 1);
		bm.domains.length = 0;
		return bm;
	} finally {
		setRootBackend(null);
	}
}

// Sheared, noisy flow with f_neq, and a few barrier cells.
function seedFlow(bm, seed) {
	const r = rng(seed);
	for (let y = 0; y < bm.height; y++) {
		for (let x = 0; x < bm.width; x++) {
			const c = bm.cells[x + y * bm.width];
			c.setEquil(0.08 * Math.sin(y * 0.3) + 0.02 * r(), 0.05 * Math.cos(x * 0.25) - 0.02 * r(), 1 + 0.05 * r());
			for (const k of KEYS.slice(0, 9)) c[k] += 0.002 * (r() - 0.5);
			c.barrier = r() < 0.01;
		}
	}
}

function sameDomain(a, b, what) {
	assert.equal(a.width, b.width);
	assert.equal(a.cx0, b.cx0);
	assert.equal(a.cy0, b.cy0);
	for (let k = 0; k < a.cells.length; k++) {
		for (const key of KEYS) {
			if (!Object.is(a.cells[k][key], b.cells[k][key])) {
				assert.fail(`${what}: cell ${k % a.width},${Math.floor(k / a.width)} ${key}: js ${a.cells[k][key]} wasm ${b.cells[k][key]}`);
			}
		}
	}
	assert.deepEqual(Array.from(b._role || []), Array.from(a._role || []), `${what}: roles`);
	assert.deepEqual(b._ghostLoc, a._ghostLoc, `${what}: ghost locations`);
	assert.deepEqual(b.fluidCells.map(c => b.cells.indexOf(c)), a.fluidCells.map(c => a.cells.indexOf(c)), `${what}: fluid cells`);
	assert.deepEqual(b.streamCells.map(c => b.cells.indexOf(c)), a.streamCells.map(c => a.cells.indexOf(c)), `${what}: stream cells`);
	assert.deepEqual(Array.from(b._solid.solid), Array.from(a._solid.solid), `${what}: dilated mask`);
	assert.equal(b._solid.gw, a._solid.gw);
}

// Root cells (populations, ρ, u, barrier) and the root stream / interior sets.
function sameRoot(a, b, what) {
	for (let k = 0; k < a.cells.length; k++) {
		for (const key of KEYS) {
			if (!Object.is(a.cells[k][key], b.cells[k][key])) {
				assert.fail(`${what}: root cell ${k % a.width},${Math.floor(k / a.width)} ${key}: js ${a.cells[k][key]} wasm ${b.cells[k][key]}`);
			}
		}
	}
	const at = (bm, list) => list.map(c => bm.cells.indexOf(c));
	assert.deepEqual(at(b, b.streamCells), at(a, a.streamCells), `${what}: root stream cells`);
	assert.deepEqual(at(b, b.interiorCells), at(a, a.interiorCells), `${what}: root interior cells`);
}

// A noisy mask: blobs, holes and diagonal-only contacts.
function noisyMask(d, seed, fill) {
	const r = rng(seed);
	const cw = d.cx1 - d.cx0;
	const ch = d.cy1 - d.cy0;
	const m = new Uint8Array(cw * ch);
	for (let i = 0; i < m.length; i++) m[i] = r() < fill ? 1 : 0;
	return m;
}

test('wasm domain topology, fill, slide and setMask match JS bit for bit', { skip }, async () => {
	const be = await createWasmRootBackend(readFileSync(WASM));
	const js = make(null, 56, 44);
	const wa = make(be, 56, 44);
	assert.ok(wa._lat && !js._lat);
	seedFlow(js, 11);
	seedFlow(wa, 11);

	js.addDomain(12, 9, 34, 30);
	wa.addDomain(12, 9, 34, 30);
	const dj = js.domains[0];
	const dw = wa.domains[0];
	assert.ok(dw._amr && !dj._amr);
	sameDomain(dj, dw, 'constructor fill, full rectangle');

	for (const [seed, fill] of [[1, 0.5], [2, 0.8], [3, 0.2], [4, 0.95]]) {
		const m = noisyMask(dj, seed, fill);
		dj.setMask(m);
		dw.setMask(m);
		sameDomain(dj, dw, `setMask noisy ${fill}`);
	}
	dj.setDisk(23, 19, 7);
	dw.setDisk(23, 19, 7);
	sameDomain(dj, dw, 'setDisk');

	// A nested level on the disk, then slides of level 1 that carry it.
	dj.addDomain(16, 16, 30, 28);
	dw.addDomain(16, 16, 30, 28);
	dj.domains[0].setDisk(23, 22, 5);
	dw.domains[0].setDisk(23, 22, 5);
	sameDomain(dj.domains[0], dw.domains[0], 'level 2 disk');
	sameDomain(dj, dw, 'level 1 with a child');

	const steps = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [2, -1], [-2, -2]];
	for (const [x, y] of steps) {
		dj.shiftBy(js, x, y);
		dw.shiftBy(wa, x, y);
		sameDomain(dj, dw, `shiftBy ${x},${y}`);
		sameDomain(dj.domains[0], dw.domains[0], `child after shiftBy ${x},${y}`);
		// The child moves on its own too.
		dj.domains[0].shiftBy(dj, -x, y);
		dw.domains[0].shiftBy(dw, -x, y);
		sameDomain(dj.domains[0], dw.domains[0], `child shiftBy ${-x},${y}`);
	}

	// New parent flow, then inject: the plan classify built must drive the
	// same ghosts as JS's _injectGhostCell along the interface.
	seedFlow(js, 12);
	seedFlow(wa, 12);
	dj.injectFromCoarse(js);
	dw.injectFromCoarse(wa);
	sameDomain(dj, dw, 'injectFromCoarse on new parent flow');

	// Restriction (the list is built in sim-core) and the root edges.
	dj.domains[0].averageToCoarse(dj);
	dw.domains[0].averageToCoarse(dw);
	dj.averageToCoarse(js);
	dw.averageToCoarse(wa);
	sameDomain(dj, dw, 'level 1 after restriction');
	sameRoot(js, wa, 'root after restriction');
	js.setBoundaries();
	wa.setBoundaries();
	sameRoot(js, wa, 'root after setBoundaries');
});

// Same-level overlap: the later sibling writes (_ownsWrite), a nested level
// beats both, and the root stream set is the union's.
test('wasm restriction lists and stream sets follow the overlap rule like JS', { skip }, async () => {
	const be = await createWasmRootBackend(readFileSync(WASM));
	const js = make(null, 60, 48);
	const wa = make(be, 60, 48);
	seedFlow(js, 21);
	seedFlow(wa, 21);
	for (const bm of [js, wa]) {
		bm.addDomain(10, 10, 30, 30);
		bm.addDomain(20, 14, 40, 34);
		bm.addDomain(16, 20, 34, 40);
		bm.domains[0].setDisk(20, 20, 8);
		bm.domains[1].setMask(noisyMask(bm.domains[1], 7, 0.7));
		bm.domains[2].setDisk(25, 30, 7);
		bm.domains[1].addDomain(10, 10, 30, 30);
		bm.domains[1].domains[0].setDisk(20, 20, 6);
		bm._rebuildInteriorCells();
	}
	sameRoot(js, wa, 'three windows');
	for (let i = 0; i < 3; i++) sameDomain(js.domains[i], wa.domains[i], `window ${i}`);
	for (let round = 0; round < 3; round++) {
		seedFlow(js, 30 + round);
		seedFlow(wa, 30 + round);
		for (let i = 0; i < 3; i++) {
			if (js.domains[i].domains.length) {
				js.domains[i].domains[0].averageToCoarse(js.domains[i]);
				wa.domains[i].domains[0].averageToCoarse(wa.domains[i]);
			}
			js.domains[i].averageToCoarse(js);
			wa.domains[i].averageToCoarse(wa);
		}
		sameRoot(js, wa, `restriction round ${round}`);
		// Masks change under the overlap: leavers restricted by their owner only.
		js.domains[1].setMask(noisyMask(js.domains[1], 50 + round, 0.6));
		wa.domains[1].setMask(noisyMask(wa.domains[1], 50 + round, 0.6));
		js.domains[0].shiftBy(js, 1, round % 2 ? -1 : 1);
		wa.domains[0].shiftBy(wa, 1, round % 2 ? -1 : 1);
		js._rebuildInteriorCells();
		wa._rebuildInteriorCells();
		sameRoot(js, wa, `setMask and slide round ${round}`);
		for (let i = 0; i < 3; i++) sameDomain(js.domains[i], wa.domains[i], `window ${i} round ${round}`);
	}
});

test('replaced and reset windows free their sim-core memory', { skip }, async () => {
	const be = await createWasmRootBackend(readFileSync(WASM));
	const bm = make(be, 48, 40);
	bm.addDomain(10, 10, 24, 24);
	const old = bm.domains[0];
	old.addDomain(8, 8, 20, 20);
	const child = old.domains[0];
	const oldLat = old._lat;
	const childLat = child._lat;
	assert.ok(oldLat.ptr && childLat.ptr);

	bm.replaceDomain(0, 14, 14, 28, 28);
	assert.notEqual(bm.domains[0], old);
	assert.equal(oldLat.ptr, 0, 'replaced window freed');
	assert.equal(childLat.ptr, 0, 'its child freed');
	assert.equal(old._amr, null);
	assert.equal(oldLat.v[0].length, 0, 'freed views no longer point into memory');

	const cur = bm.domains[0];
	const player = { x: 0, y: 0 };
	Object.defineProperty(player, '_amrDomain', { value: cur, writable: true, configurable: true, enumerable: false });
	resetTracking(bm, [player]);
	assert.equal(cur._lat.ptr, 0, 'reset frees every window');
	assert.equal(player._amrDomain, null);
	assert.equal(bm.domains.length, 0);

	// A root rebuild frees the windows of the old root too.
	bm.addDomain(10, 10, 24, 24);
	const d = bm.domains[0];
	bm.setResolution(bm.resolution, bm.stepsPerFrame);
	assert.equal(d._lat.ptr, 0, 'setResolution frees the old windows');
});

// Phase 2b-3: the fine energy kick (pending injections, speed cap and the
// root's tallies), same-level overlap sync and the root edge velocity.
test('wasm energy kicks, overlap sync and edge velocity match JS bit for bit', { skip }, async () => {
	const be = await createWasmRootBackend(readFileSync(WASM));
	const js = make(null, 64, 52);
	const wa = make(be, 64, 52);
	seedFlow(js, 41);
	seedFlow(wa, 41);
	for (const bm of [js, wa]) {
		bm.addDomain(10, 10, 32, 32);
		bm.addDomain(20, 14, 42, 36);
		bm.addDomain(14, 22, 36, 44);
		bm.domains[0].setDisk(21, 21, 9);
		bm.domains[1].setDisk(31, 25, 9);
		bm.domains[2].setDisk(25, 33, 9);
		for (let i = 0; i < 3; i++) {
			const d = bm.domains[i];
			const cx = Math.round((d.cx0 + d.cx1) / 2);
			const cy = Math.round((d.cy0 + d.cy1) / 2);
			const fx = (cx - (d.cx0 - 1)) * 2;
			const fy = (cy - (d.cy0 - 1)) * 2;
			d.addDomain(fx - 10, fy - 10, fx + 10, fy + 10);
			d.domains[0].setDisk(fx + i - 1, fy - i + 1, 7);
		}
		bm._rebuildInteriorCells();
	}
	assert.ok(wa.domains.every(d => d._amr && d.disk));
	const all = (bm) => {
		const out = [];
		for (const d of bm.domains) { out.push(d); for (const c of d.domains) out.push(c); }
		return out;
	};
	const r = rng(42);
	for (let round = 0; round < 4; round++) {
		// Kicks everywhere, some on fast cells (the 0.32 cap) and on walls.
		const kicks = [];
		for (let i = 0; i < 300; i++) {
			kicks.push([(r() - 0.5) * 40, (r() - 0.5) * 34, (r() - 0.5) * 0.4, (r() - 0.5) * 0.4]);
		}
		for (const bm of [js, wa]) {
			for (const d of all(bm)) d.pendingInjections.length = 0;
			// A few fast cells, so the speed cap scales some kicks.
			for (const d of all(bm)) {
				for (let k = 7 * round; k < d.cells.length; k += 53) { d.cells[k].ux = 0.3; d.cells[k].uy = -0.2; }
			}
			for (const [x, y, fx, fy] of kicks) bm.apply_energy(x, y, fx, fy);
			for (const d of all(bm)) { d._applyInjections(); d._applyInjections(); }
		}
		assert.equal(wa.forceApplies, js.forceApplies, `round ${round}: force applies`);
		assert.equal(wa.capHits, js.capHits, `round ${round}: cap hits`);
		assert.ok(js.capHits > 0 && js.forceApplies > js.capHits);
		const dj = all(js), dw = all(wa);
		for (let i = 0; i < dj.length; i++) sameDomain(dj[i], dw[i], `round ${round} kicks, window ${i}`);
		// Different flow per window, then the overlap sync.
		for (let i = 0; i < dj.length; i++) { seedFlow(dj[i], 60 + i + round); seedFlow(dw[i], 60 + i + round); }
		js._syncBoatOverlaps();
		wa._syncBoatOverlaps();
		for (let i = 0; i < dj.length; i++) sameDomain(dj[i], dw[i], `round ${round} overlap sync, window ${i}`);
		sameRoot(js, wa, `round ${round} root`);
	}
	// Edge velocity on sim-core (DMath cos / sin) and, past the reduction
	// range, the JS fallback.
	for (const dir of [0, 90, 180, 270, 45, 33.3, -721.5, 4000.25, 1e8]) {
		js.direction = dir;
		wa.direction = dir;
		js.setBoundaries();
		wa.setBoundaries();
		sameRoot(js, wa, `setBoundaries direction ${dir}`);
	}
});
