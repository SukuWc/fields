// Comic-book speech bubble for the Mark wind overlay (scene-build.js
// markWindGuides, painted by renderer.js): a rounded body with a downward
// tail, one closed outline (body and tail filled and stroked together, so
// no seam crosses the tail's base). Pure geometry in CSS px, no DOM.
//
// The bubble is drawn above its anchor (the mark) at a fixed screen size;
// the tail tip sits SPEECH_TIP_GAP_PX above the top of the buoy at every
// zoom: tipOffsetPx turns the buoy radius (world m) into screen px with the
// current world-per-pixel scale.
export const SPEECH_PAD_X = 7;
export const SPEECH_PAD_Y = 4;
export const SPEECH_LINE_H = 16;
export const SPEECH_RADIUS = 6;
export const SPEECH_TAIL_W = 12;
export const SPEECH_TAIL_H = 8;
export const SPEECH_TIP_GAP_PX = 2;
// Stroke inset (a 1 px line stays inside the canvas).
const INSET = 0.5;

// Bubble size for content contentW px wide and n lines:
// { w, h (with the tail), bodyH }.
export function speechBubbleSize(contentW, n) {
  const w = Math.max(SPEECH_TAIL_W + 2 * SPEECH_RADIUS + 2, Math.ceil(contentW + 2 * SPEECH_PAD_X));
  const bodyH = Math.ceil(n * SPEECH_LINE_H + 2 * SPEECH_PAD_Y);
  return { w, h: bodyH + SPEECH_TAIL_H, bodyH };
}

// The outline as canvas path ops, one closed subpath, clockwise from the
// top-left corner: ['M', x, y] | ['L', x, y] | ['A', x1, y1, x2, y2, r]
// (arcTo) | ['Z']. The tail is centred: its base on the body's bottom edge,
// its tip at (w / 2, h − INSET).
export function speechBubblePath(w, bodyH, h = bodyH + SPEECH_TAIL_H) {
  const x0 = INSET, y0 = INSET, x1 = w - INSET, yb = bodyH - INSET;
  const r = Math.min(SPEECH_RADIUS, (x1 - x0) / 2, (yb - y0) / 2);
  const cx = w / 2, half = SPEECH_TAIL_W / 2;
  return [
    ['M', x0 + r, y0],
    ['A', x1, y0, x1, yb, r],
    ['A', x1, yb, cx + half, yb, r],
    ['L', cx + half, yb],
    ['L', cx, h - INSET],
    ['L', cx - half, yb],
    ['A', x0, yb, x0, y0, r],
    ['A', x0, y0, x1, y0, r],
    ['Z'],
  ];
}

// Run the ops on a 2D context (beginPath first; fill / stroke after).
export function traceSpeechBubble(ctx, ops) {
  ctx.beginPath();
  for (const op of ops) {
    if (op[0] === 'M') ctx.moveTo(op[1], op[2]);
    else if (op[0] === 'L') ctx.lineTo(op[1], op[2]);
    else if (op[0] === 'A') ctx.arcTo(op[1], op[2], op[3], op[4], op[5]);
    else if (op[0] === 'Z') ctx.closePath();
  }
}

// Screen px from the anchor (mark centre) up to the tail tip: the buoy's
// radius at this zoom (anchorR world m / worldPerPx) plus a small gap.
export function tipOffsetPx(anchorR, worldPerPx) {
  const r = Number.isFinite(anchorR) && anchorR > 0 && worldPerPx > 0 ? anchorR / worldPerPx : 0;
  return r + SPEECH_TIP_GAP_PX;
}
