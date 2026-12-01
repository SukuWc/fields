// Ghost sail effectiveness (#28), penalty ghosts (#29) and the finish / ghost
// chat lines (#30): src/finish-ghost.js, src/penalty-ghost.js, Sim boatStatus
// events and chat-log.js boatStatusChatMessage.
import './dom-stub.mjs';
import { SimCore } from '../src/host.js';
import { Room } from '../apps/server/room.js';
import { parseServerMessage } from '../src/wire-codec.js';
import {
  FINISH_GHOST_CATEGORY, WALL_CATEGORY, GHOST_SAIL_EFFECTIVENESS, setFinishGhost, setPenaltyGhost, racingBoats, isGhost,
  ghostDrawn, ghostSailFactor, GHOST_WINDUP_FLASH_HZ,
} from '../src/finish-ghost.js';
import { PENALTY_GHOST_EXIT_CLEAR_M, PENALTY_GHOST_WINDUP_S, updatePenaltyGhosts } from '../src/penalty-ghost.js';
import { chargePendingPenalty, pendingPenaltyCount, activeRulesState, boatClearance } from '../src/rules.js';
import { hullMarkClearance } from '../src/mark-touch.js';
import { boatStatusChatMessage, boatStatusChatText } from '../src/chat-log.js';
import { buildScene } from '../src/scene-build.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};
const mute = (f) => { const l = console.log; console.log = () => {}; try { return f(); } finally { console.log = l; } };
const tick = (core, held = [], present = false) => mute(() => core.tick({ dt: 1 / 30, held, present, view: {} }));
const fresh = (scenario = 16, dev = false) => {
  const core = new SimCore({ mapW: 100, mapH: 200, simRes: '2f' });
  if (dev) core.command({ type: 'devMode', on: true });
  mute(() => core.command({ type: 'restart', scenario }));
  const events = [];
  core.sim.on((ev) => { if (ev.type === 'boatStatus') events.push(ev); });
  return { core, sim: core.sim, events };
};
const charge = (b, t = 0) => chargePendingPenalty(b, { time: t, rule: '31', kind: 'mark', reason: 'Rule 31: touched gate 2', label: 'Rule 31 · touched gate 2' });
// Ticks from the step she reaches two pending to the ghost: the start tick,
// then PENALTY_GHOST_WINDUP_S of stepped ticks.
const WINDUP_TICKS = 1 + Math.round(PENALTY_GHOST_WINDUP_S * 30);
const windup = (core) => { for (let i = 0; i < WINDUP_TICKS; i++) tick(core); };
// Drop the oldest pending penalty, as a served turn would (test shortcut).
const serveOne = (sim, b) => { sim.activate(); const q = activeRulesState().pendingPenalties.get(b); if (q) q.shift(); };

// #28: any ghost sails at 75 %. Two identical dev-mode (uniform wind) races;
// in one, boat 0 turns ghost for a single step: her sail force that step is
// exactly GHOST_SAIL_EFFECTIVENESS of the racer's.
{
  check('GHOST_SAIL_EFFECTIVENESS is 75 %', GHOST_SAIL_EFFECTIVENESS === 0.75);
  for (const kind of ['finish', 'penalty']) {
    const a = fresh(16, true), b = fresh(16, true);
    for (let i = 0; i < 30; i++) { tick(a.core); tick(b.core); }
    const ga = a.sim.players[0], gb = b.sim.players[0];
    if (kind === 'finish') setFinishGhost(gb, true); else setPenaltyGhost(gb, true);
    tick(a.core); tick(b.core);
    const fa = Math.hypot(ga._bodySailForce.x, ga._bodySailForce.y);
    const fb = Math.hypot(gb._bodySailForce.x, gb._bodySailForce.y);
    check(`${kind} ghost: sail force × 0.75`, fa > 0 && Math.abs(fb / fa - 0.75) < 1e-9, `${fb.toFixed(4)} / ${fa.toFixed(4)} = ${(fb / fa).toFixed(6)}`);
  }
}

// #29: two unserved penalties → penalty ghost; serving one with a real Q/E
// circle while a ghost → back to normal once clear.
{
  const { core, sim, events } = fresh(16);
  tick(core);
  const [b0, b1] = sim.players;
  const disks = () => sim.bm.domains.filter((d) => d.disk).length;
  for (let i = 0; i < 5; i++) tick(core);
  const disksBefore = disks();
  const oldWindow = b0._amrDomain;
  sim.activate();
  charge(b0);
  tick(core);
  check('one pending penalty: not a ghost', !b0.penaltyGhost && !isGhost(b0));
  charge(b0, 1);
  // 2 s wind-up: not a ghost yet, the hull flashes (state gw).
  let fr0 = tick(core, [], true);
  check('wind-up starts at two pending: not a ghost yet', !b0.penaltyGhost && !isGhost(b0) && b0.penaltyGhostWindupS === 0 && !events.some((e) => e.kind === 'ghost'));
  check('state.boats[i].gw = 0 at the wind-up start (no gh)', fr0.state.boats[0].gw === 0 && fr0.state.boats[0].gh === undefined && fr0.state.boats[1].gw === undefined, JSON.stringify(fr0.state.boats[0].gw));
  const fw0 = b0.physics_model.getFixtureList();
  check('during the wind-up: normal collisions, rules, refinement, full sail', fw0.getFilterCategoryBits() === 1 && fw0.shouldCollide(b1.physics_model.getFixtureList())
    && racingBoats(sim.players).length === 2 && ghostSailFactor(b0) === 1 && disks() === 2);
  const drawn = new Set(), gws = [];
  for (let i = 1; i < WINDUP_TICKS - 1; i++) {
    const f = tick(core, [], true);
    gws.push(f.state.boats[0].gw);
    drawn.add(ghostDrawn(f.state.boats[0]));
    if (i === 20) {
      // A flash frame draws the ghost look (guides and hull outline), the other her own.
      const sc = buildScene(f.state, core.statics, null);
      const k = core.statics.bodies.findIndex((e) => e.b === b0.boatId);
      check('scene: hull outline follows the flash (ghostDrawn)', !!sc.bodies[k].gh === ghostDrawn(f.state.boats[0]));
    }
  }
  check('wind-up state rises to just under 2 s', gws.every(Number.isFinite) && gws[gws.length - 1] > 1.9 && gws[gws.length - 1] < PENALTY_GHOST_WINDUP_S, String(gws[gws.length - 1]));
  check('wind-up flashes: both looks drawn', drawn.has(true) && drawn.has(false));
  check(`flash at ${GHOST_WINDUP_FLASH_HZ} Hz: own colour first, ghost look half a cycle later`, !ghostDrawn({ gw: 0 }) && ghostDrawn({ gw: 0.125 }) && !ghostDrawn({ gw: 0.25 }) && ghostDrawn({ gh: 2 }) && !ghostDrawn({}));
  check('one tick before the 2 s: still not a ghost', !b0.penaltyGhost && !events.some((e) => e.kind === 'ghost'));
  tick(core);
  check('two pending penalties for 2 s: penalty ghost', b0.penaltyGhost === true && !b0.finishGhost && isGhost(b0) && b0.penaltyGhostWindupS === null);
  const f0 = b0.physics_model.getFixtureList(), f1 = b1.physics_model.getFixtureList();
  check('penalty ghost: walls-only collision filter', f0.getFilterCategoryBits() === FINISH_GHOST_CATEGORY && f0.getFilterMaskBits() === WALL_CATEGORY && !f0.shouldCollide(f1));
  check('penalty ghost left out of the rules', racingBoats(sim.players).length === 1 && racingBoats(sim.players)[0] === b1);
  const ev = events.find((e) => e.kind === 'ghost');
  check('boatStatus ghost event (penalty, pending 2, boat id)', ev && ev.reason === 'penalty' && ev.pending === 2 && ev.boat === b0.boatId && Number.isInteger(ev.tick), JSON.stringify(ev));
  for (let i = 0; i < 10; i++) tick(core);
  check('AMR: a penalty ghost has no refinement window (racer keeps hers)', disksBefore === 2 && disks() === 1 && !sim.bm.domains.includes(oldWindow) && !b0._amrDomain, `${disksBefore} → ${disks()}`);
  const fr = tick(core, [], true);
  check('state.boats[i].gh = 2 on a penalty ghost', fr.state.boats[0].gh === 2 && fr.state.boats[1].gh === undefined);
  // Serve one with the Q/E circle (tack + gybe) while a ghost.
  // (cw: after the 2 s wind-up she sits near dead downwind, where a ccw
  // circle's gybe does not settle inside the hysteresis band.)
  mute(() => sim.command({ type: 'penaltyTurn', boat: 0, dir: 'cw' }));
  let n = 0;
  while (pendingPenaltyCount(b0) > 1 && n < 30 * 40) { tick(core); n++; }
  check('a penalty ghost can serve a penalty turn', pendingPenaltyCount(b0) === 1, `${(n / 30).toFixed(1)} s`);
  for (let i = 0; i < 3; i++) tick(core);
  check('back down to one: normal again (boats apart)', !b0.penaltyGhost && b0.physics_model.getFixtureList().getFilterCategoryBits() === 1 && b0.physics_model.getFixtureList().shouldCollide(f1));
  const back = events.find((e) => e.kind === 'unghost');
  check('boatStatus unghost event (pending 1)', back && back.boat === b0.boatId && back.pending === 1, JSON.stringify(back));
  check('back in the rules', racingBoats(sim.players).length === 2);
  // Her refinement window comes back fresh around her, not the pre-ghost one.
  for (let i = 0; i < 5; i++) tick(core);
  const w = b0._amrDomain;
  const cx = sim.bm.width / 2 + b0.x * sim.bm.resolution, cy = sim.bm.height / 2 + b0.y * sim.bm.resolution;
  check('AMR: back to normal → a fresh refinement window around her', disks() === 2 && w && w !== oldWindow && sim.bm.domains.includes(w)
    && cx > w.cx0 && cx < w.cx1 && cy > w.cy0 && cy < w.cy1, `${disks()} windows`);
  let finite = true;
  for (let i = 0; i < 30; i++) tick(core);
  for (const b of sim.players) { const v = sim.bm.get_field_velocity(b.x, b.y); if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) finite = false; }
  check('AMR: the field stays finite after the window is rebuilt', finite && disks() === 2);
}

// #29: deferred exit. Down to one while overlapping a racer (or a mark): she
// stays a ghost until clear; on return, no contact and no new penalty.
{
  const { core, sim, events } = fresh(16);
  tick(core);
  const [b0, b1] = sim.players;
  sim.activate();
  charge(b0); charge(b0, 1);
  windup(core);
  check('setup: penalty ghost', b0.penaltyGhost === true);
  const sit = (dx) => {
    const p = b1.physics_model.getPosition();
    b0.physics_model.setPosition({ x: p.x + dx, y: p.y });
    b0.physics_model.setAngle(b1.physics_model.getAngle());
    b0.physics_model.setLinearVelocity(b1.physics_model.getLinearVelocity());
  };
  sit(0.4);
  serveOne(sim, b0);
  const pen1 = pendingPenaltyCount(b1);
  for (let i = 0; i < 15; i++) { sit(0.4); tick(core); }
  check('overlapping a racer: still a ghost, waiting', b0.penaltyGhost === true && b0.penaltyGhostWaiting === true && !events.some((e) => e.kind === 'unghost'));
  check('no contact while she waits', pendingPenaltyCount(b1) === pen1 && pendingPenaltyCount(b0) === 1);
  // Clear of the racer: she returns on the next stepped tick.
  sit(6);
  tick(core);
  check('clear by more than the margin: back to normal', !b0.penaltyGhost && !b0.penaltyGhostWaiting && boatClearance(b0, b1) > PENALTY_GHOST_EXIT_CLEAR_M, `clearance ${boatClearance(b0, b1).toFixed(2)} m`);
  for (let i = 0; i < 20; i++) tick(core);
  check('no bogus contact or penalty after the return', pendingPenaltyCount(b1) === pen1 && pendingPenaltyCount(b0) === 1, `${pendingPenaltyCount(b1)} / ${pendingPenaltyCount(b0)}`);

  // A mark: ghost again (two pending), sat on a mark, served back to one.
  charge(b0, 5);
  windup(core);
  check('second spell: ghost again', b0.penaltyGhost === true);
  const m = sim.marks[0];
  const onMark = () => { b0.physics_model.setPosition({ x: m.x, y: m.y }); b0.physics_model.setLinearVelocity({ x: 0, y: 0 }); };
  onMark();
  serveOne(sim, b0);
  for (let i = 0; i < 10; i++) { onMark(); tick(core); }
  check('on a mark: still a ghost', b0.penaltyGhost === true && b0.penaltyGhostWaiting === true, `mark clearance ${hullMarkClearance(b0, m).toFixed(2)}`);
  const u = updatePenaltyGhosts([b0], [m]);
  check('updatePenaltyGhosts: no return while on the mark', u.length === 0 && b0.penaltyGhost);
}

// Wind-up cancelled: served back to one before the 2 s are up.
{
  const { core, sim, events } = fresh(16);
  tick(core);
  const b0 = sim.players[0];
  sim.activate();
  charge(b0); charge(b0, 1);
  for (let i = 0; i < 30; i++) tick(core);
  check('1 s into the wind-up', b0.penaltyGhostWindupS > 0.9 && !b0.penaltyGhost);
  serveOne(sim, b0);
  const fr = tick(core, [], true);
  check('served back to one: wind-up cancelled, no gw', b0.penaltyGhostWindupS === null && fr.state.boats[0].gw === undefined && !b0.penaltyGhost);
  for (let i = 0; i < WINDUP_TICKS + 10; i++) tick(core);
  check('cancelled: never a ghost, no ghost event', !b0.penaltyGhost && !isGhost(b0) && !events.some((e) => e.kind === 'ghost'));
  // Two pending again: a new, full 2 s wind-up.
  charge(b0, 9);
  for (let i = 0; i < WINDUP_TICKS - 1; i++) tick(core);
  check('a new wind-up runs its full 2 s again', !b0.penaltyGhost);
  tick(core);
  check('…then she is a ghost', b0.penaltyGhost === true && events.filter((e) => e.kind === 'ghost').length === 1);
}

// A finish ghost stays a finish ghost.
{
  const { core, sim } = fresh(16);
  tick(core);
  const b = sim.players[0];
  sim.activate();
  setPenaltyGhost(b, true);
  setFinishGhost(b, true);
  check('finishing clears the penalty ghost flag', b.finishGhost && !b.penaltyGhost);
  setPenaltyGhost(b, true);
  check('setPenaltyGhost(on) ignored on a finish ghost', !b.penaltyGhost && b.finishGhost);
  check('updatePenaltyGhosts never un-ghosts a finisher', updatePenaltyGhosts([b], []).length === 0 && b.finishGhost && isGhost(b));
}

// #30: finishing emits finish + ghost events (scenario 16: boat 1 finishes first).
{
  const { core, sim, events } = fresh(16);
  let n = 0;
  tick(core);
  const b1 = sim.players[1];
  while (!sim.raceResults.isFinished(b1) && n < 30 * 40) { tick(core); n++; }
  const fin = events.filter((e) => e.boat === b1.boatId);
  check('finish ghost: immediate, no wind-up', b1.finishGhost === true && b1.penaltyGhostWindupS == null);
  check('finish then ghost (finish) events for the finisher', fin.length === 2 && fin[0].kind === 'finish' && fin[0].place === 1 && fin[1].kind === 'ghost' && fin[1].reason === 'finish' && fin[0].tick === fin[1].tick, JSON.stringify(fin));
  const fr = tick(core, [], true);
  const msg = boatStatusChatMessage(fin[0], fr.state, core.statics, 1000);
  check('chat line: finish', msg && msg.sys && msg.local && msg.rule === 'finish' && /^🏁 Boat 1 finished · 1st( \(\+20 s penalty time\))?$/.test(msg.text) && msg.at === 1000, JSON.stringify(msg));
  check('chat line: finish ghost', /^👻 Boat 1 is now a ghost \(finished\)/.test(boatStatusChatText(fin[1], fr.state, core.statics)));
}

// Chat text and stamps.
{
  const state = { boats: [{ id: 'b1' }, { id: 'b2' }] };
  const statics = { defs: [{ name: 'Ann' }, {}] };
  const m = boatStatusChatMessage({ type: 'boatStatus', kind: 'ghost', reason: 'penalty', boat: 'b1', pending: 2, tick: 7, rc: 42.5 }, state, statics, 5);
  check('penalty ghost line: name, count, race-time stamp, key', m.text === '👻 Ann #0 is now a ghost: 2 penalties to take · back at 1' && m.rc === 42.5 && m.key === 'status|ghost|b1|7' && m.rule === 'ghost', JSON.stringify(m));
  const u = boatStatusChatMessage({ type: 'boatStatus', kind: 'unghost', boat: 'b2', pending: 1, tick: 9 }, state, statics, 5);
  check('unghost line, no rc without a start sequence', u.text === '⛵ Boat 1 is back to normal · 1 penalty still to take' && u.rc === undefined && u.rule === 'unghost', JSON.stringify(u));
  check('finish line: 2nd, DSQ, +s', boatStatusChatText({ kind: 'finish', boat: 'b1', place: 2 }, state, statics) === '🏁 Ann #0 finished · 2nd'
    && boatStatusChatText({ kind: 'finish', boat: 'b1', place: 0 }, state, statics) === '🏁 Ann #0 finished · DSQ'
    && boatStatusChatText({ kind: 'finish', boat: 'b1', place: 11, penaltyS: 20 }, state, statics) === '🏁 Ann #0 finished · 11th (+20 s penalty time)');
  check('other events: no line', boatStatusChatMessage({ type: 'chat' }, state, statics) === null);
}

// #22: a finished boat's place rides in her name badge, no separate label.
{
  const state = { t: 0, boats: [{ id: 'b1', x: 0, y: 0, ha: 0 }, { id: 'b2', x: 10, y: 0, ha: 0 }, { id: 's3', x: 20, y: 0, ha: 0 }], fp: [['b1', 1], ['s3', 4]] };
  const statics = { defs: [{ name: 'Ann' }, { name: 'Bo' }, {}] };
  const g = buildScene(state, statics, null).guides.filter((x) => x.type === 'label');
  const names = g.filter((x) => x.lines[0].id === 'name');
  const by = Object.fromEntries(names.map((x) => [x.lines[0].text, x.lines[0]]));
  check('name badge carries the place (medal 1)', by.Ann && by.Ann.place === 1);
  check('unfinished boat: name badge without a place', by.Bo && by.Bo.place === undefined);
  check('finished boat without a name: "Boat 2" badge with place 4', by['Boat 2'] && by['Boat 2'].place === 4);
  check('no separate place badge', !g.some((x) => x.lines[0].id === 'place'));
}

// Remote: the server room broadcasts the Sim's boatStatus events to clients.
{
  const room = new Room('ghost-events', { lockstep: true, graceMs: 0, fieldHz: 0 });
  const got = [];
  const client = { send(s) { got.push(parseServerMessage(s)); } };
  room.join(client);
  mute(() => room.message(client, { type: 'init', opts: { mapW: 100, mapH: 200, simRes: '2f', scenario: 16 } }));
  mute(() => room.step({ dt: 1 / 30, held: [], present: true, view: {} }));
  const sim = room.core.sim;
  sim.activate();
  const b = sim.players[0];
  charge(b); charge(b, 1);
  got.length = 0;
  let gw = null;
  for (let i = 0; i < WINDUP_TICKS; i++) {
    mute(() => room.step({ dt: 1 / 30, held: [], present: true, view: {} }));
    if (i === 10) {
      const fr = got.filter((m) => m && m.type === 'frame' && m.frame && m.frame.state).pop();
      const me = fr && fr.frame.state.boats.find((x) => x.id === b.boatId);
      gw = me ? me.gw : undefined;
    }
  }
  check('remote: the wind-up (gw) reaches the client in frames', Number.isFinite(gw) && gw > 0 && gw < PENALTY_GHOST_WINDUP_S, String(gw));
  const ev = got.filter((m) => m && m.type === 'event' && m.ev && m.ev.type === 'boatStatus').map((m) => m.ev);
  check('remote: boatStatus ghost event reaches the client', ev.length === 1 && ev[0].kind === 'ghost' && ev[0].boat === b.boatId, JSON.stringify(ev));
  room.leave(client);
}

if (failed) { console.log(`${failed} check(s) failed`); process.exit(1); }
console.log('all penalty ghost checks passed');
