import { DMath } from './det-math.js';
import { getRootBackend } from './sim-backend.js';
import { DEFAULT_MAX_LEVEL, DEFAULT_BOAT_REFINE_RADIUS } from './sim-modes.js';

// No DOM here: plot type and contrast come from the client's FieldPainter
// (fieldPainter.js), which owns the texture.

// Eq. 2: D2Q9 lattice weights — w_0=4/9 (rest), w_j=1/9 (axis-aligned), w_k=1/36 (diagonal)
// c_s^2 = 1/3 (lattice speed of sound squared)
const four9ths = 4.0 / 9.0;  // w_0
const one9th   = 1.0 / 9.0;  // w_j  (j = E, W, N, S)
const one36th  = 1.0 / 36.0; // w_k  (k = NE, NW, SE, SW)

// Rest equilibrium, used when a parent cell is missing during ghost injection
// so the interpolant never reads properties off undefined.
const ZERO_CELL = {
	ux: 0, uy: 0, rho: 1,
	f0: four9ths,
	fE: one9th, fW: one9th, fN: one9th, fS: one9th,
	fNE: one36th, fNW: one36th, fSE: one36th, fSW: one36th,
};

// Round a refinement box onto the parent grid and reject empty, inverted, or
// non-finite corners. A boat past the wall used to pass cx1 < cx0, and
// `new Array(negative)` threw while building the level-2 domain.
function normalizeDomainBox(cx0, cy0, cx1, cy1) {
	cx0 = Math.round(cx0);
	cy0 = Math.round(cy0);
	cx1 = Math.round(cx1);
	cy1 = Math.round(cy1);
	if (!Number.isInteger(cx0) || !Number.isInteger(cy0) || !Number.isInteger(cx1) || !Number.isInteger(cy1)) return null;
	if (!(cx1 > cx0 && cy1 > cy0)) return null;
	// One coarse cell of overlap on every side: nodes from cx0-1 to cx1 inclusive.
	const width = (cx1 - cx0) * 2 + 3;
	const height = (cy1 - cy0) * 2 + 3;
	if (width < 5 || height < 5 || width * height > 2e6) return null;
	return { cx0, cy0, cx1, cy1 };
}

// Fine index of a parent coordinate. fi = 0 is the outer coincident line one
// parent cell west of `origin`. Integer parent nodes land on even indices.
export function fineIndex(origin, c) {
	return (c - (origin - 1)) * 2;
}

function latticeCell(cells, width, height, i, j) {
	if (!Number.isInteger(i) || !Number.isInteger(j)) return undefined;
	if (!Number.isInteger(width) || !Number.isInteger(height)) return undefined;
	if (i < 0 || j < 0 || i >= width || j >= height) return undefined;
	return cells[i + j * width];
}

// Eq. 3: f_i^eq = w_i * rho * (1 + 3(xi.u) + 4.5(xi.u)^2 - 1.5|u|^2)
function computeEquil(ux, uy, rho) {
	const ux3   = 3 * ux;
	const uy3   = 3 * uy;
	const ux2   = ux * ux;
	const uy2   = uy * uy;
	const uxuy2 = 2 * ux * uy;
	const u2    = ux2 + uy2;
	const u215  = 1.5 * u2;
	return {
		f0:  four9ths * rho * (1                              - u215),
		fE:    one9th * rho * (1 + ux3       + 4.5*ux2        - u215),
		fW:    one9th * rho * (1 - ux3       + 4.5*ux2        - u215),
		fN:    one9th * rho * (1 + uy3       + 4.5*uy2        - u215),
		fS:    one9th * rho * (1 - uy3       + 4.5*uy2        - u215),
		fNE:  one36th * rho * (1 + ux3 + uy3 + 4.5*(u2+uxuy2) - u215),
		fSE:  one36th * rho * (1 + ux3 - uy3 + 4.5*(u2-uxuy2) - u215),
		fNW:  one36th * rho * (1 - ux3 + uy3 + 4.5*(u2-uxuy2) - u215),
		fSW:  one36th * rho * (1 - ux3 - uy3 + 4.5*(u2+uxuy2) - u215),
	};
}



// Set up the array of colors for plotting (mimicks matplotlib "jet" colormap):
// (Kludge: Index nColors+1 labels the color used for drawing barriers.)
var nColors = 400;							// there are actually nColors+2 colors
var redList = new Array(nColors+2);
var greenList = new Array(nColors+2);
var blueList = new Array(nColors+2);
for (var c=0; c<=nColors; c++) {
	var r, g, b;
	if (c < nColors/8) {
		r = 0; g = 0; b = Math.round(255 * (c + nColors/8) / (nColors/4));
	} else if (c < 3*nColors/8) {
		r = 0; g = Math.round(255 * (c - nColors/8) / (nColors/4)); b = 255;
	} else if (c < 5*nColors/8) {
		r = Math.round(255 * (c - 3*nColors/8) / (nColors/4)); g = 255; b = 255 - r;
	} else if (c < 7*nColors/8) {
		r = 255; g = Math.round(255 * (7*nColors/8 - c) / (nColors/4)); b = 0;
	} else {
		r = Math.round(255 * (9*nColors/8 - c) / (nColors/4)); g = 0; b = 0;
	}
	redList[c] = r; greenList[c] = g; blueList[c] = b;
}
redList[nColors+1] = 0; greenList[nColors+1] = 0; blueList[nColors+1] = 0;	// barriers are black

// The palette for clients that colour field values themselves (RemoteHost).
export const PALETTE = { nColors, red: redList, green: greenList, blue: blueList };

// Wind speed plot (plot 3) colours, the default race view: white where the
// wind is weakest, dark blue (#1E3A78) in the middle and black where it is
// strongest, with the default scale 2 and offset -0.1 (see below). The
// previous default ran from grayish light blue (#B8C7D6) to dark blue. Same
// index as the jet palette, so the normalization (speed × 4 × contrast,
// clamped) is unchanged. The other plots (density, x / y velocity, curl)
// keep jet.
// The field texture is not colour managed, so the GPU reads these bytes as
// linear and the screen shows them sRGB-encoded (lighter). The table stores
// the decoded values, so the screen shows the colours below; WIND_STORED_*
// are the bytes actually written.
export const WIND_LIGHT_RGB = [0xb8, 0xc7, 0xd6];
export const WIND_DARK_RGB = [0x1e, 0x3a, 0x78];
function srgbByteToLinearByte(v) {
	const c = v / 255;
	return Math.round(255 * (c <= 0.04045 ? c / 12.92 : DMath.pow((c + 0.055) / 1.055, 2.4)));
}
export const WIND_STORED_LIGHT_RGB = WIND_LIGHT_RGB.map(srgbByteToLinearByte);
export const WIND_STORED_DARK_RGB = WIND_DARK_RGB.map(srgbByteToLinearByte);
var windRedList = new Array(nColors+2);
var windGreenList = new Array(nColors+2);
var windBlueList = new Array(nColors+2);
windRedList[nColors+1] = 0; windGreenList[nColors+1] = 0; windBlueList[nColors+1] = 0;	// barriers are black
export const WIND_PALETTE = { nColors, red: windRedList, green: windGreenList, blue: windBlueList };

// Dev TOML wind_palette / wind_palette_blend / wind_speed_scale /
// wind_speed_offset (dev-config.js). The spec is normalized there:
//   stops  [{ at: 0..1, rgb: [r, g, b] on-screen sRGB bytes }], at ascending
//   blend  'screen' (blend the on-screen colours, the default blue ramp) or
//          'linear' (blend the stored linear bytes, as the old jet did)
//   scale, offset  palette position = clamp(index / nColors × scale + offset)
// Anything missing or invalid falls back to the defaults.
// Default speed-plot palette: white (weakest), dark blue #1E3A78 in the
// middle, black (strongest), stops spaced evenly; scale 2 and offset -0.1.
export const WIND_DEFAULT_SCALE = 2;
export const WIND_DEFAULT_OFFSET = -0.1;
export const WIND_PALETTE_DEFAULT_STOPS = Object.freeze([
	Object.freeze({ at: 0, rgb: Object.freeze([255, 255, 255]) }),
	Object.freeze({ at: 0.5, rgb: Object.freeze([...WIND_DARK_RGB]) }),
	Object.freeze({ at: 1, rgb: Object.freeze([0, 0, 0]) }),
]);
let windSpeedScale = WIND_DEFAULT_SCALE;
let windSpeedOffset = WIND_DEFAULT_OFFSET;

function buildWindPalette(stops, blend) {
	for (let c = 0; c <= nColors; c++) {
		const t = c / nColors;
		let k = 0;
		while (k < stops.length - 2 && t > stops[k + 1].at) k++;
		const a = stops[k], b = stops[Math.min(k + 1, stops.length - 1)];
		let f = b.at > a.at ? (t - a.at) / (b.at - a.at) : 0;
		f = f < 0 ? 0 : f > 1 ? 1 : f;
		const out = [windRedList, windGreenList, windBlueList];
		for (let ch = 0; ch < 3; ch++) {
			out[ch][c] = blend === 'linear'
				? Math.round(srgbByteToLinearByte(a.rgb[ch]) + (srgbByteToLinearByte(b.rgb[ch]) - srgbByteToLinearByte(a.rgb[ch])) * f)
				: srgbByteToLinearByte(a.rgb[ch] + (b.rgb[ch] - a.rgb[ch]) * f);
		}
	}
}

function validStops(stops) {
	if (!Array.isArray(stops) || stops.length < 2) return false;
	return stops.every((s, i) => s && Number.isFinite(s.at) && s.at >= 0 && s.at <= 1
		&& (i === 0 || s.at > stops[i - 1].at)
		&& Array.isArray(s.rgb) && s.rgb.length === 3 && s.rgb.every((v) => Number.isInteger(v) && v >= 0 && v <= 255));
}

// Apply a normalized wind palette spec (or reset with nothing). Returns the
// settings in effect.
export function setWindPalette(spec = {}) {
	const stops = validStops(spec.stops) ? spec.stops : WIND_PALETTE_DEFAULT_STOPS;
	const blend = spec.blend === 'linear' ? 'linear' : 'screen';
	windSpeedScale = Number.isFinite(spec.scale) && spec.scale > 0 ? spec.scale : WIND_DEFAULT_SCALE;
	windSpeedOffset = Number.isFinite(spec.offset) ? spec.offset : WIND_DEFAULT_OFFSET;
	buildWindPalette(stops, blend);
	return getWindPalette();
}

export function getWindPalette() {
	return { stops: WIND_PALETTE_DEFAULT_STOPS, scale: windSpeedScale, offset: windSpeedOffset };
}

// Speed-plot palette index after the dev scale / offset (default scale 2, offset -0.1).
export function windSpeedIndex(c) {
	if (windSpeedScale === 1 && windSpeedOffset === 0) return c;
	const t = Math.max(0, Math.min(1, (c / nColors) * windSpeedScale + windSpeedOffset));
	return Math.round(t * nColors);
}

buildWindPalette(WIND_PALETTE_DEFAULT_STOPS, 'screen');

// Palette for a plot type: the wind speed palette for the speed plot (3).
export function paletteForPlot(plotType) {
	return plotType === 3 ? WIND_PALETTE : PALETTE;
}

export function get_color(cIndex, plotType){

	if (cIndex < 0) cIndex = 0;
	if (cIndex > nColors) cIndex = nColors;
	if (plotType === 3) {
		cIndex = windSpeedIndex(cIndex);
		if (cIndex < 0) cIndex = 0;
		if (cIndex > nColors) cIndex = nColors;
	}

	const pal = paletteForPlot(plotType);
	return {red: pal.red[cIndex], green: pal.green[cIndex], blue: pal.blue[cIndex]};
}


class SimulationCell {

	constructor() {
		this.f0  = 0;

		// Eq. 2: microscopic distribution functions along each D2Q9 lattice direction
		this.fN  = 0;
		this.fS  = 0;
		this.fE  = 0;
		this.fW  = 0;
		this.fNE = 0;
		this.fSE = 0;
		this.fNW = 0;
		this.fSW = 0;

		// Incoming buffers (written by stream/bounce, committed by consolidate)
		this.fN_in  = 0;
		this.fS_in  = 0;
		this.fE_in  = 0;
		this.fW_in  = 0;
		this.fNE_in = 0;
		this.fSE_in = 0;
		this.fNW_in = 0;
		this.fSW_in = 0;

		// Eq. 4/5: macroscopic fields (updated each collide step)
		this.ux  = 0; // x-velocity
		this.uy  = 0; // y-velocity
		this.rho = 0; // density
		this.curl = 0;

		this.barrier = false;

		// Geographic neighbour references — set by Boltzmann or RefinementDomain after construction.
		// nbN = north (y+1), nbS = south (y-1), nbE = east (x+1), nbW = west (x-1), etc.
		this.nbN = null; this.nbS = null; this.nbE = null; this.nbW = null;
		this.nbNE = null; this.nbNW = null; this.nbSE = null; this.nbSW = null;
	}

	setCurl(curl) {
		this.curl = curl;
	}

	setEquil(newux, newuy, newrho) {
		// Eq. 3: set all f_i to their equilibrium values for given (ux, uy, rho)
		if (typeof newrho == 'undefined') {
			newrho = this.rho;
		}
		if (!Number.isFinite(newux) || !Number.isFinite(newuy) || !Number.isFinite(newrho)) {
			return;
		}
		const eq = computeEquil(newux, newuy, newrho);
		this.f0  = eq.f0;
		this.fN  = eq.fN;  this.fS  = eq.fS;
		this.fE  = eq.fE;  this.fW  = eq.fW;
		this.fNE = eq.fNE; this.fSE = eq.fSE;
		this.fNW = eq.fNW; this.fSW = eq.fSW;
		this.rho = newrho;
		this.ux  = newux;
		this.uy  = newuy;
	}

	calculate_curl() {
		// curl = ∂uy/∂x - ∂ux/∂y, finite difference over cached geographic neighbours
		if (!this.nbE || !this.nbW || !this.nbN || !this.nbS) return;
		this.curl = this.nbE.uy - this.nbW.uy - this.nbN.ux + this.nbS.ux;
	}

	calculate_color(plot_type, contrast) {
		// Returns {red, green, blue}; FieldPainter handles positioning (colorSquare).
		if (this.barrier) return {red: 0, green: 0, blue: 0};
		return get_color(this.color_index(plot_type, contrast), plot_type);
	}

	// Palette index (0..nColors, unclamped) of the plotted quantity; the
	// remote field stream (fieldPainter.js encodeFieldGrids) quantizes it.
	color_index(plot_type, contrast) {
		if (plot_type === 0) return Math.round(nColors * ((this.rho-1)*6*contrast + 0.5));
		if (plot_type === 1) return Math.round(nColors * (this.ux*2*contrast + 0.5));
		if (plot_type === 2) return Math.round(nColors * (this.uy*2*contrast + 0.5));
		if (plot_type === 3) {
			const speed = Math.sqrt(this.ux*this.ux + this.uy*this.uy);
			return Math.round(nColors * (speed*4*contrast));
		}
		return Math.round(nColors * (this.curl*5*contrast + 0.5));
	}

	collide(omega) {

		// Eq. 4: rho = sum_i f_i
		const rho = this.f0 + this.fN + this.fS + this.fE + this.fW + this.fNW + this.fNE + this.fSW + this.fSE;

		// Eq. 5 divides by rho. rho <= 0 (or a NaN population) makes ux/uy NaN,
		// and the next stream copies that into the neighbours. Reset the cell
		// to rest equilibrium instead of publishing a non-finite velocity.
		if (!(rho > 1e-6) || !Number.isFinite(rho)) {
			this.setEquil(0, 0, 1);
			return;
		}
		this.rho = rho;

		// Eq. 5: rho*u = sum_i xi_i * f_i
		const ux = (this.fE + this.fNE + this.fSE - this.fW - this.fNW - this.fSW) / rho;
		const uy = (this.fN + this.fNE + this.fNW - this.fS - this.fSE - this.fSW) / rho;
		if (!Number.isFinite(ux) || !Number.isFinite(uy)) {
			this.setEquil(0, 0, 1);
			return;
		}
		this.ux = ux;
		this.uy = uy;

		// Eq. 3: f_i^eq = w_i * rho * (1 + xi_i.u/c_s^2 + (xi_i.u)^2/(2*c_s^4) - u^2/(2*c_s^2))
		// With c_s^2 = 1/3: f_i^eq = w_i * rho * (1 + 3(xi.u) + 4.5(xi.u)^2 - 1.5|u|^2)
		// Eq. 15: f_i^out = f_i - omega * (f_i - f_i^eq)
		const one9thrho  = one9th  * rho;
		const one36thrho = one36th * rho;
		const ux3   = 3 * ux;
		const uy3   = 3 * uy;
		const ux2   = ux * ux;
		const uy2   = uy * uy;
		const uxuy2 = 2 * ux * uy;
		const u2    = ux2 + uy2;
		const u215  = 1.5 * u2;
		this.f0  += omega * (four9ths*rho    * (1                              - u215) - this.f0);
		this.fE  += omega * (one9thrho       * (1 + ux3       + 4.5*ux2        - u215) - this.fE);
		this.fW  += omega * (one9thrho       * (1 - ux3       + 4.5*ux2        - u215) - this.fW);
		this.fN  += omega * (one9thrho       * (1 + uy3       + 4.5*uy2        - u215) - this.fN);
		this.fS  += omega * (one9thrho       * (1 - uy3       + 4.5*uy2        - u215) - this.fS);
		this.fNE += omega * (one36thrho      * (1 + ux3 + uy3 + 4.5*(u2+uxuy2) - u215) - this.fNE);
		this.fSE += omega * (one36thrho      * (1 + ux3 - uy3 + 4.5*(u2-uxuy2) - u215) - this.fSE);
		this.fNW += omega * (one36thrho      * (1 - ux3 + uy3 + 4.5*(u2-uxuy2) - u215) - this.fNW);
		this.fSW += omega * (one36thrho      * (1 - ux3 - uy3 + 4.5*(u2+uxuy2) - u215) - this.fSW);

	}

	stream() {
		// Eq. 16 (pull scheme): f_i(x, t+1) = f_i^out(x - xi_i, t)
		// Each population is pulled from the upstream neighbour (opposite geographic direction).
		this.fN_in  = this.nbS.fN;   // xi_N  = (0,+1)  → upstream is south  (y-1)
		this.fS_in  = this.nbN.fS;   // xi_S  = (0,-1)  → upstream is north  (y+1)
		this.fE_in  = this.nbW.fE;   // xi_E  = (+1,0)  → upstream is west   (x-1)
		this.fW_in  = this.nbE.fW;   // xi_W  = (-1,0)  → upstream is east   (x+1)
		this.fNE_in = this.nbSW.fNE; // xi_NE = (+1,+1) → upstream is SW (x-1,y-1)
		this.fNW_in = this.nbSE.fNW; // xi_NW = (-1,+1) → upstream is SE (x+1,y-1)
		this.fSE_in = this.nbNW.fSE; // xi_SE = (+1,-1) → upstream is NW (x-1,y+1)
		this.fSW_in = this.nbNE.fSW; // xi_SW = (-1,-1) → upstream is NE (x+1,y+1)
	}

	bounce() {
		if (this.barrier) {
			// Half-way bounce-back: incoming population reverses direction and
			// is deposited in the geographic neighbour it would travel toward.
			this.nbE.fE_in   = this.fW_in;   // W→E: goes to east neighbour
			this.nbW.fW_in   = this.fE_in;   // E→W: goes to west neighbour
			this.nbN.fN_in   = this.fS_in;   // S→N: goes to north neighbour
			this.nbS.fS_in   = this.fN_in;   // N→S: goes to south neighbour
			this.nbNE.fNE_in = this.fSW_in;  // SW→NE: goes to NE neighbour
			this.nbNW.fNW_in = this.fSE_in;  // SE→NW: goes to NW neighbour
			this.nbSE.fSE_in = this.fNW_in;  // NW→SE: goes to SE neighbour
			this.nbSW.fSW_in = this.fNE_in;  // NE→SW: goes to SW neighbour
		}
	}

	consolidate() {
		this.fN  = this.fN_in;
		this.fS  = this.fS_in;
		this.fE  = this.fE_in;
		this.fW  = this.fW_in;
		this.fNE = this.fNE_in;
		this.fSE = this.fSE_in;
		this.fNW = this.fNW_in;
		this.fSW = this.fSW_in;

		this.fN_in  = 0;
		this.fS_in  = 0;
		this.fE_in  = 0;
		this.fW_in  = 0;
		this.fNE_in = 0;
		this.fSE_in = 0;
		this.fNW_in = 0;
		this.fSW_in = 0;

		// Streaming replaced f. Stored macros must match the post-stream populations
		// or the next coarse→fine split treats the advected equilibrium as f_neq.
		this.recomputeMacros();
	}

	// Eq. 4/5: ρ = Σ f_i, ρu = Σ ξ_i f_i. Call after any write to the populations.
	recomputeMacros() {
		const rho = this.f0 + this.fN + this.fS + this.fE + this.fW
		          + this.fNE + this.fNW + this.fSE + this.fSW;
		this.rho = rho;
		if (rho > 1e-30) {
			this.ux = (this.fE + this.fNE + this.fSE - this.fW - this.fNW - this.fSW) / rho;
			this.uy = (this.fN + this.fNE + this.fNW - this.fS - this.fSE - this.fSW) / rho;
		} else {
			this.ux = 0;
			this.uy = 0;
		}
	}
}



// A root cell whose state lives in a sim-core lattice (SIM_BACKEND=wasm,
// src/sim-core-wasm.js): every field is a typed-array view at index k, so
// the root step runs in WASM while refinement, boats and snapshots keep
// using cell.f0, cell.barrier, ... unchanged. Methods are SimulationCell's.
class ViewCell {
	constructor(L, k) {
		this.L = L;
		this.k = k;
		this.nbN = null; this.nbS = null; this.nbE = null; this.nbW = null;
		this.nbNE = null; this.nbNW = null; this.nbSE = null; this.nbSW = null;
	}
}
for (const name of Object.getOwnPropertyNames(SimulationCell.prototype)) {
	if (name !== 'constructor') ViewCell.prototype[name] = SimulationCell.prototype[name];
}
['f0', 'fN', 'fS', 'fE', 'fW', 'fNE', 'fSE', 'fNW', 'fSW',
	'fN_in', 'fS_in', 'fE_in', 'fW_in', 'fNE_in', 'fSE_in', 'fNW_in', 'fSW_in',
	'rho', 'ux', 'uy', 'curl'].forEach((name, i) => {
	Object.defineProperty(ViewCell.prototype, name, {
		get() { return this.L.v[i][this.k]; },
		set(x) { this.L.v[i][this.k] = x; },
		enumerable: true,
	});
});
Object.defineProperty(ViewCell.prototype, 'barrier', {
	get() { return this.L.barrier[this.k] !== 0; },
	set(x) { this.L.barrier[this.k] = x ? 1 : 0; },
	enumerable: true,
});



// Per-level timing (perf panel). runChild steps one refinement grid: the
// parent's t-state snapshot for it, then its sub-step(s) with its own
// children inside. The child's exclusive time (inclusive minus its
// children's) and its stepped cells go to the root's per-tick level
// tallies; the parent learns the inclusive time so it can subtract it.
const perfNow = (typeof performance !== 'undefined' && performance.now) ? () => performance.now() : () => Date.now();
function runChild(child, parent) {
	const root = child._lvlRoot;
	if (!root || root.levelTiming === false || !root._lvlMsTick) { child.saveCoarseBoundary(parent); child.step(parent); return; }
	const t0 = perfNow();
	const outer = child._childMs;
	child._childMs = 0;
	child.saveCoarseBoundary(parent);
	child.step(parent);
	const dt = perfNow() - t0;
	const lv = child.depth;
	root._lvlMsTick[lv] = (root._lvlMsTick[lv] || 0) + dt - child._childMs;
	child._childMs = outer;
	parent._childMs = (parent._childMs || 0) + dt;
}


// Exponential moving average over ~30 ticks (1 s at 30 Hz) of per-level ms
// and cell updates per tick, plus field ms, refinement tracking ms and the
// whole sim tick ms (the last two are fed by Sim.step).
export class LevelPerf {
	constructor(n = 30) { this.a = 1 / n; this.ms = []; this.updates = []; this.fieldMs = 0; this.trackMs = 0; this.tickMs = 0; this.ticks = 0; }
	_ema(old, v) { return this.ticks === 0 ? v : old + this.a * (v - old); }
	tick(ms, upd, fieldMs) {
		const L = Math.max(ms.length, upd.length, this.ms.length);
		for (let i = 0; i < L; i++) {
			this.ms[i] = this._ema(this.ms[i] || 0, ms[i] || 0);
			this.updates[i] = this._ema(this.updates[i] || 0, upd[i] || 0);
		}
		this.fieldMs = this._ema(this.fieldMs, fieldMs);
		this.ticks++;
	}
	side(trackMs, tickMs) {
		this.trackMs = this.ticks <= 1 ? trackMs : this.trackMs + this.a * (trackMs - this.trackMs);
		this.tickMs = this.ticks <= 1 ? tickMs : this.tickMs + this.a * (tickMs - this.tickMs);
	}
	snapshot() { return { ms: this.ms.slice(), updates: this.updates.slice(), fieldMs: this.fieldMs, trackMs: this.trackMs, tickMs: this.tickMs }; }
}

// One full LBM step (collide→stream→bounce→consolidate) on an arbitrary cell array.
// Module-level so all refinement levels can call it without passing the root Boltzmann around.
function collideAndStream(cells, omega) {
	for (let i = 0; i < cells.length; i++) cells[i].collide(omega);
	for (let i = 0; i < cells.length; i++) cells[i].stream();
	for (let i = 0; i < cells.length; i++) cells[i].bounce();
	for (let i = 0; i < cells.length; i++) cells[i].consolidate();
}

// Lowest root lattice ν kept on a coarse setting. See Boltzmann._build.
export const ROOT_NU_FLOOR = 0.025;
// Field/physics ticks per second (fixed 30 Hz loop).
export const FRAME_HZ = 30;
export const FAST_MATCHED_NU_FLOOR = 0.0125;
export const FAST4_NU_FLOOR = 0.003125;

const POP_KEYS = ['f0','fN','fS','fE','fW','fNE','fNW','fSE','fSW'];

// D2Q9 directions and weights, used to strip mass and momentum out of a filtered f_neq
// so the restriction keeps the coincident node's ρ and u (Lagrava §3.3: do not filter them).
const NEQ_DIRS = [
	['f0',  0,  0, four9ths],
	['fE',  1,  0, one9th],
	['fW', -1,  0, one9th],
	['fN',  0,  1, one9th],
	['fS',  0, -1, one9th],
	['fNE', 1,  1, one36th],
	['fNW',-1,  1, one36th],
	['fSE', 1, -1, one36th],
	['fSW',-1, -1, one36th],
];

// NEQ_DIRS order. One buffer for the whole restriction so a 40² window does not
// allocate an object per cell (that allocation dropped the browser to a few fps).
const NEQ_CX = NEQ_DIRS.map(d => d[1]);
const NEQ_CY = NEQ_DIRS.map(d => d[2]);
const NEQ_W  = NEQ_DIRS.map(d => d[3]);
const NEQ_ACC = new Float64Array(9);

// f_i^neq = f_i - f_i^eq(ρ, u), added into acc. Eq. 3 for the equilibrium.
function addNeq(cell, acc) {
	const ux = cell.ux, uy = cell.uy, rho = cell.rho;
	const ux3 = 3 * ux, uy3 = 3 * uy;
	const ux2 = ux * ux, uy2 = uy * uy;
	const uxuy2 = 2 * ux * uy;
	const u2 = ux2 + uy2;
	const u215 = 1.5 * u2;
	const r1 = one9th * rho;
	const r36 = one36th * rho;
	acc[0] += cell.f0  - four9ths * rho * (1 - u215);
	acc[1] += cell.fE  - r1 * (1 + ux3 + 4.5 * ux2 - u215);
	acc[2] += cell.fW  - r1 * (1 - ux3 + 4.5 * ux2 - u215);
	acc[3] += cell.fN  - r1 * (1 + uy3 + 4.5 * uy2 - u215);
	acc[4] += cell.fS  - r1 * (1 - uy3 + 4.5 * uy2 - u215);
	acc[5] += cell.fNE - r36 * (1 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215);
	acc[6] += cell.fNW - r36 * (1 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215);
	acc[7] += cell.fSE - r36 * (1 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215);
	acc[8] += cell.fSW - r36 * (1 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215);
}

// Exact difference method (Kupershtokh): Δf_i = f_i^eq(ρ, u+Δu) − f_i^eq(ρ, u).
// Adds momentum (fx, fy) = ρ Δu and leaves f_neq untouched. setEquil would replace
// the populations and stack a new equilibrium on top of the old velocity.
function addMomentum(cell, fx, fy) {
	if (!cell || !Number.isFinite(fx) || !Number.isFinite(fy)) return;
	const rho = cell.rho;
	// Eq. 5. A collapsed or non-finite density used to publish NaN macros.
	if (!(rho > 1e-6) || !Number.isFinite(rho)) return;
	if (!Number.isFinite(cell.ux) || !Number.isFinite(cell.uy)) return;
	if (fx === 0 && fy === 0) return;
	const ux = cell.ux, uy = cell.uy;
	const nux = ux + fx / rho, nuy = uy + fy / rho;
	if (!Number.isFinite(nux) || !Number.isFinite(nuy)) return;
	const a = computeEquil(ux, uy, rho);
	const b = computeEquil(nux, nuy, rho);
	cell.f0  += b.f0  - a.f0;
	cell.fN  += b.fN  - a.fN;
	cell.fS  += b.fS  - a.fS;
	cell.fE  += b.fE  - a.fE;
	cell.fW  += b.fW  - a.fW;
	cell.fNE += b.fNE - a.fNE;
	cell.fNW += b.fNW - a.fNW;
	cell.fSE += b.fSE - a.fSE;
	cell.fSW += b.fSW - a.fSW;
	cell.ux = nux;
	cell.uy = nuy;
}

// Bilinear weights on the four nodes around a continuous index. A corner that
// cannot take a kick (barrier, ghost, or off the grid) gives its weight to the
// corners that can, in proportion to the weight they already hold, so the
// sample's momentum is not dropped. If none of the four can take it, the
// nearest ring of nodes that can takes the whole sample.
function depositBilinear(iCont, jCont, fx, fy, accept, push, noFallback = false) {
	const i0 = Math.floor(iCont);
	const j0 = Math.floor(jCont);
	const hf = iCont - i0;
	const vf = jCont - j0;
	const corners = [
		[i0,     j0,     (1 - hf) * (1 - vf)],
		[i0 + 1, j0,     hf * (1 - vf)],
		[i0,     j0 + 1, (1 - hf) * vf],
		[i0 + 1, j0 + 1, hf * vf],
	];
	let fluidW = 0;
	let dropped = 0;
	const fluid = [];
	for (let k = 0; k < 4; k++) {
		const w = corners[k][2];
		if (!(w > 0)) continue;
		if (accept(corners[k][0], corners[k][1])) {
			fluid.push(corners[k]);
			fluidW += w;
		} else {
			dropped += w;
		}
	}
	if (fluidW > 0) {
		const scale = (fluidW + dropped) / fluidW;
		for (let k = 0; k < fluid.length; k++) {
			push(fluid[k][0], fluid[k][1], fx * fluid[k][2] * scale, fy * fluid[k][2] * scale);
		}
		return;
	}
	// Callers that sample a wide kernel (gusts) drop the sample instead of
	// paying for the ring search below (up to ~350k checks per sample).
	if (noFallback) return;
	const iCenter = Math.round(iCont);
	const jCenter = Math.round(jCont);
	for (let r = 1; r <= 64; r++) {
		const band = [];
		for (let j = jCenter - r; j <= jCenter + r; j++) {
			for (let i = iCenter - r; i <= iCenter + r; i++) {
				if (Math.max(Math.abs(i - iCenter), Math.abs(j - jCenter)) !== r) continue;
				if (!accept(i, j)) continue;
				band.push([i, j, 1 / Math.max(DMath.hypot(i - iCont, j - jCont), 1e-3)]);
			}
		}
		if (!band.length) continue;
		let sum = 0;
		for (let k = 0; k < band.length; k++) sum += band[k][2];
		for (let k = 0; k < band.length; k++) {
			push(band[k][0], band[k][1], fx * band[k][2] / sum, fy * band[k][2] / sum);
		}
		return;
	}
}

// Remove Σ f_neq and Σ ξ f_neq. w_i and w_i * 3 ξ_i are the D2Q9 mass/momentum modes.
function stripNeqAcc(acc) {
	let dm = 0, jx = 0, jy = 0;
	for (let i = 0; i < 9; i++) {
		dm += acc[i];
		jx += NEQ_CX[i] * acc[i];
		jy += NEQ_CY[i] * acc[i];
	}
	for (let i = 0; i < 9; i++) {
		acc[i] -= NEQ_W[i] * (dm + 3 * (NEQ_CX[i] * jx + NEQ_CY[i] * jy));
	}
}

// Overlap roles for fine nodes. Edge and corner are the mask-boundary ghosts
// the existing 1D / 2D cubic writes; fluid nodes are the ones the fine step advances.
export const ROLE_FLUID = 1;
const ROLE_EDGE = 2;
const ROLE_CORNER = 3;

function masksEqual(a, b) {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

// Rasterize a disk on the parent lattice and close diagonal-only contacts.
// A 2×2 that is only a checkerboard has no shared edge, so the 1D cubic
// (Eq. 38/39) would have nothing to run along. Promoting the empty cell
// closer to the disk center removes that contact. Cells `allow` rejects
// stay empty, so a nested disk cannot grow outside its parent mask.
export function buildClosedDiskMask(cx0, cy0, cx1, cy1, centerX, centerY, radius, allow) {
	const cw = cx1 - cx0;
	const ch = cy1 - cy0;
	const mask = new Uint8Array(cw * ch);
	const r2 = radius * radius;
	for (let ly = 0; ly < ch; ly++) {
		for (let lx = 0; lx < cw; lx++) {
			const cx = cx0 + lx;
			const cy = cy0 + ly;
			if (allow && !allow(cx, cy)) continue;
			const dx = cx + 0.5 - centerX;
			const dy = cy + 0.5 - centerY;
			if (dx * dx + dy * dy <= r2) mask[lx + ly * cw] = 1;
		}
	}
	closeDiagonalContacts(mask, cx0, cy0, cw, ch, centerX, centerY, allow);
	return mask;
}

// Promote one cell of each diagonal-only 2×2 so the 1D cubic has an edge.
// The filled cell is the hole closer to (centerX, centerY) — the boat, for a
// wake blob that is not a circle. `allow` can reject a hole.
export function closeDiagonalContacts(mask, cx0, cy0, cw, ch, centerX, centerY, allow) {
	const at = (x, y) => (x >= 0 && y >= 0 && x < cw && y < ch) ? mask[x + y * cw] : 0;
	let guard = cw * ch + 1;
	while (guard-- > 0) {
		let changed = false;
		for (let y = 0; y < ch - 1; y++) {
			for (let x = 0; x < cw - 1; x++) {
				const a = at(x, y), b = at(x + 1, y), c = at(x, y + 1), d = at(x + 1, y + 1);
				let holes = null;
				if (a && d && !b && !c) holes = [[x + 1, y], [x, y + 1]];
				else if (b && c && !a && !d) holes = [[x, y], [x + 1, y + 1]];
				if (!holes) continue;
				let best = null, bestD = Infinity;
				for (let h = 0; h < holes.length; h++) {
					const hx = holes[h][0], hy = holes[h][1];
					const cx = cx0 + hx, cy = cy0 + hy;
					if (allow && !allow(cx, cy)) continue;
					const ddx = cx + 0.5 - centerX;
					const ddy = cy + 0.5 - centerY;
					const dist = ddx * ddx + ddy * ddy;
					if (dist < bestD) { bestD = dist; best = holes[h]; }
				}
				if (!best) continue;
				mask[best[0] + best[1] * cw] = 1;
				changed = true;
			}
		}
		if (!changed) break;
	}
	return mask;
}

// sim-core tree shape (sim-core/src/tree.rs): a window's subtree as
// [Amr pointer, child count, children...]. False when some window's
// topology is not on sim-core (no _amr, or classified in JS).
function amrTreeWords(d, out) {
	if (!d._amr || !d._amrGeo) return false;
	out.push(d._amr.ptr, d.domains.length);
	for (let i = 0; i < d.domains.length; i++) if (!amrTreeWords(d.domains[i], out)) return false;
	return true;
}

// [n, n subtrees].
function amrListWords(domains, out) {
	out.push(domains.length);
	for (let i = 0; i < domains.length; i++) if (!amrTreeWords(domains[i], out)) return false;
	return true;
}

// Deposit tree (sim-core/src/deposit.rs): [n, n subtrees], a subtree
// [Amr pointer, lattice pointer, child count, children...]. `wins` gets the
// windows in preorder. False when some window's topology is not on sim-core
// at its current origin.
function depTreeWords(d, out, wins) {
	if (!d._amr || !d._amrGeo || !d._lat || d._amrX !== d.cx0 || d._amrY !== d.cy0) return false;
	out.push(d._amr.ptr, d._lat.ptr, d.domains.length);
	wins.push(d);
	for (let i = 0; i < d.domains.length; i++) if (!depTreeWords(d.domains[i], out, wins)) return false;
	return true;
}
function depListWords(domains, out, wins) {
	out.push(domains.length);
	for (let i = 0; i < domains.length; i++) if (!depTreeWords(domains[i], out, wins)) return false;
	return true;
}

// Phase 2c: cell lists that sim-core returns as index lists (fluid, ghost,
// stream and interior cells). The JS arrays of cell objects, and the ghost
// location objects, are built on first read, so a list nobody reads on the
// wasm path (where sim-core steps its own kernel mask) costs only the index
// copy. Reads see exactly the arrays the eager loops built: same cells, same
// order, fresh { fi, fj } objects. Index access, length, iteration and the
// array methods the sim and its tests use are supported; the lists are
// replaced, never mutated in place.
const LAZY = Symbol('lazyCells');
const ARRAY_READS = ['map', 'filter', 'forEach', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex',
	'reduce', 'reduceRight', 'includes', 'indexOf', 'lastIndexOf', 'slice', 'concat', 'join', 'toString', 'toLocaleString',
	'flat', 'flatMap', 'entries', 'keys', 'values', 'at', 'with', 'toReversed', 'toSorted', 'toSpliced', 'sort', 'reverse'];
function lazyArray(n, build) {
	const target = new Array(n);
	let built = false;
	const fill = () => {
		if (built) return;
		built = true;
		const src = build();
		for (let i = 0; i < n; i++) target[i] = src[i];
	};
	const p = new Proxy(target, {
		get(t, k) {
			if (k === LAZY) return true;
			if (typeof k === 'string') {
				if (k === 'length') return n;
				if (ARRAY_READS.includes(k)) { fill(); return t[k].bind(t); }
				if (/^(0|[1-9][0-9]*)$/.test(k)) fill();
			} else if (k === Symbol.iterator) {
				fill();
			}
			return t[k];
		},
		has(t, k) { fill(); return k in t; },
		ownKeys(t) { fill(); return Reflect.ownKeys(t); },
		getOwnPropertyDescriptor(t, k) { fill(); return Reflect.getOwnPropertyDescriptor(t, k); },
	});
	return p;
}
// cells[idx[i]] for each index.
function lazyCells(cells, idx) {
	const own = Uint32Array.from(idx);
	return lazyArray(own.length, () => {
		const out = new Array(own.length);
		for (let i = 0; i < own.length; i++) out[i] = cells[own[i]];
		return out;
	});
}
// _ghostLoc: { fi, fj } per ghost index, fj = (k / w) | 0 as the eager loop.
function lazyGhostLoc(idx, w) {
	const own = Uint32Array.from(idx);
	return lazyArray(own.length, () => {
		const out = new Array(own.length);
		for (let i = 0; i < own.length; i++) {
			const k = own[i];
			const fj = (k / w) | 0;
			out[i] = { fi: k - fj * w, fj };
		}
		return out;
	});
}
// The list with its cells built (for comparisons by identity).
function eager(list) {
	if (list && list[LAZY]) list.length;
	return list;
}

// next[local] = src[local + delta] keeps each bit on the same world cell.
function slideLattice(src, cw, ch, dpx, dpy) {
	const next = new Uint8Array(cw * ch);
	for (let ly = 0; ly < ch; ly++) {
		const oy = ly + dpy;
		if (oy < 0 || oy >= ch) continue;
		for (let lx = 0; lx < cw; lx++) {
			const ox = lx + dpx;
			if (ox < 0 || ox >= cw) continue;
			next[lx + ly * cw] = src[ox + oy * cw];
		}
	}
	return next;
}


// Multi-domain AMR (Lagrava §3.5): a flat rectangular fine grid at 2× parent resolution.
// cx0, cy0, cx1, cy1 are corners in the PARENT grid's cell coordinates (exclusive on cx1/cy1).
// The rectangle is the reusable allocation. setDisk() / setMask() turn on a per-cell
// mask inside it; null mask keeps the whole rectangle. A curl wake is a mask, not a
// new window: shiftBy refuses a size change.
// parent may be a Boltzmann instance (level-1 domain) or another RefinementDomain (level N+1).
// Each domain runs 2 fine sub-steps per 1 parent sub-step with its own omega_f (Eq. 24).
// Coarse↔fine coupling: Eq. 29 (parent→fine, non-eq rescaling) and Eq. 30
// (fine→parent). Eq. 33 filters f_neq only, on a centered fine-grid stencil;
// ρ and u are taken from the coincident fine node and are not filtered.
// With a mask, each straight run of the staircase is its own edge. The imposed
// line is one coarse cell outside that run (cubic along the run, Eq. 38/39).
// Halfway-normal nodes stream. Coincident corners are an Eq. 34 copy. There is
// no 2D cubic: Palabos only accepts a straight row or column (Fig. 9).
// Temporal interpolation (Section 3.5): sub-step 1 uses the t-state ghost boundary
// (saved before the parent step); sub-step 2 rebuilds f from ρ, u and f_neq
// interpolated between t and t+1.
//
// Overlap rule (two boats): the refined region is the union of the masks. Where
// disks overlap, the finest level writes the parent node and is the sampler /
// forcer. Same level: the later domain in `domains` wins, so there is one writer.
export class RefinementDomain {

	constructor(parent, cx0, cy0, cx1, cy1) {
		this.parent = parent;
		this.cx0 = cx0;
		this.cy0 = cy0;
		this.cx1 = cx1;
		this.cy1 = cy1;

		// Fine grid: 2 fine cells per parent cell, plus one coarse cell of overlap
		// on every side (Lagrava §3.1, Palabos overlapWidth = 1). Nodes run from
		// parent coordinate cx0-1 to cx1 inclusive. fi = 0 is the outer coincident
		// line; even indices sit on parent nodes. The outer line is imposed.
		// The halfway node just inside it streams.
		this.width  = (cx1 - cx0) * 2 + 3;
		this.height = (cy1 - cy0) * 2 + 3;

		// Eq. 24: omega_c for this domain = parent's effective omega.
		// Recursive application: level-1 uses root omega_c; level-2 uses level-1 omega_f; etc.
		this.omega_c = (parent instanceof RefinementDomain) ? parent.omega_f : 1 / (3 * parent.nu + 0.5);
		// Refinement depth (1 = child of the root) and the root, for per-level perf tallies.
		this.depth = (parent instanceof RefinementDomain) ? parent.depth + 1 : 1;
		this._lvlRoot = (parent instanceof RefinementDomain) ? parent._lvlRoot : parent;
		this._childMs = 0;
		// Level 1 under a root whose ν was floored (coarse settings): build
		// ω_f from the matched root ν, so this level and everything below
		// (Eq. 24 recursion) carries Default's physical viscosity. The root
		// keeps its own ω_c, and the Eq. 29/30 factor ω_c/(2ω_f) = τ_f/(2τ_c)
		// still maps the strain rate across the jump; only the viscous stress
		// steps at the outer edge. At Default matchedNu = nu, so this is Eq. 24.
		const omegaParentMatched = (parent instanceof RefinementDomain || parent.matchedNu === undefined || parent.matchedNu === parent.nu)
			? this.omega_c : 1 / (3 * parent.matchedNu + 0.5);
		this.omega_f = 2 * omegaParentMatched / (4 - omegaParentMatched);

		// Cell size and top-left corner in ROOT coarse grid coordinates.
		// Used by paintTexture and worldBorderLines at any depth.
		// Level-1 (parent = Boltzmann): dx = 0.5, origin = (cx0, cy0) in root coarse coords.
		// Level-N (parent = RefinementDomain): dx = parent.dx * 0.5, origin mapped from parent.
		if (parent instanceof RefinementDomain) {
			this.dx       = parent.dx * 0.5;
			// cx0 is a fine index of the parent. The first refined site (fi = 2
			// on this grid) sits on that parent node.
			this.cx0_root = parent.cx0_root + (cx0 - 2) * parent.dx;
			this.cy0_root = parent.cy0_root + (cy0 - 2) * parent.dx;
		} else {
			this.dx       = 0.5;
			this.cx0_root = cx0;
			this.cy0_root = cy0;
		}

		// Child refinement domains (level N+1 relative to this domain).
		this.domains = [];

		// Allocate cells. With a native root backend (SIM_BACKEND=wasm) the
		// domain's populations live in a sim-core lattice too, and the per-step
		// hot path (ghost injection, snapshot, interpolation, collide/stream,
		// restriction) runs in WASM; topology stays here and is uploaded as plans.
		const rootBm = this._lvlRoot;
		const be = rootBm && rootBm._lat && rootBm.rootBackend && rootBm.rootBackend.createAmr ? rootBm.rootBackend : null;
		this._lat = be ? be.createRootLattice(this.width, this.height) : null;
		this._amr = be ? be.createAmr() : null;
		this._amrLoc = null;
		this.cells = new Array(this.width * this.height);
		for (let k = 0; k < this.cells.length; k++) {
			this.cells[k] = this._lat ? new ViewCell(this._lat, k) : new SimulationCell();
		}

		// Cache geographic neighbour references for interior fine cells.
		// Ghost border cells are excluded from interiorCells but their neighbours
		// are still valid (they point to other cells within this domain).
		this.interiorCells = [];
		// Per-call parent decomposition cache for injectFromCoarse.
		this._decompCache = null;
		this._decompParent = null;
		for (let fj = 1; fj < this.height - 1; fj++) {
			for (let fi = 1; fi < this.width - 1; fi++) {
				const cell = this.cells[fi + fj * this.width];
				cell.nbN  = this.cells[fi       + (fj+1) * this.width];
				cell.nbS  = this.cells[fi       + (fj-1) * this.width];
				cell.nbE  = this.cells[(fi+1)   + fj     * this.width];
				cell.nbW  = this.cells[(fi-1)   + fj     * this.width];
				cell.nbNE = this.cells[(fi+1)   + (fj+1) * this.width];
				cell.nbNW = this.cells[(fi-1)   + (fj+1) * this.width];
				cell.nbSE = this.cells[(fi+1)   + (fj-1) * this.width];
				cell.nbSW = this.cells[(fi-1)   + (fj-1) * this.width];
				this.interiorCells.push(cell);
			}
		}
		this._allInteriorCells = [...this.interiorCells];

		// Propagate barrier flags from the parent grid into fine cells.
		// A fine cell is a barrier if any parent cell it overlaps is a barrier.
		const native = !!(this._amr && parent._lat);
		if (native) this._refreshBarriersLattice(parent, 1);
		else for (let fj = 1; fj < this.height - 1; fj++) {
			for (let fi = 1; fi < this.width - 1; fi++) {
				const cx = (cx0 - 1) + fi * 0.5;
				const cy = (cy0 - 1) + fj * 0.5;
				const bx0 = Math.max(0, Math.floor(cx));
				const by0 = Math.max(0, Math.floor(cy));
				const bx1 = Math.min(parent.width  - 1, Math.ceil(cx));
				const by1 = Math.min(parent.height - 1, Math.ceil(cy));
				let isBarrier = false;
				outer: for (let by = by0; by <= by1; by++) {
					for (let bx = bx0; bx <= bx1; bx++) {
						if (parent.cells[bx + by * parent.width].barrier) {
							isBarrier = true;
							break outer;
						}
					}
				}
				this.cells[fi + fj * this.width].barrier = isBarrier;
			}
		}

		// Initialize every cell from the parent grid using the same cubic interpolation +
		// non-eq rescaling as ghost injection (Eq. 29). This ensures the fine grid starts
		// consistent with the coarse flow state, preventing shockwaves when a domain is
		// created or moved to a new position.
		if (native) {
			this._amr.fillAll(this._lat, parent._lat, this.omega_c / (2 * this.omega_f),
				cx0, cy0, cx1, cy1, parent.width, parent.height);
		} else {
			for (let fj = 0; fj < this.height; fj++) {
				for (let fi = 0; fi < this.width; fi++) {
					this._injectGhostCell(parent, fi, fj);
				}
			}
		}

		// mask === null: every cell of the rectangle is refined (steps 1–5).
		// setDisk() installs the per-cell disk inside this same allocation.
		this.mask = null;
		this.disk = null;
		// Curl-sensor holds, parent-cell indexing, slid with the mask.
		this._curlAbove = null;
		this._curlBelow = null;
		this._role = null;
		this.fluidCells = this._allInteriorCells;
		this._ghostLoc = [];

		// Energy injections from apply_energy(), re-applied before each fine sub-step.
		this.pendingInjections = [];

		// Ghost ring + fluid set. With no mask the ghosts are the rectangular border.
		// The fill above reconstructs every node between coarse sites. Ghosts are
		// then imposed again along the interface (Eq. 38/39), not across it.
		this._classifyNodes();
		this.injectFromCoarse(parent);
	}

	coarseX(fi) { return (this.cx0 - 1) + fi * 0.5; }
	coarseY(fj) { return (this.cy0 - 1) + fj * 0.5; }
	fineToRootX(fi) { return this.cx0_root + (fi - 2) * this.dx; }
	fineToRootY(fj) { return this.cy0_root + (fj - 2) * this.dx; }

	// Section 3.5 (Lagrava): coarse→fine injection, 2 fine sub-steps, fine→coarse averaging.
	// Eq. 29 rescaling applied on injection; Eq. 30/33 applied on averaging.
	// Temporal interpolation: sub-step 1 uses the t-state saved in ghostSnapshot;
	// sub-step 2 uses the t+½ interpolation (0.5*t + 0.5*(t+1)).
	step(parent) {
		// Sub-step 1: restore t-state ghost boundary, inject energy, run.
		// Inject before the step so the perturbation is present when collide runs.
		// streamCells is every evolved node (mask interior, halfway-normal overlap,
		// and the overlap ring of a child). Nodes a child covers deeply are
		// omitted: the child writes them, and streaming them would leak the
		// pre-correction state. The child's overlap ring stays, so a neighbour
		// pulls post-collision populations.
		this._applyInjections();
		this._restoreGhostFromSnapshot();
		if (!this._lat || !this._lat.step(this.streamCells, this.omega_f)) collideAndStream(this.streamCells, this.omega_f);
		this._countUpdates();

		// Run child domains for this sub-interval (this domain is now at t+½)
		for (const child of this.domains) runChild(child, this);

		// Sub-step 2: inject t+1 parent state, interpolate ρ, u, f_neq to t+½, run.
		// Re-inject so the boat wake persists through the second sub-step (§3.5).
		// pendingInjections is NOT cleared here — Boltzmann.physics_model_step clears it
		// after all domain steps, so recursive child calls also see the injections.
		this.injectFromCoarse(parent);
		this._interpolateGhostCells(0.5); // t+½ from ρ, u, f_neq at t and t+1
		this._applyInjections();
		if (!this._lat || !this._lat.step(this.streamCells, this.omega_f)) collideAndStream(this.streamCells, this.omega_f);
		this._countUpdates();

		// Run child domains for this sub-interval (this domain is now at t+1)
		for (const child of this.domains) runChild(child, this);

		// Ghosts were left at t+½. The restriction stencil reads them, so rebuild
		// the pure t+1 boundary first (Lagrava §3.5 step 3, then step 4).
		this.injectFromCoarse(parent);
		this.averageToCoarse(parent);
	}

	_countUpdates() {
		const r = this._lvlRoot;
		if (r && r._lvlUpdTick) r._lvlUpdTick[this.depth] = (r._lvlUpdTick[this.depth] || 0) + this.streamCells.length;
	}

	// Section 3.5 (Lagrava): capture t-state ghost boundary BEFORE the parent step runs.
	// Injects from parent into ghost cells (Eq. 29) and snapshots the resulting populations.
	// Must be called before the parent's collideAndStream for correct temporal interpolation.
	saveCoarseBoundary(parent) {
		if (this._amrReady(parent)) { this._amr.save(this._lat, parent._lat, this.omega_c / (2 * this.omega_f)); return; }
		this.injectFromCoarse(parent);
		for (let k = 0; k < this.ghostCells.length; k++) {
			const g    = this.ghostCells[k];
			const base = k * 12;
			this.ghostSnapshot[base+0] = g.f0;
			this.ghostSnapshot[base+1] = g.fN;
			this.ghostSnapshot[base+2] = g.fS;
			this.ghostSnapshot[base+3] = g.fE;
			this.ghostSnapshot[base+4] = g.fW;
			this.ghostSnapshot[base+5] = g.fNE;
			this.ghostSnapshot[base+6] = g.fNW;
			this.ghostSnapshot[base+7] = g.fSE;
			this.ghostSnapshot[base+8] = g.fSW;
			this.ghostSnapshot[base+9]  = g.rho;
			this.ghostSnapshot[base+10] = g.ux;
			this.ghostSnapshot[base+11] = g.uy;
		}
	}

	// Restore ghost cells to the t-state populations saved by saveCoarseBoundary.
	// Used before sub-step 1 so the fine grid sees the t-state boundary.
	_restoreGhostFromSnapshot() {
		if (this._amrReady(null)) { this._amr.restore(this._lat); return; }
		for (let k = 0; k < this.ghostCells.length; k++) {
			const g    = this.ghostCells[k];
			const base = k * 12;
			g.f0  = this.ghostSnapshot[base+0];
			g.fN  = this.ghostSnapshot[base+1];
			g.fS  = this.ghostSnapshot[base+2];
			g.fE  = this.ghostSnapshot[base+3];
			g.fW  = this.ghostSnapshot[base+4];
			g.fNE = this.ghostSnapshot[base+5];
			g.fNW = this.ghostSnapshot[base+6];
			g.fSE = this.ghostSnapshot[base+7];
			g.fSW = this.ghostSnapshot[base+8];
			g.rho = this.ghostSnapshot[base+9];
			g.ux  = this.ghostSnapshot[base+10];
			g.uy  = this.ghostSnapshot[base+11];
		}
	}

	// Section 3.5: linear interpolation of ρ, u and f_neq, then rebuild f.
	// Blending the populations directly is not the same, because f_eq is quadratic in u.
	// alpha=0 → pure t-state, alpha=0.5 → t+½. Current ghost populations are the t+1 state.
	_interpolateGhostCells(alpha) {
		if (this._amrReady(null)) { this._amr.interp(this._lat, alpha); return; }
		const beta = 1 - alpha;
		for (let k = 0; k < this.ghostCells.length; k++) {
			const g    = this.ghostCells[k];
			const base = k * 12;
			const rhoT = this.ghostSnapshot[base+9];
			const uxT  = this.ghostSnapshot[base+10];
			const uyT  = this.ghostSnapshot[base+11];
			const feqT = computeEquil(uxT, uyT, rhoT);
			const feq1 = computeEquil(g.ux, g.uy, g.rho);
			const rho = beta * rhoT + alpha * g.rho;
			const ux  = beta * uxT  + alpha * g.ux;
			const uy  = beta * uyT  + alpha * g.uy;
			const feq = computeEquil(ux, uy, rho);
			for (let p = 0; p < POP_KEYS.length; p++) {
				const key = POP_KEYS[p];
				const fneq = beta * (this.ghostSnapshot[base+p] - feqT[key]) + alpha * (g[key] - feq1[key]);
				g[key] = feq[key] + fneq;
			}
			g.rho = rho;
			g.ux  = ux;
			g.uy  = uy;
		}
	}

	// Coarse→fine. Ghost (fi, fj) maps to parent coordinate
	// (cx0-1 + fi/2, cy0-1 + fj/2). Decompose f_neq at each coarse node first,
	// interpolate ρ, u and the nine f_neq components, then write
	// f = f_eq + (ω_c / 2ω_f) f_neq (Eq. 29). Doing the subtraction after the
	// cubic is not the same: f_eq is quadratic in u.
	//
	// Along an interface the cubic runs tangent to the edge (Eq. 38 in the
	// interior of a straight run, Eq. 39 at its ends or at the lattice border).
	// A coincident node is an Eq. 34 copy, including the corner where two runs
	// meet. Palabos has no diagonal node; a both-half site is an evolved cell
	// center, and the fill below only bilinearly initializes one.
	//
	// Neighbouring ghosts share cubic and bilinear samples, so one parent node
	// used to be decomposed up to four times per pass. The pass only writes
	// this domain's ghost cells and only reads the parent, so each parent
	// node is decomposed once per call and reused. The cache lives for one
	// call; the next sub-step sees the parent's new state.
	injectFromCoarse(parent) {
		if (this._amrReady(parent)) { this._amr.inject(this._lat, parent._lat, this.omega_c / (2 * this.omega_f)); return; }
		const locs = this._ghostLoc;
		this._decompCache = new Map();
		this._decompParent = parent;
		try {
			for (let k = 0; k < locs.length; k++) {
				this._injectGhostCell(parent, locs[k].fi, locs[k].fj, true);
			}
		} finally {
			this._decompCache = null;
			this._decompParent = null;
		}
	}

	// Pack ρ, u and f_neq (POP_KEYS order) from one parent node. Eq. 3.
	// Inside injectFromCoarse the result is cached per parent node; callers
	// only read the returned array.
	_decomposed(parent, x, y) {
		const W = parent.width;
		const H = parent.height;
		if (!Number.isFinite(x) || !Number.isFinite(y) || !(W > 0) || !(H > 0)) {
			const out = new Float64Array(12);
			out[0] = 1;
			return out;
		}
		const ix = Math.max(0, Math.min(W - 1, Math.round(x)));
		const iy = Math.max(0, Math.min(H - 1, Math.round(y)));
		const cache = parent === this._decompParent ? this._decompCache : null;
		if (cache) {
			const index = ix + iy * W;
			let state = cache.get(index);
			if (!state) {
				state = this._decomposeNode(parent, index);
				cache.set(index, state);
			}
			return state;
		}
		return this._decomposeNode(parent, ix + iy * W);
	}

	_decomposeNode(parent, index) {
		const out = new Float64Array(12);
		out[0] = 1;
		const cell = parent.cells[index];
		if (!cell || !Number.isFinite(cell.rho) || !Number.isFinite(cell.ux) || !Number.isFinite(cell.uy)) return out;
		const eq = computeEquil(cell.ux, cell.uy, cell.rho);
		out[0] = cell.rho;
		out[1] = cell.ux;
		out[2] = cell.uy;
		for (let p = 0; p < 9; p++) out[3 + p] = cell[POP_KEYS[p]] - eq[POP_KEYS[p]];
		return out;
	}

	// Eq. 38 / Eq. 39 / linear fallback, applied to a 12-vector. `i` is the
	// coarse index on the low side of the halfway node. `on(k)` is true when
	// sample k lies on this straight interface (and on the parent lattice).
	_cubic1d(sample, i, on) {
		const a = on(i - 1), b = on(i), c = on(i + 1), d = on(i + 2);
		const sm = a ? sample(i - 1) : null;
		const s0 = b ? sample(i) : null;
		const s1 = c ? sample(i + 1) : null;
		const sp = d ? sample(i + 2) : null;
		const out = new Float64Array(12);
		const mix = (w0, v0, w1, v1, w2, v2, w3, v3) => {
			for (let p = 0; p < 12; p++) {
				out[p] = (v0 ? w0 * v0[p] : 0) + (v1 ? w1 * v1[p] : 0)
					+ (v2 ? w2 * v2[p] : 0) + (v3 ? w3 * v3[p] : 0);
			}
		};
		if (a && b && c && d) mix(9 / 16, s0, 9 / 16, s1, -1 / 16, sm, -1 / 16, sp); // Eq. 38
		else if (b && c && d) mix(3 / 8, s0, 3 / 4, s1, -1 / 8, sp, 0, null); // Eq. 39, missing the low end
		else if (a && b && c) mix(3 / 4, s0, 3 / 8, s1, -1 / 8, sm, 0, null); // Eq. 39, missing the high end
		else if (b && c) mix(0.5, s0, 0.5, s1, 0, null, 0, null); // run shorter than Eq. 39
		else if (b) mix(1, s0, 0, null, 0, null, 0, null);
		else if (c) mix(1, s1, 0, null, 0, null, 0, null);
		return out;
	}

	_writeDecomposed(cell, state) {
		if (!cell) return;
		const rho = state[0], ux = state[1], uy = state[2];
		if (!Number.isFinite(rho) || !Number.isFinite(ux) || !Number.isFinite(uy)) {
			cell.setEquil(0, 0, 1);
			return;
		}
		const eq = computeEquil(ux, uy, rho);
		// Eq. 29: f_f = f_eq(ρ, u) + (ω_c / 2ω_f) f_neq
		const scale = this.omega_c / (2 * this.omega_f);
		for (let p = 0; p < 9; p++) {
			const neq = state[3 + p];
			if (!Number.isFinite(neq)) { cell.setEquil(0, 0, 1); return; }
			cell[POP_KEYS[p]] = eq[POP_KEYS[p]] + scale * neq;
		}
		// Macros come from the interpolated ρ and u. A moment leaked by the
		// cubic must not move them (f_neq is not filtered here).
		cell.rho = rho;
		cell.ux = ux;
		cell.uy = uy;
	}

	_injectGhostCell(parent, fi, fj, alongInterface) {
		const cx = this.coarseX(fi);
		const cy = this.coarseY(fj);
		const ghost = this.cells[fi + fj * this.width];
		if (!ghost) return;
		// Odd fine index → half-integer parent coordinate.
		const halfX = (fi % 2) === 1;
		const halfY = (fj % 2) === 1;
		const ix = Math.floor(cx);
		const iy = Math.floor(cy);
		const W = parent.width;
		const H = parent.height;
		const inParent = (x, y) => x >= 0 && y >= 0 && x < W && y < H;

		if (!halfX && !halfY) {
			// Eq. 34: coincident node, including a corner where two runs meet.
			this._writeDecomposed(ghost, this._decomposed(parent, ix, iy));
			return;
		}

		if (halfX && halfY) {
			// Cell center. Not an interface site (Fig. 9). Bilinear init of the
			// decomposed state from the four surrounding parent nodes.
			const s00 = this._decomposed(parent, ix, iy);
			const s10 = this._decomposed(parent, ix + 1, iy);
			const s01 = this._decomposed(parent, ix, iy + 1);
			const s11 = this._decomposed(parent, ix + 1, iy + 1);
			const hx = cx - ix, hy = cy - iy;
			const out = new Float64Array(12);
			for (let p = 0; p < 12; p++) {
				out[p] = s00[p] * (1 - hx) * (1 - hy) + s10[p] * hx * (1 - hy)
					+ s01[p] * (1 - hx) * hy + s11[p] * hx * hy;
			}
			this._writeDecomposed(ghost, out);
			return;
		}

		// One axis is halfway: the cubic runs along that axis. On an interface
		// that is the tangent. Off the interface (the initial fill of a halfway
		// node between two parent nodes) every in-range sample counts.
		if (halfX) {
			const on = (x) => {
				if (!inParent(x, iy)) return false;
				if (!alongInterface) return true;
				return this._onHBoundary(x, iy);
			};
			this._writeDecomposed(ghost, this._cubic1d((x) => this._decomposed(parent, x, iy), ix, on));
			return;
		}
		const onY = (y) => {
			if (!inParent(ix, y)) return false;
			if (!alongInterface) return true;
			return this._onVBoundary(ix, y);
		};
		this._writeDecomposed(ghost, this._cubic1d((y) => this._decomposed(parent, ix, y), iy, onY));
	}

	// Fine→coarse. ρ and u come from the coincident fine node (cell-vertex, unfiltered).
	// f_neq is averaged on the centered D2Q9 stencil (Eq. 33: one coarse cell wide)
	// and then rescaled (Eq. 30). Mass and momentum are stripped from the averaged
	// f_neq so the filter cannot shift ρ or u the way the old north-east 2×2 did.
	averageToCoarse(parent) {
		if (this._amrReady(parent)) { this._amrRestrict(parent); return; }
		for (let cy = this.cy0; cy < this.cy1; cy++) {
			for (let cx = this.cx0; cx < this.cx1; cx++) {
				if (!this._maskAt(cx, cy)) continue;
				// Union of masks; finest level (else the later sibling) writes.
				if (!this._ownsWrite(cx, cy)) continue;
				this._restrictCell(parent, cx, cy);
			}
		}
	}

	// --- sim-core (SIM_BACKEND=wasm) plumbing for the hot path above ---

	// True when this domain and `parent` (null: parent not needed) live in
	// sim-core lattices. Rebuilds the ghost plan after any _classifyNodes.
	_amrReady(parent) {
		if (!this._amr) return false;
		const par = parent || this.parent;
		if (!par || !par._lat) return false;
		if (this._amrLoc !== this._ghostLoc || this._amrX !== this.cx0 || this._amrY !== this.cy0) this._amrBuildPlan(par);
		return true;
	}

	// _decomposed's parent index (Math.round, clamped), -1 for its [1, 0, ...] case.
	_decompIndex(parent, x, y) {
		const W = parent.width;
		const H = parent.height;
		if (!Number.isFinite(x) || !Number.isFinite(y) || !(W > 0) || !(H > 0)) return -1;
		const ix = Math.max(0, Math.min(W - 1, Math.round(x)));
		const iy = Math.max(0, Math.min(H - 1, Math.round(y)));
		return ix + iy * W;
	}

	// One plan entry per ghost, mirroring _injectGhostCell(parent, fi, fj, true):
	// [cell, kind, a0..a3, hx, hy]. kind 0: Eq. 34 copy of a0; 1: bilinear
	// cell center (a0..a3 = s00, s10, s01, s11); 2: _cubic1d with the samples
	// at i-1..i+2 in a0..a3 (-2 = not on the interface).
	_amrBuildPlan(parent) {
		const locs = this._ghostLoc || [];
		const n = locs.length;
		const plan = this._amr.plan(n);
		const W = parent.width;
		const H = parent.height;
		const inParent = (x, y) => x >= 0 && y >= 0 && x < W && y < H;
		for (let g = 0; g < n; g++) {
			const fi = locs[g].fi;
			const fj = locs[g].fj;
			const b = g * 8;
			const cx = this.coarseX(fi);
			const cy = this.coarseY(fj);
			const halfX = (fi % 2) === 1;
			const halfY = (fj % 2) === 1;
			const ix = Math.floor(cx);
			const iy = Math.floor(cy);
			plan[b] = fi + fj * this.width;
			if (!halfX && !halfY) {
				plan[b + 1] = 0;
				plan[b + 2] = this._decompIndex(parent, ix, iy);
			} else if (halfX && halfY) {
				plan[b + 1] = 1;
				plan[b + 2] = this._decompIndex(parent, ix, iy);
				plan[b + 3] = this._decompIndex(parent, ix + 1, iy);
				plan[b + 4] = this._decompIndex(parent, ix, iy + 1);
				plan[b + 5] = this._decompIndex(parent, ix + 1, iy + 1);
				plan[b + 6] = cx - ix;
				plan[b + 7] = cy - iy;
			} else if (halfX) {
				plan[b + 1] = 2;
				for (let o = -1; o <= 2; o++) {
					const x = ix + o;
					const on = inParent(x, iy) && this._onHBoundary(x, iy);
					plan[b + 3 + o] = on ? this._decompIndex(parent, x, iy) : -2;
				}
			} else {
				plan[b + 1] = 2;
				for (let o = -1; o <= 2; o++) {
					const y = iy + o;
					const on = inParent(ix, y) && this._onVBoundary(ix, y);
					plan[b + 3 + o] = on ? this._decompIndex(parent, ix, y) : -2;
				}
			}
		}
		const role = this._amr.role(this._role ? this._role.length : 0);
		if (this._role) role.set(this._role);
		this._amrLoc = this._ghostLoc;
		this._amrX = this.cx0;
		this._amrY = this.cy0;
	}

	// [index in parent.domains + 1, this subtree, the parent's domains] for the
	// tree calls (_ownsWrite in sim-core); null: use the JS loops.
	_amrCtxWords() {
		const sibs = this.parent && this.parent.domains;
		if (!sibs) return null;
		const out = [sibs.indexOf(this) + 1];
		if (!amrTreeWords(this, out) || !amrListWords(sibs, out)) return null;
		return out;
	}

	// averageToCoarse: the cells to restrict (same loop, mask and owner tests,
	// and _restrictCell's lattice-range checks) go to sim-core as a list.
	_amrRestrict(parent) {
		const words = this._amrCtxWords();
		if (words) {
			this._amr.restrictTree(words, this._lat, parent._lat, (2 * this.omega_f) / this.omega_c);
			return;
		}
		const cap = Math.max(0, (this.cx1 - this.cx0) * (this.cy1 - this.cy0));
		let list = this._amr.rlist(cap);
		let n = 0;
		const w = this.width, h = this.height;
		const W = parent.width, H = parent.height;
		const cand = [];
		for (let cy = this.cy0; cy < this.cy1; cy++) {
			for (let cx = this.cx0; cx < this.cx1; cx++) {
				if (!this._maskAt(cx, cy)) continue;
				if (!this._ownsWrite(cx, cy)) continue;
				const fi0 = fineIndex(this.cx0, cx);
				const fj0 = fineIndex(this.cy0, cy);
				if (!Number.isInteger(fi0) || !Number.isInteger(fj0) || fi0 < 0 || fj0 < 0 || fi0 >= w || fj0 >= h) continue;
				if (!Number.isInteger(cx) || !Number.isInteger(cy) || cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
				cand.push(fi0, fj0, cx + cy * W);
				n++;
			}
		}
		// _maskAt/_ownsWrite are pure reads, so the view taken before the loop is still valid.
		list.set(cand);
		this._amr.restrict(n, this._lat, parent._lat, (2 * this.omega_f) / this.omega_c);
	}

	_restrictCell(parent, cx, cy) {
		const fi0 = fineIndex(this.cx0, cx);
		const fj0 = fineIndex(this.cy0, cy);
		// Eq. 5. A missing coincident node, or one whose density has collapsed,
		// must not be written onto the parent: dividing by that rho is what
		// turns one bad fine cell into a NaN coarse cell.
		const center = latticeCell(this.cells, this.width, this.height, fi0, fj0);
		if (!center) return;
		const rho = center.rho;
		const ux  = center.ux;
		const uy  = center.uy;
		if (!(rho > 1e-6) || !Number.isFinite(rho)) return;
		if (!Number.isFinite(ux) || !Number.isFinite(uy)) return;
		const coarse = latticeCell(parent.cells, parent.width, parent.height, cx, cy);
		if (!coarse) return;

		// Eq. 33: average f_neq over the q = 9 fine neighbours. Palabos divides
		// by q, and only where every neighbour is an evolved fine node. A ghost
		// in the stencil is skipped entirely — dividing by however many cells
		// were found pulls the imposed boundary back onto the coarse grid.
		const acc = NEQ_ACC;
		acc.fill(0);
		const w = this.width, h = this.height;
		const role = this._role;
		for (let dj = -1; dj <= 1; dj++) {
			const fj = fj0 + dj;
			for (let di = -1; di <= 1; di++) {
				const fi = fi0 + di;
				if (fi < 0 || fj < 0 || fi >= w || fj >= h) return;
				if (!role || role[fi + fj * w] !== ROLE_FLUID) return;
				const cell = this.cells[fi + fj * w];
				if (!cell || !(cell.rho > 1e-6) || !Number.isFinite(cell.rho)) return;
				if (!Number.isFinite(cell.ux) || !Number.isFinite(cell.uy)) return;
				addNeq(cell, acc);
			}
		}
		const inv = 1 / 9;
		for (let i = 0; i < 9; i++) acc[i] *= inv;
		stripNeqAcc(acc);

		// Eq. 3 at the coincident node, Eq. 30: f_c = f_eq + (2 ω_f / ω_c) f_neq_filtered
		const ux3 = 3 * ux, uy3 = 3 * uy;
		const ux2 = ux * ux, uy2 = uy * uy;
		const uxuy2 = 2 * ux * uy;
		const u2 = ux2 + uy2;
		const u215 = 1.5 * u2;
		const r1 = one9th * rho;
		const r36 = one36th * rho;
		const scale = (2 * this.omega_f) / this.omega_c;
		coarse.f0  = four9ths * rho * (1 - u215)                       + scale * acc[0];
		coarse.fE  = r1 * (1 + ux3 + 4.5 * ux2 - u215)                 + scale * acc[1];
		coarse.fW  = r1 * (1 - ux3 + 4.5 * ux2 - u215)                 + scale * acc[2];
		coarse.fN  = r1 * (1 + uy3 + 4.5 * uy2 - u215)                 + scale * acc[3];
		coarse.fS  = r1 * (1 - uy3 + 4.5 * uy2 - u215)                 + scale * acc[4];
		coarse.fNE = r36 * (1 + ux3 + uy3 + 4.5 * (u2 + uxuy2) - u215) + scale * acc[5];
		coarse.fNW = r36 * (1 - ux3 + uy3 + 4.5 * (u2 - uxuy2) - u215) + scale * acc[6];
		coarse.fSE = r36 * (1 + ux3 - uy3 + 4.5 * (u2 - uxuy2) - u215) + scale * acc[7];
		coarse.fSW = r36 * (1 - ux3 - uy3 + 4.5 * (u2 + uxuy2) - u215) + scale * acc[8];
		// ρ and u are the coincident node's, unfiltered. f_neq was stripped of moments,
		// so these match the populations just written.
		coarse.rho = rho;
		coarse.ux = ux;
		coarse.uy = uy;
	}

	// Add a child refinement domain in this domain's cell coordinates.
	addDomain(cx0, cy0, cx1, cy1) {
		const box = normalizeDomainBox(cx0, cy0, cx1, cy1);
		if (!box) return;
		this.domains.push(new RefinementDomain(this, box.cx0, box.cy0, box.cx1, box.cy1));
		this._rebuildInteriorCells();
	}

	// Swap the child at `index` for a new window. Used when a boat is outside the
	// allocation: crawling one cell per frame would leave the old staircase behind.
	// A negative index used to write `domains[-1]` (`-1 < length`) and leave a hole.
	replaceDomain(index, cx0, cy0, cx1, cy1) {
		const box = normalizeDomainBox(cx0, cy0, cx1, cy1);
		if (!box || !Number.isInteger(index) || index < 0) return null;
		const domain = new RefinementDomain(this, box.cx0, box.cy0, box.cx1, box.cy1);
		const old = index < this.domains.length ? this.domains[index] : null;
		if (index < this.domains.length) this.domains[index] = domain;
		else this.domains.push(domain);
		// The replaced window is gone: release its sim-core memory now.
		if (old && !this.domains.includes(old)) old.free();
		this._rebuildInteriorCells();
		return domain;
	}

	// Slide this window by (dcx, dcy) parent cells. Same allocation: fluid parcels stay
	// on the root grid, the window origin moves, and every child is carried along.
	// Refuses a step that would enter the parent's Dirichlet frame.
	shiftBy(parent, dcx, dcy) {
		dcx = Math.trunc(dcx);
		dcy = Math.trunc(dcy);
		if (!dcx && !dcy) return;
		if (this.cx0 + dcx < 1 || this.cy0 + dcy < 1) return;
		if (this.cx1 + dcx > parent.width - 1 || this.cy1 + dcy > parent.height - 1) return;

		const parentCell = (parent instanceof RefinementDomain) ? parent.dx : 1;
		const rootDx = dcx * parentCell;
		const rootDy = dcy * parentCell;

		// Finest first: a leaving coincident node is restricted before its storage slides away.
		for (const child of this.domains) child._restrictCascade(rootDx, rootDy);
		this._restrictLeaving(parent, rootDx, rootDy);
		this._slideAndRebuild(parent, rootDx, rootDy, true);
		for (const child of this.domains) child._slideCascade(rootDx, rootDy, false);
		this._rebuildInteriorCells();
	}

	_restrictCascade(rootDx, rootDy) {
		for (const child of this.domains) child._restrictCascade(rootDx, rootDy);
		this._restrictLeaving(this.parent, rootDx, rootDy);
	}

	// moveOrigin is true for the window that was asked to move. Carried children keep
	// their parent-index origin and only slide storage, so they follow the parent in world space.
	_slideCascade(rootDx, rootDy, moveOrigin) {
		this._slideAndRebuild(this.parent, rootDx, rootDy, moveOrigin);
		for (const child of this.domains) child._slideCascade(rootDx, rootDy, false);
		this._rebuildInteriorCells();
	}

	_indexDelta(rootD) {
		return Math.round(rootD / this.dx);
	}

	// A fine index is still a copy source when its destination index stays inside the array.
	_indexKept(i, delta, n) {
		const ni = i - delta;
		return ni >= 0 && ni < n;
	}

	_restrictLeaving(parent, rootDx, rootDy) {
		const di = this._indexDelta(rootDx);
		const dj = this._indexDelta(rootDy);
		const words = this._amr && parent._lat ? this._amrCtxWords() : null;
		if (words) {
			this._amr.restrictLeaving(words, this._lat, parent._lat, (2 * this.omega_f) / this.omega_c, di, dj);
			return;
		}
		for (let cy = this.cy0; cy < this.cy1; cy++) {
			for (let cx = this.cx0; cx < this.cx1; cx++) {
				if (!this._maskAt(cx, cy)) continue;
				const fi = fineIndex(this.cx0, cx);
				const fj = fineIndex(this.cy0, cy);
				if (this._indexKept(fi, di, this.width) && this._indexKept(fj, dj, this.height)) continue;
				if (!this._ownsWrite(cx, cy)) continue;
				this._restrictCell(parent, cx, cy);
			}
		}
	}

	_syncRootOrigin(parent) {
		if (parent instanceof RefinementDomain) {
			this.cx0_root = parent.cx0_root + (this.cx0 - 2) * parent.dx;
			this.cy0_root = parent.cy0_root + (this.cy0 - 2) * parent.dx;
		} else {
			this.cx0_root = this.cx0;
			this.cy0_root = this.cy0;
		}
	}

	_packCell(cell) {
		return {
			f0: cell.f0, fN: cell.fN, fS: cell.fS, fE: cell.fE, fW: cell.fW,
			fNE: cell.fNE, fNW: cell.fNW, fSE: cell.fSE, fSW: cell.fSW,
			rho: cell.rho, ux: cell.ux, uy: cell.uy, barrier: cell.barrier,
		};
	}

	_unpackCell(cell, src) {
		cell.f0  = src.f0;
		cell.fN  = src.fN;  cell.fS  = src.fS;
		cell.fE  = src.fE;  cell.fW  = src.fW;
		cell.fNE = src.fNE; cell.fNW = src.fNW;
		cell.fSE = src.fSE; cell.fSW = src.fSW;
		cell.rho = src.rho; cell.ux  = src.ux; cell.uy = src.uy;
		cell.barrier = src.barrier;
	}

	// Same overlap rule as the constructor: a fine cell is a barrier if any parent cell it overlaps is.
	_setBarrierFromParent(parent, fi, fj) {
		const cx = this.coarseX(fi);
		const cy = this.coarseY(fj);
		const bx0 = Math.max(0, Math.floor(cx));
		const by0 = Math.max(0, Math.floor(cy));
		const bx1 = Math.min(parent.width  - 1, Math.ceil(cx));
		const by1 = Math.min(parent.height - 1, Math.ceil(cy));
		let isBarrier = false;
		for (let by = by0; by <= by1 && !isBarrier; by++) {
			for (let bx = bx0; bx <= bx1; bx++) {
				const pcell = latticeCell(parent.cells, parent.width, parent.height, bx, by);
				if (pcell && pcell.barrier) isBarrier = true;
			}
		}
		this.cells[fi + fj * this.width].barrier = isBarrier;
	}

	// _setBarrierFromParent over every node, on the sim-core barrier bytes.
	// `margin` 1 skips the outer ring (the constructor leaves it clear).
	_refreshBarriersLattice(parent, margin = 0) {
		if (this._amr) { this._amr.refreshBarriers(this._lat, parent._lat, this.cx0, this.cy0, margin); return; }
		const pb = parent._lat.barrier;
		const b = this._lat.barrier;
		const W = parent.width;
		const H = parent.height;
		for (let fj = margin; fj < this.height - margin; fj++) {
			const cy = this.coarseY(fj);
			const by0 = Math.max(0, Math.floor(cy));
			const by1 = Math.min(H - 1, Math.ceil(cy));
			for (let fi = margin; fi < this.width - margin; fi++) {
				const cx = this.coarseX(fi);
				const bx0 = Math.max(0, Math.floor(cx));
				const bx1 = Math.min(W - 1, Math.ceil(cx));
				let isBarrier = 0;
				for (let by = by0; by <= by1 && !isBarrier; by++) {
					for (let bx = bx0; bx <= bx1; bx++) {
						if (pb[bx + by * W] !== 0) isBarrier = 1;
					}
				}
				b[fi + fj * this.width] = isBarrier;
			}
		}
	}

	// new[fi] = old[fi+di]: the parcel now under the shifted window. Cells with no source
	// are filled from the parent (Eq. 29). Pending sail impulses move with their cell.
	_slideAndRebuild(parent, rootDx, rootDy, moveOrigin) {
		const di = this._indexDelta(rootDx);
		const dj = this._indexDelta(rootDy);
		const native = !!(this._amr && parent._lat);
		const snap = native ? null : new Array(this.cells.length);
		if (!native) for (let k = 0; k < this.cells.length; k++) snap[k] = this._packCell(this.cells[k]);

		if (moveOrigin) {
			const parentCell = (parent instanceof RefinementDomain) ? parent.dx : 1;
			const dcx = Math.round(rootDx / parentCell);
			const dcy = Math.round(rootDy / parentCell);
			this.cx0 += dcx; this.cy0 += dcy;
			this.cx1 += dcx; this.cy1 += dcy;
		}
		this._syncRootOrigin(parent);

		// sim-core: the same shift and parent fill in one call. Barrier bytes
		// are left to _refreshBarriers below, which rewrites every node.
		if (native) {
			this._amr.slide(this._lat, parent._lat, this.omega_c / (2 * this.omega_f),
				di, dj, this.cx0, this.cy0, parent.width, parent.height);
		} else for (let fj = 0; fj < this.height; fj++) {
			for (let fi = 0; fi < this.width; fi++) {
				const si = fi + di;
				const sj = fj + dj;
				const dst = this.cells[fi + fj * this.width];
				if (si >= 0 && sj >= 0 && si < this.width && sj < this.height) {
					this._unpackCell(dst, snap[si + sj * this.width]);
				} else {
					this._injectGhostCell(parent, fi, fj);
					this._setBarrierFromParent(parent, fi, fj);
				}
			}
		}

		const kept = [];
		for (const inj of this.pendingInjections) {
			const fi = inj.fi - di;
			const fj = inj.fj - dj;
			if (fi >= 1 && fj >= 1 && fi < this.width - 1 && fj < this.height - 1) {
				kept.push({ fi, fj, fx: inj.fx, fy: inj.fy });
			}
		}
		this.pendingInjections = kept;
		// Mask bits follow the parcels. Barrier flags are re-read from the parent
		// so a slid window does not keep the flag of the cell it used to cover.
		this._slideMask(di, dj, moveOrigin);
		this._refreshBarriers(parent);
		this._classifyNodes();
		this._retargetInjections();
	}

	// Storage slides by (di, dj) fine nodes, which is (di/2, dj/2) parent cells.
	// next[local] = old[local + delta] keeps each mask bit on the same world cell.
	// The disk center is a parent coordinate: it is unchanged when this window's
	// own origin moves, and it follows the parent index change when a parent slide
	// carries this grid (moveOrigin false).
	_slideMask(di, dj, moveOrigin) {
		if (!this.mask) return;
		const dpx = Math.round(di / 2);
		const dpy = Math.round(dj / 2);
		if (!dpx && !dpy) return;
		const cw = this.cx1 - this.cx0;
		const ch = this.cy1 - this.cy0;
		this.mask = slideLattice(this.mask, cw, ch, dpx, dpy);
		// Holds use the same parent-cell index as the mask, so they stay on the world cell.
		const n = cw * ch;
		if (this._curlAbove && this._curlAbove.length === n) this._curlAbove = slideLattice(this._curlAbove, cw, ch, dpx, dpy);
		if (this._curlBelow && this._curlBelow.length === n) this._curlBelow = slideLattice(this._curlBelow, cw, ch, dpx, dpy);
		if (this.disk && !moveOrigin) {
			this.disk.cx -= dpx;
			this.disk.cy -= dpy;
		}
	}

	_refreshBarriers(parent) {
		if (this._lat && parent._lat) { this._refreshBarriersLattice(parent); return; }
		for (let fj = 0; fj < this.height; fj++) {
			for (let fi = 0; fi < this.width; fi++) {
				this._setBarrierFromParent(parent, fi, fj);
			}
		}
	}

	// Translate a child onto (cx0, cy0) one parent cell at a time. The rectangle size
	// stays what it was: a size change would reallocate and drop nested grids.
	// Non-finite or inverted corners are dropped before that size check.
	moveDomain(index, cx0, cy0, cx1, cy1) {
		const box = normalizeDomainBox(cx0, cy0, cx1, cy1);
		const d = this.domains[index];
		if (!box || !d) return;
		cx0 = box.cx0; cy0 = box.cy0; cx1 = box.cx1; cy1 = box.cy1;
		if ((cx1 - cx0) !== (d.cx1 - d.cx0) || (cy1 - cy0) !== (d.cy1 - d.cy0)) return;
		let guard = Math.abs(cx0 - d.cx0) + Math.abs(cy0 - d.cy0) + 2;
		while ((d.cx0 !== cx0 || d.cy0 !== cy0) && guard-- > 0) {
			const dcx = Math.sign(cx0 - d.cx0);
			const dcy = Math.sign(cy0 - d.cy0);
			const ox = d.cx0, oy = d.cy0;
			d.shiftBy(this, dcx, dcy);
			if (d.cx0 === ox && d.cy0 === oy) break;
		}
		this._rebuildInteriorCells();
	}

	// Drop fine nodes a child covers deeply. The child's overlap ring stays in
	// the stream so the pull on this grid sees post-collision populations.
	_rebuildInteriorCells() {
		this._syncStreamCells();
		this.interiorCells = this.streamCells;
	}

	// Painting the field (fine cells over coarse ones) lives in fieldPainter.js.

	// Parent-cell coordinate → root coarse coordinate, one axis at a time.
	// The two origins differ once a nested window is not square in world space
	// (level 1 at coarse (28, 9) puts level 2's cx0_root 19 cells above cy0_root).
	// Mapping Y through cx0_root drew that disk as a second ring off the boat.
	_rootX(c) {
		return this.cx0_root + (c - this.cx0) * (this.dx * 2);
	}

	_rootY(c) {
		return this.cy0_root + (c - this.cy0) * (this.dx * 2);
	}

	// Smooth circle of the disk, plus the dim staircase of mask edges.
	// No disk: the four rectangle segments, as before.
	worldBorderLines(boltzmann) {
		const toWorld = (cx, cy) => ({
			x: (cx - boltzmann.width  / 2) / boltzmann.resolution,
			y: (cy - boltzmann.height / 2) / boltzmann.resolution,
		});
		if (!this.disk) {
			const cx1_root = this.cx0_root + (this.cx1 - this.cx0) * this.dx * 2;
			const cy1_root = this.cy0_root + (this.cy1 - this.cy0) * this.dx * 2;
			const tl = toWorld(this.cx0_root, this.cy0_root);
			const tr = toWorld(cx1_root,      this.cy0_root);
			const br = toWorld(cx1_root,      cy1_root);
			const bl = toWorld(this.cx0_root, cy1_root);
			return [
				{ x1: tl.x, y1: tl.y, x2: tr.x, y2: tr.y },
				{ x1: tr.x, y1: tr.y, x2: br.x, y2: br.y },
				{ x1: br.x, y1: br.y, x2: bl.x, y2: bl.y },
				{ x1: bl.x, y1: bl.y, x2: tl.x, y2: tl.y },
			];
		}
		const segs = [];
		const n = 64;
		const ccx = this._rootX(this.disk.cx);
		const ccy = this._rootY(this.disk.cy);
		const rr = this.disk.radius * this.dx * 2;
		for (let i = 0; i < n; i++) {
			const a0 = (i / n) * Math.PI * 2;
			const a1 = ((i + 1) / n) * Math.PI * 2;
			const p0 = toWorld(ccx + DMath.cos(a0) * rr, ccy + DMath.sin(a0) * rr);
			const p1 = toWorld(ccx + DMath.cos(a1) * rr, ccy + DMath.sin(a1) * rr);
			segs.push({ x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y, dim: false });
		}
		if (this.mask) {
			const cw = this.cx1 - this.cx0;
			for (let ly = 0; ly < this.cy1 - this.cy0; ly++) {
				for (let lx = 0; lx < cw; lx++) {
					if (this.mask[lx + ly * cw] !== 1) continue;
					const cx = this.cx0 + lx;
					const cy = this.cy0 + ly;
					const x0 = this._rootX(cx);
					const y0 = this._rootY(cy);
					const x1 = this._rootX(cx + 1);
					const y1 = this._rootY(cy + 1);
					const edge = (xa, ya, xb, yb) => {
						const p = toWorld(xa, ya);
						const q = toWorld(xb, yb);
						segs.push({ x1: p.x, y1: p.y, x2: q.x, y2: q.y, dim: true });
					};
					if (!this._maskAt(cx, cy + 1)) edge(x0, y1, x1, y1);
					if (!this._maskAt(cx, cy - 1)) edge(x0, y0, x1, y0);
					if (!this._maskAt(cx + 1, cy)) edge(x1, y0, x1, y1);
					if (!this._maskAt(cx - 1, cy)) edge(x0, y0, x0, y1);
				}
			}
		}
		return segs;
	}

	// True when the parent cell under (cx, cy) is refined. A null mask is the
	// whole rectangle. Continuous coordinates use the cell that owns them:
	// the half-open square [cx, cx+1) × [cy, cy+1).
	_maskAt(cx, cy) {
		if (cx < this.cx0 || cy < this.cy0 || cx >= this.cx1 || cy >= this.cy1) return false;
		if (!this.mask) return true;
		const cw = this.cx1 - this.cx0;
		return this.mask[(cx - this.cx0) + (cy - this.cy0) * cw] === 1;
	}

	// A level-2 cell is a fine index of its parent. It may be refined only
	// where that parent node sits inside the parent mask.
	_parentAllows(cx, cy) {
		const parent = this.parent;
		if (!(parent instanceof RefinementDomain) || !parent.mask) return true;
		const px = parent.coarseX(cx);
		const py = parent.coarseY(cy);
		if (!Number.isFinite(px) || !Number.isFinite(py)) return false;
		return parent._maskAt(Math.floor(px), Math.floor(py));
	}

	// Install a disk centered at (centerX, centerY) with `radius` in parent cells.
	// The rectangle allocation does not change. Cells that leave the mask are
	// restricted once; cells that enter are filled from the parent (Eq. 29).
	setDisk(centerX, centerY, radius) {
		if (!Number.isFinite(centerX) || !Number.isFinite(centerY) || !(radius > 0)) return;
		const next = buildClosedDiskMask(
			this.cx0, this.cy0, this.cx1, this.cy1,
			centerX, centerY, radius,
			(cx, cy) => this._parentAllows(cx, cy),
		);
		this.setMask(next, { cx: centerX, cy: centerY, radius });
	}

	// Same enter / restrict path as setDisk, for a mask that is not a pure disk
	// (the level-1 disk floor plus its curl wake). `disk` still draws the smooth
	// circle; the staircase follows `next`. An identical mask only updates the
	// circle center. Leavers this domain owns are restricted; enterers are
	// filled from the parent (Eq. 29).
	setMask(next, disk) {
		const cw = this.cx1 - this.cx0;
		const ch = this.cy1 - this.cy0;
		if (!next || next.length !== cw * ch) return;
		if (disk && Number.isFinite(disk.cx) && Number.isFinite(disk.cy) && disk.radius > 0) {
			this.disk = { cx: disk.cx, cy: disk.cy, radius: disk.radius };
		}
		if (this.mask && masksEqual(this.mask, next)) return;

		const parent = this.parent;
		const words = this._amr && parent && parent._lat ? this._amrCtxWords() : null;
		if (words) {
			// sim-core: owned leavers restricted, then enterers filled (same order).
			this._amr.setMask(words, next, this._lat, parent._lat,
				(2 * this.omega_f) / this.omega_c, this.omega_c / (2 * this.omega_f));
			this.mask = new Uint8Array(next);
			this._afterMaskChange(parent);
			return;
		}
		const entered = [];
		for (let cy = this.cy0; cy < this.cy1; cy++) {
			for (let cx = this.cx0; cx < this.cx1; cx++) {
				const on = next[(cx - this.cx0) + (cy - this.cy0) * cw] === 1;
				const wasOn = this._maskAt(cx, cy);
				if (wasOn && !on && this._ownsWrite(cx, cy)) this._restrictCell(parent, cx, cy);
				else if (!wasOn && on) entered.push({ cx, cy });
			}
		}
		this.mask = new Uint8Array(next);
		if (this._amr && parent._lat) this._fillEnteredNative(parent, entered);
		else for (let i = 0; i < entered.length; i++) {
			this._injectCoarseCell(parent, entered[i].cx, entered[i].cy);
		}
		this._afterMaskChange(parent);
	}

	_afterMaskChange(parent) {
		this._refreshBarriers(parent);
		this._classifyNodes();
		this.injectFromCoarse(parent);
		this._retargetInjections();
		// The parent stream set depends on this mask. A disk that replaces the
		// full rectangle has to put those nodes back into the parent's collide.
		if (parent && parent._rebuildInteriorCells) parent._rebuildInteriorCells();
	}

	// _injectCoarseCell for every enterer, as one sim-core fill list.
	_fillEnteredNative(parent, entered) {
		const cells = [];
		for (let i = 0; i < entered.length; i++) {
			const fi0 = fineIndex(this.cx0, entered[i].cx);
			const fj0 = fineIndex(this.cy0, entered[i].cy);
			for (let dj = 0; dj <= 1; dj++) {
				for (let di = 0; di <= 1; di++) {
					const fi = fi0 + di;
					const fj = fj0 + dj;
					if (fi >= 0 && fj >= 0 && fi < this.width && fj < this.height) cells.push(fi + fj * this.width);
				}
			}
		}
		this._amr.fillList(cells, this._lat, parent._lat, this.omega_c / (2 * this.omega_f),
			this.cx0, this.cy0, parent.width, parent.height);
	}

	_injectCoarseCell(parent, cx, cy) {
		const fi0 = fineIndex(this.cx0, cx);
		const fj0 = fineIndex(this.cy0, cy);
		for (let dj = 0; dj <= 1; dj++) {
			for (let di = 0; di <= 1; di++) {
				const fi = fi0 + di;
				const fj = fj0 + dj;
				if (fi >= 0 && fj >= 0 && fi < this.width && fj < this.height) {
					this._injectGhostCell(parent, fi, fj);
				}
			}
		}
	}

	// Integer parent nodes within one coarse cell (Chebyshev) of a masked site.
	// That is Palabos coarseDomain.enlarge(1), on a staircase instead of a box.
	// The array covers [cx0-1, cx1] × [cy0-1, cy1], which is exactly the fine grid.
	_buildSolid() {
		const x0 = this.cx0 - 1;
		const y0 = this.cy0 - 1;
		const gw = this.cx1 - x0 + 1;
		const gh = this.cy1 - y0 + 1;
		const solid = new Uint8Array(gw * gh);
		for (let y = y0; y <= this.cy1; y++) {
			for (let x = x0; x <= this.cx1; x++) {
				let on = false;
				for (let dy = -1; dy <= 1 && !on; dy++) {
					for (let dx = -1; dx <= 1; dx++) {
						if (this._maskAt(x + dx, y + dy)) { on = true; break; }
					}
				}
				if (on) solid[(x - x0) + (y - y0) * gw] = 1;
			}
		}
		this._solid = { x0, y0, gw, solid };
	}

	_solidAt(x, y) {
		const s = this._solid;
		if (!s || !Number.isInteger(x) || !Number.isInteger(y)) return false;
		const lx = x - s.x0;
		const ly = y - s.y0;
		if (lx < 0 || ly < 0 || lx >= s.gw) return false;
		const gh = s.solid.length / s.gw;
		if (ly >= gh) return false;
		return s.solid[lx + ly * s.gw] === 1;
	}

	// Closed square [sx, sx+1] × [sy, sy+1] is inside the enlarged patch.
	_squareInside(sx, sy) {
		return this._solidAt(sx, sy) && this._solidAt(sx + 1, sy)
			&& this._solidAt(sx, sy + 1) && this._solidAt(sx + 1, sy + 1);
	}

	// Horizontal boundary through integer node (x, y): an incident horizontal
	// edge has the patch on exactly one side. Corners qualify, so a straight
	// run includes its Eq. 34 endpoints and stops before the node past them.
	_onHBoundary(x, y) {
		if (!this._solidAt(x, y)) return false;
		const right = this._squareInside(x, y) !== this._squareInside(x, y - 1);
		const left = this._squareInside(x - 1, y) !== this._squareInside(x - 1, y - 1);
		return right || left;
	}

	_onVBoundary(x, y) {
		if (!this._solidAt(x, y)) return false;
		const up = this._squareInside(x, y) !== this._squareInside(x - 1, y);
		const down = this._squareInside(x, y - 1) !== this._squareInside(x - 1, y - 1);
		return up || down;
	}

	// Evolved nodes are strictly inside the one-cell dilation of the mask.
	// Ghosts are the boundary of that dilation: a straight run (ROLE_EDGE,
	// tangential Eq. 38/39 or an Eq. 34 copy) or the coincident corner where
	// two runs meet (ROLE_CORNER, Eq. 34). Both-half nodes are cell centers
	// and are never ghosts — Fig. 9 forbids a node off a straight interface.
	_classifyNodes() {
		const parent = this.parent;
		if (this._amr && parent && parent._lat) { this._classifyNodesNative(parent); return; }
		this._amrGeo = false;
		this._buildSolid();
		const w = this.width;
		const h = this.height;
		const role = new Uint8Array(w * h);
		const fluid = [];
		const ghosts = [];
		const locs = [];
		for (let fj = 0; fj < h; fj++) {
			const py = this.coarseY(fj);
			const halfY = (fj % 2) === 1;
			const iy = Math.floor(py);
			for (let fi = 0; fi < w; fi++) {
				const px = this.coarseX(fi);
				const halfX = (fi % 2) === 1;
				const ix = Math.floor(px);
				const k = fi + fj * w;
				let kind = 0;
				if (!halfX && !halfY) {
					const ne = this._squareInside(ix, iy);
					const nw = this._squareInside(ix - 1, iy);
					const se = this._squareInside(ix, iy - 1);
					const sw = this._squareInside(ix - 1, iy - 1);
					const n = (ne ? 1 : 0) + (nw ? 1 : 0) + (se ? 1 : 0) + (sw ? 1 : 0);
					if (n === 4) kind = ROLE_FLUID;
					else if (n > 0) {
						const hEdge = this._onHBoundary(ix, iy);
						const vEdge = this._onVBoundary(ix, iy);
						kind = (hEdge && vEdge) ? ROLE_CORNER : ROLE_EDGE;
					}
				} else if (halfX && !halfY) {
					const above = this._squareInside(ix, iy);
					const below = this._squareInside(ix, iy - 1);
					if (above && below) kind = ROLE_FLUID;
					else if (above || below) kind = ROLE_EDGE;
				} else if (!halfX && halfY) {
					const right = this._squareInside(ix, iy);
					const left = this._squareInside(ix - 1, iy);
					if (right && left) kind = ROLE_FLUID;
					else if (right || left) kind = ROLE_EDGE;
				} else if (this._squareInside(ix, iy)) {
					kind = ROLE_FLUID;
				}
				if (!kind) continue;
				role[k] = kind;
				if (kind === ROLE_FLUID) fluid.push(this.cells[k]);
				else {
					ghosts.push(this.cells[k]);
					locs.push({ fi, fj });
				}
			}
		}
		this._role = role;
		this.fluidCells = fluid;
		this.ghostCells = ghosts;
		this._ghostLoc = locs;
		// Snapshot buffer per ghost: 9 populations + rho, ux, uy.
		// Sub-step 1 restores t; sub-step 2 interpolates ρ, u and f_neq (§3.5).
		this.ghostSnapshot = new Float64Array(ghosts.length * 12);
		this._syncStreamCells();
	}

	// A child coordinate is a fine index of this grid. A site the child masks
	// together with its four neighbours is the child's deep interior: this
	// grid must not stream it. The child's overlap ring stays.
	_syncStreamCells() {
		const words = [];
		if (this._amr && this._amrGeo && amrListWords(this.domains, words)) {
			// sim-core: same list, and the kernel mask written with it.
			const idx = this._amr.domainStream(words, this._lat);
			const fluid = this.fluidCells;
			if (idx.length === (fluid ? fluid.length : 0)) this.streamCells = fluid;
			else {
				const out = new Array(idx.length);
				for (let i = 0; i < idx.length; i++) out[i] = this.cells[idx[i]];
				this.streamCells = out;
			}
			this._lat.adoptMask(this.streamCells);
			return;
		}
		const fluid = this.fluidCells || [];
		if (!this.domains || this.domains.length === 0) {
			this.streamCells = fluid;
			return;
		}
		const deep = new Set();
		for (let c = 0; c < this.domains.length; c++) {
			const child = this.domains[c];
			for (let y = child.cy0; y < child.cy1; y++) {
				for (let x = child.cx0; x < child.cx1; x++) {
					if (!child._maskAt(x, y)) continue;
					if (!child._maskAt(x - 1, y) || !child._maskAt(x + 1, y)) continue;
					if (!child._maskAt(x, y - 1) || !child._maskAt(x, y + 1)) continue;
					if (x < 0 || y < 0 || x >= this.width || y >= this.height) continue;
					deep.add(this.cells[x + y * this.width]);
				}
			}
		}
		this.streamCells = deep.size ? fluid.filter(cell => !deep.has(cell)) : fluid;
	}

	// _classifyNodes on sim-core (topo.rs), which also builds the ghost plan
	// that _amrBuildPlan used to upload. JS keeps the same state: roles, the
	// dilated mask, fluid / ghost cell arrays and ghost locations.
	_classifyNodesNative(parent) {
		const w = this.width;
		const t = this._amr.classify(this.cx0, this.cy0, this.cx1, this.cy1, this.mask,
			w, this.height, parent.width, parent.height);
		const cells = this.cells;
		const fluid = lazyCells(cells, t.fluid);
		const ghosts = lazyCells(cells, t.ghost);
		const locs = lazyGhostLoc(t.ghost, w);
		this._role = new Uint8Array(t.role);
		this._solid = { x0: this.cx0 - 1, y0: this.cy0 - 1, gw: this.cx1 - this.cx0 + 2, solid: new Uint8Array(t.solid) };
		this.fluidCells = fluid;
		this.ghostCells = ghosts;
		this._ghostLoc = locs;
		this.ghostSnapshot = new Float64Array(ghosts.length * 12);
		this._amrLoc = locs;
		this._amrX = this.cx0;
		this._amrY = this.cy0;
		this._amrGeo = true;
		this._syncStreamCells();
	}

	// Release this window's sim-core memory (and its children's) now rather
	// than at garbage collection. The domain must not be stepped afterwards.
	free() {
		for (const child of this.domains) child.free();
		if (this._amr) { this._amr.free(); this._amr = null; }
		this._amrGeo = false;
		if (this._lat) this._lat.free();
		this._freed = true;
	}

	_isFluid(fi, fj) {
		if (fi < 0 || fj < 0 || fi >= this.width || fj >= this.height || !this._role) return false;
		return this._role[fi + fj * this.width] === ROLE_FLUID;
	}

	_nearestFluidCoincident(fi, fj) {
		let best = null;
		let bestD = Infinity;
		const w = this.width;
		for (let j = 2; j <= this.height - 3; j += 2) {
			for (let i = 2; i <= w - 3; i += 2) {
				if (this._role[i + j * w] !== ROLE_FLUID) continue;
				if (this.cells[i + j * w].barrier) continue;
				const d = (i - fi) * (i - fi) + (j - fj) * (j - fj);
				if (d < bestD) { bestD = d; best = { fi: i, fj: j }; }
			}
		}
		return best;
	}

	_retargetInjections() {
		if (!this.pendingInjections.length) return;
		const kept = [];
		for (const inj of this.pendingInjections) {
			let fi = inj.fi;
			let fj = inj.fj;
			if (!this._isFluid(fi, fj)) {
				const alt = this._nearestFluidCoincident(fi, fj);
				if (!alt) continue;
				fi = alt.fi;
				fj = alt.fj;
			}
			kept.push({ fi, fj, fx: inj.fx, fy: inj.fy });
		}
		this.pendingInjections = kept;
	}

	// 0 outside the mask, 1 on this disk only, higher when a nested disk covers it.
	levelAt(cx, cy) {
		if (!this.containsCoarse(cx, cy)) return 0;
		const fi = fineIndex(this.cx0, cx);
		const fj = fineIndex(this.cy0, cy);
		let level = 1;
		for (const child of this.domains) {
			const cl = child.levelAt(fi, fj);
			if (cl > 0 && cl + 1 > level) level = cl + 1;
		}
		return level;
	}

	// Finest overlapping disk writes. Same level: the later sibling writes.
	_ownsWrite(cx, cy) {
		const siblings = this.parent && this.parent.domains;
		if (!siblings) return true;
		const mine = this.levelAt(cx, cy);
		if (mine <= 0) return false;
		const idx = siblings.indexOf(this);
		for (let i = 0; i < siblings.length; i++) {
			if (i === idx) continue;
			const other = siblings[i].levelAt(cx, cy);
			if (other > mine || (other === mine && i > idx)) return false;
		}
		return true;
	}

	// True when some 2×2 in the mask touches only on a diagonal.
	hasDiagonalOnlyContact() {
		if (!this.mask) return false;
		const cw = this.cx1 - this.cx0;
		const ch = this.cy1 - this.cy0;
		for (let y = 0; y < ch - 1; y++) {
			for (let x = 0; x < cw - 1; x++) {
				const a = this.mask[x + y * cw];
				const b = this.mask[x + 1 + y * cw];
				const c = this.mask[x + (y + 1) * cw];
				const d = this.mask[x + 1 + (y + 1) * cw];
				if ((a && d && !b && !c) || (b && c && !a && !d)) return true;
			}
		}
		return false;
	}

	overlapCounts() {
		let fluid = 0, edge = 0, corner = 0;
		const role = this._role;
		if (!role) return { fluid, edge, corner };
		for (let i = 0; i < role.length; i++) {
			if (role[i] === ROLE_FLUID) fluid++;
			else if (role[i] === ROLE_EDGE) edge++;
			else if (role[i] === ROLE_CORNER) corner++;
		}
		return { fluid, edge, corner };
	}

	maskCount() {
		if (!this.mask) return (this.cx1 - this.cx0) * (this.cy1 - this.cy0);
		let n = 0;
		for (let i = 0; i < this.mask.length; i++) if (this.mask[i]) n++;
		return n;
	}

	// Returns true when a continuous parent coordinate falls inside the mask.
	containsCoarse(cx_cont, cy_cont) {
		if (!Number.isFinite(cx_cont) || !Number.isFinite(cy_cont)) return false;
		if (cx_cont < this.cx0 || cy_cont < this.cy0 || cx_cont >= this.cx1 || cy_cont >= this.cy1) return false;
		return this._maskAt(Math.floor(cx_cont), Math.floor(cy_cont));
	}

	// Bilinear interpolation of fine-grid velocity at a coordinate in the PARENT's cell space.
	// Delegates to the finest child disk that contains the point.
	getVelocityAt(cx_cont, cy_cont) {
		if (!Number.isFinite(cx_cont) || !Number.isFinite(cy_cont) ||
		    !Number.isFinite(this.cx0) || !Number.isFinite(this.cy0)) {
			return { x: 0, y: 0 };
		}
		const fi_f = fineIndex(this.cx0, cx_cont);
		const fj_f = fineIndex(this.cy0, cy_cont);
		if (!Number.isFinite(fi_f) || !Number.isFinite(fj_f)) return { x: 0, y: 0 };
		const child = this._finestChild(fi_f, fj_f);
		if (child) return child.getVelocityAt(fi_f, fj_f);
		const fi0 = Math.max(1, Math.min(this.width  - 2, Math.floor(fi_f)));
		const fj0 = Math.max(1, Math.min(this.height - 2, Math.floor(fj_f)));
		const fi1 = Math.min(this.width  - 2, fi0 + 1);
		const fj1 = Math.min(this.height - 2, fj0 + 1);
		const hf = fi_f - fi0;
		const vf = fj_f - fj0;
		const c00 = latticeCell(this.cells, this.width, this.height, fi0, fj0);
		const c10 = latticeCell(this.cells, this.width, this.height, fi1, fj0);
		const c01 = latticeCell(this.cells, this.width, this.height, fi0, fj1);
		const c11 = latticeCell(this.cells, this.width, this.height, fi1, fj1);
		if (!c00 || !c10 || !c01 || !c11) return { x: 0, y: 0 };
		const vx = c00.ux*(1-hf)*(1-vf) + c10.ux*hf*(1-vf) + c01.ux*(1-hf)*vf + c11.ux*hf*vf;
		const vy = c00.uy*(1-hf)*(1-vf) + c10.uy*hf*(1-vf) + c01.uy*(1-hf)*vf + c11.uy*hf*vf;
		if (!Number.isFinite(vx) || !Number.isFinite(vy)) return { x: 0, y: 0 };
		return { x: vx / 4, y: vy / 4 };
	}

	_finestChild(cx, cy) {
		let best = null;
		let bestLevel = 0;
		for (const child of this.domains) {
			const level = child.levelAt(cx, cy);
			if (level > 0 && level >= bestLevel) { best = child; bestLevel = level; }
		}
		return best;
	}

	// Apply an energy impulse at a coordinate in the PARENT's cell space.
	// Delegates to the finest child disk that contains the point, then spreads
	// the share bilinearly onto the fine nodes around the sample. The impulse
	// is stored and added once per fine substep. It is not applied here: an
	// immediate setEquil stacked on top of the per-substep kicks and wiped f_neq.
	applyEnergyAt(cx_cont, cy_cont, fx, fy) {
		if (!Number.isFinite(cx_cont) || !Number.isFinite(cy_cont)) return;
		if (!Number.isFinite(fx) || !Number.isFinite(fy)) return;
		const fi_f = fineIndex(this.cx0, cx_cont);
		const fj_f = fineIndex(this.cy0, cy_cont);
		const child = this._finestChild(fi_f, fj_f);
		if (child) { child.applyEnergyAt(fi_f, fj_f, fx, fy); return; }
		const self = this;
		depositBilinear(fi_f, fj_f, fx, fy,
			(i, j) => self._canTakeForce(i, j),
			(i, j, sx, sy) => { self.pendingInjections.push({ fi: i, fj: j, fx: sx, fy: sy }); });
	}

	_canTakeForce(fi, fj) {
		if (!this._isFluid(fi, fj)) return false;
		const cell = latticeCell(this.cells, this.width, this.height, fi, fj);
		if (!cell || cell.barrier) return false;
		// A child owns this node and overwrites it on restriction. The sample
		// that belongs on the child is delegated before this; a bilinear corner
		// that merely spills onto the child would be wiped.
		for (let c = 0; c < this.domains.length; c++) {
			if (this.domains[c]._maskAt(fi, fj)) return false;
		}
		// The rim streams into a ghost, and the ghost is replaced from the parent
		// at the end of the step. A kick there would leave the integral. One cell
		// in from the rim stays on nodes this level still owns.
		for (let dj = -1; dj <= 1; dj++) {
			for (let di = -1; di <= 1; di++) {
				if (di === 0 && dj === 0) continue;
				if (!this._isFluid(fi + di, fj + dj)) return false;
				const n = latticeCell(this.cells, this.width, this.height, fi + di, fj + dj);
				if (!n || n.barrier) return false;
			}
		}
		return true;
	}

	// Every pending injection, once per fine substep. On sim-core
	// (src/sim-core-wasm.js applyInjections) the same kicks in the same order
	// run in sim-core/src/force.rs; the tallies come back as counts.
	_applyInjections() {
		const list = this.pendingInjections;
		if (!list.length) return;
		if (this._amr && this._lat) {
			if (!this._injUploaded) {
				this._amr.putInjections(list);
				if (this._lvlRoot && this._lvlRoot._inStep) this._injUploaded = true;
			}
			const n = this._amr.applyInjections(this._lat, this.dx);
			if (n) {
				let p = this;
				while (p.parent) p = p.parent;
				p.forceApplies = (p.forceApplies || 0) + n;
				p.capHits = (p.capHits || 0) + this._amr.caps;
			}
			return;
		}
		for (const inj of list) {
			this._applyForceFineCell(inj.fi, inj.fj, inj.fx, inj.fy);
		}
	}

	// Once per fine substep. The stored (fx, fy) is this node's share of the
	// coarse-cell impulse. This level takes 1/dx substeps, and a node stands
	// for area dx², so multiplying by 1/dx deposits physical momentum equal
	// to that share. 1/dx² per substep was the old overshoot (8× on level 1,
	// 64× on level 2). A cell that is already fast — the barrier jet at wind
	// 25 — does not take the full spike; that is what collapsed its density.
	_applyForceFineCell(fi, fj, fx, fy) {
		const cell = latticeCell(this.cells, this.width, this.height, fi, fj);
		if (!cell || cell.barrier) return;
		let s = 1 / this.dx;
		let capped = false;
		const speed = DMath.hypot(cell.ux, cell.uy);
		if (speed > 0.32) {
			s *= 0.32 / speed;
			capped = true;
		}
		this._tallyForce(capped);
		addMomentum(cell, fx * s, fy * s);
	}

	// capHits counts kicks that the 0.32 safety net scaled down. The counter
	// lives on the root lattice so a nested disk and the test see one total.
	_tallyForce(capped) {
		let p = this;
		while (p.parent) p = p.parent;
		p.forceApplies = (p.forceApplies || 0) + 1;
		if (capped) p.capHits = (p.capHits || 0) + 1;
	}

}


// Outer staircase of the union of masks at one refinement depth.
// Overlapping boats share cells, so the edge between them is dropped and one
// outline remains. Boats that do not touch keep a separate island each.
// Cells are keyed in root-grid units of this level's parent span (dx*2:
// 1 on level 1, 1/2 on level 2) so two windows agree on the same coarse cell.
export function unionMaskBorderLines(domains, boltzmann) {
	const toWorld = (cx, cy) => ({
		x: (cx - boltzmann.width  / 2) / boltzmann.resolution,
		y: (cy - boltzmann.height / 2) / boltzmann.resolution,
	});
	const groups = new Map();
	for (const domain of domains) {
		if (!domain) continue;
		const span = domain.dx * 2;
		if (!(span > 0)) continue;
		const bucket = span.toFixed(6);
		if (!groups.has(bucket)) groups.set(bucket, []);
		groups.get(bucket).push(domain);
	}
	const segs = [];
	for (const group of groups.values()) {
		const occupied = new Map();
		for (const domain of group) {
			const span = domain.dx * 2;
			const visit = (cx, cy) => {
				const rx = Math.round(domain._rootX(cx) / span);
				const ry = Math.round(domain._rootY(cy) / span);
				const key = rx + ',' + ry;
				if (occupied.has(key)) return;
				occupied.set(key, {
					rx, ry,
					x0: domain._rootX(cx),
					y0: domain._rootY(cy),
					x1: domain._rootX(cx + 1),
					y1: domain._rootY(cy + 1),
				});
			};
			if (!domain.mask) {
				for (let cy = domain.cy0; cy < domain.cy1; cy++) {
					for (let cx = domain.cx0; cx < domain.cx1; cx++) visit(cx, cy);
				}
			} else {
				const cw = domain.cx1 - domain.cx0;
				for (let ly = 0; ly < domain.cy1 - domain.cy0; ly++) {
					for (let lx = 0; lx < cw; lx++) {
						if (domain.mask[lx + ly * cw] !== 1) continue;
						visit(domain.cx0 + lx, domain.cy0 + ly);
					}
				}
			}
		}
		const edge = (xa, ya, xb, yb) => {
			const p = toWorld(xa, ya);
			const q = toWorld(xb, yb);
			segs.push({ x1: p.x, y1: p.y, x2: q.x, y2: q.y, dim: true });
		};
		for (const cell of occupied.values()) {
			if (!occupied.has((cell.rx) + ',' + (cell.ry + 1))) edge(cell.x0, cell.y1, cell.x1, cell.y1);
			if (!occupied.has((cell.rx) + ',' + (cell.ry - 1))) edge(cell.x0, cell.y0, cell.x1, cell.y0);
			if (!occupied.has((cell.rx + 1) + ',' + cell.ry)) edge(cell.x1, cell.y0, cell.x1, cell.y1);
			if (!occupied.has((cell.rx - 1) + ',' + cell.ry)) edge(cell.x0, cell.y0, cell.x0, cell.y1);
		}
	}
	return segs;
}


// Owner→non-owner copy on the coincident fluid nodes of two same-depth grids.
function coveredByChild(d, fi, fj) {
	for (let i = 0; i < d.domains.length; i++) if (d.domains[i]._maskAt(fi, fj)) return true;
	return false;
}
// sim-core field indices of f0..fSW, rho, ux, uy (src/sim-core-wasm.js FIELDS).
const SYNC_FIELDS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 17, 18, 19];

function syncPair(ea, eb) {
	const A = ea.d, B = eb.d;
	if (A.dx !== B.dx) return;
	const dx = A.dx;
	// Root coordinate of node fi is cx0_root + (fi − 2)·dx.
	const ox = Math.round((A.cx0_root - B.cx0_root) / dx);
	const oy = Math.round((A.cy0_root - B.cy0_root) / dx);
	const i0 = Math.max(0, -ox), i1 = Math.min(A.width, B.width - ox);
	const j0 = Math.max(0, -oy), j1 = Math.min(A.height, B.height - oy);
	if (!(i1 > i0 && j1 > j0)) return;
	const aLater = ea.order > eb.order;
	// sim-core (tree.rs sync_pair): the same loop, owner rule and barrier test.
	if (A._lat && B._lat && A._amr && B._amr) {
		const words = [];
		if (amrTreeWords(A, words) && amrTreeWords(B, words)) {
			A._amr.syncPair(words, A._lat, B._lat, ox, oy, aLater);
			return;
		}
	}
	for (let fj = j0; fj < j1; fj++) {
		for (let fi = i0; fi < i1; fi++) {
			if (!A._isFluid(fi, fj)) continue;
			const gi = fi + ox, gj = fj + oy;
			if (!B._isFluid(gi, gj)) continue;
			const ca = coveredByChild(A, fi, fj), cb = coveredByChild(B, gi, gj);
			const aOwns = ca !== cb ? ca : aLater;
			if (A._lat && B._lat) {
				const ka = fi + fj * A.width, kb = gi + gj * B.width;
				const sl = aOwns ? A._lat : B._lat, dl = aOwns ? B._lat : A._lat;
				const ks = aOwns ? ka : kb, kd = aOwns ? kb : ka;
				if (sl.barrier[ks] !== 0 || dl.barrier[kd] !== 0) continue;
				for (let q = 0; q < SYNC_FIELDS.length; q++) dl.v[SYNC_FIELDS[q]][kd] = sl.v[SYNC_FIELDS[q]][ks];
				continue;
			}
			const src = aOwns ? A.cells[fi + fj * A.width] : B.cells[gi + gj * B.width];
			const dst = aOwns ? B.cells[gi + gj * B.width] : A.cells[fi + fj * A.width];
			if (src.barrier || dst.barrier) continue;
			dst.f0 = src.f0; dst.fN = src.fN; dst.fS = src.fS; dst.fE = src.fE; dst.fW = src.fW;
			dst.fNE = src.fNE; dst.fNW = src.fNW; dst.fSE = src.fSE; dst.fSW = src.fSW;
			dst.rho = src.rho; dst.ux = src.ux; dst.uy = src.uy;
		}
	}
}

export class Boltzmann {

	// painter: optional client-side FieldPainter (fieldPainter.js). The engine
	// calls painter.resize(this) after a rebuild and painter.paint(this) after
	// each lattice step; without one (Node, server, tests) nothing is painted.
	constructor(width, height, resolution, direction, speed, painter) {

		this.painter = painter;
		// Root lattice backend (src/sim-backend.js): null = JS cells.
		this.rootBackend = getRootBackend();
		this._lat = null;
		// Fine-grid kicks that the 0.32 speed cap scaled down, and the kicks it saw.
		this.capHits = 0;
		this.forceApplies = 0;

		// Map size in world units. The lattice is built from these and the
		// resolution, so setResolution can rebuild it in place.
		this.worldWidth = width;
		this.worldHeight = height;
		this.barriersOn = false;

		this.direction = direction + 180;

		this.step_ready = false;
		this.t_delta = 0;
		this.field_ms = 0;
		// ~1 s moving average of per-level time and updates per tick (perf panel).
		this.levelPerf = new LevelPerf();

		// windMps is the true wind in m/s (world units are metres). The
		// lattice inlet U (cells per lattice step) is windMps · Δt / Δx with
		// Δt = 1 / (30 · stepsPerFrame) s and Δx = cellSize m, i.e.
		// windMps / (30 · velScale) (see _latticeU), so a given m/s is the same
		// physical wind on every setting. The 1 m Default here: Δx 1, Δt 1/30.
		this.windMps = speed;
		this.speed = speed / FRAME_HZ;

		// Kinematic viscosity in lattice units. ω_c = 1/(3ν + 1/2) and, on each
		// refined level, ω_f = 2ω_c/(4 − ω_c) (Eq. 24). The Eq. 29/30 factors are
		// ω_c/(2ω_f) and its reciprocal, so they follow this constant.
		//
		// 0.020 (τ = 0.56) is enough for open water at the default UI wind of 15
		// (lattice U = wind/100 = 0.15). The centre barrier at UI wind 25
		// (U = 0.25, Ma ≈ 0.43, local |u| ≈ 0.47 beside the cylinder) diverges
		// near frame 700: the street reaches the Dirichlet frame and the field
		// fills with a cell-scale alternation of freestream and near-zero speed.
		// 0.021 still diverges, around frame 1200. 0.025 (τ = 0.575) stays
		// bounded past 3000 frames, the upstream neighbour-difference of speed
		// stays under 5e-4, and a probe in the near wake still oscillates, so
		// the street is not smeared out. A lattice-speed cap would also drop
		// the Mach number, but it would rescale every wind the boats feel
		// unless the sail coupling moved with it. TRT would damp ghost modes;
		// the checkerboard correlation is already ~0 until the blowup, and the
		// coarse-fine rescaling above is the BGK one.
		//
		// Coarser root grids (setResolution) keep this lattice ν and the lattice
		// inlet speed U. See setResolution for what that means physically.
		this.baseNu = 0.025;
		// Boat refinement layout read by domainTrack.amrParams: 'auto' (finest
		// disk + grading shells + curl, the default) or 'fixed' (per-level rings).
		this.amrMode = 'auto';
		// Boat refinement stack (sim-modes.js defaults; null = full stack / level radius).
		this.maxLevel = Boltzmann.defaultRefine.maxLevel;
		this.boatRefineRadius = Boltzmann.defaultRefine.boatRefineRadius;
		// Refinement budget (domainTrack): target cell updates per root step,
		// Infinity = off. curlScale is the controller's τ multiplier.
		this.cellUpdateTarget = Infinity;
		this.curlScale = 1;
		this.cellLoad = 0;
		this.cellLoadRatio = 0;
		this.nu = this.baseNu;

		this._build(resolution);
		this.paintTexture();
	}

	// Allocate the root lattice for `resolution` root cells per world unit and
	// reset it to the inlet equilibrium. Domains are dropped.
	_build(resolution, stepsPerFrame) {
		if (!(resolution > 0) || !Number.isFinite(resolution)) resolution = 1;
		this.resolution = resolution;
		// World units per root cell (1, 2, 4 for the Default / x2 / x4 settings).
		this.cellSize = 1 / resolution;
		// Lattice steps per 30 Hz frame. Lattice U and ν stay fixed, so a cell
		// k times wider needs k times fewer steps for a wind feature to cross
		// the same world distance per frame (Δt_phys = k·Δt, Δx_phys = k·Δx,
		// u_phys = U·Δx/Δt unchanged). advance_frame accumulates the fraction.
		//
		// stepsPerFrame may be given explicitly ("fast wind": a 2-unit root
		// cell stepped every frame). Then Δt_phys is shorter
		// than the cell needs to keep U fixed, so the lattice runs a lower U
		// for the same physical wind. velScale = cellSize · stepsPerFrame is
		// world units per frame per unit of lattice velocity, relative to
		// Default (1 at Default / x2 / x4). Lattice U = uiSpeed / velScale and
		// the sound speed in world units is velScale times Default's, so the
		// stable wind ceiling (lattice U ≲ 0.25) is velScale × UI wind 25.
		this.stepsPerFrame = stepsPerFrame > 0 && Number.isFinite(stepsPerFrame) ? stepsPerFrame : resolution;
		this.velScale = this.cellSize * this.stepsPerFrame;
		if (this.windMps !== undefined) this.speed = this._latticeU(this.windMps);
		// Physical ν = ν_lat·Δx²/Δt ∝ ν_lat·k, so Default's physical viscosity
		// on a k-unit root cell is ν_lat = baseNu/k (matchedNu). Plain BGK at
		// 0.0125 (x2) diverges at wind 25 with the barrier, like 0.020 did at
		// Default. The root keeps ν_lat ≥ ROOT_NU_FLOOR (0.025) instead, and
		// every refined level is built from matchedNu (RefinementDomain), so
		// the boat stack and field islands run at Default's physical ν and only
		// the unrefined root stays more viscous. At Default both are 0.025.
		// In general ν_phys ∝ ν_lat · cellSize² / Δt ∝ ν_lat · cellSize² · stepsPerFrame,
		// so matchedNu = baseNu / (cellSize² · stepsPerFrame): 1/k at x2/x4,
		// 0.00625 for the 2-unit cell stepped every frame.
		this.matchedNu = (this.baseNu ?? 0.025) * Math.min(1, 1 / (this.cellSize * this.cellSize * this.stepsPerFrame));
		// Fast-wind grids run lattice U up to 0.25 on a 2 m cell, so level 1
		// (1 m cells) would sit at ν_lat 0.0125 (τ 0.5375) for a matched 0.00625
		// and the barrier diverges at UI wind 50 (2f) once a field
		// island opens. matchedNu ≥ FAST_MATCHED_NU_FLOOR keeps level 1 at
		// ν_lat ≥ 0.025, the τ Default's root is proven at, and 2f then holds
		// lattice U 0.25 like Default. Physically the boat stack is 2×
		// Default's viscosity. x2 / x4 (steps = resolution) are untouched.
		// 4f (4 m root stepped every frame) gets its own,
		// much lower floor: FAST4_NU_FLOOR (0.003125, τ 0.509) on the root and
		// the boat stack, i.e. 2× Default's physical viscosity instead of the
		// 8× (stack) / 16× (root) that the 0.0125 / 0.025 floors gave, which
		// let the 4f wake dissipate ~25-40% faster than 1 m / x4. Fully
		// matched (0.0015625) holds at UI wind 25 but diverges with the
		// barrier at UI 58 (34 kn); 0.0021 diverges at UI 100 (the 4f
		// ceiling, lattice U 0.25); 0.003125 holds there and the root runs at
		// it too. 2f keeps FAST_MATCHED_NU_FLOOR and the root floor:
		// matched ν there diverges at UI 50.
		const fast = this.stepsPerFrame > resolution;
		const fast4 = fast && this.cellSize >= 4;
		if (fast4) this.matchedNu = Math.max(this.matchedNu, FAST4_NU_FLOOR);
		else if (fast) this.matchedNu = Math.max(this.matchedNu, FAST_MATCHED_NU_FLOOR);
		this.nu = fast4 ? this.matchedNu
			: Math.max(this.matchedNu, Math.min(this.baseNu ?? 0.025, ROOT_NU_FLOOR));
		this._stepAcc = 0;

		// A map side that is not a whole number of coarse cells (75 at x2 = 37.5)
		// rounds up to whole cells. The lattice stays centred on the world origin;
		// the field plane is sized from width / resolution (latticeWorldWidth).
		this.width = Math.max(8, Math.round(this.worldWidth * resolution));
		this.height = Math.max(8, Math.round(this.worldHeight * resolution));

		// Fine refinement domains (multi-domain AMR, Lagrava §3.5).
		// Add domains via addDomain(cx0, cy0, cx1, cy1). A rebuild drops the
		// old ones, which point at the old root: free their sim-core memory.
		if (this.domains) for (const d of this.domains) d.free();
		this.domains = [];

		// Allocate root grid cells (views over a sim-core lattice when a
		// native backend is installed).
		if (this._lat) { this._lat.free(); this._lat = null; }
		if (this.rootBackend) this._lat = this.rootBackend.createRootLattice(this.width, this.height);
		this.cells = new Array(this.width * this.height);
		for (var y = 0; y < this.height; y++) {
			for (var x = 0; x < this.width; x++) {
				const k = x + y * this.width;
				this.cells[k] = this._lat ? new ViewCell(this._lat, k) : new SimulationCell();
			}
		}

		// Pre-computed list of interior cells (excludes 1-cell-wide border).
		// Used by collideAndStream to avoid recomputing loop bounds every step.
		this.interiorCells = [];
		for (var y = 1; y < this.height - 1; y++) {
			for (var x = 1; x < this.width - 1; x++) {
				this.interiorCells.push(this.cells[x + y * this.width]);
			}
		}
		// Full interior set before any domain exclusions — used to rebuild interiorCells
		// when domains are added or moved. streamCells drops the deep interior of a
		// mask; until a domain exists it is the whole interior.
		this._allInteriorCells = [...this.interiorCells];
		this.streamCells = this.interiorCells;

		// Cache geographic neighbour references on each interior cell.
		// Coordinate convention: x increases rightward, y increases upward (math coords).
		// nbN = geographic north (y+1), nbS = geographic south (y-1), etc.
		for (var y = 1; y < this.height - 1; y++) {
			for (var x = 1; x < this.width - 1; x++) {
				const cell = this.cells[x + y * this.width];
				cell.nbN  = this.cells[x     + (y+1) * this.width]; // north  (y+1)
				cell.nbS  = this.cells[x     + (y-1) * this.width]; // south  (y-1)
				cell.nbE  = this.cells[(x+1) +  y    * this.width]; // east   (x+1)
				cell.nbW  = this.cells[(x-1) +  y    * this.width]; // west   (x-1)
				cell.nbNE = this.cells[(x+1) + (y+1) * this.width]; // NE (x+1,y+1)
				cell.nbNW = this.cells[(x-1) + (y+1) * this.width]; // NW (x-1,y+1)
				cell.nbSE = this.cells[(x+1) + (y-1) * this.width]; // SE (x+1,y-1)
				cell.nbSW = this.cells[(x-1) + (y-1) * this.width]; // SW (x-1,y-1)
			}
		}

		// Initialize barriers
		for (var y = 0; y < this.height; y++) {
			for (var x = 0; x < this.width; x++) {
				this.cells[x + y * this.width].barrier = false;
			}
		}

		if (this.painter) this.painter.resize(this);

		this.running = false;

		this.initFluid();
		if (this.barriersOn) this.setBarriers(true);
		this.startStop();
	}

	// World size the lattice covers. Equal to the map at the default
	// resolution; one rounded-up cell wider when the map is not a whole number
	// of coarse cells.
	get latticeWorldWidth() { return this.width / this.resolution; }
	get latticeWorldHeight() { return this.height / this.resolution; }

	// Rebuild the root lattice with `resolution` root cells per world unit
	// (1 = Default, 0.5 = x2 coarser, 0.25 = x4 coarser) and restart the fluid
	// from the inlet equilibrium.
	//
	// Scaling: lattice U (= UI wind / 100) and lattice ν stay as they are, and
	// the root grid takes `resolution` steps per frame. With Δx_phys and Δt_phys
	// both k = 1/resolution times larger, physical velocity u·Δx/Δt is unchanged:
	// the same UI wind is the same TWS, get_field_velocity keeps its units, and a
	// gust crosses the map in the same number of frames. Mach number and the
	// stability margin are the Default ones (U is never raised). The cost is
	// physical viscosity ν·Δx²/Δt, k times higher, so the Reynolds number of a
	// wake is k times lower: smoother, shorter streets, less fine detail.
	// Refinement levels follow the root grid (level n is 2^−n of a root cell),
	// so the finest cell near a boat is k/8 world units.
	setResolution(resolution, stepsPerFrame) {
		this._build(resolution, stepsPerFrame);
		this.capHits = 0;
		this.forceApplies = 0;
		this.step_ready = true;
		this.paintTexture();
	}

	// Work per root step: stepped cells × substeps, summed over the root and
	// every refinement grid (level n steps 2^n times per root step).
	cellUpdates() {
		let n = this.streamCells ? this.streamCells.length : 0;
		const walk = (doms, sub) => {
			for (const d of doms) {
				n += (d.streamCells ? d.streamCells.length : 0) * sub;
				if (d.domains && d.domains.length) walk(d.domains, sub * 2);
			}
		};
		walk(this.domains, 2);
		return n;
	}

	// UI wind (TWS units) → lattice inlet U on the current grid.
	setWindSpeed(mps) {
		this.windMps = mps;
		this.speed = this._latticeU(mps);
	}

	// True wind m/s → lattice U: m/s · Δt / Δx, Δt = 1/(30 · stepsPerFrame) s,
	// Δx = cellSize m. Equals the old UI-wind rule uiWind/100/velScale with
	// uiWind = m/s / 0.3.
	_latticeU(mps) {
		return mps / (FRAME_HZ * this.cellSize * this.stepsPerFrame);
	}

	// Lattice steps the next advance_frame call will run.
	stepsDueThisFrame() {
		return Math.floor(this._stepAcc + this.stepsPerFrame + 1e-9);
	}

	// One 30 Hz frame: run the lattice steps this frame owes (1 at Default,
	// one every 2nd / 4th frame at x2 / x4). Sail kicks applied on a frame with
	// no step stay on the populations (root) or in pendingInjections (fine)
	// until the next step, so no momentum is dropped. Returns steps run.
	advance_frame() {
		this._stepAcc += this.stepsPerFrame;
		let n = 0;
		this._lvlMsTick = [];
		this._lvlUpdTick = [];
		let fieldMs = 0;
		while (this._stepAcc >= 1 - 1e-9 && n < 8) {
			this._stepAcc -= 1;
			this.physics_model_step();
			fieldMs += this.field_ms;
			n++;
		}
		if (this._stepAcc < 1e-9) this._stepAcc = 0;
		if (n === 0) this.field_ms = 0;
		this.levelPerf.tick(this._lvlMsTick, this._lvlUpdTick, fieldMs);
		return n;
	}

	// Per-level cell updates and time this tick (the last advance_frame), not
	// smoothed. Sums of updates equal cellUpdates() × steps run.
	levelTick() { return { ms: this._lvlMsTick || [], updates: this._lvlUpdTick || [] }; }

	// Add a rectangular fine refinement domain in coarse grid coordinates.
	// cx0, cy0: top-left corner; cx1, cy1: bottom-right corner (exclusive).
		// The overlap ring stays in streamCells. The deep interior does not.
	addDomain(cx0, cy0, cx1, cy1) {
		const box = normalizeDomainBox(cx0, cy0, cx1, cy1);
		if (!box) return;
		this.domains.push(new RefinementDomain(this, box.cx0, box.cy0, box.cx1, box.cy1));
		this._rebuildInteriorCells();
	}

	// Replace domain `index`, or append if it does not exist yet. A boat that has
	// left the window uses this once; sliding the old disk across the map leaves
	// its outline behind. Index -1 is refused so it cannot land on `domains[-1]`.
	replaceDomain(index, cx0, cy0, cx1, cy1) {
		const box = normalizeDomainBox(cx0, cy0, cx1, cy1);
		if (!box || !Number.isInteger(index) || index < 0) return null;
		const domain = new RefinementDomain(this, box.cx0, box.cy0, box.cx1, box.cy1);
		const old = index < this.domains.length ? this.domains[index] : null;
		if (index < this.domains.length) this.domains[index] = domain;
		else this.domains.push(domain);
		// The replaced window is gone: release its sim-core memory now.
		if (old && !this.domains.includes(old)) old.free();
		this._rebuildInteriorCells();
		return domain;
	}

	// Slide domain `index` by (dcx, dcy) coarse cells. In place: level-2 children are carried.
	shiftDomain(index, dcx, dcy) {
		const d = this.domains[index];
		if (!d) return;
		d.shiftBy(this, dcx, dcy);
		this._rebuildInteriorCells();
	}

	// Translate a domain onto (cx0, cy0) one coarse cell at a time, keeping its size.
	// A different width or height is ignored so a nested grid is never dropped.
	moveDomain(index, cx0, cy0, cx1, cy1) {
		const box = normalizeDomainBox(cx0, cy0, cx1, cy1);
		const d = this.domains[index];
		if (!box || !d) return;
		cx0 = box.cx0; cy0 = box.cy0; cx1 = box.cx1; cy1 = box.cy1;
		if ((cx1 - cx0) !== (d.cx1 - d.cx0) || (cy1 - cy0) !== (d.cy1 - d.cy0)) return;
		let guard = Math.abs(cx0 - d.cx0) + Math.abs(cy0 - d.cy0) + 2;
		while ((d.cx0 !== cx0 || d.cy0 !== cy0) && guard-- > 0) {
			const dcx = Math.sign(cx0 - d.cx0);
			const dcy = Math.sign(cy0 - d.cy0);
			const ox = d.cx0, oy = d.cy0;
			d.shiftBy(this, dcx, dcy);
			if (d.cx0 === ox && d.cy0 === oy) break;
		}
		this._rebuildInteriorCells();
	}

	// Deep interior of a mask is not collided: Palabos removes coarseDomain.enlarge(-1).
	// The overlap ring (a masked site with a non-masked 4-neighbour) stays, so the
	// node just outside pulls the post-collision fine-corrected state. Restriction
	// at the end of the step replaces that ring, and also writes a sampling copy
	// under the patch that does not participate in the next stream.
	_rebuildInteriorCells() {
		const words = [];
		if (this._lat && amrListWords(this.domains, words)) {
			// sim-core: the same two lists, and the root kernel mask.
			const r = this._lat.rootStream(words);
			const cells = this.cells;
			const stream = lazyCells(cells, r.stream);
			const interior = lazyCells(cells, r.interior);
			this.streamCells = stream;
			this.interiorCells = interior;
			this._lat.adoptMask(stream);
			return;
		}
		const covered = (x, y) => {
			for (let i = 0; i < this.domains.length; i++) {
				if (this.domains[i]._maskAt(x, y)) return true;
			}
			return false;
		};
		const stream = [];
		const interior = [];
		for (let y = 1; y < this.height - 1; y++) {
			for (let x = 1; x < this.width - 1; x++) {
				const cell = this.cells[x + y * this.width];
				const on = covered(x, y);
				const deep = on && covered(x - 1, y) && covered(x + 1, y) && covered(x, y - 1) && covered(x, y + 1);
				if (!deep) stream.push(cell);
				if (!on) interior.push(cell);
			}
		}
		this.streamCells = stream;
		this.interiorCells = interior;
	}

	// Enable or disable a circular barrier obstacle at the grid centre.
	// Radius is in coarse cells; fine domains pick up the flag via their constructor.
	setBarriers(enabled) {
		this.barriersOn = !!enabled;
		const cx = this.width  / 2;
		const cy = this.height / 2;
		// Radius 6 world units: 6 root cells at the default resolution, and the
		// same world size on a coarser root grid.
		const r = 6 * this.resolution;
		const r2 = r * r;
		for (let y = 0; y < this.height; y++) {
			for (let x = 0; x < this.width; x++) {
				const dx = x - cx, dy = y - cy;
				this.cells[x + y * this.width].barrier = enabled && (dx*dx + dy*dy <= r2);
			}
		}
		// Windows already on the lattice copied the flag at construction. A
		// toggle has to reach them too, parent before child, or the refined
		// obstacle streams through and the waves never form.
		const refresh = (parent, domains) => {
			for (let i = 0; i < domains.length; i++) {
				domains[i]._refreshBarriers(parent);
				refresh(domains[i], domains[i].domains);
			}
		};
		refresh(this, this.domains);
	}

	// Initialize all cells to global equilibrium at the configured wind velocity.
	// Eq. 3: sets f_i = f_i^eq(rho=1, u=u_wind) everywhere.
	initFluid() {
		const hspeed = DMath.cos(this.direction / 180 * Math.PI) * this.speed;
		const vspeed = DMath.sin(this.direction / 180 * Math.PI) * this.speed;

		// Amazingly, if I nest the y loop inside the x loop, Firefox slows down by a factor of 20
		for (var y = 0; y < this.height; y++) {
			for (var x = 0; x < this.width; x++) {
				this.cells[x + y * this.width].setEquil(hspeed, vspeed, 1);
				this.cells[x + y * this.width].setCurl(0.0);
			}
		}
	}

	// Refill every fluid cell, root and every refinement level, with the
	// equilibrium at the current inlet wind (direction, speed), keeping the
	// grids, masks and barriers. Wakes, curl and gust flow are wiped. Used when
	// the base-wind schedule starts (Sim windSchedule) so the field starts at
	// the scheduled wind. Fine levels share the lattice velocity units.
	refillUniform() {
		const hspeed = DMath.cos(this.direction / 180 * Math.PI) * this.speed;
		const vspeed = DMath.sin(this.direction / 180 * Math.PI) * this.speed;
		const fill = (cells) => {
			for (let k = 0; k < cells.length; k++) {
				const c = cells[k];
				if (!c || c.barrier) continue;
				c.setEquil(hspeed, vspeed, 1);
				c.setCurl(0.0);
			}
		};
		const walk = (doms) => {
			for (const d of doms || []) { fill(d.cells); walk(d.domains); }
		};
		fill(this.cells);
		walk(this.domains);
	}

	// Function to start or pause the simulation:
	startStop() {
		this.running = !this.running;
		if (this.running) {
			this.physics_model_step();
		}
	}

	// Simulate function executes a bunch of steps and then schedules another call to itself:
	physics_model_step() {

		const t_start = new Date();
		const field_t0 = performance.now();
		this._inStep = true;
		function resetInjFlags(domains) {
			for (const d of domains) { d._injUploaded = false; resetInjFlags(d.domains); }
		}
		resetInjFlags(this.domains);

		// Eq. 10: omega_c = 1 / (3*nu + 0.5)  (coarse grid relaxation frequency)
		// Eq. 24 (Lagrava): omega_f = 2*omega_c / (4 - omega_c)  (fine grid, per domain)
		const omega_c = 1 / (3 * this.nu + 0.5);

		// Section 3.5 (Lagrava): save t-state ghost boundaries BEFORE the coarse step,
		// so sub-step 1 of each domain can use the correct t-state (temporal interpolation).
		// Level-1 t-state snapshots are timed as level-1 work.
		this._childMs = 0;
		const timing = this.levelTiming !== false && this._lvlMsTick;
		for (let d = 0; d < this.domains.length; d++) {
			const t0 = timing ? perfNow() : 0;
			this.domains[d].saveCoarseBoundary(this);
			if (timing) { const dt = perfNow() - t0; this._lvlMsTick[1] = (this._lvlMsTick[1] || 0) + dt; this._childMs += dt; }
		}

		// 1 coarse step (Eq. 15→16→bounce-back→consolidate→boundary).
		// Deep covered nodes are absent. The overlap ring collides from the
		// previous restriction and streams outward; averageToCoarse then
		// replaces that ring from the fine grid.
		if (!this._lat || !this._lat.step(this.streamCells, omega_c)) this.collideAndStream(this.streamCells, omega_c);
		this.setBoundaries();

		if (this._lvlUpdTick) this._lvlUpdTick[0] = (this._lvlUpdTick[0] || 0) + this.streamCells.length;
		for (let d = 0; d < this.domains.length; d++) {
			const dom = this.domains[d];
			if (!timing) { dom.step(this); continue; }
			const t0 = perfNow();
			dom._childMs = 0;
			dom.step(this);
			const dt = perfNow() - t0;
			this._lvlMsTick[1] = (this._lvlMsTick[1] || 0) + dt - dom._childMs;
			this._childMs += dt;
		}
		this._syncBoatOverlaps();

		// Clear pending injections for all domains after all sub-steps are done.
		// Must happen here (not inside step()) so recursive child calls at any level
		// still see the injections when they run their own sub-steps.
		function clearInjections(domains) {
			for (const d of domains) { d.pendingInjections.length = 0; d._injUploaded = false; clearInjections(d.domains); }
		}
		clearInjections(this.domains);
		this._inStep = false;

		this.computeCurl();

		this.t_delta = new Date() - t_start;
		// Field iteration only (sub-steps, coupling, curl); paintTexture is excluded.
		this.field_ms = performance.now() - field_t0;
		// Root level: everything in this step not spent inside a refinement grid
		// (root collide/stream, boundaries, boat-overlap sync, curl).
		if (timing) this._lvlMsTick[0] = (this._lvlMsTick[0] || 0) + this.field_ms - this._childMs;
		this.step_ready = true;

		this.paintTexture();
	}

	// Two boats' grids at the same depth step independently (depth-first per
	// boat). Where their fluid nodes coincide, the non-owner takes the owner's
	// populations after every root step, so both carry one flow and a wake
	// made in one boat's grid reaches the other's. Same-depth grids share one
	// global lattice (every level halves its parent, origins on parent nodes),
	// so coincident nodes map by an integer offset. Owner: the grid refined
	// further at that node (it holds the restriction of the finer flow), else
	// the later boat, as in _ownsWrite. Field islands never overlap a boat
	// mask and are skipped. One boat: nothing to do (Default scenario 0 is
	// unchanged).
	_syncBoatOverlaps() {
		const roots = [];
		for (let i = 0; i < this.domains.length; i++) if (this.domains[i].disk) roots.push(this.domains[i]);
		if (roots.length < 2 || this.syncOverlaps === false) return;
		let level = roots.map((d, order) => ({ d, order }));
		while (level.length > 1) {
			for (let a = 0; a < level.length; a++) {
				for (let b = a + 1; b < level.length; b++) syncPair(level[a], level[b]);
			}
			const next = [];
			for (const e of level) for (const c of e.d.domains) next.push({ d: c, order: e.order });
			level = next;
		}
	}

	// Delegates to the module-level collideAndStream function (defined before RefinementDomain).
	// Kept as a method so existing call sites on Boltzmann instances continue to work.
	collideAndStream(cells, omega) { collideAndStream(cells, omega); }

	// Enforce Dirichlet inlet/outlet BCs on all four edges: f_i = f_i^eq(rho=1, u=u_wind).
	// Eq. 3: equilibrium distribution used to prescribe the boundary state each step.
	setBoundaries() {
		// sim-core computes the edge velocity with its DMath port (dmath.rs).
		if (this._lat && this._lat.setBoundariesDir(this.direction, this.speed)) return;
		const hspeed = DMath.cos(this.direction / 180 * Math.PI) * this.speed;
		const vspeed = DMath.sin(this.direction / 180 * Math.PI) * this.speed;
		if (this._lat) { this._lat.setBoundaries(hspeed, vspeed); return; }

		for (var x = 0; x < this.width; x++) {
			this.cells[x + 0                     * this.width].setEquil(hspeed, vspeed, 1);
			this.cells[x + (this.height-1)        * this.width].setEquil(hspeed, vspeed, 1);
		}
		for (var y = 1; y < this.height - 1; y++) {
			this.cells[0                + y * this.width].setEquil(hspeed, vspeed, 1);
			this.cells[(this.width - 1) + y * this.width].setEquil(hspeed, vspeed, 1);
		}
	}

	// Finest disk that covers this parent coordinate. Same level: the later
	// domain wins, matching _ownsWrite. See the overlap rule on RefinementDomain.
	_finestDomain(cx, cy) {
		let best = null;
		let bestLevel = 0;
		for (let d = 0; d < this.domains.length; d++) {
			const level = this.domains[d].levelAt(cx, cy);
			if (level > 0 && level >= bestLevel) { best = this.domains[d]; bestLevel = level; }
		}
		return best;
	}

	// Finest refinement depth covering this root-cell coordinate. 0 is the root grid.
	_finestLevel(cx, cy) {
		let level = 0;
		for (let d = 0; d < this.domains.length; d++) {
			const lv = this.domains[d].levelAt(cx, cy);
			if (lv > level) level = lv;
		}
		return level;
	}

	// World length of one cell on the finest level at this point.
	// Root dx is 1 coarse cell; level n is 2^(−n). Dividing by the root
	// resolution puts that in world units (½, ¼, ⅛ at resolution 1).
	_worldStepAt(wx, wy) {
		const cx = this.width / 2 + wx * this.resolution;
		const cy = this.height / 2 + wy * this.resolution;
		const level = this._finestLevel(cx, cy);
		const dx = level === 0 ? 1 : DMath.pow(2, -level);
		return dx / this.resolution;
	}

	_rootCanTake(i, j) {
		if (i < 1 || j < 1 || i > this.width - 2 || j > this.height - 2) return false;
		const cell = this.cells[i + j * this.width];
		if (!cell || cell.barrier) return false;
		// A refined mask overwrites this cell from the fine grid. Weight that
		// would have landed here is given to the root corners the mask does not cover.
		for (let d = 0; d < this.domains.length; d++) {
			if (this.domains[d]._maskAt(i, j)) return false;
		}
		return true;
	}

	// Apply a force vector (fx, fy) at world position (wx, wy).
	// Inside a refined disk the share goes to the finest level. applyEnergyAt
	// spreads it bilinearly across the fine nodes around the sample and scales
	// by 1/dx per substep, so the physical momentum matches the share and the
	// speed plot reads the fine field. Outside any disk the root nodes around
	// the sample take the same bilinear weights, once.
	// opts.dropIfBlocked: a sample whose four root corners cannot take force
	// is dropped (no nearest-ring redistribution). Used by gust kernels.
	apply_energy(wx, wy, fx, fy, opts) {
		if (this._lat && this._lat.deposit && this._depositNative(0, [wx, wy, fx, fy], !!(opts && opts.dropIfBlocked))) return;
		if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(fx) || !Number.isFinite(fy)) return;
		const cx_cont = this.width/2  + wx * this.resolution;
		const cy_cont = this.height/2 + wy * this.resolution;
		const best = this._finestDomain(cx_cont, cy_cont);
		if (best) { best.applyEnergyAt(cx_cont, cy_cont, fx, fy); return; }
		const self = this;
		depositBilinear(cx_cont, cy_cont, fx, fy,
			(i, j) => self._rootCanTake(i, j),
			(i, j, sx, sy) => self.apply_force_to_cell(i, j, sx, sy),
			!!(opts && opts.dropIfBlocked));
	}

	// Distribute a total force (fx, fy) evenly along a world-space line segment.
	// The step is one cell of the finest level covering the sample, so a sail
	// inside level 3 is sampled eight times per coarse cell and a sail on the
	// root grid once. Each sample's share is the fraction of the segment it
	// covers. A step that would cross into another level stops on the boundary,
	// so the pieces tile the segment: no gap and no double count.
	apply_energy_segment(x0, y0, x1, y1, fx, fy) {
		if (this._lat && this._lat.deposit && this._depositNative(1, [x0, y0, x1, y1, fx, fy], false)) return;
		if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
		if (!Number.isFinite(fx) || !Number.isFinite(fy)) return;
		const dx = x1 - x0;
		const dy = y1 - y0;
		const length = Math.sqrt(dx*dx + dy*dy);
		if (!(length > 1e-9)) return;

		const ux = dx / length;
		const uy = dy / length;
		let t = 0;
		const limit = Math.ceil(length * this.resolution * 16) + 8;
		for (let n = 0; t < length - 1e-12 && n < limit; n++) {
			const remain = length - t;
			const eps = Math.min(remain * 0.5, 1e-5);
			const px = x0 + ux * (t + eps);
			const py = y0 + uy * (t + eps);
			let step = this._worldStepAt(px, py);
			if (!(step > 1e-12)) step = 1 / this.resolution;
			if (step < remain) {
				const endStep = this._worldStepAt(x0 + ux * (t + step), y0 + uy * (t + step));
				if (Math.abs(endStep - step) > step * 1e-6) {
					let lo = 0;
					let hi = step;
					for (let k = 0; k < 16; k++) {
						const mid = (lo + hi) * 0.5;
						const s = this._worldStepAt(x0 + ux * (t + mid), y0 + uy * (t + mid));
						if (Math.abs(s - step) > step * 1e-6) hi = mid;
						else lo = mid;
					}
					step = hi > 1e-8 ? hi : endStep;
				}
			}
			const actualStep = Math.min(step, remain);
			if (!(actualStep > 1e-12)) break;
			const wx = x0 + ux * (t + actualStep * 0.5);
			const wy = y0 + uy * (t + actualStep * 0.5);
			this.apply_energy(wx, wy, fx * actualStep / length, fy * actualStep / length);
			t += actualStep;
		}
	}

	// Phase 2b-4b: the deposit on sim-core (sim-core/src/deposit.rs), same
	// kicks in the same order. Root kicks are applied there; the fine kicks
	// come back and are pushed onto each window's pendingInjections. False
	// (nothing done) when some window is not on sim-core at its current
	// origin, so the JS code runs.
	_depositNative(kind, a, drop) {
		const words = [];
		const wins = [];
		if (!depListWords(this.domains, words, wins)) return false;
		const r = this._lat.deposit(kind, a, drop, this.resolution, words);
		const out = r.out;
		for (let k = 0; k < r.n; k++) {
			const o = k * 5;
			wins[out[o]].pendingInjections.push({ fi: out[o + 1], fj: out[o + 2], fx: out[o + 3], fy: out[o + 4] });
		}
		return true;
	}

	// gusts.js injectEllipticalKernel on sim-core. null: run the JS kernel.
	gustKernelNative(cx, cy, fx, fy, along, cross, alongSigma, crossSigma, scale) {
		if (!(this._lat && this._lat.deposit)) return null;
		const words = [];
		const wins = [];
		if (!depListWords(this.domains, words, wins)) return null;
		const r = this._lat.deposit(2, [cx, cy, fx, fy, along.x, along.y, cross.x, cross.y, alongSigma, crossSigma, scale], false, this.resolution || 1, words);
		const out = r.out;
		for (let k = 0; k < r.n; k++) {
			const o = k * 5;
			wins[out[o]].pendingInjections.push({ fi: out[o + 1], fj: out[o + 2], fx: out[o + 3], fy: out[o + 4] });
		}
		return r.r;
	}

	// Phase 3: batched sail/force segment deposit. Preserves exact input order
	// and falls back to per-segment apply_energy_segment when not on sim-core.
	// Accepts an array of { x0, y0, x1, y1, fx, fy } or a flat Float64Array
	// with explicit count.
	apply_energy_segments(segments, count = null) {
		const isFlat = segments instanceof Float64Array;
		const n = count !== null ? count : (isFlat ? (segments.length / 6) | 0 : (segments ? segments.length : 0));
		if (!(n > 0)) return;
		if (this._lat && this._lat.depositSegments) {
			const words = [];
			const wins = [];
			if (depListWords(this.domains, words, wins)) {
				let buf;
				if (isFlat) {
					buf = segments;
				} else {
					const need = n * 6;
					if (!this._depSegBuf || this._depSegBuf.length < need) {
						let cap = this._depSegBuf ? this._depSegBuf.length : 64 * 6;
						while (cap < need) cap *= 2;
						this._depSegBuf = new Float64Array(cap);
					}
					buf = this._depSegBuf;
					for (let i = 0; i < n; i++) {
						const s = segments[i];
						const o = i * 6;
						buf[o] = s.x0; buf[o + 1] = s.y0;
						buf[o + 2] = s.x1; buf[o + 3] = s.y1;
						buf[o + 4] = s.fx; buf[o + 5] = s.fy;
					}
				}
				const r = this._lat.depositSegments(buf, n, this.resolution, words);
				const out = r.out;
				for (let k = 0; k < r.n; k++) {
					const o = k * 5;
					wins[out[o]].pendingInjections.push({ fi: out[o + 1], fj: out[o + 2], fx: out[o + 3], fy: out[o + 4] });
				}
				return;
			}
		}
		if (isFlat) {
			for (let i = 0; i < n; i++) {
				const o = i * 6;
				this.apply_energy_segment(segments[o], segments[o + 1], segments[o + 2], segments[o + 3], segments[o + 4], segments[o + 5]);
			}
		} else {
			for (let i = 0; i < n; i++) {
				const s = segments[i];
				this.apply_energy_segment(s.x0, s.y0, s.x1, s.y1, s.fx, s.fy);
			}
		}
	}

	// Phase 3: batched point energy deposit. Accepts an array of
	// { x, y, fx, fy } or a flat Float64Array [wx, wy, fx, fy, ...].
	apply_energy_batch(samples, opts = null, count = null) {
		const isFlat = samples instanceof Float64Array;
		const n = count !== null ? count : (isFlat ? (samples.length / 4) | 0 : (samples ? samples.length : 0));
		if (!(n > 0)) return;
		const drop = !!(opts && opts.dropIfBlocked);
		if (this._lat && this._lat.depositPoints) {
			const words = [];
			const wins = [];
			if (depListWords(this.domains, words, wins)) {
				let buf;
				if (isFlat) {
					buf = samples;
				} else {
					const need = n * 4;
					if (!this._depPtBuf || this._depPtBuf.length < need) {
						let cap = this._depPtBuf ? this._depPtBuf.length : 64 * 4;
						while (cap < need) cap *= 2;
						this._depPtBuf = new Float64Array(cap);
					}
					buf = this._depPtBuf;
					for (let i = 0; i < n; i++) {
						const s = samples[i];
						const o = i * 4;
						buf[o] = s.x; buf[o + 1] = s.y; buf[o + 2] = s.fx; buf[o + 3] = s.fy;
					}
				}
				const r = this._lat.depositPoints(buf, n, drop, this.resolution, words);
				const out = r.out;
				for (let k = 0; k < r.n; k++) {
					const o = k * 5;
					wins[out[o]].pendingInjections.push({ fi: out[o + 1], fj: out[o + 2], fx: out[o + 3], fy: out[o + 4] });
				}
				return;
			}
		}
		if (isFlat) {
			for (let i = 0; i < n; i++) {
				const o = i * 4;
				this.apply_energy(samples[o], samples[o + 1], samples[o + 2], samples[o + 3], opts);
			}
		} else {
			for (let i = 0; i < n; i++) {
				const s = samples[i];
				this.apply_energy(s.x, s.y, s.fx, s.fy, opts);
			}
		}
	}

	// Phase 3: ordered batch of world-space velocity samples.
	// coords: Float64Array or Array of [wx0, wy0, ...]. Writes [vx0, vy0, ...]
	// into `out` (or allocates a new Float64Array of length count * 2).
	sampleFieldVelocities(coords, out = null, count = coords ? (coords.length >>> 1) : 0) {
		const dst = out || new Float64Array(count * 2);
		if (!(count > 0)) return dst;
		if (this._lat && this._lat.sampleVelocities) {
			const words = [];
			const wins = [];
			if (depListWords(this.domains, words, wins)) {
				const view = this._lat.sampleVelocities(coords, count, this.resolution, words);
				dst.set(view);
				return dst;
			}
		}
		for (let i = 0; i < count; i++) {
			const v = this.get_field_velocity(coords[2 * i], coords[2 * i + 1]);
			dst[2 * i] = v.x;
			dst[2 * i + 1] = v.y;
		}
		return dst;
	}

	// Phase 3: ordered batch of FluidWind stencil sums centered at coords
	// ([x0, y0, ...]). Writes raw sums [vx0, vy0, ...] (before velScale and /n).
	sampleWindStencils(coords, radius = 2, step = 1, out = null, count = coords ? (coords.length >>> 1) : 0) {
		const dst = out || new Float64Array(count * 2);
		if (!(count > 0)) return dst;
		if (this._lat && this._lat.sampleWindStencils) {
			const words = [];
			const wins = [];
			if (depListWords(this.domains, words, wins)) {
				const view = this._lat.sampleWindStencils(coords, count, this.resolution, radius, step, words);
				dst.set(view);
				return dst;
			}
		}
		for (let i = 0; i < count; i++) {
			const x = coords[2 * i];
			const y = coords[2 * i + 1];
			let vx = 0, vy = 0;
			if (step > 0 && radius >= 0) {
				for (let dx = -radius; dx <= radius; dx += step) {
					for (let dy = -radius; dy <= radius; dy += step) {
						const v = this.get_field_velocity(x + dx, y + dy);
						vx += v.x;
						vy += v.y;
					}
				}
			}
			dst[2 * i] = vx;
			dst[2 * i + 1] = vy;
		}
		return dst;
	}

	// Phase 3: batched encoder grid sampling for one grid (root when dom is null,
	// else a RefinementDomain's interior). Returns { out, flags } views valid
	// until the next sim-core call, or null when not on sim-core.
	sampleEncoderGrid(dom, x0, y0, dx, w, h) {
		if (!(this._lat && this._lat.sampleGrid)) return null;
		if (dom && (!dom._lat || !dom._amr || !dom._amrGeo || dom._amrX !== dom.cx0 || dom._amrY !== dom.cy0)) return null;
		const words = [];
		const wins = [];
		if (!depListWords(this.domains, words, wins)) return null;
		return this._lat.sampleGrid(dom ? dom._lat : null, dom ? dom._amr : null, this.resolution, x0, y0, dx, w, h, words);
	}

	apply_force_to_cell(x, y, fx, fy) {
		const cell = latticeCell(this.cells, this.width, this.height, x, y);
		if (!cell || cell.barrier) return;
		addMomentum(cell, fx, fy);
	}

	get_field_velocity(worldX, worldY) {
		// NaN comparisons are all false, so a non-finite probe would skip the
		// clamp below and read cells[NaN].ux. Return a zero sample instead.
		if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) {
			return { x: 0, y: 0 };
		}
		const cx_cont = this.width/2  + worldX * this.resolution;
		const cy_cont = this.height/2 + worldY * this.resolution;
		const best = this._finestDomain(cx_cont, cy_cont);
		if (best) return best.getVelocityAt(cx_cont, cy_cont);

		// Root node x sits at continuous coordinate x, the convention the
		// refined levels (fineIndex: node 2 at cx0), apply_energy
		// (depositBilinear) and boat tracking already use. The old lookup put it
		// at x + 0.5 (bilinear at x − 0.5, or the floor cell at Default), so the
		// root read was half a root cell (2 m at 4 m cells) off the refined
		// read and the force deposit. Bilinear at every resolution.
		const x = cx_cont, y = cy_cont;

		// The ±2 world-unit wind stencil (and the mouse probe) can land past the
		// outer cells. An unclamped index is undefined there — negative y underflows
		// the array, and y past the last row walks off the end (positive x wraps
		// into the next row). Pinning to the edge cell leaves in-range samples
		// unchanged: those already have floor(x) in [0, width-2].
		let x0 = Math.floor(x);
		let y0 = Math.floor(y);
		let hf = x - x0;
		let vf = y - y0;
		if (x0 < 0) { x0 = 0; hf = 0; }
		if (y0 < 0) { y0 = 0; vf = 0; }
		if (x0 > this.width - 2)  { x0 = Math.max(0, this.width  - 2); hf = 1; }
		if (y0 > this.height - 2) { y0 = Math.max(0, this.height - 2); vf = 1; }

		const x1 = x0 + 1;
		const y1 = y0;
		const x2 = x0;
		const y2 = y0 + 1;
		const x3 = x0 + 1;
		const y3 = y0 + 1;

		const s0 = (1-hf) * (1-vf);
		const s1 =   hf   * (1-vf);
		const s2 = (1-hf) *   vf;
		const s3 =   hf   *   vf;

		const cell_0 = latticeCell(this.cells, this.width, this.height, x0, y0);
		const cell_1 = latticeCell(this.cells, this.width, this.height, x1, y1);
		const cell_2 = latticeCell(this.cells, this.width, this.height, x2, y2);
		const cell_3 = latticeCell(this.cells, this.width, this.height, x3, y3);
		if (!cell_0 || !cell_1 || !cell_2 || !cell_3) return { x: 0, y: 0 };

		const vx = cell_0.ux*s0 + cell_1.ux*s1 + cell_2.ux*s2 + cell_3.ux*s3;
		const vy = cell_0.uy*s0 + cell_1.uy*s1 + cell_2.uy*s2 + cell_3.uy*s3;
		if (!Number.isFinite(vx) || !Number.isFinite(vy)) return { x: 0, y: 0 };

		return {x: vx/4, y: vy/4};
	}

	// Hand the field to the client painter, if there is one.
	paintTexture() {
		if (this.painter) this.painter.paint(this);
	}

	// Compute the curl of the macroscopic velocity field for plotting:
	computeCurl() {
		const curlGrid = (cells, w, h) => {
			for (let y = 1; y < h - 1; y++) {
				for (let x = 1; x < w - 1; x++) cells[x + y * w].calculate_curl();
			}
		};
		if (this._lat) this._lat.curl();
		else curlGrid(this.cells, this.width, this.height);
		const walk = (ds) => {
			for (const d of ds) {
				if (d._lat) d._lat.curl();
				else curlGrid(d.cells, d.width, d.height);
				walk(d.domains);
			}
		};
		walk(this.domains);
	}
}

// Refinement settings a new Boltzmann starts with (sim-modes.js defaults:
// 3 levels, 3 m finest disk). Engine tests that pin the old full stack set
// { maxLevel: null, boatRefineRadius: null } here (test/full-stack.mjs).
Boltzmann.defaultRefine = { maxLevel: DEFAULT_MAX_LEVEL, boatRefineRadius: DEFAULT_BOAT_REFINE_RADIUS };
