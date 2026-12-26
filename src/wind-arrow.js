// The wind arrow shared by the minimap's room wind indicator (index.html
// .mm-wind-arrow, an SVG with viewBox -8 -8 16 16, rotated by minimap.js
// roomWindReadout towardDeg) and the Mark wind overlay badges
// (scene-build.js markWindGuides, renderer.js paints it on the badge):
// the same path, fill, size and rotation convention. The path points north
// (up) and is turned clockwise by the compass bearing the wind blows TO
// (wind from + 180°), north up like the map.
export const WIND_ARROW_PATH = 'M0 -7 L5 1 L1.6 0 L1.6 7 L-1.6 7 L-1.6 0 L-5 1 Z';
export const WIND_ARROW_FILL = '#7fd3ff';
// On-screen size in CSS px (the minimap's 16 × 16 px icon).
export const WIND_ARROW_PX = 16;
// The path's viewBox side (-8..8).
export const WIND_ARROW_VIEW = 16;

// Compass bearing the wind blows to, 0–360, from the compass "from" angle
// (the same as minimap.js roomWindReadout towardDeg).
export function windTowardDeg(fromDeg) {
  const from = ((fromDeg % 360) + 360) % 360;
  return (from + 180) % 360;
}
