// Dev TOML wind palette (dev-config.js wind_palette / wind_palette_blend /
// wind_speed_scale / wind_speed_offset → boltzmann.js setWindPalette):
// defaults reproduce the blue ramp, the commented jet lines restore the old
// jet look, bad values fall back to the defaults, and local and remote
// painting both follow the palette and the scale / offset.
import {
  DEV_CONFIG_DEFAULTS, parseAndValidateDevConfig, stringifyDevConfig, windPaletteSpec, devClientEffects,
} from '../src/dev-config.js';
import {
  Boltzmann, PALETTE, WIND_PALETTE, setWindPalette, get_color, windSpeedIndex,
} from '../src/boltzmann.js';
import { FieldPainter } from '../src/fieldPainter.js';
import { VECTOR_KIND, speedToByte } from '../src/vector-field.js';

let failures = 0;
function check(name, ok, detail = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures++;
}
const hex = (c) => '#' + [...c].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
const toScreen = (v) => { const c = v / 255; return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055); };
const n = PALETTE.nColors;
const screenAt = (i) => [WIND_PALETTE.red[i], WIND_PALETTE.green[i], WIND_PALETTE.blue[i]].map(toScreen);
const near = (a, b, tol = 2.5) => a.every((v, k) => Math.abs(v - b[k]) <= tol);
const doc = stringifyDevConfig(DEV_CONFIG_DEFAULTS);
const setLine = (text, key, line) => text.replace(new RegExp('^' + key + ' = .*$', 'm'), line);

// Defaults and document text.
check('defaults', JSON.stringify(DEV_CONFIG_DEFAULTS.wind_palette) === '["#B8C7D6","#1E3A78"]'
  && DEV_CONFIG_DEFAULTS.wind_palette_blend === 'screen' && DEV_CONFIG_DEFAULTS.wind_speed_scale === 1 && DEV_CONFIG_DEFAULTS.wind_speed_offset === 0);
const lines = doc.split('\n');
const pi = lines.findIndex((l) => l.startsWith('wind_palette = '));
check('old jet lines are commented directly above wind_palette',
  /^# wind_palette = \[\{ at = 0\.0/.test(lines[pi - 2]) && lines[pi - 1] === '# wind_palette_blend = "linear"', lines.slice(pi - 2, pi + 1).join(' | '));
const rt = parseAndValidateDevConfig(doc);
check('default document round-trips', !rt.error && stringifyDevConfig(rt.config) === doc, rt.error || '');

// Default spec reproduces the blue ramp.
setWindPalette(windPaletteSpec(rt.config));
check('default: weak end #b8c7d6', near(screenAt(0), [0xb8, 0xc7, 0xd6]), hex(screenAt(0)));
check('default: strong end #1e3a78', near(screenAt(n), [0x1e, 0x3a, 0x78]), hex(screenAt(n)));
check('default: middle is the on-screen blend', near(screenAt(n / 2), [(0xb8 + 0x1e) / 2, (0xc7 + 0x3a) / 2, (0xd6 + 0x78) / 2]), hex(screenAt(n / 2)));

// Jet: uncomment the two jet lines (and comment the blue ones out).
const jetDoc = doc
  .replace(/^# (wind_palette = \[\{.*)$/m, '$1')
  .replace(/^# (wind_palette_blend = "linear")$/m, '$1')
  .replace(/^wind_palette = \["#B8C7D6".*$/m, '# wind_palette = ["#B8C7D6", "#1E3A78"]')
  .replace(/^wind_palette_blend = "screen"$/m, '# wind_palette_blend = "screen"');
const jp = parseAndValidateDevConfig(jetDoc);
check('jet lines parse as-is when uncommented', !jp.error && !jp.warnings && jp.config.wind_palette_blend === 'linear', jp.error || JSON.stringify(jp.warnings));
setWindPalette(windPaletteSpec(jp.config));
function jet(cc) {
  if (cc < n / 8) return [0, 0, Math.round(255 * (cc + n / 8) / (n / 4))];
  if (cc < 3 * n / 8) return [0, Math.round(255 * (cc - n / 8) / (n / 4)), 255];
  if (cc < 5 * n / 8) { const r = Math.round(255 * (cc - 3 * n / 8) / (n / 4)); return [r, 255, 255 - r]; }
  if (cc < 7 * n / 8) return [255, Math.round(255 * (7 * n / 8 - cc) / (n / 4)), 0];
  return [Math.round(255 * (9 * n / 8 - cc) / (n / 4)), 0, 0];
}
let worst = 0;
for (let i = 0; i <= n; i++) {
  const want = jet(i).map(toScreen), got = screenAt(i);
  worst = Math.max(worst, ...want.map((v, k) => Math.abs(v - got[k])));
}
check('jet lines restore the old jet colormap on screen (within 4/255)', worst <= 4, 'max diff ' + worst.toFixed(2));

// Middle colour.
const mid = parseAndValidateDevConfig(setLine(doc, 'wind_palette', 'wind_palette = ["#B8C7D6", "#ff0000", "#1E3A78"]'));
setWindPalette(windPaletteSpec(mid.config));
check('three even stops: middle stop at the middle', near(screenAt(n / 2), [255, 0, 0]), hex(screenAt(n / 2)));

// Bad values fall back to defaults with a warning.
for (const [key, line] of [
  ['wind_palette', 'wind_palette = ["red", "#1E3A78"]'],
  ['wind_palette', 'wind_palette = "#ffffff"'],
  ['wind_palette', 'wind_palette = ["#ffffff"]'],
  ['wind_palette', 'wind_palette = [{ at = 0.8, color = "#ffffff" }, { at = 0.2, color = "#000000" }]'],
  ['wind_palette_blend', 'wind_palette_blend = "lab"'],
  ['wind_speed_scale', 'wind_speed_scale = 0'],
  ['wind_speed_scale', 'wind_speed_scale = "big"'],
  ['wind_speed_offset', 'wind_speed_offset = 3'],
]) {
  const r = parseAndValidateDevConfig(setLine(doc, key, line));
  check('bad ' + line + ' → default + warning', !r.error && JSON.stringify(r.config[key]) === JSON.stringify(DEV_CONFIG_DEFAULTS[key])
    && Array.isArray(r.warnings) && r.warnings.some((w) => w.startsWith(key)), r.error || JSON.stringify(r.warnings));
}
const short = parseAndValidateDevConfig(setLine(doc, 'wind_palette', 'wind_palette = ["#abc", "#123456"]'));
check('#rgb shorthand accepted and normalized', JSON.stringify(short.config.wind_palette) === '["#AABBCC","#123456"]', JSON.stringify(short.config.wind_palette));

// Scale / offset move the palette position.
setWindPalette({});
check('default scale/offset leave the index alone', windSpeedIndex(250) === 250 && windSpeedIndex(0) === 0);
setWindPalette({ scale: 0.5 });
check('scale 0.5 halves the position (lighter)', windSpeedIndex(400) === 200 && windSpeedIndex(200) === 100);
setWindPalette({ offset: -0.25 });
check('offset -0.25 shifts toward the weak end, clamped', windSpeedIndex(400) === 300 && windSpeedIndex(50) === 0);
check('devClientEffects carries the wind palette', (() => { const e = devClientEffects(DEV_CONFIG_DEFAULTS); return e.windPalette && e.windPalette.stops.length === 2 && e.windPalette.blend === 'screen'; })());

// Local and remote painting follow the palette.
function tex(w, h) { return { image: { data: new Uint8Array(w * h * 4), width: w, height: h } }; }
const bm = new Boltzmann(20, 20, 1, 0, 0, null);
const lt = tex(bm.width * 8, bm.height * 8);
const lp = new FieldPainter(lt, 8, () => ({ plotType: 3, contrastExp: 0 }));
lp.resize(bm);
const cx = Math.floor(bm.width / 2), cy = Math.floor(bm.height / 2);
const lpx = () => { const i = ((cx * 8 + 2) + (cy * 8 + 2) * lt.image.width) * 4; return [lt.image.data[i], lt.image.data[i + 1], lt.image.data[i + 2]].map(toScreen); };
const remoteAt = (mps) => {
  const t = tex(8, 8);
  new FieldPainter(t, 8).paintGrids({ kind: VECTOR_KIND, rootW: 1, rootH: 1, resolution: 1, grids: [{ x0: 0, y0: 0, dx: 1, w: 1, h: 1, speed: Uint8Array.from([speedToByte(mps)]) }] });
  const i = (2 + 2 * 8) * 4;
  return [t.image.data[i], t.image.data[i + 1], t.image.data[i + 2]].map(toScreen);
};
setWindPalette({ stops: [{ at: 0, rgb: [255, 255, 255] }, { at: 1, rgb: [255, 0, 0] }] });
bm.cells[cx + cy * bm.width].ux = 1; bm.cells[cx + cy * bm.width].uy = 0;
lp.paint(bm);
check('local paint uses a custom palette (fast cell → red)', near(lpx(), [255, 0, 0]), hex(lpx()));
check('remote paint uses a custom palette (16 m/s → red)', near(remoteAt(16), [255, 0, 0]), hex(remoteAt(16)));
check('remote paint uses a custom palette (0 m/s → white)', near(remoteAt(0), [255, 255, 255]), hex(remoteAt(0)));
setWindPalette({ stops: [{ at: 0, rgb: [255, 255, 255] }, { at: 1, rgb: [255, 0, 0] }], scale: 0 });
setWindPalette({ stops: [{ at: 0, rgb: [255, 255, 255] }, { at: 1, rgb: [255, 0, 0] }], offset: -1 });
lp.paint(bm);
check('local paint honours offset -1 (fast cell → weak end white)', near(lpx(), [255, 255, 255]), hex(lpx()));
check('remote paint honours offset -1 (16 m/s → weak end white)', near(remoteAt(16), [255, 255, 255]), hex(remoteAt(16)));
check('get_color honours the offset too', near(Object.values(get_color(n, 3)).map(toScreen), [255, 255, 255]));
setWindPalette({});

console.log(failures ? failures + ' failure(s)' : 'all ok');
process.exit(failures ? 1 : 0);
