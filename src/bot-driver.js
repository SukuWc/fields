// Bot driver (M0): the one way a computer player moves a boat. It sends the
// same boat input commands a human's keys, touch buttons and autopilot drag
// handle send (BOAT_ACTIONS, applied by Sim._boatCommand), addressed by boat
// id (Boat.boatId = spawnId || uid), never by array index or position.
//
// DOM-free and deterministic: it holds no clock and no randomness; a brain
// (race-bot.js, course-bot.js) decides once per Sim.step and calls the driver
// to apply its choice. The driver looks the boat up by id in the Sim's
// players list at the moment it applies a command, so a boat that was
// removed (or respawned under a new id) is simply not driven.
//
// Sim.command() resolves { boatId } by spawnId only (server-spawned player
// boats); scenario boats have only a uid, so the driver matches Boat.boatId
// itself and then calls the same action function.

// Boat input commands (see sim.js for the full command list):
//   { type: 'helm', boat, dir: -1 (left) | +1 (right) }        held
//   { type: 'headingTarget', boat, dir: +1 (increase) | -1 }    held
//   { type: 'headingSet', boat, aht }  absolute signed target (−TWA °)
//   { type: 'autopilot', boat }        toggle
//   { type: 'tack', boat }             autopilot tack toggle
//   { type: 'penaltyTurn', boat, dir: 'ccw' | 'cw' }
//   { type: 'depower', boat }          depower toggle (sails eased, luffing)
//   { type: 'botHelm', boat, on? }     computer helm (Bot column of Settings →
//                                      Input mapping): on true / false, or toggle
//                                      without `on`. While on, the Sim runs a
//                                      CourseBot (course-bot.js) for the boat and
//                                      drops every other command a human sends it.
export const BOAT_ACTIONS = {
  helm: (b, c) => b.input_helm(c.dir),
  headingTarget: (b, c) => (c.dir > 0 ? b.input_autopilot_heading_increase() : b.input_autopilot_heading_decrease()),
  // Absolute signed target (−TWA). Client drag handle; not a held key.
  headingSet: (b, c) => b.input_autopilot_heading_set(c.aht),
  autopilot: (b) => b.input_autopilot_enabled_toggle(),
  tack: (b) => b.input_autopilot_tack_toggle(),
  penaltyTurn: (b, c) => (c.dir === 'cw' ? b.input_penalty_turn_cw() : b.input_penalty_turn_ccw()),
  depower: (b) => b.input_depower_toggle(),
  botHelm: (b, c) => b.input_bot_helm(c.on),
};

// The boat with this id in `players`, or null.
export function boatById(players, boatId) {
  if (boatId == null) return null;
  for (const b of players || []) if (b && b.boatId === boatId) return b;
  return null;
}

export class BotDriver {
  // sim: the Sim (its players list is searched by id on every command).
  constructor(sim, boatId) {
    this.sim = sim;
    this.boatId = boatId;
  }

  boat() {
    return boatById(this.sim && this.sim.players, this.boatId);
  }

  // Apply one boat input command to this driver's boat. A command that names
  // another boat id is refused; an index ({ boat }) is ignored.
  apply(command) {
    if (!command || !BOAT_ACTIONS[command.type]) return false;
    if (command.boatId != null && command.boatId !== this.boatId) return false;
    const boat = this.boat();
    if (!boat) return false;
    BOAT_ACTIONS[command.type](boat, command);
    return true;
  }

  // Absolute autopilot target, aht = −TWA° (positive TWA = port tack).
  setHeadingTarget(aht) {
    return this.apply({ type: 'headingSet', boatId: this.boatId, aht });
  }

  // Signed true-wind angle target (positive = port tack).
  setTwa(twa) {
    return this.setHeadingTarget(-twa);
  }

  // Enter key: flip the autopilot target to the other tack.
  tack() {
    return this.apply({ type: 'tack', boatId: this.boatId });
  }

  // Q / E: autopilot 360° penalty circle.
  penaltyTurn(dir) {
    return this.apply({ type: 'penaltyTurn', boatId: this.boatId, dir });
  }
}
