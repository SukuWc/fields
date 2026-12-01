// Finish ghosts: a boat that has finished (finish.js RaceResults) keeps
// sailing, but as a ghost it can no longer interfere with boats still racing.
// Penalty ghosts (penalty-ghost.js) are the same ghost for a boat with two or
// more unserved penalties, until she is back down to one. isGhost() is either.
// No DOM, no three.js.
//
// Sim side (setFinishGhost, called by Sim.step when a boat finishes):
// - no sail → lattice momentum (Sim.step skips her getSailSegments), and her
//   true wind is the raw field sample (wind.js boatTrueWind: no own-wake undo,
//   since she adds no wake);
// - her hull fixture only collides with the map walls (planck category
//   FINISH_GHOST_CATEGORY, mask WALL_CATEGORY): she passes through boats and
//   marks, and they through her;
// - Sim.step leaves her out of the rules (pair evaluation, contacts, mark
//   touches), so a racer is never charged for her;
// - the AMR refinement windows no longer follow her (trackBoats gets only
//   racingBoats), so her finer grid goes when she finishes or turns penalty
//   ghost (penalty-ghost.js drops her old window, so a returning penalty
//   ghost gets a fresh one);
// - her sail forces are GHOST_SAIL_EFFECTIVENESS (75 %) of a racer's
//   (boat.js), since she never sails in her own disturbed air.
// Boats never have a lattice barrier, so there is nothing to remove there.
// A new race builds new Boat objects, so ghosts clear on every restart.
//
// Client side: state.boats[i].gh = 1 on a finish ghost, 2 on a penalty
// ghost (scene-state.js). scene-build.js draws
// her guides (sails, rudder, forces) with ghostGuide, and marks her hull
// outline (statics.bodies[].b = boat id) with gh; renderer.js draws a ghost
// hull fill and outline at FINISH_GHOST_OPACITY and drops no trail dots
// (boat-trails.js).

// planck collision categories. Walls (map.js) are WALL_CATEGORY; boats and
// marks keep planck's default category 0x0001 / mask 0xFFFF.
export const WALL_CATEGORY = 0x0002;
export const FINISH_GHOST_CATEGORY = 0x0004;
export const DEFAULT_CATEGORY = 0x0001;
export const DEFAULT_MASK = 0xFFFF;

// Sail effectiveness of any ghost (finish or penalty): her sail forces (body,
// heel, telemetry) are multiplied by this (boat.js). A ghost puts no sail
// momentum into the lattice, so she never sails in her own disturbed air and
// would otherwise be faster than the racers.
export const GHOST_SAIL_EFFECTIVENESS = 0.75;

// Drawn opacity of a ghost (hull fill, outline, sails and guides).
export const FINISH_GHOST_OPACITY = 0.35;
// Desaturation toward grey (0 = boat colour, 1 = grey).
export const FINISH_GHOST_DESAT = 0.7;

export function isFinishGhost(boat) {
  return !!(boat && boat.finishGhost);
}

export function isPenaltyGhost(boat) {
  return !!(boat && boat.penaltyGhost);
}

// Finish or penalty ghost.
export function isGhost(boat) {
  return !!(boat && (boat.finishGhost || boat.penaltyGhost));
}

// Sail force multiple for this boat (GHOST_SAIL_EFFECTIVENESS on a ghost).
export function ghostSailFactor(boat) {
  return isGhost(boat) ? GHOST_SAIL_EFFECTIVENESS : 1;
}

// Hull fixtures' collision filter from the ghost flags: walls only for a
// ghost, planck's default otherwise.
function applyGhostFilter(boat) {
  const on = isGhost(boat);
  const body = boat.physics_model;
  if (!body || !body.getFixtureList) return;
  for (let f = body.getFixtureList(); f; f = f.getNext()) {
    f.setFilterData(on
      ? { groupIndex: 0, categoryBits: FINISH_GHOST_CATEGORY, maskBits: WALL_CATEGORY }
      : { groupIndex: 0, categoryBits: DEFAULT_CATEGORY, maskBits: DEFAULT_MASK });
  }
}

// Turn a boat into a finish ghost (on) or back (off): the flag and her hull
// fixtures' collision filter. A finish ghost is never also a penalty ghost.
export function setFinishGhost(boat, on = true) {
  if (!boat) return;
  boat.finishGhost = !!on;
  if (on && boat.penaltyGhost) boat.penaltyGhost = false;
  applyGhostFilter(boat);
}

// Penalty ghost on / off (penalty-ghost.js decides when). A finish ghost
// stays a finish ghost: on is ignored for her.
export function setPenaltyGhost(boat, on = true) {
  if (!boat) return;
  if (on && boat.finishGhost) return;
  boat.penaltyGhost = !!on;
  applyGhostFilter(boat);
}

// Boats still racing (not ghosts of either kind): the rules, race bots and
// the AMR refinement windows (domainTrack.js trackBoats) only see these.
export function racingBoats(boats) {
  return (boats || []).some(isGhost) ? boats.filter((b) => !isGhost(b)) : boats;
}

// Penalty-ghost wind-up (penalty-ghost.js, state.boats[i].gw): the hull
// flashes between the ghost look and her own colour at this rate (full
// cycles per second), phased by her wind-up seconds so every client draws
// the same frame.
export const GHOST_WINDUP_FLASH_HZ = 4;

// Draw this frame's boat (state.boats[i]) as a ghost? A ghost always; a
// boat in her wind-up on the second half of each flash cycle (so the
// wind-up starts in her own colour).
export function ghostDrawn(b) {
  if (!b) return false;
  if (b.gh) return true;
  if (!Number.isFinite(b.gw)) return false;
  return Math.floor(b.gw * GHOST_WINDUP_FLASH_HZ * 2 + 1e-6) % 2 === 1;
}

// 0xRRGGBB moved toward its grey by FINISH_GHOST_DESAT.
export function desaturate(hex, k = FINISH_GHOST_DESAT) {
  const r = (hex >> 16) & 255, g = (hex >> 8) & 255, b = hex & 255;
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const m = (c) => Math.round(c + (y - c) * k);
  return (m(r) << 16) | (m(g) << 8) | m(b);
}

// A boat guide (boat-draw.js boatGuides) drawn as a ghost: desaturated and
// at FINISH_GHOST_OPACITY (times its own opacity).
export function ghostGuide(g) {
  const out = { ...g, opacity: (g.opacity !== undefined ? g.opacity : 1) * FINISH_GHOST_OPACITY };
  if (Number.isFinite(g.color)) out.color = desaturate(g.color);
  return out;
}
