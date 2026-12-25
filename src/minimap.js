// Minimap (UI overhaul PR 9, zone D, bottom left): the whole map at a
// glance. Client-only, the same in local, worker and remote mode:
//   statics (snapshot): course anchors / gates / finish, start line,
//     boundary { x, yMin, yMax }
//   frame state: boats by id (px / py, heading_deg), mark centres
//     (state.course.c), the next mark (state.course.view.index), the shown
//     boat's twd_deg (laylines when Ladder lines is off), the main view's
//     laylines (state.layline, when Ladder lines is on; minimapLaylines),
//     the room wind (state.rw: the measured room wind, the vector average of
//     the field wind at every mark, room-wind.js; the boundary / forcing
//     wind when the room has no marks, state.rwn 0) for the wind indicator
//     (.mm-wind: arrow, direction and speed; always shown)
//   view (this client): the camera rectangle.
// Click (or drag) pans the camera there and turns Camera Follow off; the
// "Follow" button turns it back on. Redrawn at 5 Hz. No sim state is read.
import { boatColorCss, boatColorIndex } from './boat-colors.js';
import { instrumentBoat, signedDeg } from './instrument-readout.js';
import { windTowardDeg } from './wind-arrow.js';

import { PHONE_QUERY } from './layout.js';
import { ladderAnchorsFromState, ladderDrawable, laylineGeometry, mapBoundsFromLat } from './ladder-lines.js';
// Phones only: a tablet keeps the desktop map (plan M10).
export const MINIMAP_COMPACT_QUERY = PHONE_QUERY;
export const MINIMAP_W = 320;
export const MINIMAP_H = 256;
const UPDATE_MS = 200;

export const xy = (p) => {
  if (!p) return null;
  if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) return [p[0], p[1]];
  if (Number.isFinite(p.x) && Number.isFinite(p.y)) return [p.x, p.y];
  return null;
};

// World (metres, map centred on 0, +y north) ↔ minimap pixels, letterboxed
// to keep the map's aspect.
export function minimapTransform(mapW, mapH, w = MINIMAP_W, h = MINIMAP_H, pad = 6) {
  const s = Math.min((w - 2 * pad) / mapW, (h - 2 * pad) / mapH);
  const ox = w / 2, oy = h / 2;
  return {
    s,
    toPx: (x, y) => [ox + x * s, oy - y * s],
    toWorld: (px, py) => [(px - ox) / s, (oy - py) / s],
    rect: [ox - (mapW / 2) * s, oy - (mapH / 2) * s, mapW * s, mapH * s],
  };
}

// Camera rectangle in world coordinates (renderer.js: 70° vertical FOV
// looking straight down from camera_zoom).
export function cameraRect(view, aspect) {
  const hh = view.camera_zoom * Math.tan(35 * Math.PI / 180);
  const hw = hh * aspect;
  return [view.camera_position_x - hw, view.camera_position_y - hh, 2 * hw, 2 * hh];
}

// Laylines for the minimap: the same segments as the main view
// (ladder-lines.js), [[x0, y0, x1, y1], …] in world metres. When the frame
// already carries them (state.layline: built by scene-state.js or, for a
// remote client, main.js while Ladder lines is on) those are used as they
// are, so both views always agree. Otherwise (Ladder lines off) they are
// built here with the same laylineGeometry from the same anchors
// (ladderAnchorsFromState for ownId: next mark, or each gate mark on its
// outer side; upwind/downwind from the previous point), using the shown
// boat's true wind direction twdDeg (compass, wind from) as the wind at
// the mark, clipped to the mapW × mapH map. Nothing before the start.
export function minimapLaylines(state, statics, { ownId = null, twdDeg = NaN, mapW, mapH, laylineCorr = null } = {}) {
  if (state && Array.isArray(state.layline)) return state.layline;
  if (!Number.isFinite(twdDeg)) return [];
  const anchors = ladderAnchorsFromState(state, statics, { ownId });
  if (!ladderDrawable(anchors)) return [];
  // Wind from twdDeg blows toward twdDeg + 180 (compass → world: x = sin, y = cos).
  const b = (twdDeg + 180) * Math.PI / 180;
  const w = { vx: Math.sin(b), vy: Math.cos(b) };
  const bounds = mapBoundsFromLat({ width: mapW, height: mapH });
  return laylineGeometry(() => w, anchors, { bounds, laylineCorr });
}

// Room wind indicator from a frame's state.rw ([from compass °, m/s],
// scene-state.js): the arrow points where the wind blows to (from + 180°,
// north up like the map), the direction as a signed angle (359° → −1°,
// instrument-readout.js signedDeg), the speed in m/s like the HUD's TWS (one
// decimal). measured: true when it is the mark average (state.rwn > 0;
// marks: how many), false for the boundary-wind fallback. null when the
// frame has no room wind.
export function roomWindReadout(state) {
  const rw = state && state.rw;
  if (!Array.isArray(rw) || !Number.isFinite(rw[0]) || !Number.isFinite(rw[1])) return null;
  const from = ((rw[0] % 360) + 360) % 360;
  // signed like the ROOM WD tile and chart: 359° reads −1°
  const bearing = signedDeg(from) + '°';
  const speed = rw[1].toFixed(1);
  const marks = Number.isFinite(state.rwn) ? state.rwn : 0;
  const measured = marks > 0;
  const what = measured ? 'Measured room wind (average of ' + marks + (marks === 1 ? ' mark' : ' marks') + ')' : 'Room wind (boundary, no marks)';
  return {
    measured,
    marks,
    fromDeg: from,
    towardDeg: windTowardDeg(from),
    bearing,
    speed,
    unit: 'm/s',
    label: what + ' from ' + bearing + ' at ' + speed + ' m/s',
  };
}

export function setupMinimap({ view, getMapSize, remote = false, lockstep = () => false } = {}, doc = document) {
  const root = doc.getElementById('minimap');
  if (!root || !view) return { onFrame() {}, setOwnId() {} };
  const cv = root.querySelector('canvas');
  const followBtn = root.querySelector('.mm-follow');
  const ctx = cv.getContext('2d');
  // Room wind indicator (index.html .mm-wind): DOM, so the text stays
  // readable when the phone's round map scales the canvas down.
  const windEl = root.querySelector('.mm-wind');
  const windArrow = windEl && windEl.querySelector('.mm-wind-arrow');
  const windDir = windEl && windEl.querySelector('.mm-wind-dir');
  const windSpd = windEl && windEl.querySelector('.mm-wind-spd');
  let windShown = null;
  const syncWind = (s) => {
    if (!windEl) return;
    const w = roomWindReadout(s);
    const key = w ? w.towardDeg.toFixed(1) + '|' + w.label : '';
    if (key === windShown) return;
    windShown = key;
    // Never hidden (issue #25): placeholders until the first frame's wind.
    if (!w) {
      if (windDir) windDir.textContent = '—°';
      if (windSpd) windSpd.textContent = '—';
      windEl.setAttribute('aria-label', 'Room wind: waiting');
      windEl.title = 'Room wind: waiting';
      return;
    }
    windEl.dataset.src = w.measured ? 'marks' : 'boundary';
    if (windArrow) windArrow.style.transform = 'rotate(' + w.towardDeg.toFixed(1) + 'deg)';
    if (windDir) windDir.textContent = w.bearing;
    if (windSpd) windSpd.textContent = w.speed + '\u00a0' + w.unit;
    windEl.setAttribute('aria-label', w.label);
    windEl.title = w.label;
  };
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  cv.width = MINIMAP_W * dpr; cv.height = MINIMAP_H * dpr;
  let ownId = null, lastState = null, lastStatics = null, last = 0;
  const follow = () => doc.getElementById('camera_follow');
  const setFollow = (on) => {
    const f = follow();
    if (f && f.checked !== on) { f.checked = on; f.dispatchEvent(new Event('change', { bubbles: true })); }
    else view.input_camera_follow(on);
    syncFollowBtn();
  };
  const syncFollowBtn = () => { if (followBtn) followBtn.setAttribute('aria-pressed', view.camera_follow ? 'true' : 'false'); };
  if (followBtn) followBtn.addEventListener('click', () => { setFollow(!view.camera_follow); draw(); });
  const panTo = (e) => {
    const [mw, mh] = getMapSize();
    const r = cv.getBoundingClientRect();
    const t = minimapTransform(mw, mh);
    const [x, y] = t.toWorld(((e.clientX - r.left) / r.width) * MINIMAP_W, ((e.clientY - r.top) / r.height) * MINIMAP_H);
    if (view.camera_follow) setFollow(false);
    view.camera_position_x = Math.max(view.camera_position_x_min, Math.min(view.camera_position_x_max, x));
    view.camera_position_y = Math.max(view.camera_position_y_min, Math.min(view.camera_position_y_max, y));
    draw();
  };
  // Phones (plan M8): the round map only opens the full map; panning
  // happens in the opened map. Same media query as the mobile layout.
  const compactQ = window.matchMedia ? window.matchMedia(MINIMAP_COMPACT_QUERY) : null;
  const closeBtn = root.querySelector('.mm-close');
  const setOpen = (on) => { root.classList.toggle('mm-open', on); draw(); };
  if (closeBtn) closeBtn.addEventListener('click', (e) => { e.stopPropagation(); setOpen(false); });
  // Open on click (after the finger lifts) so the same tap cannot land on
  // the opened map's close button.
  cv.addEventListener('click', () => { if (compactQ && compactQ.matches && !root.classList.contains('mm-open')) setOpen(true); });
  let dragging = false;
  cv.addEventListener('pointerdown', (e) => {
    if (compactQ && compactQ.matches && !root.classList.contains('mm-open')) return; // opens on click, below

    dragging = true; cv.setPointerCapture?.(e.pointerId); panTo(e);
  });
  cv.addEventListener('pointermove', (e) => { if (dragging) panTo(e); });
  const end = () => { dragging = false; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);

  function draw() {
    const [mw, mh] = getMapSize();
    const t = minimapTransform(mw, mh);
    const P = (p) => t.toPx(p[0], p[1]);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, MINIMAP_W, MINIMAP_H);
    ctx.fillStyle = 'rgba(30, 60, 140, 0.55)';
    ctx.fillRect(...t.rect);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1;
    ctx.strokeRect(...t.rect);
    const st = lastStatics || {};
    const s = lastState || {};
    // boundary
    if (st.boundary && Number.isFinite(st.boundary.x)) {
      ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.setLineDash([3, 3]);
      for (const sx of [-1, 1]) {
        const a = P([sx * st.boundary.x, Number.isFinite(st.boundary.yMin) ? st.boundary.yMin : -mh / 2]);
        const b = P([sx * st.boundary.x, Number.isFinite(st.boundary.yMax) ? st.boundary.yMax : mh / 2]);
        ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    const line = (L, color) => {
      const a = xy(L && L.a), b = xy(L && L.b);
      if (!a || !b) return;
      ctx.strokeStyle = color; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(...P(a)); ctx.lineTo(...P(b)); ctx.stroke();
    };
    line(st.start, '#ffffff');
    line(st.finish, '#ffc400');
    // course: mark centres from the frame, else anchors from the snapshot
    const cs = st.course;
    const live = s.course && Array.isArray(s.course.c) ? s.course.c : null;
    const marks = [];
    if (cs || live) {
      const n = cs ? cs.n : live.length;
      for (let i = 0; i < n; i++) {
        const c = live ? live[i] : null;
        const g = cs && cs.gates ? cs.gates[i] : null;
        if (Array.isArray(c) && c.length === 2 && typeof c[0] === 'object' && c[0] !== null && !Number.isFinite(c[0])) {
          marks.push({ pts: [xy(c[0]), xy(c[1])].filter(Boolean) });
        } else if (g) marks.push({ pts: [xy(g[0]), xy(g[1])].filter(Boolean) });
        else marks.push({ pts: [xy(c) || xy(cs && cs.anchors ? cs.anchors[i] : null)].filter(Boolean) });
      }
      const mid = (m) => (m.pts.length === 2 ? [(m.pts[0][0] + m.pts[1][0]) / 2, (m.pts[0][1] + m.pts[1][1]) / 2] : m.pts[0]);
      // course line
      ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
      ctx.beginPath();
      const startMid = cs && xy(cs.start && cs.start.mid);
      const pts = marks.map(mid).filter(Boolean);
      if (startMid) pts.unshift(startMid);
      if (cs && cs.fin && xy(cs.fin) && cs.lapsFinite) pts.push(xy(cs.fin));
      pts.forEach((p, i) => (i ? ctx.lineTo(...P(p)) : ctx.moveTo(...P(p))));
      ctx.stroke(); ctx.setLineDash([]);
      // laylines on the next target: the main view's geometry (minimapLaylines)
      const next = s.course && s.course.view ? s.course.view.index : null;
      const me = lastState ? instrumentBoat(lastState.boats, { ownId, remote, lockstep: lockstep() }) : null;
      const twd = me && Number.isFinite(me.twd_deg) ? me.twd_deg : (s.boats && s.boats[0] && Number.isFinite(s.boats[0].twd_deg) ? s.boats[0].twd_deg : NaN);
      const laylineCorr = view ? {
        upwind: Number.isFinite(view.layline_upwind_corr_deg) ? view.layline_upwind_corr_deg : 0,
        downwind: Number.isFinite(view.layline_downwind_corr_deg) ? view.layline_downwind_corr_deg : 0,
      } : null;
      const segs = lastState ? minimapLaylines(lastState, st, { ownId: ownId != null ? ownId : (me ? me.id : null), twdDeg: twd, mapW: mw, mapH: mh, laylineCorr }) : [];
      ctx.strokeStyle = 'rgba(255,204,51,0.7)'; ctx.lineWidth = 1;
      for (const f of segs) { ctx.beginPath(); ctx.moveTo(...P([f[0], f[1]])); ctx.lineTo(...P([f[2], f[3]])); ctx.stroke(); }
      marks.forEach((m, i) => {
        for (const p of m.pts) {
          ctx.fillStyle = i === next ? '#ffc400' : '#ff8a00';
          ctx.strokeStyle = '#0b1747'; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(...P(p), i === next ? 4 : 3, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
        }
      });
    }
    // camera rectangle
    // Aspect of the race view (#sim_canvas, below the top bar), not the window.
    const sim = document.getElementById('sim_canvas');
    const aw = (sim && sim.clientWidth) || window.innerWidth, ah = (sim && sim.clientHeight) || window.innerHeight;
    const cr = cameraRect(view, aw / Math.max(1, ah));
    const [x0, y0] = P([cr[0], cr[1] + cr[3]]);
    ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1;
    ctx.strokeRect(x0, y0, cr[2] * t.s, cr[3] * t.s);
    // boats by id
    const boats = (s.boats || []).filter((b) => b && b.id != null);
    const me = lastState ? instrumentBoat(boats, { ownId, remote, lockstep: lockstep() }) : null;
    const colors = boatColorIndex(boats);
    for (const b of boats) {
      const p = xy([Number.isFinite(b.px) ? b.px : b.x, Number.isFinite(b.py) ? b.py : b.y]);
      if (!p) continue;
      const [px, py] = P(p);
      const own = me && me.id === b.id;
      const r = own ? 5 : 3.5;
      ctx.fillStyle = boatColorCss(colors.get(b.id));
      ctx.beginPath(); ctx.arc(px, py, r, 0, 2 * Math.PI); ctx.fill();
      ctx.strokeStyle = own ? '#ffc400' : '#0b1747'; ctx.lineWidth = own ? 2 : 1; ctx.stroke();
      if (Number.isFinite(b.heading_deg)) {
        const a = b.heading_deg * Math.PI / 180;
        ctx.strokeStyle = own ? '#ffc400' : '#ffffff'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px + Math.sin(a) * (r + 6), py - Math.cos(a) * (r + 6)); ctx.stroke();
      }
    }
    syncWind(s);
    syncFollowBtn();
  }
  draw();
  return {
    setOwnId(id) { ownId = id || null; },
    onFrame(state, statics) {
      lastState = state; if (statics) lastStatics = statics;
      const now = performance.now();
      if (now - last < UPDATE_MS) return;
      last = now; draw();
    },
  };
}
