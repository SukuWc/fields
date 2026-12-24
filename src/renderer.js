import * as THREE from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import {
  GHOST_AHEAD_S,
  GHOST_MAX_AHEAD_S,
  GHOST_OPACITY,
  ghostOutlines,
} from './ghost-boat.js';
import { boatColor } from './boat-colors.js';
import { FINISH_GHOST_OPACITY, desaturate, ghostDrawn } from './finish-ghost.js';
import {
  ORDER_FIELD, ORDER_TRACERS, ORDER_TRAILS, ORDER_HULL, ORDER_HULL_FILL, ORDER_ROW_CIRCLE,
  ORDER_GUIDE, ORDER_RIBBON, ORDER_ABEAM, ORDER_CONTACT, ORDER_LABEL, ORDER_LABEL_FILL, guideOrder,
} from './draw-order.js';
import {
  BoatTrails,
  colorRgb,
  TRAIL_COLORS,
  TRAIL_DURATION_S,
  TRAIL_INTERVAL_S,
  TRAIL_SIZE_M,
} from './boat-trails.js';
import {
  FlowTracers,
  TRACER_COUNT_LIMIT,
  TRACER_LIFETIME_S,
  TRACER_SEGMENTS,
  TRACER_TAIL_S,
  tracerCountFor,
} from './flow-tracers.js';
// TRACER_SEGMENTS is the full-quality max; live segment count is tracers.segments.

let camera, scene, renderer, fluidPlane;
let _planeBase = null;
// Field plane shown (remote: the page's Show field box). Dev mode hides it too.
let _fieldVisible = true;
export function setFieldVisible(on) { _fieldVisible = !!on; }
let _getScene;
let _view;

const fpsEl = document.getElementById('fps');
let fpsLastTime = performance.now();
let fpsFrameCount = 0;

// Map geometry lines are Line2 fat lines, LINE_WIDTH_PX screen pixels wide
// (plain WebGL lines are always 1px). Flow tracers stay 1px LineSegments for perf.
export const LINE_WIDTH_PX = 2;
const _lineResolution = new THREE.Vector2(1, 1);
function fatMaterial(params = {}) {
  const m = new LineMaterial({ linewidth: LINE_WIDTH_PX, ...params });
  m.uniforms.resolution.value = _lineResolution; // shared, updated on resize
  return m;
}
// Fat polyline with room for maxPoints; positions are written in place.
function fatLine(maxPoints, material) {
  const geo = new LineGeometry();
  geo.setPositions(new Float32Array(Math.max(maxPoints, 2) * 3));
  const line = new Line2(geo, material);
  line.frustumCulled = false;
  return line;
}
// Write pts ([x0,y0,x1,y1,...], n points) at height z into the instanced segment buffer.
function setFatPoints(line, pts, n, z = 0) {
  const attr = line.geometry.attributes.instanceStart;
  const buf = attr.data.array;
  const segs = Math.min(n - 1, buf.length / 6);
  for (let i = 0; i < segs; i++) {
    const o = i * 6;
    buf[o] = pts[i * 2]; buf[o + 1] = pts[i * 2 + 1]; buf[o + 2] = z;
    buf[o + 3] = pts[i * 2 + 2]; buf[o + 4] = pts[i * 2 + 3]; buf[o + 5] = z;
  }
  attr.data.needsUpdate = true;
  line.geometry.instanceCount = Math.max(segs, 0);
}
function fatCapacity(line) { return line.geometry.attributes.instanceStart.data.array.length / 6 + 1; }
const _seg = [0, 0, 0, 0];

// Persistent fixture → Line2 mapping — only rebuilt when fixtures enter/leave the world
const fixtureLines = new Map();

// Reusable pool for guide (force arrow) lines — shown/hidden rather than created/destroyed
const guidePool = [];

// Rule-overlay strokes are wider than a 1px WebGL line so the red/green split reads at the default zoom.
const RULE_STROKE_M = 0.7;
const ruleRibbonPool = [];
const abeamPool = [];
// Multi-point guide lines (type 'polyline', e.g. ladder lines): one fat
// line per polyline, regrown when a polyline outgrows its capacity.
const polylinePool = [];
// Rule labels are canvas textures on planes. The texture is rebuilt only when
// the words change; the Rule 15 bar is a scaled quad, so its shrink does not
// repaint text. Contact flashes reuse one ring texture.
const labelGroupPool = [];

// The field quad sits 0.01 under the strokes. PerspectiveCamera's near/far
// (0.01..85) puts almost all of the depth range in empty space in front of
// the map, so across zoom 10–70 that gap is often a single depth value.
// The field material used to be transparent, which draws it after opaque
// hull lines; on a tie the later fragment wins and the heatmap covers them.
// The tie flips with zoom, and only the opaque strokes lose, so a view looks
// partly eaten and changes as you pan. Overlays skip the depth test and
// paint in this order, after the opaque field.
// Pooled and moving lines also set frustumCulled = false: three.js computes a
// geometry's bounding sphere once, from the first positions, so a segment that
// moves later is culled by its stale sphere and vanishes in whole arcs.
// The order itself (renderOrder per overlay kind) is in draw-order.js.
const HULL_FILL_OPACITY = 0.6;

function markOverlay(material) {
  material.transparent = true;
  material.depthTest = false;
  material.depthWrite = false;
  return material;
}
const labelTextureCache = new Map();
const contactPool = [];
let contactTexture = null;

// Body outlines are plain data built from the frame state (scene-build.js
// buildBodies): { id, kind, stroke, pts: [x0, y0, x1, y1, ...] } in world coordinates.
function createFixtureLine(body) {
  const pointCount = body.pts.length / 2;
  const line = fatLine(pointCount, markOverlay(fatMaterial({ color: body.stroke, transparent: true })));
  line.renderOrder = ORDER_HULL;

  updateFixtureLine(line, body);
  return line;
}

function updateFixtureLine(line, body) {
  setFatPoints(line, body.pts, Math.min(body.pts.length / 2, fatCapacity(line)));
  // Finish ghost hull (finish-ghost.js): faded, greyed outline.
  const gh = !!body.gh;
  if (line.userData.gh !== gh) {
    line.userData.gh = gh;
    line.material.color.setHex(gh ? desaturate(body.stroke) : body.stroke);
    line.material.opacity = gh ? FINISH_GHOST_OPACITY : 1;
  }
}

function ruleRibbon(index) {
  while (ruleRibbonPool.length <= index) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(18), 3));
    const mesh = new THREE.Mesh(geo, markOverlay(new THREE.MeshBasicMaterial({
      side: THREE.DoubleSide,
    })));
    mesh.frustumCulled = false;
    mesh.renderOrder = ORDER_RIBBON;
    scene.add(mesh);
    ruleRibbonPool.push(mesh);
  }
  return ruleRibbonPool[index];
}

function updateRuleRibbon(mesh, r) {
  const dx = r.x2 - r.x1;
  const dy = r.y2 - r.y1;
  const len = Math.hypot(dx, dy);
  const stroke = (typeof r.stroke === 'number' && r.stroke > 0) ? r.stroke : RULE_STROKE_M;
  const nx = len < 1e-6 ? 0 : -dy / len * stroke * 0.5;
  const ny = len < 1e-6 ? 0 : dx / len * stroke * 0.5;
  const z = r.z !== undefined ? r.z : 0.2;
  const corners = [
    [r.x1 + nx, r.y1 + ny],
    [r.x1 - nx, r.y1 - ny],
    [r.x2 - nx, r.y2 - ny],
    [r.x2 + nx, r.y2 + ny],
  ];
  const order = [0, 1, 2, 0, 2, 3];
  const pos = mesh.geometry.attributes.position.array;
  for (let i = 0; i < order.length; i++) {
    pos[i * 3] = corners[order[i]][0];
    pos[i * 3 + 1] = corners[order[i]][1];
    pos[i * 3 + 2] = z;
  }
  mesh.geometry.attributes.position.needsUpdate = true;
  mesh.material.color.setHex(r.color !== undefined ? r.color : 0xffffff);
  mesh.visible = true;
}

// Dashed stern mark. World-unit dashes, 1px wide, so it stays distinct from the red/green ribbon.
function abeamLine(index) {
  while (abeamPool.length <= index) {
    const line = fatLine(2, markOverlay(fatMaterial({
      color: 0x66eeff,
      dashed: true,
      dashSize: 0.45,
      gapSize: 0.28,
    })));
    line.renderOrder = ORDER_ABEAM;
    scene.add(line);
    abeamPool.push(line);
  }
  return abeamPool[index];
}

function polylineGuide(index, nPts) {
  let line = polylinePool[index];
  if (line && fatCapacity(line) >= nPts) return line;
  if (line) {
    scene.remove(line);
    line.geometry.dispose();
    line.material.dispose();
  }
  line = fatLine(Math.max(nPts, 128), markOverlay(fatMaterial({ transparent: true })));
  line.renderOrder = ORDER_GUIDE;
  scene.add(line);
  polylinePool[index] = line;
  return line;
}

function updatePolylineGuide(line, r) {
  line.renderOrder = guideOrder(r);
  setFatPoints(line, r.pts, r.pts.length / 2, r.z !== undefined ? r.z : 0);
  line.material.color.setHex(r.color !== undefined ? r.color : 0xff0000);
  line.material.opacity = r.opacity !== undefined ? r.opacity : 1.0;
  line.visible = true;
}

function updateAbeamLine(line, r) {
  const z = r.z !== undefined ? r.z : 0.25;
  _seg[0] = r.x1; _seg[1] = r.y1; _seg[2] = r.x2; _seg[3] = r.y2;
  setFatPoints(line, _seg, 2, z);
  // One segment: dash distances are 0 → length, written in place.
  const d = line.geometry.attributes.instanceDistanceStart;
  if (d) { d.data.array[0] = 0; d.data.array[1] = Math.hypot(r.x2 - r.x1, r.y2 - r.y1); d.data.needsUpdate = true; }
  else line.computeLineDistances();
  line.material.color.setHex(r.color !== undefined ? r.color : 0x66eeff);
  line.visible = true;
}

function roundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function labelSignature(lines) {
  let sig = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i) sig += '|';
    sig += (line.role || '') + ':' + (line.id || '') + ':' + line.text;
    if (line.place !== undefined) sig += ':p' + line.place;
  }
  return sig;
}

// Finish place medals (finish.js finishPlaceGuidesFromState): ribbon and
// disc, the place embossed on it.
const MEDAL_COLORS = {
  medal1: { fill: '#f5c518', light: '#fff1a8', rim: '#a87900', text: '#5a3d00' },
  medal2: { fill: '#c3cbd3', light: '#f4f7fa', rim: '#6f7a85', text: '#2f3740' },
  medal3: { fill: '#cd7f32', light: '#f3c08c', rim: '#7a4511', text: '#3d2006' },
};

function paintMedalTexture(line) {
  const c = MEDAL_COLORS[line.role];
  const width = 24, height = 32, r = 9.5, cx = width / 2, cy = height - r - 1.5;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * dpr);
  canvas.height = Math.ceil(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  // Ribbon: two strips meeting behind the disc.
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.fillStyle = '#1f4fbf';
  ctx.beginPath(); ctx.moveTo(3, 0.5); ctx.lineTo(10, 0.5); ctx.lineTo(cx + 2, cy - 4); ctx.lineTo(cx - 4, cy - 4); ctx.closePath(); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#d32f2f';
  ctx.beginPath(); ctx.moveTo(width - 3, 0.5); ctx.lineTo(width - 10, 0.5); ctx.lineTo(cx - 2, cy - 4); ctx.lineTo(cx + 4, cy - 4); ctx.closePath(); ctx.fill(); ctx.stroke();
  // Disc.
  const grad = ctx.createRadialGradient(cx - 3, cy - 3, 1, cx, cy, r);
  grad.addColorStop(0, c.light);
  grad.addColorStop(1, c.fill);
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = grad; ctx.fill();
  ctx.lineWidth = 1.5; ctx.strokeStyle = c.rim; ctx.stroke();
  ctx.font = '800 12px "Albert Sans", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = c.text;
  ctx.fillText(line.text, cx, cy + 0.5);
  const texture = new THREE.CanvasTexture(canvas);
  if (THREE.SRGBColorSpace) texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { texture, width, height };
}

// Finish place inside a name badge (scene-build.js line.place): a medal disc
// for 1–3, a navy disc with the number from 4, a red DSQ pill for 0. Returns
// the width it takes; draw: paint it with its left edge at x, centred on y.
function placeChipText(place) { return place > 0 ? String(place) : 'DSQ'; }
function placeChipWidth(ctx, place) {
  ctx.font = '800 11px "Albert Sans", system-ui, sans-serif';
  return Math.max(14, Math.ceil(ctx.measureText(placeChipText(place)).width + 7));
}
function paintPlaceChip(ctx, place, x, y) {
  const w = placeChipWidth(ctx, place), h = 14, r = 7;
  const medal = MEDAL_COLORS['medal' + place];
  roundedRect(ctx, x, y - h / 2, w, h, r);
  if (medal) {
    const grad = ctx.createRadialGradient(x + w / 2 - 2, y - 2, 1, x + w / 2, y, r);
    grad.addColorStop(0, medal.light);
    grad.addColorStop(1, medal.fill);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = place > 0 ? 'rgba(14, 34, 72, 0.98)' : 'rgba(160, 22, 22, 0.98)';
  }
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = medal ? medal.rim : place > 0 ? '#9ec9ff' : '#ff8a80';
  ctx.stroke();
  ctx.font = '800 11px "Albert Sans", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = medal ? medal.text : '#ffffff';
  ctx.fillText(placeChipText(place), x + w / 2, y + 0.5);
  ctx.textAlign = 'left';
  return w;
}

function paintLabelTexture(lines) {
  const role0 = lines.length === 1 ? lines[0].role : '';
  if (MEDAL_COLORS[role0]) return paintMedalTexture(lines[0]);
  const badge = role0 === 'badge';
  // Finish place (finish.js): the penalty count badge's shape, in navy.
  const place = role0 === 'place';
  const turn = role0 === 'turn';
  const cleared = role0 === 'cleared';
  // Course marks: the next mark, a rounded one, and a plain mark number.
  const next = role0 === 'next';
  const rounded = role0 === 'rounded';
  const markno = role0 === 'markno';
  const compact = badge || place || turn || cleared || next || rounded || markno;
  const rule15 = lines.some((line) => line.id === '15' && line.role === 'final');
  const fontPx = compact ? 12 : 14;
  const font = '700 ' + fontPx + 'px "Albert Sans", system-ui, sans-serif';
  const dimFont = '500 ' + fontPx + 'px "Albert Sans", system-ui, sans-serif';
  const lineH = compact ? 16 : 18;
  const padX = compact ? 6 : 7;
  const padY = 4;

  const measure = document.createElement('canvas').getContext('2d');
  measure.font = font;
  // A finish place (name badge, line.place) sits before the text.
  const PLACE_GAP = 4;
  const chipW = (line) => (line.place !== undefined ? placeChipWidth(measure, line.place) + PLACE_GAP : 0);
  let maxW = 0;
  for (let i = 0; i < lines.length; i++) {
    const cw = chipW(lines[i]);
    measure.font = font;
    const w = measure.measureText(lines[i].text).width + cw;
    if (w > maxW) maxW = w;
  }
  const width = Math.max(8, Math.ceil(maxW + padX * 2));
  const height = Math.max(8, Math.ceil(lines.length * lineH + padY * 2));
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * dpr);
  canvas.height = Math.ceil(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  roundedRect(ctx, 0.5, 0.5, width - 1, height - 1, 3);
  if (badge) {
    ctx.fillStyle = 'rgba(160, 22, 22, 0.94)';
    ctx.fill();
    ctx.strokeStyle = '#ff8a80';
  } else if (place) {
    ctx.fillStyle = 'rgba(14, 34, 72, 0.94)';
    ctx.fill();
    ctx.strokeStyle = '#9ec9ff';
  } else if (turn) {
    ctx.fillStyle = 'rgba(72, 48, 0, 0.94)';
    ctx.fill();
    ctx.strokeStyle = '#ffc240';
  } else if (cleared) {
    ctx.fillStyle = 'rgba(10, 78, 42, 0.94)';
    ctx.fill();
    ctx.strokeStyle = '#8dffb0';
  } else if (next) {
    ctx.fillStyle = 'rgba(22, 92, 10, 0.94)';
    ctx.fill();
    ctx.strokeStyle = '#7dff5a';
  } else if (rounded) {
    ctx.fillStyle = 'rgba(50, 56, 64, 0.85)';
    ctx.fill();
    ctx.strokeStyle = '#8a96a3';
  } else if (markno) {
    ctx.fillStyle = 'rgba(70, 36, 0, 0.9)';
    ctx.fill();
    ctx.strokeStyle = '#ff8c00';
  } else if (rule15) {
    ctx.fillStyle = 'rgba(40, 28, 0, 0.92)';
    ctx.fill();
    ctx.strokeStyle = '#ffc240';
  } else {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  }
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inhibited = line.role === 'inhibited';
    ctx.font = inhibited ? dimFont : font;
    if (line.role === 'badge' || line.role === 'place' || line.role === 'cleared' || line.role === 'next') ctx.fillStyle = '#ffffff';
    else if (line.role === 'rounded') ctx.fillStyle = '#c9d1da';
    else if (line.role === 'markno') ctx.fillStyle = '#ffd9a8';
    else if (line.role === 'turn') ctx.fillStyle = '#ffe7a3';
    else if (inhibited) ctx.fillStyle = 'rgba(210, 214, 220, 0.72)';
    else if (line.id === '15') ctx.fillStyle = '#ffe7a3';
    else if (line.role === 'final' && String(line.text).indexOf('both') !== -1) ctx.fillStyle = '#ffd0d0';
    else if (line.role === 'final') ctx.fillStyle = '#e9ffe8';
    else ctx.fillStyle = '#ffffff';
    const y = padY + lineH * i + lineH / 2;
    let tx = padX;
    if (line.place !== undefined) {
      const style = ctx.fillStyle;
      tx += paintPlaceChip(ctx, line.place, padX, y) + PLACE_GAP;
      ctx.font = inhibited ? dimFont : font;
      ctx.fillStyle = style;
    }
    ctx.fillText(line.text, tx, y);
    if (inhibited) {
      const textW = ctx.measureText(line.text).width;
      ctx.strokeStyle = '#f2f4f8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(padX, y);
      ctx.lineTo(padX + textW, y);
      ctx.stroke();
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  if (THREE.SRGBColorSpace) texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { texture, width, height };
}

function labelTexture(lines) {
  const key = (Math.min(2, window.devicePixelRatio || 1)) + '@' + labelSignature(lines);
  let cached = labelTextureCache.get(key);
  if (!cached) {
    cached = paintLabelTexture(lines);
    labelTextureCache.set(key, cached);
  }
  return cached;
}

function labelGroup(index) {
  while (labelGroupPool.length <= index) {
    const group = new THREE.Group();
    group.frustumCulled = false;
    const text = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      markOverlay(new THREE.MeshBasicMaterial({
        side: THREE.DoubleSide,
        premultipliedAlpha: false,
      }))
    );
    text.frustumCulled = false;
    text.renderOrder = ORDER_LABEL;
    const track = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      markOverlay(new THREE.MeshBasicMaterial({
        color: 0x3a2a00,
        opacity: 0.95,
        side: THREE.DoubleSide,
      }))
    );
    track.frustumCulled = false;
    track.renderOrder = ORDER_LABEL;
    const fill = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      markOverlay(new THREE.MeshBasicMaterial({
        color: 0xffc240,
        side: THREE.DoubleSide,
      }))
    );
    fill.frustumCulled = false;
    fill.renderOrder = ORDER_LABEL_FILL;
    group.add(text);
    group.add(track);
    group.add(fill);
    scene.add(group);
    labelGroupPool.push({ group, text, track, fill, signature: '' });
  }
  return labelGroupPool[index];
}

function worldPerPixel(x, y) {
  const height = renderer.domElement.clientHeight || 1;
  const vFov = camera.fov * Math.PI / 180;
  const distance = Math.max(0.5, Math.hypot(camera.position.x - x, camera.position.y - y, camera.position.z));
  return 2 * Math.tan(vFov / 2) * distance / height;
}

function renderRuleLabels(labels) {
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    const lines = label.lines && label.lines.length
      ? label.lines
      : [{ text: label.text || '', role: 'final', id: '' }];
    const entry = labelGroup(i);
    const sig = labelSignature(lines);
    if (entry.signature !== sig) {
      const painted = labelTexture(lines);
      entry.text.material.map = painted.texture;
      entry.text.material.needsUpdate = true;
      entry.texW = painted.width;
      entry.texH = painted.height;
      entry.signature = sig;
    }
    const texW = entry.texW;
    const texH = entry.texH;
    const s = worldPerPixel(label.x, label.y);
    entry.group.position.set(label.x, label.y, label.badge ? 0.45 : 0.4);
    entry.group.scale.set(s, s, 1);
    entry.group.visible = true;

    const showBar = !!label.rule15;
    const barH = showBar ? 7 : 0;
    const gap = label.badge ? 4 : 8;
    entry.text.scale.set(texW, texH, 1);
    entry.text.position.set(0, gap + barH + texH / 2, 0);

    if (showBar) {
      const progress = Math.max(0, Math.min(1, Number(label.progress) || 0));
      entry.track.visible = true;
      entry.fill.visible = true;
      entry.track.scale.set(texW, barH, 1);
      entry.track.position.set(0, gap + barH / 2, 0);
      const fillW = Math.max(0.01, texW * progress);
      entry.fill.scale.set(fillW, barH, 1);
      entry.fill.position.set(-texW / 2 + fillW / 2, gap + barH / 2, 0.2);
    } else {
      entry.track.visible = false;
      entry.fill.visible = false;
    }
  }
  for (let i = labels.length; i < labelGroupPool.length; i++) {
    labelGroupPool[i].group.visible = false;
  }
}

function contactMarkTexture() {
  if (contactTexture) return contactTexture;
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, 64, 64);
  ctx.beginPath();
  ctx.arc(32, 32, 26, 0, Math.PI * 2);
  ctx.strokeStyle = '#ffe08a';
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(32, 32, 7, 0, Math.PI * 2);
  ctx.fillStyle = '#fff6d0';
  ctx.fill();
  contactTexture = new THREE.CanvasTexture(canvas);
  if (THREE.SRGBColorSpace) contactTexture.colorSpace = THREE.SRGBColorSpace;
  contactTexture.needsUpdate = true;
  return contactTexture;
}

function contactMark(index) {
  while (contactPool.length <= index) {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      markOverlay(new THREE.MeshBasicMaterial({
        map: contactMarkTexture(),
        side: THREE.DoubleSide,
        premultipliedAlpha: false,
      }))
    );
    mesh.frustumCulled = false;
    mesh.renderOrder = ORDER_CONTACT;
    scene.add(mesh);
    contactPool.push(mesh);
  }
  return contactPool[index];
}

function renderContacts(marks) {
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    const mesh = contactMark(i);
    const d = Math.max(0.2, mark.radius * 2);
    mesh.position.set(mark.x, mark.y, 0.32);
    mesh.scale.set(d, d, 1);
    mesh.material.opacity = mark.opacity !== undefined ? mark.opacity : 1;
    mesh.visible = true;
  }
  for (let i = marks.length; i < contactPool.length; i++) {
    contactPool[i].visible = false;
  }
}

// Size the drawing buffer from the canvas's CSS box (#sim_canvas in
// index.html), not the window: the touch-controls panel shrinks the canvas
// to the top half, and the aspect has to follow that box.
function resizeRenderer() {
  const canvas = renderer.domElement;
  const width = Math.max(canvas.clientWidth || window.innerWidth, 1);
  const height = Math.max(canvas.clientHeight || window.innerHeight, 1);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
  _lineResolution.set(width, height);
}

// size: { width, height } of the map in world units.
export function initRenderer(size, planeMat, view) {
  // Far plane: 85 covered zoom 70 on the 75 m map; bigger maps zoom out
  // further (map-size.js cameraLimits), so it follows the zoom limit.
  camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, Math.max(85, (view.camera_zoom_max || 70) + 15));
  camera.position.z = 60;
  camera.position.y = 20;
  scene = new THREE.Scene();

  // Texels are opaque. A transparent field joins the transparent pass and
  // can paint over strokes once their depths quantize together.
  planeMat.transparent = false;
  planeMat.depthTest = true;
  planeMat.depthWrite = true;
  fluidPlane = new THREE.Mesh(new THREE.PlaneGeometry(size.width, size.height), planeMat);
  _planeBase = { w: size.width, h: size.height };
  fluidPlane.position.z = -0.01;
  fluidPlane.renderOrder = ORDER_FIELD;
  scene.add(fluidPlane);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  const canvas = renderer.domElement;
  // Position and size come from #sim_canvas in index.html (display: block,
  // fixed, the window below the top bar, minus the touch-controls panel
  // when it is docked). Inline canvases
  // sit on the text baseline and leave a gap that opens scrollbars.
  canvas.id = 'sim_canvas';
  document.body.appendChild(renderer.domElement);
  resizeRenderer();
  window.addEventListener('resize', resizeRenderer);
  if (typeof ResizeObserver === 'function') new ResizeObserver(resizeRenderer).observe(canvas);
}

// The field plane covers the lattice, which is the map rounded up to whole
// root cells. At the default resolution that is exactly map.width × map.height.
export function setFluidPlaneSize(width, height) {
  if (!fluidPlane || !_planeBase) return;
  fluidPlane.scale.set(width / _planeBase.w, height / _planeBase.h, 1);
}

// Live map resize (remote room config with new map dims): rebuild the field
// plane at the new map size, scale it to the lattice, and stretch the far
// plane to the new zoom-out limit.
export function resetFluidPlane(mapW, mapH, latticeW, latticeH, zoomMax) {
  if (!fluidPlane) return;
  fluidPlane.geometry.dispose();
  fluidPlane.geometry = new THREE.PlaneGeometry(mapW, mapH);
  _planeBase = { w: mapW, h: mapH };
  setFluidPlaneSize(latticeW, latticeH);
  resizeTracerPlane(mapW, mapH);
  if (camera && zoomMax) { camera.far = Math.max(85, zoomMax + 15); camera.updateProjectionMatrix(); }
}

// Flow tracers (flow-tracers.js): world-anchored ping-pong trail FBO
// (earth.nullschool.net style). Two 8-bit RGBA WebGLRenderTargets cover the
// course world bounds; each frame the previous target fades with an 8-bit-safe
// floor clamp, and every advected particle stamps a 1-step anti-aliased quad.
// A single composite quad (tracerLines) draws the trails at ORDER_TRACERS = 0.5
// with a subtle dark-navy halo so streaks read on both black gusts and white lulls.
let tracers = null, tracerLines = null, _tracerT = null;
let _trailRT = null, _trailIdx = 0, _trailW = 0, _trailH = 0;
let _trailCam = null;
let _trailFadeScene = null, _trailFadeMat = null;
let _trailStepScene = null, _trailStepMesh = null, _trailStepCap = 0;
let _trailNeedsClear = true;
// Luminous cool-white / pale ice-blue palette over the dark navy-to-black field.
const TRACER_SLOW_ON_FIELD = [0.70, 0.86, 1.0], TRACER_FAST_ON_FIELD = [0.97, 0.99, 1.0];
const TRACER_SLOW_RGB = [0.35, 0.68, 1.0], TRACER_FAST_RGB = [0.98, 0.99, 1.0];
// Live settings from the Tracers / Life / Tail inputs (setTracerParams).
// count null = auto (tracerCountFor the map size and device).
const _tracerParams = { count: null, lifetime: TRACER_LIFETIME_S, tail: TRACER_TAIL_S };
function isTouchDevice() {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}
function autoTracerCount() {
  const mw = _planeBase ? _planeBase.w : 100, mh = _planeBase ? _planeBase.h : 200;
  return tracerCountFor(mw, mh, { touch: isTouchDevice() });
}
function autoTracerQuality() { return isTouchDevice() ? 'lite' : 'full'; }

function trailTargetSize(mw, mh) {
  const touch = isTouchDevice();
  const pxPerM = touch ? 6 : 11;
  const maxDim = touch ? 1024 : 2048;
  const minDim = 256;
  const scale = Math.min(1, maxDim / Math.max(mw * pxPerM, mh * pxPerM));
  const w = Math.max(minDim, Math.round((mw * pxPerM * scale) / 4) * 4);
  const h = Math.max(minDim, Math.round((mh * pxPerM * scale) / 4) * 4);
  return { w, h };
}

function clearTrailTargets() {
  if (!renderer || !_trailRT) { _trailNeedsClear = true; return; }
  const prevTarget = renderer.getRenderTarget();
  const prevColor = new THREE.Color();
  renderer.getClearColor(prevColor);
  const prevAlpha = renderer.getClearAlpha();
  renderer.setClearColor(0x000000, 0);
  for (let i = 0; i < 2; i++) {
    renderer.setRenderTarget(_trailRT[i]);
    renderer.clear(true, false, false);
  }
  renderer.setClearColor(prevColor, prevAlpha);
  renderer.setRenderTarget(prevTarget);
  _trailNeedsClear = false;
}

function ensureTrailResources(count) {
  const mw = _planeBase ? _planeBase.w : 100, mh = _planeBase ? _planeBase.h : 200;
  const { w, h } = trailTargetSize(mw, mh);
  if (!_trailRT || _trailW !== w || _trailH !== h) {
    if (_trailRT) { _trailRT[0].dispose(); _trailRT[1].dispose(); }
    const opts = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
    };
    _trailRT = [new THREE.WebGLRenderTarget(w, h, opts), new THREE.WebGLRenderTarget(w, h, opts)];
    _trailW = w; _trailH = h;
    _trailIdx = 0;
    _trailNeedsClear = true;
  }
  if (!_trailCam) {
    _trailCam = new THREE.OrthographicCamera(-mw / 2, mw / 2, mh / 2, -mh / 2, -1, 1);
  } else {
    _trailCam.left = -mw / 2; _trailCam.right = mw / 2;
    _trailCam.top = mh / 2; _trailCam.bottom = -mh / 2;
    _trailCam.updateProjectionMatrix();
  }
  if (!_trailFadeScene) {
    _trailFadeScene = new THREE.Scene();
    _trailFadeMat = new THREE.ShaderMaterial({
      uniforms: {
        uPrev: { value: null },
        uDecay: { value: 0.96 },
        uFloorSub: { value: 1.0 / 255.0 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D uPrev;
        uniform float uDecay;
        uniform float uFloorSub;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(uPrev, vUv);
          float a = max(0.0, c.a * uDecay - uFloorSub);
          vec3 rgb = c.a > 0.001 ? c.rgb * (a / c.a) : vec3(0.0);
          gl_FragColor = vec4(rgb, a);
        }
      `,
      depthTest: false,
      depthWrite: false,
      transparent: false,
      side: THREE.DoubleSide,
    });
    _trailFadeScene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), _trailFadeMat));
  }
  if (!_trailStepScene || _trailStepCap < count) {
    if (_trailStepMesh) _trailStepMesh.geometry.dispose();
    const cap = Math.max(count, 256);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cap * 4 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(cap * 4 * 2), 2).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cap * 4 * 4), 4).setUsage(THREE.DynamicDrawUsage));
    const idx = new Uint32Array(cap * 6);
    for (let i = 0; i < cap; i++) {
      const v = i * 4, o = i * 6;
      idx[o] = v; idx[o + 1] = v + 1; idx[o + 2] = v + 2;
      idx[o + 3] = v; idx[o + 4] = v + 2; idx[o + 5] = v + 3;
    }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.setDrawRange(0, 0);
    if (!_trailStepScene) {
      _trailStepScene = new THREE.Scene();
      const stepMat = new THREE.ShaderMaterial({
        vertexShader: `
          attribute vec4 color;
          varying vec2 vUv;
          varying vec4 vColor;
          void main() {
            vUv = uv;
            vColor = color;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        uniforms: {
          uStepDecay: { value: 0.96 },
        },
        fragmentShader: `
          uniform float uStepDecay;
          varying vec2 vUv;
          varying vec4 vColor;
          void main() {
            // Smooth transverse anti-aliasing + continuous longitudinal fade across step.
            float edge = smoothstep(1.0, 0.18, abs(vUv.x));
            float grad = mix(uStepDecay, 1.0, clamp(vUv.y, 0.0, 1.0));
            float a = vColor.a * edge * grad;
            if (a < 0.004) discard;
            gl_FragColor = vec4(vColor.rgb * a, a);
          }
        `,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        side: THREE.DoubleSide,
        blending: THREE.CustomBlending,
        blendEquation: THREE.MaxEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
      });
      _trailStepMesh = new THREE.Mesh(geo, stepMat);
      _trailStepMesh.frustumCulled = false;
      _trailStepScene.add(_trailStepMesh);
    } else {
      _trailStepMesh.geometry = geo;
    }
    _trailStepCap = cap;
  }
  if (!tracerLines) {
    const compMat = new THREE.ShaderMaterial({
      uniforms: {
        uTrail: { value: _trailRT[0].texture },
        uTexel: { value: new THREE.Vector2(1 / w, 1 / h) },
        uOpacity: { value: 0.72 },
        uHaloStrength: { value: 0.38 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D uTrail;
        uniform vec2 uTexel;
        uniform float uOpacity;
        uniform float uHaloStrength;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(uTrail, vUv);
          float h = 0.0;
          if (uHaloStrength > 0.001) {
            vec2 d = uTexel * 1.6;
            h = max(
              max(texture2D(uTrail, vUv + vec2(d.x, 0.0)).a, texture2D(uTrail, vUv - vec2(d.x, 0.0)).a),
              max(texture2D(uTrail, vUv + vec2(0.0, d.y)).a, texture2D(uTrail, vUv - vec2(0.0, d.y)).a)
            );
          }
          float haloA = h * uHaloStrength * (1.0 - c.a * 0.65);
          vec3 haloCol = vec3(0.04, 0.09, 0.22);
          vec3 rgb = c.rgb * uOpacity + haloCol * haloA * (1.0 - c.a * uOpacity);
          float a = clamp(c.a * uOpacity + haloA * (1.0 - c.a * uOpacity), 0.0, 1.0);
          if (a < 0.004) discard;
          gl_FragColor = vec4(rgb / max(a, 0.001), a);
        }
      `,
      transparent: true,
    });
    markOverlay(compMat);
    tracerLines = new THREE.Mesh(new THREE.PlaneGeometry(mw, mh), compMat);
    tracerLines.position.z = 0.005;
    tracerLines.renderOrder = ORDER_TRACERS;
    tracerLines.frustumCulled = false;
    tracerLines.visible = false;
    scene.add(tracerLines);
  } else {
    tracerLines.material.uniforms.uTexel.value.set(1 / w, 1 / h);
  }
}

function resizeTracerPlane(mapW, mapH) {
  if (tracerLines) {
    tracerLines.geometry.dispose();
    tracerLines.geometry = new THREE.PlaneGeometry(mapW, mapH);
  }
  if (_trailCam) {
    _trailCam.left = -mapW / 2; _trailCam.right = mapW / 2;
    _trailCam.top = mapH / 2; _trailCam.bottom = -mapH / 2;
    _trailCam.updateProjectionMatrix();
  }
  _trailNeedsClear = true;
  if (tracers && !_tracerParams.count) {
    tracers.setCount(autoTracerCount());
    ensureTrailResources(tracers.count);
  }
}

// p: { count (null/0 = auto), lifetime (s), tail (s) }; applies live.
export function setTracerParams(p = {}) {
  if ('count' in p) _tracerParams.count = p.count >= 10 ? p.count : null;
  if (p.lifetime > 0) _tracerParams.lifetime = p.lifetime;
  if (p.tail >= 0) _tracerParams.tail = p.tail;
  if (!tracers) return;
  tracers.setLifetime(_tracerParams.lifetime);
  tracers.setTail(_tracerParams.tail);
  tracers.setQuality(autoTracerQuality());
  const changed = tracers.setCount(_tracerParams.count || autoTracerCount());
  if (changed) {
    ensureTrailResources(tracers.count);
    _trailNeedsClear = true;
  }
}
export function getTracerParams() { return { ..._tracerParams, count: tracers ? tracers.count : (_tracerParams.count || autoTracerCount()) }; }
export function setFlowGrid(grid) {
  if (!grid || !scene) return;
  if (!tracers) {
    const count = Math.min(TRACER_COUNT_LIMIT, _tracerParams.count || autoTracerCount());
    tracers = new FlowTracers({ count, lifetime: _tracerParams.lifetime, tail: _tracerParams.tail, quality: autoTracerQuality() });
    ensureTrailResources(count);
  }
  tracers.setGrid(grid);
}
export function getTracers() { return tracers; }
// After a replay seek: respawn the pool on the current grid, clear old FBO
// trails, and reset the advection clock so a long seek dt does not fling tails.
export function reseedFlowTracers() {
  _tracerT = null;
  if (tracers && tracers.grid) tracers.reseed();
  clearTrailTargets();
}

// Replay pause / end: freeze advection and trail decay (keep current FBO intact).
let _tracersFrozen = false;
export function setFlowTracersFrozen(on) {
  _tracersFrozen = !!on;
  if (on) _tracerT = null;
}
export function flowTracersFrozen() { return _tracersFrozen; }

// Headless browser checks read the live pool (count, lifetime, tail, quality).
if (typeof window !== 'undefined') {
  window.__tracers = () => tracers && { count: tracers.count, lifetime: tracers.lifetime, tail: tracers.tail, quality: tracers.quality, segments: tracers.segments, visible: !!(tracerLines && tracerLines.visible), frozen: _tracersFrozen, fbo: _trailRT ? [_trailW, _trailH] : null };
  window.__tracerSnapshot = () => {
    if (!tracers) return null;
    const n = tracers.count;
    const out = new Array(n * 3);
    for (let i = 0; i < n; i++) { out[i * 3] = tracers.x[i]; out[i * 3 + 1] = tracers.y[i]; out[i * 3 + 2] = tracers.age[i]; }
    return out;
  };
}

function renderTracers() {
  const now = performance.now();
  const on = !!(_view && _view.show_fields && tracers && tracers.grid);
  if (tracerLines) {
    if (!on && tracerLines.visible) clearTrailTargets();
    tracerLines.visible = on;
  }
  if (!on) { _tracerT = null; return; }
  ensureTrailResources(tracers.count);
  if (_trailNeedsClear) clearTrailTargets();

  const onField = !!(fluidPlane && fluidPlane.visible);
  tracerLines.material.uniforms.uHaloStrength.value = onField ? 0.34 : 0.0;
  tracerLines.material.uniforms.uOpacity.value = onField ? 0.64 : 0.86;

  if (_tracersFrozen) {
    _tracerT = null;
    tracerLines.material.uniforms.uTrail.value = _trailRT[_trailIdx].texture;
    return;
  }

  const dt = _tracerT === null ? 0 : Math.min(0.1, (now - _tracerT) / 1000);
  _tracerT = now;
  if (!(dt > 0)) {
    tracerLines.material.uniforms.uTrail.value = _trailRT[_trailIdx].texture;
    return;
  }

  tracers.step(dt);

  const mw = _planeBase ? _planeBase.w : 100;
  const texelM = _trailW > 0 ? mw / _trailW : 0.1;
  const halfWidth = Math.max(texelM * 0.85, Math.min(0.13, mw * 0.00082));
  const geo = _trailStepMesh.geometry;
  const quads = tracers.writeStepQuads(
    geo.attributes.position.array,
    geo.attributes.uv.array,
    geo.attributes.color.array,
    {
      halfWidth,
      minAlpha: 0.24,
      maxAlpha: 0.90,
      slow: onField ? TRACER_SLOW_ON_FIELD : TRACER_SLOW_RGB,
      fast: onField ? TRACER_FAST_ON_FIELD : TRACER_FAST_RGB,
    },
  );
  geo.setDrawRange(0, quads * 6);
  geo.attributes.position.needsUpdate = true;
  geo.attributes.uv.needsUpdate = true;
  geo.attributes.color.needsUpdate = true;

  // Ping-pong: fade prev -> curr, then stamp this frame's step quads onto curr.
  const prevIdx = _trailIdx;
  const nextIdx = 1 - _trailIdx;
  const tailS = tracers.tail;
  const decay = tailS > 0.02 ? Math.exp(-dt / (tailS * 0.72)) : 0.0;
  const floorSub = tailS > 0.02 ? Math.max(0.65 / 255.0, (dt / Math.max(0.2, tailS)) * (1.1 / 255.0)) : 1.0;
  _trailStepMesh.material.uniforms.uStepDecay.value = decay;

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  renderer.autoClear = false;

  _trailFadeMat.uniforms.uPrev.value = _trailRT[prevIdx].texture;
  _trailFadeMat.uniforms.uDecay.value = decay;
  _trailFadeMat.uniforms.uFloorSub.value = floorSub;

  renderer.setRenderTarget(_trailRT[nextIdx]);
  renderer.render(_trailFadeScene, _trailCam);
  if (quads > 0) renderer.render(_trailStepScene, _trailCam);

  renderer.setRenderTarget(prevTarget);
  renderer.autoClear = prevAutoClear;

  _trailIdx = nextIdx;
  tracerLines.material.uniforms.uTrail.value = _trailRT[_trailIdx].texture;
}

// Boat trails (boat-trails.js): one Points buffer, world-size round dots with
// per-dot RGBA (alpha fades with age). The
// buffer grows (doubling) to fit the live dot count and is drawn up to it.
let trailPointsCap = 1024;
const trails = new BoatTrails({ interval: TRAIL_INTERVAL_S, duration: TRAIL_DURATION_S, size: TRAIL_SIZE_M });
let trailPoints = null, _trailsOn = true;
export function setBoatTrailsOn(on) { _trailsOn = !!on; }
export function setTrailParams(p = {}) { trails.set(p); }
export function getBoatTrails() { return trails; }
// Called per frame with frame.state (sim time ts, epoch ep, boats, colours bc).
export function updateBoatTrails(state, statics) {
  if (statics) _ghostHulls = statics.hulls || null;
  if (!state || !state.boats) return;
  trails.update(state.ts, state.boats, state.ep);
  _ghostBoats = state.boats;
}

// Ghost boats (ghost-boat.js): each boat's hull outline moved along the
// constant turn-rate prediction, lookahead s ahead. Pooled THREE.Lines.
let _ghostOn = false, _ghostAhead = GHOST_AHEAD_S, _ghostBoats = null, _ghostHulls = null;
const ghostPool = [];
export function setGhostParams({ on, ahead } = {}) {
  if (on !== undefined) _ghostOn = !!on;
  if (ahead >= 0 && ahead <= GHOST_MAX_AHEAD_S) _ghostAhead = ahead;
}
function renderGhosts() {
  let k = 0;
  const list = _ghostOn && _ghostAhead > 0 ? ghostOutlines(_ghostBoats, _ghostHulls, _ghostAhead) : [];
  for (const g of list) {
    const n = g.pts.length / 2;
    let line = ghostPool[k];
    if (!line || fatCapacity(line) < n) {
      if (line) { scene.remove(line); line.geometry.dispose(); line.material.dispose(); }
      line = fatLine(Math.max(n, 16), fatMaterial({ transparent: true, opacity: GHOST_OPACITY, depthTest: false, depthWrite: false }));
      line.renderOrder = ORDER_HULL;
      scene.add(line);
      ghostPool[k] = line;
    }
    setFatPoints(line, g.pts, n);
    const rgb = trailColorOf(g.i) || [1, 1, 1];
    line.material.color.setRGB(rgb[0], rgb[1], rgb[2]);
    line.visible = true;
    k++;
  }
  for (; k < ghostPool.length; k++) ghostPool[k].visible = false;
  if (typeof window !== 'undefined') window.__ghosts = { drawn: list.length, ids: list.map((g) => g.id), boats: _ghostBoats ? _ghostBoats.length : 0, on: _ghostOn, ahead: _ghostAhead };
}

// Hull fill (boat-colors.js colour by boat index): the drawn hull outline
// (statics.hulls by boat id at the frame pose, ghostOutlines at t = 0)
// as a triangle fan; Box2D hulls are convex. Pooled THREE.Meshes.
const hullFillPool = [];
function renderHullFills() {
  let k = 0;
  const list = ghostOutlines(_ghostBoats, _ghostHulls, 0);
  for (const g of list) {
    const n = g.pts.length / 2 - 1; // last point closes the outline
    if (n < 3) continue;
    let mesh = hullFillPool[k];
    if (!mesh || mesh.geometry.attributes.position.count < (n - 2) * 3) {
      if (mesh) { scene.remove(mesh); mesh.geometry.dispose(); mesh.material.dispose(); }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(Math.max(n - 2, 8) * 9), 3).setUsage(THREE.DynamicDrawUsage));
      mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ transparent: true, opacity: HULL_FILL_OPACITY, side: THREE.DoubleSide, depthTest: false, depthWrite: false }));
      mesh.renderOrder = ORDER_HULL_FILL;
      mesh.frustumCulled = false;
      scene.add(mesh);
      hullFillPool[k] = mesh;
    }
    const pos = mesh.geometry.attributes.position.array, p = g.pts;
    let o = 0;
    for (let q = 1; q < n - 1; q++) {
      pos[o++] = p[0]; pos[o++] = p[1]; pos[o++] = 0;
      pos[o++] = p[q * 2]; pos[o++] = p[q * 2 + 1]; pos[o++] = 0;
      pos[o++] = p[q * 2 + 2]; pos[o++] = p[q * 2 + 3]; pos[o++] = 0;
    }
    mesh.geometry.setDrawRange(0, o / 3);
    mesh.geometry.attributes.position.needsUpdate = true;
    // Palette colour either way. Right-of-way circles do not recolor hulls.
    // A finish ghost (finish-ghost.js) is greyed and faded.
    const gh = ghostDrawn(_ghostBoats[g.i]);
    const rgb = gh ? colorRgb(desaturate(boatColor(g.i))) : trailColorOf(g.i);
    mesh.material.color.setRGB(rgb[0], rgb[1], rgb[2]);
    mesh.material.opacity = gh ? HULL_FILL_OPACITY * FINISH_GHOST_OPACITY : HULL_FILL_OPACITY;
    mesh.visible = true;
    k++;
  }
  for (; k < hullFillPool.length; k++) hullFillPool[k].visible = false;
  if (typeof window !== 'undefined') window.__hullFills = list.map((g) => ({ id: g.id, i: g.i, color: boatColor(g.i) }));
}

// Right-of-way circles (row-outline.js). sceneData.rowCircles is set only
// while the setting is on: one Line2 ring (LINE_WIDTH_PX, same as the other
// map strokes) per opponent in active rule range, centred on that boat.
// The stroke sits outside the hull, so the fill stays readable. Pooled.
const rowCirclePool = [];
function renderRowCircles(circles) {
  let k = 0;
  const list = circles || [];
  for (const c of list) {
    const pts = c.pts;
    const n = pts && pts.length / 2;
    if (!n || n < 2) continue;
    let line = rowCirclePool[k];
    if (!line || fatCapacity(line) < n) {
      if (line) { scene.remove(line); line.geometry.dispose(); line.material.dispose(); }
      line = fatLine(Math.max(n, 64), markOverlay(fatMaterial({ color: c.color })));
      line.renderOrder = ORDER_ROW_CIRCLE;
      scene.add(line);
      rowCirclePool[k] = line;
    }
    setFatPoints(line, pts, n);
    line.material.color.setHex(c.color);
    line.visible = true;
    k++;
  }
  for (; k < rowCirclePool.length; k++) rowCirclePool[k].visible = false;
  if (typeof window !== 'undefined') {
    window.__rowCircles = list.map((c) => ({ id: c.id, x: c.x, y: c.y, r: c.r, color: c.color }));
  }
}

function trailColorOf(i) {
  return colorRgb(boatColor(i));
}
const _trailColorCache = [];
function trailMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { uSize: { value: TRAIL_SIZE_M }, uScale: { value: 1 } },
    vertexShader: `
      attribute vec4 color;
      uniform float uSize;
      uniform float uScale;
      varying vec4 vColor;
      void main() {
        vColor = color;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = max(1.5, uSize * uScale / -mv.z);
      }`,
    fragmentShader: `
      varying vec4 vColor;
      void main() {
        vec2 d = gl_PointCoord - vec2(0.5);
        float r = length(d);
        if (r > 0.5) discard;
        gl_FragColor = vec4(vColor.rgb, vColor.a * smoothstep(0.5, 0.38, r));
      }`,
    transparent: true, depthTest: false, depthWrite: false,
  });
}
function renderTrails() {
  const want = trails.boats.length * trails.cap;
  if (trailPoints && want > trailPointsCap) {
    while (trailPointsCap < want) trailPointsCap *= 2;
    scene.remove(trailPoints);
    trailPoints.geometry.dispose();
    trailPoints.material.dispose();
    trailPoints = null;
  }
  if (!trailPoints) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(trailPointsCap * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(trailPointsCap * 4), 4).setUsage(THREE.DynamicDrawUsage));
    trailPoints = new THREE.Points(geo, trailMaterial());
    trailPoints.renderOrder = ORDER_TRAILS;
    trailPoints.frustumCulled = false;
    scene.add(trailPoints);
  }
  trailPoints.visible = _trailsOn;
  if (!_trailsOn) return;
  const g = trailPoints.geometry;
  _trailColorCache.length = 0;
  const n = trails.write(g.attributes.position.array, g.attributes.color.array, (i) => _trailColorCache[i] || (_trailColorCache[i] = trailColorOf(i)));
  g.setDrawRange(0, n);
  g.attributes.position.needsUpdate = true;
  g.attributes.color.needsUpdate = true;
  // World size → pixels: point size = size × (buffer height / (2 tan(fov/2))) / depth.
  const h = renderer.getDrawingBufferSize(_trailBuf).y;
  trailPoints.material.uniforms.uScale.value = h / (2 * Math.tan(camera.fov * Math.PI / 360));
  trailPoints.material.uniforms.uSize.value = trails.size;
}
const _trailBuf = new THREE.Vector2();
if (typeof window !== 'undefined') window.__trails = () => ({ dots: trails.count(), boats: trails.boats.length, interval: trails.interval, duration: trails.duration, size: trails.size, on: _trailsOn, cap: trails.cap });

export function getCamera() {
  return camera;
}

// getScene(): { bodies, guides, devMode } from the host (main.js).
// options.loop false (remote mode): no animation loop; the caller draws with
// renderNow() when a server frame arrives.
// options.afterRender(): called after each drawn frame, once the camera has
// moved (HTML overlays that track the scene, e.g. the autopilot button).
let _afterRender = null;
export function startAnimation(view, getScene, options = {}) {
  _view = view;
  _getScene = getScene;
  _afterRender = typeof options.afterRender === 'function' ? options.afterRender : null;
  if (options.loop !== false) renderer.setAnimationLoop(animation);
}

// Draw one frame now (no frame-rate cap). Remote mode calls it per server frame.
export function renderNow() {
  if (!_getScene) return;
  animation(undefined);
}

// Rendering is capped at RENDER_FPS (the sim tick rate): frames from
// setAnimationLoop that arrive early are skipped. renderStats counts drawn
// frames for the headless 30 fps check.
export const RENDER_FPS = 30;
export const renderStats = { frames: 0 };
if (typeof window !== 'undefined') { window.__renderStats = renderStats; window.__renderNow = renderNow; }
let _nextRenderT = 0;

function animation(t) {
  const period = 1000 / RENDER_FPS;
  if (typeof t === 'number') {
    if (t + 1 < _nextRenderT) return;
    _nextRenderT = Math.max(_nextRenderT + period, t - period);
  }
  renderStats.frames++;
  camera.position.x = _view.camera_position_x;
  camera.position.y = _view.camera_position_y;
  camera.position.z = _view.camera_zoom;
  const sceneData = _getScene();
  if (fluidPlane) fluidPlane.visible = !sceneData.devMode && _fieldVisible;

  // Update persistent fixture lines — create/remove only when fixture set changes
  const seenFixtures = new Set();
  for (const body of sceneData.bodies) {
    seenFixtures.add(body.id);
    const line = fixtureLines.get(body.id);
    if (!line) {
      const created = createFixtureLine(body);
      fixtureLines.set(body.id, created);
      scene.add(created);
    } else {
      updateFixtureLine(line, body);
    }
  }

  renderGhosts();
  renderHullFills();
  renderRowCircles(sceneData.rowCircles);

  for (const [id, line] of fixtureLines) {
    if (!seenFixtures.has(id)) {
      scene.remove(line);
      line.geometry.dispose();
      line.material.dispose();
      fixtureLines.delete(id);
    }
  }

  // Update guide pool — reuse existing lines, hide extras.
  // Rule segments also get a filled stroke (guide lines are LINE_WIDTH_PX fat lines). Labels are HTML.
  const guides = sceneData.guides;
  let poolIdx = 0;
  let ruleIdx = 0;
  let abeamIdx = 0;
  let polyIdx = 0;
  const ruleLabels = [];
  const contactMarks = [];

  for (const r of guides) {
    if (r.type === 'label') {
      ruleLabels.push(r);
      continue;
    }
    if (r.type === 'contact') {
      contactMarks.push(r);
      continue;
    }
    if (r.type === 'abeam') {
      updateAbeamLine(abeamLine(abeamIdx++), r);
      continue;
    }
    if (r.type === 'polyline') {
      if (r.pts && r.pts.length >= 4) {
        const nPts = r.pts.length / 2;
        updatePolylineGuide(polylineGuide(polyIdx++, nPts), r);
      }
      continue;
    }
    if (r.type === 'rule') updateRuleRibbon(ruleRibbon(ruleIdx++), r);
    if (_view.show_forces === false && r.type === 'force') continue;
    if (r.refine && !_view.show_refinement) continue;

    if (poolIdx >= guidePool.length) {
      const line = fatLine(2, markOverlay(fatMaterial({ transparent: true })));
      line.renderOrder = ORDER_GUIDE;
      scene.add(line);
      guidePool.push(line);
    }

    const line = guidePool[poolIdx];
    _seg[0] = r.x1; _seg[1] = r.y1; _seg[2] = r.x2; _seg[3] = r.y2;
    setFatPoints(line, _seg, 2, r.z !== undefined ? r.z : 0);
    // Pooled lines are reused by any guide, so the order follows the guide.
    line.renderOrder = guideOrder(r);
    line.material.color.setHex(r.color !== undefined ? r.color : 0xff0000);
    line.material.opacity = r.opacity !== undefined ? r.opacity : 1.0;
    line.visible = true;
    poolIdx++;
  }

  for (let i = poolIdx; i < guidePool.length; i++) {
    guidePool[i].visible = false;
  }
  for (let i = ruleIdx; i < ruleRibbonPool.length; i++) {
    ruleRibbonPool[i].visible = false;
  }
  for (let i = abeamIdx; i < abeamPool.length; i++) {
    abeamPool[i].visible = false;
  }
  for (let i = polyIdx; i < polylinePool.length; i++) {
    polylinePool[i].visible = false;
  }
  renderContacts(contactMarks);
  renderRuleLabels(ruleLabels);
  renderTracers();
  renderTrails();

  renderer.render(scene, camera);
  if (_afterRender) _afterRender();

  fpsFrameCount++;
  if (fpsFrameCount % 30 === 0) {
    const now = performance.now();
    const fps = Math.round(30000 / (now - fpsLastTime));
    fpsEl.textContent = fps + ' fps';
    fpsLastTime = now;
  }
}
