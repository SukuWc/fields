// Wind speed plot colours (boltzmann.js WIND_PALETTE): grayish light blue
// at the weakest wind, dark blue at the strongest, getting steadily darker
// in between. Local paint (Cell.calculate_color) and the remote paint
// (FieldPainter.paintGrids) use the same palette; the other plots keep jet.
// The field texture is shown sRGB-encoded from linear bytes, so the checks
// below convert stored bytes to the colour that appears on screen.
import { Boltzmann, PALETTE, WIND_PALETTE, paletteForPlot, get_color, WIND_LIGHT_RGB, WIND_DARK_RGB, WIND_STORED_LIGHT_RGB, WIND_STORED_DARK_RGB } from '../src/boltzmann.js';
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
const near = (a, b, tol = 1.5) => a.every((v, k) => Math.abs(v - b[k]) <= tol);

check('speed plot uses the wind palette', paletteForPlot(3) === WIND_PALETTE);
check('other plots keep jet', [0, 1, 2, 4].every((p) => paletteForPlot(p) === PALETTE));

check('weakest wind shows grayish light blue #b8c7d6', hex(WIND_LIGHT_RGB) === '#b8c7d6' && near(screen(WIND_PALETTE, 0), WIND_LIGHT_RGB), hex(screen(WIND_PALETTE, 0)));
check('strongest wind shows dark blue #1e3a78', hex(WIND_DARK_RGB) === '#1e3a78' && near(screen(WIND_PALETTE, n), WIND_DARK_RGB, 2.5), hex(screen(WIND_PALETTE, n)));
check('stored bytes are the linear encodings', hex(stored(WIND_PALETTE, 0)) === hex(WIND_STORED_LIGHT_RGB) && hex(stored(WIND_PALETTE, n)) === hex(WIND_STORED_DARK_RGB),
  hex(WIND_STORED_LIGHT_RGB) + ' .. ' + hex(WIND_STORED_DARK_RGB));
const lo = screen(WIND_PALETTE, 0), hi = screen(WIND_PALETTE, n);
check('light end is light and desaturated (grayish)', lum(lo) > 180 && Math.max(...lo) - Math.min(...lo) < 40, 'lum ' + lum(lo).toFixed(1));
check('dark end is dark and blue (blue channel largest)', lum(hi) < 70 && hi[2] > hi[0] && hi[2] > hi[1], 'lum ' + lum(hi).toFixed(1));
check('every step is blue-ish (blue channel largest)', Array.from({ length: n + 1 }, (_, i) => screen(WIND_PALETTE, i)).every(([r, g, b]) => b >= g && b >= r));

let mono = true, maxStep = 0, straight = 0;
for (let i = 1; i <= n; i++) {
  const a = screen(WIND_PALETTE, i - 1), b = screen(WIND_PALETTE, i);
  if (lum(b) > lum(a) + 1e-6) mono = false;
  maxStep = Math.max(maxStep, ...a.map((v, k) => Math.abs(v - b[k])));
}
for (let i = 0; i <= n; i++) {
  const want = WIND_LIGHT_RGB.map((v, k) => v + (WIND_DARK_RGB[k] - v) * i / n);
  straight = Math.max(straight, ...screen(WIND_PALETTE, i).map((v, k) => Math.abs(v - want[k])));
}
check('brightness decreases monotonically from weak to strong', mono);
check('smooth: neighbouring steps differ by at most 6 per channel on screen (8-bit rounding of the dark stored bytes)', maxStep <= 6, 'max step ' + maxStep.toFixed(2));
check('straight blend on screen between the two end colours', straight <= 3, 'max deviation ' + straight.toFixed(2));
check('barriers stay black', WIND_PALETTE.red[n + 1] === 0 && WIND_PALETTE.green[n + 1] === 0 && WIND_PALETTE.blue[n + 1] === 0);

// get_color: speed plot → wind palette, curl plot → jet.
check('get_color(i, 3) reads the wind palette', near(screen(WIND_PALETTE, 0), WIND_LIGHT_RGB) && hex(Object.values(get_color(0, 3))) === hex(stored(WIND_PALETTE, 0)) && hex(Object.values(get_color(n, 3))) === hex(stored(WIND_PALETTE, n)));
check('get_color clamps like before', hex(Object.values(get_color(-5, 3))) === hex(stored(WIND_PALETTE, 0)) && hex(Object.values(get_color(n + 50, 3))) === hex(stored(WIND_PALETTE, n)));
const jet0 = stored(PALETTE, 0);
check('get_color(i, 4) still reads jet', hex(Object.values(get_color(0, 4))) === hex(jet0) && hex(Object.values(get_color(0))) === hex(jet0));

function tex(w, h) { return { image: { data: new Uint8Array(w * h * 4), width: w, height: h } }; }

// Local paint: a fresh lattice at rest paints the light end, and a cell
// pushed past the top of the range paints the dark end.
{
  const bm = new Boltzmann(20, 20, 1, 0, 0, null);
  const lt = tex(bm.width * 8, bm.height * 8);
  const lp = new FieldPainter(lt, 8, () => ({ plotType: 3, contrastExp: 0 }));
  lp.resize(bm); lp.paint(bm);
  const lpx = (x, y) => { const i = (x + y * lt.image.width) * 4; return [lt.image.data[i], lt.image.data[i + 1], lt.image.data[i + 2]]; };
  const cx = Math.floor(bm.width / 2), cy = Math.floor(bm.height / 2);
  check('local paint: calm lattice → light end', near(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen), WIND_LIGHT_RGB), hex(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen)));
  const cell = bm.cells[cx + cy * bm.width];
  cell.ux = 1; cell.uy = 0;
  lp.paint(bm);
  check('local paint: fast cell → dark end', near(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen), WIND_DARK_RGB, 2.5), hex(lpx(cx * 8 + 2, cy * 8 + 2).map(toScreen)));
}

// Remote paint of a vector grid: calm cell light, fast cell dark.
const t = tex(2 * 8, 1 * 8);
new FieldPainter(t, 8).paintGrids({ kind: VECTOR_KIND, rootW: 2, rootH: 1, resolution: 1, grids: [{ x0: 0, y0: 0, dx: 1, w: 2, h: 1, speed: Uint8Array.from([speedToByte(0), speedToByte(16)]) }] });
const px = (x, y) => { const i = (x + y * t.image.width) * 4; return [t.image.data[i], t.image.data[i + 1], t.image.data[i + 2]].map(toScreen); };
check('remote vector paint: 0 m/s → #b8c7d6', near(px(2, 2), WIND_LIGHT_RGB), hex(px(2, 2)));
check('remote vector paint: 16 m/s → #1e3a78', near(px(12, 2), WIND_DARK_RGB, 2.5), hex(px(12, 2)));

console.log(failures ? failures + ' failure(s)' : 'all ok');
process.exit(failures ? 1 : 0);
