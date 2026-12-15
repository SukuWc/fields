// Wind speed plot colours (boltzmann.js WIND_PALETTE), default: white at the
// weakest wind, dark blue #1E3A78 in the middle, black at the strongest,
// with the default scale 2 / offset -0.1 applied to the palette position.
// Local paint (Cell.calculate_color) and the remote paint
// (FieldPainter.paintGrids) use the same palette; the other plots keep jet.
// The field texture is shown sRGB-encoded from linear bytes, so the checks
// below convert stored bytes to the colour that appears on screen.
import { Boltzmann, PALETTE, WIND_PALETTE, paletteForPlot, get_color, windSpeedIndex, WIND_DEFAULT_SCALE, WIND_DEFAULT_OFFSET } from '../src/boltzmann.js';
import { FieldPainter } from '../src/fieldPainter.js';
import { VECTOR_KIND, speedToByte } from '../src/vector-field.js';

let failures = 0;
function check(name, ok, detail = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures++;
}
const hex = (c) => '#' + [...c].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const toScreen = (v) => { const c = v / 255; return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055); };
const lum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const n = PALETTE.nColors;
const stored = (pal, i) => [pal.red[i], pal.green[i], pal.blue[i]];
const screen = (pal, i) => stored(pal, i).map(toScreen);
const near = (a, b, tol = 2.5) => a.every((v, k) => Math.abs(v - b[k]) <= tol);
const WHITE = [255, 255, 255], NAVY = [0x1e, 0x3a, 0x78], BLACK = [0, 0, 0];

check('speed plot uses the wind palette', paletteForPlot(3) === WIND_PALETTE);
check('other plots keep jet', [0, 1, 2, 4].every((p) => paletteForPlot(p) === PALETTE));
check('default scale 2, offset -0.1', WIND_DEFAULT_SCALE === 2 && WIND_DEFAULT_OFFSET === -0.1);

// The palette table itself (before scale / offset): three evenly spaced stops.
check('table: weakest end white', near(screen(WIND_PALETTE, 0), WHITE), hex(screen(WIND_PALETTE, 0)));
check('table: middle stop dark blue #1e3a78', near(screen(WIND_PALETTE, n / 2), NAVY), hex(screen(WIND_PALETTE, n / 2)));
check('table: strongest end black', near(screen(WIND_PALETTE, n), BLACK), hex(screen(WIND_PALETTE, n)));
let straight = 0;
for (let i = 0; i <= n; i++) {
  const want = i <= n / 2
    ? WHITE.map((v, k) => v + (NAVY[k] - v) * (i / (n / 2)))
    : NAVY.map((v, k) => v + (BLACK[k] - v) * ((i - n / 2) / (n / 2)));
  straight = Math.max(straight, ...screen(WIND_PALETTE, i).map((v, k) => Math.abs(v - want[k])));
}
check('table: straight on-screen blends white → #1E3A78 → black, middle stop halfway', straight <= 7, 'max deviation ' + straight.toFixed(2));
let mono = true, maxStep = 0;
for (let i = 1; i <= n; i++) {
  const a = screen(WIND_PALETTE, i - 1), b = screen(WIND_PALETTE, i);
  if (lum(b) > lum(a) + 1e-6) mono = false;
  maxStep = Math.max(maxStep, ...a.map((v, k) => Math.abs(v - b[k])));
}
check('brightness decreases monotonically from weak to strong', mono);
check('smooth: neighbouring steps differ by at most 14 per channel on screen (8-bit rounding of the dark stored bytes near black)', maxStep <= 14, 'max step ' + maxStep.toFixed(2));
check('barriers stay black', WIND_PALETTE.red[n + 1] === 0 && WIND_PALETTE.green[n + 1] === 0 && WIND_PALETTE.blue[n + 1] === 0);

// Default scale / offset: position = clamp(t × 2 − 0.1).
check('default index map: 0 → 0, quarter → 0.4, half → 0.9, ≥ 0.55 → 1', windSpeedIndex(0) === 0
  && windSpeedIndex(n / 4) === Math.round(0.4 * n) && windSpeedIndex(n / 2) === Math.round(0.9 * n)
  && windSpeedIndex(Math.round(0.55 * n)) === n && windSpeedIndex(n) === n,
  [0, n / 4, n / 2, n].map(windSpeedIndex).join(','));
const shown = (i, plot = 3) => Object.values(get_color(i, plot)).map(toScreen);
check('get_color(0, 3) shows white', near(shown(0), WHITE), hex(shown(0)));
check('get_color(n, 3) shows black', near(shown(n), BLACK), hex(shown(n)));
check('get_color clamps like before', hex(shown(-5)) === hex(shown(0)) && hex(shown(n + 50)) === hex(shown(n)));
const jet0 = stored(PALETTE, 0);
check('get_color(i, 4) still reads jet', hex(Object.values(get_color(0, 4))) === hex(jet0) && hex(Object.values(get_color(0))) === hex(jet0));

function tex(w, h) { return { image: { data: new Uint8Array(w * h * 4), width: w, height: h } }; }

// Local paint: a fresh lattice at rest paints white, a fast cell black.
{
  const bm = new Boltzmann(20, 20, 1, 0, 0, null);
  const lt = tex(bm.width * 8, bm.height * 8);
  const lp = new FieldPainter(lt, 8, () => ({ plotType: 3, contrastExp: 0 }));
  lp.resize(bm); lp.paint(bm);
  const lpx = (x, y) => { const i = (x + y * lt.image.width) * 4; return [lt.image.data[i], lt.image.data[i + 1], lt.image.data[i + 2]]; };
  const cx = Math.floor(bm.width / 2), cy = Math.floor(bm.height / 2);
  check('local paint: calm lattice → white', near(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen), WHITE), hex(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen)));
  const cell = bm.cells[cx + cy * bm.width];
  cell.ux = 1; cell.uy = 0;
  lp.paint(bm);
  check('local paint: fast cell → black', near(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen), BLACK), hex(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen)));
}

// Remote paint of a vector grid.
const t = tex(2 * 8, 1 * 8);
new FieldPainter(t, 8).paintGrids({ kind: VECTOR_KIND, rootW: 2, rootH: 1, resolution: 1, grids: [{ x0: 0, y0: 0, dx: 1, w: 2, h: 1, speed: Uint8Array.from([speedToByte(0), speedToByte(16)]) }] });
const px = (x, y) => { const i = (x + y * t.image.width) * 4; return [t.image.data[i], t.image.data[i + 1], t.image.data[i + 2]].map(toScreen); };
check('remote vector paint: 0 m/s → white', near(px(2, 2), WHITE), hex(px(2, 2)));
check('remote vector paint: 16 m/s → black', near(px(12, 2), BLACK), hex(px(12, 2)));

console.log(failures ? failures + ' failure(s)' : 'all ok');
process.exit(failures ? 1 : 0);
