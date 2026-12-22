// SimHost: the one door between the client (main.js, controls.js, renderer,
// HUD, perf overlay) and the simulation. The client sends commands and tick
// requests and gets back plain data: an info record at start, a frame per
// tick (readout strings, guides, body outlines, perf counters, the field
// texture), and Sim events. It never holds Sim, Map, planck or Boltzmann
// objects, so the same client runs against
//   LocalHost   (this file): the Sim on the main thread, frames synchronous;
//   WorkerHost  (worker-host.js, the default; ?worker=0 = LocalHost): the Sim in a Web Worker;
//   RemoteHost  (phase 5): a server over a socket.
//
// SimHost interface (every host):
//   info                    { mapW, mapH, wind: { from, speed }, lattice: { w, h },
//                             scenarios: [{ title, description }] }
//   ready                   Promise that resolves once info is set
//   on(fn)                  Sim events (sim.js emit), plus bindControls.boats
//   onFrame(fn)             fn(frame) after every tick (see SimCore.tick)
//   command(c)              sim.js commands plus host ones (plot); Promise of
//                           the result (restart → { title, description },
//                           simRes / amrMode → { rebuilt, lattice })
//   tick({ dt, held, present, view })
//                           one sim pass; dt undefined for an extra pass
//                           (?simPasses), held the held boat commands (an
//                           array, or a function LocalHost calls after the
//                           scenario frames), present: build HUD/guides,
//                           view: camera position and drawing toggles
//   query(q)                Promise: { type: 'fieldVelocity' | 'wind', x, y }
//   setPerf(on)             include perf counters in frames
import { Boltzmann, setWindPalette } from './boltzmann.js';
import { rootBackendName } from './sim-backend.js';
import { FieldPainter } from './fieldPainter.js';
import { Map } from './map.js';
import { FluidWind, ConstantWind } from './wind.js';
import {
  DEFAULT_SIM_RES,
  Sim,
  SIM_RES_MODES,
} from './sim.js';
import { settingDefault } from './settings-registry.js';
import { commandsFromConfig, validateRoomConfig } from './room-config.js';
import { defaultGustSpawner } from './gusts.js';
import { windScheduleSettings } from './wind-schedule.js';
import { bodyOutlines, perfStats } from './present.js';
import { sceneFrame } from './scene-state.js';
import { eventForClient } from './host-protocol.js';
import { sampleFlowGrid, FLOW_GRID_EVERY } from './flow-tracers.js';
import { CUSTOM_SCENARIO, customLayoutToToml } from './custom-scenario.js';
import { copySimState } from './sim-snapshot.js';

// The Sim and everything around it that a host runs (shared by LocalHost and
// the worker). texture: the painter target, a three.js DataTexture or a plain
// { image: { data, width, height } }.
export class SimCore {
  // soloBoat: single-player standalone page (LocalHost, sim.worker.js). The
  // custom race course has no boats of its own (remote players join with
  // spawnBoat), so here the page's player gets one on every custom restart,
  // bound to the keys. The server Room never sets it.
  constructor({ mapW, mapH, windAngle = settingDefault('windAngle'), windSpeed = settingDefault('windSpeed'), simRes = DEFAULT_SIM_RES, texture, oversampling = 8, soloBoat = false }) {
    this.soloBoat = !!soloBoat;
    this.plot = { plotType: 3, contrastExp: 0 };
    this.perf = false;
    this.texture = texture;
    const rootRes = { '1': 1, '2': 0.5, '4': 0.25, '2f': 0.5, '4f': 0.25 }[simRes] || 0.5;
    this.painter = new FieldPainter(texture, oversampling, () => this.plot);
    const bm = new Boltzmann(mapW, mapH, rootRes, windAngle, windSpeed, this.painter);
    const map = new Map(mapW, mapH, windAngle, windSpeed, bm, new FluidWind(bm), new ConstantWind(windAngle, windSpeed));
    map.physics_model_init();
    this.bm = bm;
    this.map = map;
    this.sim = new Sim(map);
    // Single player: the race time limit / finish countdown also run on the
    // numbered scenarios' own boats (race-lifecycle.js racers).
    this.sim.raceLifecycle.soloAllBoats = this.soloBoat;
    this._fixtureIds = new WeakMap();
    this.statics = null;
    this.staticsVersion = 0;
    this._staticsKey = '';
    this._flowTick = 0;
    // Room-wide settings as last applied (commands below keep it current):
    // what a server room reports to joining clients and broadcasts on change.
    this.settings = {
      devMode: false, wind: { angle: windAngle, speed: windSpeed }, barrier: false,
      simRes: SIM_RES_MODES[simRes] ? simRes : DEFAULT_SIM_RES, amrMode: settingDefault('amrMode'), refine: { maxLevel: settingDefault('maxLevel'), boatRefineRadius: settingDefault('boatRefineRadius') }, cellBudget: { tune: settingDefault('cellBudgetTune'), target: settingDefault('cellBudget') }, // tune default false = unlimited
      amr: this.sim.options.amr, boatEnergy: this.sim.options.boatEnergy, ladder: this.sim.options.ladder, sailWakeGain: this.sim.options.sailWakeGain,
      fieldSkip: settingDefault('fieldSkip'),
      gusts: defaultGustSpawner(),
      // Base-wind schedule (wind-schedule.js); settings.wind stays the base wind.
      windSchedule: windScheduleSettings(this.sim.windSchedule),
      // Race time limit / finish countdown (race-lifecycle.js); off until a room config.
      raceLifecycle: { ...this.sim.raceLifecycle.settings },
    };
    // The constructor only took the root resolution; the mode's explicit
    // stepsPerFrame (fast-wind defaults such as '4f') applies before anything runs.
    this.sim.command({ type: 'simRes', mode: simRes });
    // Refinement layout: the app default is "auto" (the engine default too).
    this.sim.command({ type: 'amrMode', mode: settingDefault('amrMode') });
    // Boat refinement stack: the registry defaults (3 levels, 3 m).
    this.sim.command({ type: 'refine', maxLevel: settingDefault('maxLevel'), boatRefineRadius: settingDefault('boatRefineRadius') });
  }

  lattice() { return { w: this.bm.latticeWorldWidth, h: this.bm.latticeWorldHeight }; }

  info() {
    const s = this.sim.scenarios;
    const scenarios = [];
    for (let i = 0; i < s.length; i++) scenarios[i] = s[i] ? { title: s[i].title, description: s[i].description } : null;
    return {
      mapW: this.map.width, mapH: this.map.height,
      wind: { from: this.map.wind_direction, speed: this.map.wind_speed },
      lattice: this.lattice(),
      backend: rootBackendName(),
      scenarios,
    };
  }

  // Plain result for a command (no engine objects cross the host).
  command(c) {
    if (!c) return undefined;
    if (c.type === 'plot') {
      if (Number.isFinite(c.plotType)) this.plot.plotType = c.plotType;
      if ('contrastExp' in c) this.plot.contrastExp = c.contrastExp;
      // Dev TOML wind palette (dev-config.js windPaletteSpec): this page only.
      if (c.windPalette) {
        setWindPalette(c.windPalette);
        if (this.bm && typeof this.bm.paintTexture === "function") this.bm.paintTexture();
      }
      return undefined;
    }
    // Atomic room TOML apply (room-config.js): validate, expand, apply in order.
    if (c.type === 'config') {
      const v = validateRoomConfig(c.config, { core: this });
      if (v.error) return { error: v.error };
      const cfg = v.config;
      const cmds = commandsFromConfig(cfg);
      let last = undefined;
      let rebuilt = false;
      let restartScenario = null;
      let layout;
      for (const cmd of cmds) {
        if (cmd.type === 'restart') { restartScenario = cmd.scenario; layout = cmd.layout; continue; }
        const r = this.command(cmd);
        last = r;
        if (r && r.rebuilt) rebuilt = true;
      }
      if (restartScenario !== null || rebuilt) {
        const n = restartScenario !== null ? restartScenario : this.sim.scenarioIndex;
        if (Number.isInteger(n) || n === CUSTOM_SCENARIO) {
          const rc = n === CUSTOM_SCENARIO ? { type: 'restart', scenario: n, layout } : { type: 'restart', scenario: n };
          const r = this.sim.command(rc);
          this._trackSetting(rc, r);
          this._soloBoatAfterRestart();
          last = r ? { title: r.title, description: r.description, rebuilt, lattice: this.lattice() } : { rebuilt, lattice: this.lattice() };
        } else {
          last = { rebuilt, lattice: this.lattice() };
        }
      } else if (last === undefined) {
        last = { ok: true, lattice: this.lattice() };
      }
      return last;
    }
    const r = this.sim.command(c);
    this._trackSetting(c, r);
    if (c.type === 'restart') this._soloBoatAfterRestart();
    if (c.type === 'restart') return r ? { title: r.title, description: r.description } : null;
    if (c.type === 'simRes' || c.type === 'amrMode' || c.type === 'refine') return { rebuilt: !!r, lattice: this.lattice() };
    return r;
  }

  // Standalone custom course: frame 0 builds the layout (start line first,
  // so spawnPoint puts the boat below it), frame 1 spawns the player's boat
  // and frame 2 binds it to the keys, like the numbered scenarios.
  _soloBoatAfterRestart() {
    if (!this.soloBoat || this.sim.scenarioIndex !== CUSTOM_SCENARIO) return;
    const sim = this.sim;
    sim.descriptor = {
      ...sim.descriptor,
      1: () => { if (!sim.players.length) sim.spawnBoat({ name: 'You' }); },
      2: () => { sim.emit({ type: 'bindControls' }); },
    };
  }

  // Room-wide settings record (this.settings) after a command.
  _trackSetting(c, r) {
    const st = this.settings;
    switch (c.type) {
      case 'restart':
        // Scenario scripts may flip options (e.g. scenario 21 enables ladder).
        st.ladder = this.sim.options.ladder;
        // Custom layout (TOML shape) so configFromRoomState round-trips it.
        if (this.sim.scenarioIndex === CUSTOM_SCENARIO && this.sim.customLayout) st.custom = customLayoutToToml(this.sim.customLayout);
        else delete st.custom;
        break;
      case 'devMode': st.devMode = !!c.on; break;
      case 'barrier': st.barrier = !!c.on; break;
      case 'wind':
        // The configured base, not the scheduled / ramping applied wind.
        st.wind = { angle: this.sim.windBase.angle, speed: this.sim.windBase.speed };
        break;
      case 'windSchedule':
        st.windSchedule = windScheduleSettings(this.sim.windSchedule);
        break;
      case 'raceLifecycle':
        st.raceLifecycle = { ...this.sim.raceLifecycle.settings };
        break;
      case 'simRes':
        st.simRes = SIM_RES_MODES[c.mode] ? c.mode : DEFAULT_SIM_RES;
        st.wind = { angle: this.sim.windBase.angle, speed: this.sim.windBase.speed };
        break;
      case 'amrMode': st.amrMode = c.mode === 'auto' ? 'auto' : 'fixed'; break;
      case 'sailWake': st.sailWakeGain = this.sim.options.sailWakeGain; break;
      case 'gusts': {
        const s = this.sim.gusts && this.sim.gusts.spawner;
        st.gusts = s ? { ...s } : defaultGustSpawner();
        break;
      }
      case 'fieldSkip': {
        const n = Math.round(Number(c.n));
        st.fieldSkip = Number.isFinite(n) ? Math.max(0, Math.min(29, n)) : 0;
        break;
      }
      case 'refine': st.refine = { maxLevel: this.bm.maxLevel ?? null, boatRefineRadius: this.bm.boatRefineRadius ?? null }; break;
      case 'cellBudget': st.cellBudget = { tune: !!c.tune, target: c.tune && Number.isFinite(c.target) && c.target > 0 ? c.target : null }; break;
      case 'options':
        st.amr = this.sim.options.amr;
        st.boatEnergy = this.sim.options.boatEnergy;
        st.ladder = this.sim.options.ladder;
        break;
      default: break;
    }
  }

  // The scenario in play and the room-wide settings, as plain data (the
  // welcome snapshot and the room event of a server room).
  roomState() {
    const i = this.sim.scenarioIndex;
    const custom = i === CUSTOM_SCENARIO && this.sim.customLayout;
    const sc = custom ? this.sim.customLayout : Number.isInteger(i) ? this.sim.scenarios[i] : null;
    return {
      scenario: { index: Number.isInteger(i) || custom ? i : null, title: sc ? sc.title : null, description: sc ? sc.description : null },
      settings: JSON.parse(JSON.stringify(this.settings)),
      lattice: this.lattice(),
    };
  }

  query(q) {
    if (q.type === 'fieldVelocity') { const v = this.bm.get_field_velocity(q.x, q.y); return { x: v.x, y: v.y }; }
    if (q.type === 'wind') { const w = this.map.get_wind(q.x, q.y); return { speed: w.speed, direction: w.direction, vx: w.vx, vy: w.vy }; }
    return null;
  }

  // world.step(dt) (when dt is given) and one sim.step. Returns the frame:
  //   { stepped, fieldSteps, fieldMs, fieldReady, devMode, boat0: { x, y } | null,
  //     state? (present), statics? (present, when they changed),
  //     flow? (present with view.show_fields: flow-tracers.js grid),
  //     perf? (setPerf) }
  // state: compact scene state incl. the HUD values (state.hud), statics:
  // shapes and layouts (scene-state.js); the client builds guides, body
  // outlines and the readout / HUD panels from them (scene-build.js). statics only rides on the frame where it changed
  // (this.statics always holds the current one, version state.sv).
  // fieldReady: the painter wrote a new texture this pass.
  tick({ dt, held, present, view }) {
    const { sim, bm, map } = this;
    if (dt !== undefined) map.world.step(dt);
    const rec = sim.step(dt, held);
    const p0 = sim.players[0];
    const frame = {
      stepped: rec.stepped, fieldSteps: rec.fieldSteps, fieldMs: bm.field_ms,
      fieldReady: false, devMode: map.devMode,
      boat0: p0 ? { x: p0.x, y: p0.y } : null,
      // Boats added with spawnBoat (remote players): id and position.
      spawned: sim.players.filter((b) => b.spawnId).map((b) => ({ id: b.spawnId, x: b.x, y: b.y, name: b.spawnName })),
    };
    if (present) {
      const { state, statics } = sceneFrame(sim, rec, view, performance.now(), this._fixtureIds);
      const key = JSON.stringify(statics);
      if (key !== this._staticsKey) {
        this._staticsKey = key;
        this.statics = statics;
        this.staticsVersion++;
        frame.statics = statics;
      }
      state.sv = this.staticsVersion;
      frame.state = state;
      // Flow tracers (flow-tracers.js): the wind on a coarse grid, every
      // FLOW_GRID_EVERY presented ticks while the view shows them (the first
      // presented tick after they are switched on carries one at once).
      if (view && view.show_fields) {
        if (this._flowTick % FLOW_GRID_EVERY === 0) frame.flow = sampleFlowGrid(map);
        this._flowTick++;
      } else {
        this._flowTick = 0;
      }
    }
    if (this.perf) frame.perf = perfStats(bm, map);
    if (!map.devMode && bm.step_ready) {
      frame.fieldReady = true;
      bm.step_ready = false;
    }
    return frame;
  }

  bodies() { return bodyOutlines(this.map.world, this._fixtureIds); }
  perfStats() { return perfStats(this.bm, this.map); }

  /**
   * In-memory copy of the sim state (src/sim-snapshot.js): lattice, map and
   * planck world, Sim (boats, course, rules, gusts, wind schedule, race) and
   * the room settings. The painter and texture are shared, not copied.
   * restore(snapshot) makes this core continue exactly from it (the same
   * snapshot can be restored any number of times).
   */
  snapshot() {
    return { state: copySimState(this._snapshotParts(), this._snapshotKeep()), painter: this.painter };
  }

  // A snapshot from another core (a replay's look-ahead scan) restores too:
  // its painter is never copied, this core's own one takes its place.
  restore(snapshot) {
    const keep = this._snapshotKeep();
    if (snapshot.painter) keep.add(snapshot.painter);
    const s = copySimState(snapshot.state, keep);
    s.bm.painter = this.painter;
    // Event listeners belong to this core's host, not to the snapshot.
    s.sim._listeners = this.sim._listeners;
    this.bm = s.bm;
    this.map = s.map;
    this.sim = s.sim;
    this.settings = s.settings;
    this.soloBoat = s.soloBoat;
    // Presentation caches: the next presented frame resends the statics.
    this._fixtureIds = new WeakMap();
    this.statics = null;
    this._staticsKey = '';
    this._flowTick = 0;
    if (this.bm.painter) this.bm.painter.resize(this.bm);
  }

  _snapshotParts() {
    return { bm: this.bm, map: this.map, sim: this.sim, settings: this.settings, soloBoat: this.soloBoat };
  }

  _snapshotKeep() {
    const keep = new Set();
    if (this.painter) keep.add(this.painter);
    if (this.texture) keep.add(this.texture);
    return keep;
  }
}

// The Sim on the main thread. Ticks run synchronously inside tick() and the
// painter writes straight into the client's DataTexture (no copy).
export class LocalHost {
  constructor(opts) {
    this.core = new SimCore({ ...opts, soloBoat: true });
    this._listeners = [];
    this._frameListeners = [];
    this.lastFrame = null;
    const sim = this.core.sim;
    sim.on((ev) => {
      const out = eventForClient(this.core, ev);
      for (const fn of this._listeners) fn(out);
    });
    this.info = this.core.info();
    this.ready = Promise.resolve(this.info);
    this.kind = 'local';
  }

  on(fn) { this._listeners.push(fn); }
  onFrame(fn) { this._frameListeners.push(fn); }

  // Synchronous result too (commandSync), for callers that need the value in
  // the same task, as the old direct sim.command calls did.
  commandSync(c) { return this.core.command(c); }
  command(c) { return Promise.resolve(this.core.command(c)); }

  tick(req) {
    const frame = this.core.tick(req);
    // The client reads the current statics from every frame (scene-build.js).
    if (frame.state) frame.statics = this.core.statics;
    this.lastFrame = frame;
    for (const fn of this._frameListeners) fn(frame);
    return frame;
  }

  query(q) { return Promise.resolve(this.core.query(q)); }
  setPerf(on) { this.core.perf = !!on; }
  perfStats() { return this.core.perfStats(); }
  bodies() { return this.core.bodies(); }
}
