// Native sim core phase 3: boundary batching tests.
// Covers ordered wind/velocity sampling (sampleFieldVelocities,
// sampleWindStencils, FluidWind.getWind/getWindBatch, ringWindSample),
// batched sail/point deposits (apply_energy_segments, apply_energy_batch),
// and batched encoder grid sampling (sampleEncoderGrid, encodeVectorGrids,
// sampleFlowGrid) across js, wasm (fused), and wasm-ref.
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
import { FluidWind } from '../src/wind.js';
import { ringWindSample } from '../src/wind.js';
import { encodeVectorGrids } from '../src/vector-field.js';
import { sampleFlowGrid } from '../src/flow-tracers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');
const skip = existsSync(WASM) ? false : 'sim_core.wasm is not built (npm run build:wasm)';

const KEYS = ['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fNW', 'fSE', 'fSW', 'rho', 'ux', 'uy', 'barrier'];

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

function makeBm(be, w, h, res, mode = 'auto') {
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
			c.barrier = r() < 0.01;
		}
	}
}

function allDomains(bm) {
	const out = [];
	const walk = (d) => { out.push(d); for (const c of d.domains) walk(c); };
	for (const d of bm.domains) walk(d);
	return out;
}

function assertLatticesIdentical(js, wa, label) {
	for (let k = 0; k < js.cells.length; k++) {
		for (const key of KEYS) {
			if (!Object.is(js.cells[k][key], wa.cells[k][key])) {
				assert.fail(`${label}: root cell ${k} ${key}: js ${js.cells[k][key]} != wasm ${wa.cells[k][key]}`);
			}
		}
	}
	const dj = allDomains(js), dw = allDomains(wa);
	assert.equal(dw.length, dj.length, `${label}: domain count`);
	for (let n = 0; n < dj.length; n++) {
		const a = dj[n], b = dw[n];
		assert.equal(b.pendingInjections.length, a.pendingInjections.length, `${label}: dom ${n} pending length`);
		for (let i = 0; i < a.pendingInjections.length; i++) {
			for (const k of ['fi', 'fj', 'fx', 'fy']) {
				if (!Object.is(a.pendingInjections[i][k], b.pendingInjections[i][k])) {
					assert.fail(`${label}: dom ${n} pending[${i}].${k}: js ${a.pendingInjections[i][k]} != wasm ${b.pendingInjections[i][k]}`);
				}
			}
		}
		for (let k = 0; k < a.cells.length; k++) {
			for (const key of KEYS) {
				if (!Object.is(a.cells[k][key], b.cells[k][key])) {
					assert.fail(`${label}: dom ${n} cell ${k} ${key}: js ${a.cells[k][key]} != wasm ${b.cells[k][key]}`);
				}
			}
		}
	}
}

function buildMultiDomainPair(be, seed = 42) {
	const js = makeBm(null, 48, 40, 1, 'auto');
	const wa = makeBm(be, 48, 40, 1, 'auto');
	seedFlow(js, seed);
	seedFlow(wa, seed);
	const boats = [
		{ x: -4.2, y: 1.3, vx: 0.4, vy: 0.1 },
		{ x: -1.8, y: 2.1, vx: 0.3, vy: -0.2 }, // overlaps boat 0's AMR window
		{ x: 9.5, y: -6.4, vx: -0.2, vy: 0.3 },
	];
	const boatsWa = boats.map((b) => ({ ...b }));
	for (let f = 0; f < 3; f++) {
		trackBoats(js, boats);
		trackBoats(wa, boatsWa);
		js.physics_model_step();
		wa.physics_model_step();
	}
	assert.ok(allDomains(js).length >= 3, 'expected nested/overlapping AMR domains');
	return { js, wa, boats };
}

test('batched velocity and wind stencil sampling match JS bit-for-bit across edge cases', { skip }, async () => {
	const bytes = readFileSync(WASM);
	for (const kernel of ['fused', 'ref']) {
		const be = await createWasmRootBackend(bytes, { kernel });
		const { js, wa } = buildMultiDomainPair(be, 101);
		try {
			// 1. Empty batches
			assert.equal(wa.sampleFieldVelocities(new Float64Array(0)).length, 0);
			assert.equal(wa.sampleWindStencils(new Float64Array(0)).length, 0);
			assert.deepEqual(new FluidWind(wa).getWindBatch(new Float64Array(0)), []);

			// 2. Large batch growing well past initial scratch capacity + edge cases:
			//    out-of-bounds clamped coords, non-finite coords, multi-domain AMR boundaries,
			//    overlapping sibling domains, integer and fractional coords.
			const r = rng(2026);
			const edgeCoords = [
				-1000, -1000,
				1000, 1000,
				-24, -20,
				24, 20,
				0, 0,
				NaN, 0,
				0, NaN,
				Infinity, -Infinity,
				-4.2, 1.3,
				-1.8, 2.1,
				-3.0, 1.7,
				9.5, -6.4,
			];
			const totalPts = 4096 + (edgeCoords.length / 2);
			const coords = new Float64Array(totalPts * 2);
			coords.set(edgeCoords, 0);
			for (let i = edgeCoords.length / 2; i < totalPts; i++) {
				coords[2 * i] = (r() - 0.5) * 60;
				coords[2 * i + 1] = (r() - 0.5) * 52;
			}

			const outJs = js.sampleFieldVelocities(coords);
			const outWa = wa.sampleFieldVelocities(coords);
			assert.equal(outWa.length, outJs.length);
			for (let i = 0; i < outJs.length; i++) {
				if (!Object.is(outJs[i], outWa[i])) {
					assert.fail(`kernel=${kernel} sampleFieldVelocities[${i}] at (${coords[i & ~1]}, ${coords[(i & ~1) + 1]}): js ${outJs[i]} != wasm ${outWa[i]}`);
				}
			}

			// 3. Batched FluidWind stencils (including velScale !== 1 like 2f mode)
			js.velScale = 2;
			wa.velScale = 2;
			const fwJs = new FluidWind(js);
			const fwWa = new FluidWind(wa);
			const windPts = new Float64Array(200 * 2);
			windPts.set(edgeCoords.slice(0, 24), 0);
			for (let i = 12; i < 200; i++) {
				windPts[2 * i] = (r() - 0.5) * 56;
				windPts[2 * i + 1] = (r() - 0.5) * 48;
			}
			const batchJs = fwJs.getWindBatch(windPts);
			const batchWa = fwWa.getWindBatch(windPts);
			assert.equal(batchWa.length, batchJs.length);
			for (let i = 0; i < batchJs.length; i++) {
				const singleJs = fwJs.getWind(windPts[2 * i], windPts[2 * i + 1]);
				const singleWa = fwWa.getWind(windPts[2 * i], windPts[2 * i + 1]);
				for (const k of ['vx', 'vy', 'speed', 'direction']) {
					assert.ok(Object.is(batchJs[i][k], batchWa[i][k]), `kernel=${kernel} getWindBatch[${i}].${k}`);
					assert.ok(Object.is(singleJs[k], singleWa[k]), `kernel=${kernel} getWind[${i}].${k}`);
					assert.ok(Object.is(singleJs[k], batchWa[i][k]), `kernel=${kernel} single vs batch[${i}].${k}`);
				}
			}

			// 4. ringWindSample parity with batched getWindBatch
			const ringJs = ringWindSample((x, y) => fwJs.getWind(x, y), -3.0, 1.7);
			const ringCoords = new Float64Array(20 * 2);
			for (let i = 0; i < 20; i++) {
				const a = 2 * Math.PI * i / 20;
				ringCoords[2 * i] = -3.0 + Math.cos(a);
				ringCoords[2 * i + 1] = 1.7 + Math.sin(a);
			}
			const ringSamplesWa = fwWa.getWindBatch(ringCoords, 20);
			let sx = 0, sy = 0;
			for (const s of ringSamplesWa) { sx += s.vx; sy += s.vy; }
			assert.ok(Object.is(ringJs.vx, sx / 20), `kernel=${kernel} ring vx`);
			assert.ok(Object.is(ringJs.vy, sy / 20), `kernel=${kernel} ring vy`);
		} finally {
			for (const d of wa.domains) d.free();
			if (wa._lat) wa._lat.free();
		}
	}
});

test('batched sail segment and point deposits match JS bit-for-bit in exact order', { skip }, async () => {
	const bytes = readFileSync(WASM);
	for (const kernel of ['fused', 'ref']) {
		const be = await createWasmRootBackend(bytes, { kernel });
		const { js, wa } = buildMultiDomainPair(be, 303);
		try {
			wa.apply_energy_segments([]);
			wa.apply_energy_segments(new Float64Array(0));
			wa.apply_energy_batch([]);
			assertLatticesIdentical(js, wa, `kernel=${kernel} empty deposit`);

			const r = rng(777);
			const segs = [];
			for (let i = 0; i < 200; i++) {
				const x0 = (r() - 0.5) * 44;
				const y0 = (r() - 0.5) * 36;
				const x1 = x0 + (r() - 0.5) * 6;
				const y1 = y0 + (r() - 0.5) * 6;
				const fx = (r() - 0.5) * 0.04;
				const fy = (r() - 0.5) * 0.04;
				segs.push({ x0, y0, x1, y1, fx, fy });
			}
			segs.push({ x0: -4.2, y0: 1.3, x1: -2.5, y1: 2.0, fx: 0.03, fy: -0.02 });
			segs.push({ x0: -4.2, y0: 1.3, x1: -2.5, y1: 2.0, fx: -0.015, fy: 0.025 });
			segs.push({ x0: 18.0, y0: 14.0, x1: 20.0, y1: 15.0, fx: 0.02, fy: 0.01 });
			segs.push({ x0: 18.0, y0: 14.0, x1: 20.0, y1: 15.0, fx: -0.01, fy: 0.03 });
			segs.push({ x0: NaN, y0: 0, x1: 1, y1: 1, fx: 0.1, fy: 0.1 });

			for (const s of segs) js.apply_energy_segment(s.x0, s.y0, s.x1, s.y1, s.fx, s.fy);
			wa.apply_energy_segments(segs);
			assertLatticesIdentical(js, wa, `kernel=${kernel} batched segments (objects)`);

			const pts = new Float64Array(150 * 4);
			for (let i = 0; i < 150; i++) {
				pts[4 * i] = (r() - 0.5) * 44;
				pts[4 * i + 1] = (r() - 0.5) * 36;
				pts[4 * i + 2] = (r() - 0.5) * 0.02;
				pts[4 * i + 3] = (r() - 0.5) * 0.02;
			}
			for (let i = 0; i < 150; i++) js.apply_energy(pts[4 * i], pts[4 * i + 1], pts[4 * i + 2], pts[4 * i + 3], { dropIfBlocked: true });
			wa.apply_energy_batch(pts, { dropIfBlocked: true });
			assertLatticesIdentical(js, wa, `kernel=${kernel} batched points dropIfBlocked=true`);

			for (let step = 0; step < 3; step++) {
				js.physics_model_step();
				wa.physics_model_step();
				assertLatticesIdentical(js, wa, `kernel=${kernel} after step ${step}`);
			}
		} finally {
			for (const d of wa.domains) d.free();
			if (wa._lat) wa._lat.free();
		}
	}
});

test('batched encoder grid sampling (encodeVectorGrids & sampleFlowGrid) matches JS bit-for-bit', { skip }, async () => {
	const bytes = readFileSync(WASM);
	for (const kernel of ['fused', 'ref']) {
		const be = await createWasmRootBackend(bytes, { kernel });
		const { js, wa } = buildMultiDomainPair(be, 505);
		try {
			js.velScale = 2;
			wa.velScale = 2;

			const encJs = encodeVectorGrids(js);
			const encWa = encodeVectorGrids(wa);
			assert.equal(encWa.grids.length, encJs.grids.length, `kernel=${kernel} grid count`);
			for (let gi = 0; gi < encJs.grids.length; gi++) {
				const a = encJs.grids[gi], b = encWa.grids[gi];
				assert.deepEqual([b.x0, b.y0, b.dx, b.w, b.h], [a.x0, a.y0, a.dx, a.w, a.h], `kernel=${kernel} grid ${gi} meta`);
				assert.deepEqual(b.speed, a.speed, `kernel=${kernel} grid ${gi} speed bytes`);
				assert.deepEqual(b.dir, a.dir, `kernel=${kernel} grid ${gi} dir bytes`);
			}

			const fakeMapJs = { width: 48, height: 40, devMode: false, bm: js };
			const fakeMapWa = { width: 48, height: 40, devMode: false, bm: wa };
			const flowJs = sampleFlowGrid(fakeMapJs, 24);
			const flowWa = sampleFlowGrid(fakeMapWa, 24);
			assert.deepEqual(flowWa, flowJs, `kernel=${kernel} sampleFlowGrid`);
		} finally {
			for (const d of wa.domains) d.free();
			if (wa._lat) wa._lat.free();
		}
	}
});
