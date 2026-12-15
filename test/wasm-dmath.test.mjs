// Native sim core phase 2b-3: sim-core's ports of src/det-math.js
// (sim-core/src/dmath.rs) and of JS's half-up Math.round must return the
// same bits as the JS functions, on edge cases and random vectors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DMath } from '../src/det-math.js';
import { createWasmRootBackend } from '../src/sim-core-wasm.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM = join(ROOT, 'sim-core/pkg/sim_core.wasm');
const skip = existsSync(WASM) ? false : 'sim_core.wasm is not built (npm run build:wasm)';

// Mulberry32.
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

const F = new Float64Array(1);
const U = new BigUint64Array(F.buffer);
function bits(x) { F[0] = x; return U[0]; }
// Same bits; any NaN matches any NaN.
function same(a, b) { return (a !== a && b !== b) || bits(a) === bits(b); }
// A random double with a random exponent in [lo, hi] and a random sign.
function randExp(r, lo, hi) {
	const e = lo + Math.floor(r() * (hi - lo + 1));
	const m = 1 + r();
	return (r() < 0.5 ? -1 : 1) * m * 2 ** e;
}

const EDGE = [0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 2, 3, 4, 10, 0.1, 1e-300, 5e-324, -5e-324, 2.2250738585072014e-308,
	1e300, Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, NaN, Math.PI, -Math.PI, Math.PI / 2, Math.PI / 4,
	3 * Math.PI / 4, 0.7853981633974483, 0.7853981633974484, 1.5707963267948966, 2.356194490192345, 1e-9, 2 ** -27, 2 ** -28,
	0.49999999999999994, -0.49999999999999994, 2 ** 52, 2 ** 52 + 1, 2 ** 53, -(2 ** 52) - 0.5, 4503599627370495.5,
	0.6931471805599453, 1.0000000000000002, 0.9999999999999999, 0.29, 0.3, 0.6, 0.67, 1e6, 823549.6, 823550];

function check(name, js, rs, inputs) {
	let bad = 0;
	let first = null;
	for (const args of inputs) {
		const a = js(...args);
		const b = rs(...args);
		if (!same(a, b)) { bad++; if (!first) first = { args, js: a, rust: b }; }
	}
	assert.equal(bad, 0, `${name}: ${bad}/${inputs.length} differ, first ${JSON.stringify(first)}`);
}

let dm = null;
async function load() {
	if (!dm) dm = (await createWasmRootBackend(readFileSync(WASM))).dmath;
	return dm;
}

test('sin / cos match DMath bit for bit up to 2^19·π/2', { skip }, async () => {
	const d = await load();
	const r = rng(1);
	const xs = EDGE.filter((x) => !(Math.abs(x) > 823549.6)).map((x) => [x]);
	for (let i = 0; i < 20000; i++) xs.push([randExp(r, -30, 19)]);
	for (let i = 0; i < 20000; i++) xs.push([(r() - 0.5) * 4000]);
	// Multiples of π/2 (the hardest reductions) and wind directions in degrees.
	for (let k = -2000; k <= 2000; k++) xs.push([k * Math.PI / 2], [k * Math.PI / 2 + 1e-12]);
	for (let deg = -1080; deg <= 1080; deg += 0.25) xs.push([deg / 180 * Math.PI]);
	check('sin', DMath.sin, d.sin, xs);
	check('cos', DMath.cos, d.cos, xs);
	// Past the reduction range DMath uses the built-in; sim-core reports NaN.
	assert.ok(Number.isNaN(d.sin(1e7)) && Number.isNaN(d.cos(-1e7)));
});

test('log / log2 match DMath bit for bit', { skip }, async () => {
	const d = await load();
	const r = rng(2);
	const xs = EDGE.map((x) => [x]);
	for (let e = -1074; e <= 1023; e++) xs.push([2 ** e]);
	for (let i = 0; i < 30000; i++) xs.push([Math.abs(randExp(r, -1074, 1023))]);
	for (let i = 0; i < 10000; i++) xs.push([r() * 64]);
	check('log', DMath.log, d.log, xs);
	check('log2', DMath.log2, d.log2, xs);
});

test('pow matches DMath bit for bit', { skip }, async () => {
	const d = await load();
	const r = rng(3);
	const xy = [];
	for (const x of EDGE) for (const y of EDGE) xy.push([x, y]);
	// domainTrack's 2^n and 2^-n, and the colour ramp's x^2.4.
	for (let n = -1100; n <= 1100; n++) xy.push([2, n], [2, n + 0.5], [-2, n], [0.5, n]);
	for (let i = 0; i < 5000; i++) xy.push([r(), 2.4]);
	for (let i = 0; i < 20000; i++) xy.push([randExp(r, -40, 40), (r() - 0.5) * 60]);
	for (let i = 0; i < 10000; i++) xy.push([randExp(r, -1074, 1023), randExp(r, -10, 10)]);
	for (let i = 0; i < 5000; i++) xy.push([-randExp(r, -8, 8) * Math.sign(1), Math.round((r() - 0.5) * 80)]);
	for (let i = 0; i < 5000; i++) xy.push([1 + (r() - 0.5) * 1e-9, randExp(r, 20, 70)]);
	check('pow', DMath.pow, d.pow, xy);
});

test('hypot(a, b) matches DMath bit for bit', { skip }, async () => {
	const d = await load();
	const r = rng(4);
	const ab = [];
	for (const a of EDGE) for (const b of EDGE) ab.push([a, b]);
	for (let i = 0; i < 20000; i++) ab.push([(r() - 0.5) * 0.8, (r() - 0.5) * 0.8]);
	for (let i = 0; i < 20000; i++) ab.push([randExp(r, -1074, 1023), randExp(r, -1074, 1023)]);
	check('hypot', DMath.hypot, d.hypot, ab);
});

test('round matches Math.round bit for bit (half up, -0 kept)', { skip }, async () => {
	const d = await load();
	const r = rng(5);
	const xs = EDGE.map((x) => [x]);
	for (let k = -400; k <= 400; k++) xs.push([k / 2], [k / 2 + 2 ** -40], [k / 2 - 2 ** -40], [k / 4]);
	for (let i = 0; i < 20000; i++) xs.push([randExp(r, -60, 60)]);
	for (let i = 0; i < 20000; i++) xs.push([(r() - 0.5) * 2000]);
	check('round', Math.round, d.round, xs);
});

test('exp matches DMath bit for bit', { skip }, async () => {
	const d = await load();
	const r = rng(6);
	const xs = EDGE.map((x) => [x]);
	// Range edges of e_exp.c: overflow, underflow, the |x| < 2^-28 shortcut,
	// the ln2/2 split, and the subnormal scaling below k = -1021.
	for (const x of [709.7827128933839, 709.782712893384, -745.1332191019411, -745.1332191019412, -708.3964185322641,
		2 ** -28, -(2 ** -28), 0.34657359027997264, 0.3465735902799727, -0.34657359027997264, 0.6931471805599453]) xs.push([x], [-x]);
	for (let i = 0; i < 30000; i++) xs.push([(r() - 0.5) * 1500]);
	for (let i = 0; i < 20000; i++) xs.push([-r() * 4.6]);
	for (let i = 0; i < 20000; i++) xs.push([randExp(r, -1074, 10)]);
	check('exp', DMath.exp, d.exp, xs);
});
