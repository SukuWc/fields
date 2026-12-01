// Penalty ghosts: a boat with two or more unserved penalties sails on as a
// ghost (finish-ghost.js: no wake, raw true wind, walls-only collisions, no
// rules, sail forces at GHOST_SAIL_EFFECTIVENESS) until she is back down to
// one, so a boat that keeps fouling cannot keep fouling others. No DOM.
//
// She still serves penalties while a ghost: the tack + gybe or Q/E circle is
// tracked in her own physics step (boat.js → rules.js updatePenaltyManeuvers),
// which does not depend on the rules pairs she is left out of.
//
// Entering: after a PENALTY_GHOST_WINDUP_S (2 s) wind-up on sim time. The
// step she reaches two pending (Sim.step, after this step's contacts, mark
// touches and boundary crossings have been charged) starts it:
// boat.penaltyGhostWindupS counts the seconds since (stepped ticks only, so
// it is deterministic and the same in local, worker, remote and replays).
// During the wind-up she is NOT a ghost: normal collisions, rules,
// refinement window and full sail. She turns ghost once the wind-up has run
// its 2 s and she still has two or more pending; dropping back to one (a
// served turn) cancels it. The client draws the wind-up from
// state.boats[i].gw (scene-state.js): the hull flashes between the ghost
// look and her own colour (finish-ghost.js ghostDrawn). Finish ghosts have
// no wind-up. Overlap does not matter on entry: as a ghost she passes
// through boats and marks. The boatStatus 'ghost' event fires at the actual
// entry, not at the start of the wind-up.
//
// Leaving (back to at most PENALTY_GHOST_MAX_PENDING_TO_RETURN pending):
// deferred until she is clear. Her hull must be more than
// PENALTY_GHOST_EXIT_CLEAR_M from every hull of a non-ghost boat
// (rules.js boatClearance) and from every mark (mark-touch.js
// hullMarkClearance). Only then are her collision filter and her place in
// the rules restored. Un-ghosting while overlapping would make planck push
// the bodies apart in one step (a bogus collision) and the rules would latch
// an instant contact (a new penalty for a boat that did nothing). The margin
// is above both re-arm distances (CONTACT_REARM_M, MARK_TOUCH_REARM_M,
// 0.25 m), so the first rules step after her return sees her untouched;
// her old rule pairs were pruned while she was out (pair memory and contact
// latches are keyed by boat id), so she comes back as a fresh pair.
// While she waits, boat.penaltyGhostWaiting is true (state only; nothing
// draws it).
//
// AMR: like a finish ghost she has no refinement window (Sim.step tracks
// racingBoats only). Her old window is forgotten when she turns ghost and
// again when she returns (domainTrack.js forgetBoatWindow), so the first
// tracking pass after her return builds a fresh window around her, the way
// a new boat gets one, never the stale pre-ghost one.
//
// A finish ghost stays a finish ghost (finishing hands her penalties to the
// results, so she would leave here anyway; setFinishGhost clears the flag).
import { pendingPenaltyCount, boatClearance } from './rules.js';
import { hullMarkClearance } from './mark-touch.js';
import { isGhost, setPenaltyGhost } from './finish-ghost.js';
import { forgetBoatWindow } from './domainTrack.js';

// Seconds (sim time) between reaching PENALTY_GHOST_MIN_PENDING and the ghost.
export const PENALTY_GHOST_WINDUP_S = 2;
// This many unserved penalties (or more) make a boat a penalty ghost.
export const PENALTY_GHOST_MIN_PENDING = 2;
// She returns at this many (or fewer).
export const PENALTY_GHOST_MAX_PENDING_TO_RETURN = 1;
// Clearance (m) from every racing hull and every mark before she returns.
export const PENALTY_GHOST_EXIT_CLEAR_M = 1;

// True when `boat` is more than clearM from every non-ghost boat and mark.
export function clearToReturn(boat, boats, marks, clearM = PENALTY_GHOST_EXIT_CLEAR_M) {
  for (const o of boats || []) {
    if (o === boat || isGhost(o)) continue;
    const c = boatClearance(boat, o);
    if (!(c > clearM)) return false;
  }
  for (const m of marks || []) {
    const c = hullMarkClearance(boat, m);
    if (!(c > clearM)) return false;
  }
  return true;
}

// One sim step (stepped ticks only; dt: the step's sim seconds, default
// 1/30). Returns the transitions, in boat order:
// [{ boat, kind: 'ghost' | 'unghost', pending }].
export function updatePenaltyGhosts(boats, marks, dt = 1 / 30) {
  const out = [];
  for (const b of boats || []) {
    if (b.finishGhost) {
      if (b.penaltyGhost) setPenaltyGhost(b, false);
      if (b.penaltyGhostWaiting) b.penaltyGhostWaiting = false;
      if (b.penaltyGhostWindupS != null) b.penaltyGhostWindupS = null;
      continue;
    }
    const pending = pendingPenaltyCount(b);
    if (!b.penaltyGhost) {
      if (pending < PENALTY_GHOST_MIN_PENDING) {
        // Served back to one during the wind-up: cancelled.
        if (b.penaltyGhostWindupS != null) b.penaltyGhostWindupS = null;
        continue;
      }
      if (b.penaltyGhostWindupS == null) { b.penaltyGhostWindupS = 0; continue; }
      b.penaltyGhostWindupS += dt;
      if (b.penaltyGhostWindupS >= PENALTY_GHOST_WINDUP_S - 1e-9) {
        b.penaltyGhostWindupS = null;
        setPenaltyGhost(b, true);
        forgetBoatWindow(b);
        out.push({ boat: b, kind: 'ghost', pending });
      }
      continue;
    }
    if (pending > PENALTY_GHOST_MAX_PENDING_TO_RETURN) {
      if (b.penaltyGhostWaiting) b.penaltyGhostWaiting = false;
      continue;
    }
    if (clearToReturn(b, boats, marks)) {
      setPenaltyGhost(b, false);
      forgetBoatWindow(b);
      b.penaltyGhostWaiting = false;
      out.push({ boat: b, kind: 'unghost', pending });
    } else {
      b.penaltyGhostWaiting = true;
    }
  }
  return out;
}
