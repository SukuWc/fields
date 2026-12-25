// Instrument panel (zone C, #hud_instruments; UI overhaul PR 5): a mode
// selector Player menu | Readout | Chart | Instrument. Readout (PR 5) and
// Chart (PR 6) modes; Instrument mode is disabled ("coming later"). Player
// menu shows in server rooms only (remote): the own-boat controls (name +
// Join while spectating; Leave, second player and status once joined; wired
// by own-boat.js). setSpectating (from own-boat.js) selects it whenever the
// page starts spectating and switches to Readout once the page has joined;
// the tab stays. Player menu is never stored as the remembered mode.
// The mode is remembered in this browser (localStorage 'fields.instrumentMode').
// The chart window (30 / 60 / 120 s) is remembered too ('fields.instrumentChartWindow').
// Values: instrument-readout.js (frame state only, own boat by id); chart
// buffers: instrument-chart.js, sampled at 5 Hz of sim time (state.ts).
// Room wind (state.rw, measured at the marks, room-wind.js): ROOM WD / ROOM WS tiles beside TWD / TWS, and dashed
// lines on the TWD and TWS / AWS strips; shown while spectating too.
// Chart hover (mouse; touch press and hold): instrument-chart-hover.js.
// Layout (Dev TOML readout_tiles / readout_columns / chart_strips /
// chart_columns, src/dev-config.js): setLayout puts the listed tiles and
// strips in that order and takes the others out of the grid; a column count
// over 0 sets data-cols and --instr-cols on the grid (index.html: desktop and
// tablet only, phones keep their two rows). Only the Readout and Chart grids
// change: the tab bar and the panel height are left alone.
import { READOUT_TILES, readoutValues, roomWindValues, formatReadout, compassPoint } from './instrument-readout.js';
import { ChartBuffer, CHART_STRIPS, CHART_WINDOWS, CHART_DEFAULT_WINDOW, stripPolylines, formatChartValue, chartHoverAt } from './instrument-chart.js';
import { bindChartHover } from './instrument-chart-hover.js';
import { SVG_NS } from './svg-chart.js';

const STORE_KEY = 'fields.instrumentMode';
const MODES = ['readout', 'chart', 'instrument'];
const ENABLED = new Set(['readout', 'chart']);
const PLAYER = 'player';
const WIN_KEY = 'fields.instrumentChartWindow';
const SW = 300, SH = 34;
const UPDATE_MS = 200;

export function setupInstrumentPanel({ remote = false, lockstep = () => false } = {}, doc = document) {
  const root = doc.getElementById('instrument_panel');
  if (!root) return { onFrame() {}, setOwnId() {}, setSpectating() {}, setLayout() {} };
  const buttons = Array.from(root.querySelectorAll('.instr-mode'));
  const tiles = new Map();
  const grid = root.querySelector('.instr-tiles');
  for (const t of READOUT_TILES) {
    const el = doc.createElement('div');
    el.className = 'instr-tile';
    el.dataset.key = t.key;
    el.innerHTML = `<span class="instr-label">${t.label}</span><span class="instr-value">–</span><span class="instr-unit">${t.unit}</span>`;
    if (t.key === 'next') el.title = 'Distance to the next mark as the leaderboard counts it (beats as sailed distance)';
    if (t.key === 'fin') el.title = 'Distance to the finish (dash on a looping course)';
    if (t.key === 'twd' || t.key === 'tws') el.title = 'True wind at your boat: includes gusts, field effects and other boats\' shadows';
    if (t.key === 'rwd') el.title = 'Room wind direction (from), measured: the vector average of the wind at every mark (the boundary wind when there are no marks), the same for every boat; not the wind at your boat (TWD)';
    if (t.key === 'rws') el.title = 'Room wind speed, measured: the vector average of the wind at every mark (the boundary wind when there are no marks), the same for every boat; not the wind at your boat (TWS)';
    if (t.room) el.classList.add('instr-room');
    grid.appendChild(el);
    tiles.set(t.key, { el, value: el.querySelector('.instr-value'), unit: el.querySelector('.instr-unit') });
  }
  const note = root.querySelector('.instr-note');
  // Chart mode: one strip per CHART_STRIPS entry
  const chartsEl = root.querySelector('.instr-charts');
  const winSel = root.querySelector('.instr-window');
  let windowS = CHART_DEFAULT_WINDOW;
  try { const w = Number(localStorage.getItem(WIN_KEY)); if (CHART_WINDOWS.includes(w)) windowS = w; } catch { /* no storage */ }
  if (winSel) {
    winSel.value = String(windowS);
    winSel.addEventListener('change', () => {
      const w = Number(winSel.value);
      if (!CHART_WINDOWS.includes(w)) return;
      windowS = w;
      try { localStorage.setItem(WIN_KEY, String(w)); } catch { /* no storage */ }
      drawCharts();
    });
  }
  const strips = [];
  if (chartsEl) for (const st of CHART_STRIPS) {
    const row = doc.createElement('div');
    row.className = 'instr-strip';
    row.dataset.key = st.key;
    const lab = doc.createElement('div');
    lab.className = 'instr-strip-label';
    lab.innerHTML = `<span class="instr-label">${st.label}</span><span class="instr-strip-now"></span><span class="instr-strip-range"></span>`;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${SW} ${SH}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.classList.add('instr-strip-svg');
    const zero = doc.createElementNS(SVG_NS, 'line');
    zero.setAttribute('x1', 0); zero.setAttribute('x2', SW);
    zero.setAttribute('stroke', 'rgba(255,255,255,0.2)'); zero.setAttribute('stroke-width', '1');
    zero.setAttribute('vector-effect', 'non-scaling-stroke');
    const g = doc.createElementNS(SVG_NS, 'g');
    svg.append(zero, g);
    row.append(lab, svg);
    chartsEl.appendChild(row);
    strips.push({ st, g, zero, svg, row, shown: true, now: lab.querySelector('.instr-strip-now'), range: lab.querySelector('.instr-strip-range') });
  }
  const buf = new ChartBuffer({ windowS: Math.max(...CHART_WINDOWS) });
  const fmt = (st, k, v) => formatChartValue(st, v);
  const hover = chartsEl && strips.length
    ? bindChartHover({ root, chartsEl, strips, w: SW, doc, hitAt: (st, x) => chartHoverAt(buf, st, { windowS, w: SW, h: SH, x }) })
    : null;
  const drawCharts = () => {
    if (root.dataset.mode !== 'chart') { if (hover) hover.hide(); return; }
    for (const s of strips) {
      if (!s.shown) continue;
      const p = stripPolylines(buf, s.st, { windowS, w: SW, h: SH });
      const zv = p.mid !== null && p.mid !== undefined ? p.mid : s.st.min === 0 && s.st.max === 360 ? 180 : 0;
      const zy = p.hi > p.lo ? SH - ((zv - p.lo) / (p.hi - p.lo)) * SH : SH / 2;
      s.zero.setAttribute('y1', zy); s.zero.setAttribute('y2', zy);
      s.g.textContent = '';
      for (const l of p.lines) for (const pts of l.pts) {
        const pl = doc.createElementNS(SVG_NS, 'polyline');
        pl.setAttribute('points', pts);
        pl.setAttribute('fill', 'none');
        pl.setAttribute('stroke', l.color);
        pl.setAttribute('stroke-width', '1.5');
        pl.setAttribute('vector-effect', 'non-scaling-stroke');
        if (l.dash) pl.setAttribute('stroke-dasharray', l.dash);
        s.g.appendChild(pl);
      }
      s.now.innerHTML = s.st.lines.map((l) => `<span style="color:${l.color}">${fmt(s.st, l.key, buf.last(l.key))}</span>`).join(' / ') + ` <span class="instr-unit">${s.st.unit}</span>`;
      s.range.textContent = `${fmt(s.st, '', p.lo)}…${fmt(s.st, '', p.hi)} · ${windowS} s`;
    }
    if (hover) hover.refresh();
  };
  let spectating = false;
  const playerBtn = remote ? buttons.find((b) => b.dataset.mode === PLAYER) || null : null;
  if (playerBtn) playerBtn.hidden = false;
  const select = (mode, remember) => {
    if (mode === PLAYER ? !playerBtn : !ENABLED.has(mode)) mode = 'readout';
    root.dataset.mode = mode;
    for (const b of buttons) b.setAttribute('aria-pressed', b.dataset.mode === mode ? 'true' : 'false');
    if (remember && mode !== PLAYER) { try { localStorage.setItem(STORE_KEY, mode); } catch { /* no storage */ } }
    if (typeof drawCharts === 'function') drawCharts();
  };
  for (const b of buttons) b.addEventListener('click', () => { if (!b.disabled) select(b.dataset.mode, true); });
  const storedMode = () => {
    let stored = null;
    try { stored = localStorage.getItem(STORE_KEY); } catch { /* no storage */ }
    return MODES.includes(stored) ? stored : 'readout';
  };
  select(storedMode(), false);
  const setSpectating = (on) => {
    on = !!on && !!playerBtn;
    if (on === spectating) return;
    spectating = on;
    root.classList.toggle('spectating', on);
    // spectating: Player menu; just joined: Readout (the tab stays)
    select(on ? PLAYER : 'readout', false);
  };

  let ownId = null;
  let last = 0;
  let lastState = null;
  let lastV = null;
  const render = () => {
    const v = lastV = readoutValues(lastState, { ownId, remote, lockstep: lockstep() });
    const room = roomWindValues(lastState);
    root.classList.toggle('no-boat', !v);
    if (note) note.textContent = v ? '' : (remote ? 'Spectating: join to see your instruments' : 'No boat');
    for (const t of READOUT_TILES) {
      const tile = tiles.get(t.key);
      // the room wind does not need a boat
      const val = t.room ? room[t.key] : v ? v[t.key] : null;
      if (t.key === 'rwd') tile.unit.textContent = val !== null ? '° ' + compassPoint(val) : '°';
      tile.value.textContent = formatReadout(t.key, val);
      tile.el.classList.toggle('missing', val === null || val === undefined);
      if (t.key === 'next') tile.unit.textContent = v && v.nextLabel ? (val !== null ? 'm · ' : '') + v.nextLabel : 'm';
    }
  };
  render();
  const setLayout = (layout) => {
    if (!layout) return;
    if (grid && Array.isArray(layout.readoutTiles)) {
      arrangeGrid(grid, layout.readoutTiles.map((k) => tiles.get(k)).filter(Boolean).map((t) => t.el), [...tiles.values()].map((t) => t.el), layout.readoutColumns);
    }
    if (chartsEl && Array.isArray(layout.chartStrips)) {
      const shown = layout.chartStrips.map((k) => strips.find((s) => s.st.key === k)).filter(Boolean);
      for (const s of strips) s.shown = shown.includes(s);
      arrangeGrid(chartsEl, shown.map((s) => s.row), strips.map((s) => s.row), layout.chartColumns);
      drawCharts();
    }
  };

  // Phones: the Player menu panel grows with its content (index.html,
  // "Player menu on phones"). Publish its height (without the bottom safe-area
  // inset) as --ph-h on the body, which places the touch controls and the HUD
  // above the panel; back to the stylesheet value in the other modes.
  const win = doc.defaultView;
  const body = doc.body;
  if (win && body && body.style && typeof root.getBoundingClientRect === 'function') {
    const publishPhoneHeight = () => {
      const html = doc.documentElement;
      const phone = html && html.classList && html.classList.contains('bp-phone');
      if (!phone || root.dataset.mode !== PLAYER) { body.style.removeProperty('--ph-h'); return; }
      const rect = root.getBoundingClientRect();
      if (!(rect.height > 0)) { body.style.removeProperty('--ph-h'); return; }
      let inset = 0;
      if (!html.classList.contains('bp-phone-landscape') && win.getComputedStyle) {
        const pad = parseFloat(win.getComputedStyle(root).paddingBottom) || 0;
        inset = Math.max(0, pad - 6); // portrait padding-bottom: 6px + safe area
      }
      body.style.setProperty('--ph-h', Math.ceil(rect.height - inset) + 'px');
    };
    if (typeof win.ResizeObserver === 'function') new win.ResizeObserver(publishPhoneHeight).observe(root);
    if (typeof win.MutationObserver === 'function') {
      new win.MutationObserver(publishPhoneHeight).observe(root, { attributes: true, attributeFilter: ['data-mode'] });
      if (doc.documentElement) new win.MutationObserver(publishPhoneHeight).observe(doc.documentElement, { attributes: true, attributeFilter: ['class'] });
    }
    win.addEventListener('resize', publishPhoneHeight);
    publishPhoneHeight();
  }
  return {
    setLayout,
    setOwnId(id) { ownId = id || null; buf.clear(); render(); drawCharts(); },
    // true while a server-room page has no boat: select the Player menu tab;
    // false once it has joined: select Readout
    setSpectating,
    onFrame(state) {
      lastState = state;
      // chart samples on sim time, every frame offered, kept at 5 Hz
      const tS = state && Number.isFinite(state.ts) ? state.ts : performance.now() / 1000;
      const b = readoutValues(state, { ownId, remote, lockstep: lockstep() });
      // the room wind is charted with or without a boat
      const room = roomWindValues(state);
      const v = b || (room.rwd !== null ? { boatId: null, ...room } : null);
      if (buf.add(tS, v)) drawCharts();
      const now = performance.now();
      if (now - last < UPDATE_MS) return;
      last = now;
      render();
    },
  };
}

// Grid children in `shown` order; the rest of `all` taken out of the grid.
// cols > 0: data-cols + --instr-cols (index.html sets the column count off
// phones); 0 / missing: the breakpoint's own grid.
export function arrangeGrid(container, shown, all, cols) {
  for (const el of all) if (!shown.includes(el) && el.parentNode === container) container.removeChild(el);
  for (const el of shown) container.appendChild(el);
  if (Number.isInteger(cols) && cols > 0) {
    container.dataset.cols = String(cols);
    container.style.setProperty('--instr-cols', String(cols));
  } else {
    delete container.dataset.cols;
    container.style.removeProperty('--instr-cols');
  }
}
