import './layout.js';
import { setupDragLook } from './drag-look.js';
import { setupGameFocus } from './game-focus.js';
import { setupAutopilotHandle } from './autopilot-handle.js';
import * as THREE from 'three';
import { FixedStepLoop } from './loop.js';

import {
  getCamera,
  initRenderer,
  renderNow,
  resetFluidPlane,
  setBoatTrailsOn,
  setFieldVisible,
  reseedFlowTracers,
  setFlowTracersFrozen,
  setFlowGrid,
  setFluidPlaneSize,
  setGhostParams,
  setTracerParams,
  setTrailParams,
  startAnimation,
  updateBoatTrails,
} from './renderer.js';
import {
  deferUiToFrames,
  flushFrameUi,
  heldCommands,
  onHeldChange,
  onRoomLattice,
  releaseAllKeys,
  setupControls,
  setWindCeiling,
  onScenarioAnnounce,
} from './controls.js';
import { LocalHost } from './host.js';
import { buildScene } from './scene-build.js';
import { WorkerHost } from './worker-host.js';
import { RemoteHost } from './remote-host.js';
import { hostChoice } from './host-choice.js';
import { simBackendFromQuery } from './sim-backend-browser.js';
import { defaultWasmUrl } from './sim-backend-browser.js';
import { installBrowserBackend } from './sim-backend-browser.js';
import { ReplayHost } from './replay-host.js';
import { replayIdFromQuery } from './replay-host.js';
import { setupReplayBanner } from './replay-banner.js';
import { setupOwnBoat } from './own-boat.js';
import { View, cameraTarget } from './view.js';
import { installPlayerPrefs, stripPrefsFromUrl } from './player-prefs.js';
import { applyDevEffects, installDevPrefs } from './dev-prefs.js';
import { setupSettingsTabs } from './settings-tabs.js';
import { applyReplaySettingsView } from './replay-settings.js';
import { setupInstrumentPanel } from './instrument-panel.js';
import { setupRuleToasts } from './rule-toasts.js';
import { createHaptics } from './haptics.js';
import { readoutValues } from './instrument-readout.js';
import { setupMinimap } from './minimap.js';
import { setupMobileStrip } from './mobile-strip.js';
import { setupRankChip } from './rank-chip.js';
import {
  settingDefault,
  SUBSCRIPTION_IDS,
} from './settings-registry.js';
import {
  fieldModeFromQuery,
  fieldModeState,
} from './field-mode.js';
import {
  hudFromQuery,
  setupClientPerfHud,
} from './client-perf-hud.js';
import { applySettingDefaults } from './settings-panel.js';
import { setInfo, flushInfo } from './info.js';
import {
  isPerfOverlayOn,
  perfOverlayFrame,
  recordFieldStep,
  setPerfOverlayOn,
  setupPerfOverlay,
} from './perf-overlay.js';
import { setupMobileMenu } from './mobile-menu.js';
import { setupDesktopHud } from './desktop-hud.js';
import { setupStartHudSize } from './start-hud-size.js';
import { restartVoteHtmlOf } from './hud.js';
import { setupTouchControls } from './touch-controls.js';
import { scenarioChatLines } from './scenario-chat.js';
import { setupStartAudio } from './start-audio.js';
import { setupGamepad } from './gamepad.js';
import { setupInputMap, createBotHelmSync } from './input-map.js';
import { setupPinchZoom } from './pinch-zoom.js';
import { setupWheelZoom } from './wheel-zoom.js';
import { setupChat } from './chat-panel.js';
import { RuleChatFeed, boatStatusChatMessage } from './chat-log.js';
import { setupMobileSheet } from './mobile-sheet.js';
import { setupFullscreenToggle } from './fullscreen-toggle.js';
import { setupDevView } from './dev-view.js';
import { windCeilingMps } from './sim-modes.js';
import {
  ladderAnchorsFromState,
  ladderDrawable,
  ladderBuildKey,
  ladderGeometry,
  createLadderCache,
  mapBoundsFromLat,
} from './ladder-lines.js';
import { vectorFieldWind } from './vector-field.js';

import {
  cameraLimits,
  DEFAULT_MAP_SIZE,
  fitMapSize,
  mapDims,
  mapSizeFromQuery,
} from './map-size.js';



// Map size (src/map-size.js): width × length in metres, length along the
// wind (Y). ?map_size=100x200 or the #map_size select; changing it reloads.
// A scenario that does not fit the asked size gets the smallest that does.
const _query = new URLSearchParams(location.search);
const _askedMapSize = mapSizeFromQuery(location.search);
const _scenarioParam = Number(_query.get('scenario_selector')) || 0;
const mapSizeKey = fitMapSize(_scenarioParam, _askedMapSize);
const mapSizeClamped = mapSizeKey !== _askedMapSize;
// A server room has its own size (its creator's); the page takes it from
// host.info once connected (startClient), so these may change there.
let map_w = mapDims(mapSizeKey).w;
let map_h = mapDims(mapSizeKey).h;
// UI wind, and the uniform wind used while dev mode is on.
// Angle is where the wind comes from: 0 = from +X, 90 = from +Y (blows toward −Y).
// Speed is true-wind speed (the value boats report as TWS).
// Defaults: settings-registry.js.
const wind_angle = settingDefault('windAngle');
const wind_speed = settingDefault('windSpeed'); // m/s (old UI 15)
// Control defaults and ranges from the registry, before anything reads them.
applySettingDefaults();
const bm_resolution = 1;
// Level 3 cells are dx = 0.125. The speed plot stamps oversampling*dx pixels,
// and a fractional stamp collapses several fine nodes onto one texel (the
// coarse blocks inside the inner disk). 8 lands each level-3 node on one texel.
const texture_oversampling = 8;

// Data texture for fluid field visualisation
function makeTexture(w, h) {
  const side1 = texture_oversampling * w * bm_resolution;
  const side2 = texture_oversampling * h * bm_resolution;
  const tex = new THREE.DataTexture(new Uint8Array(side1 * side2 * 4), side1, side2, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}
let dataTextureMaterial = makeTexture(map_w, map_h);

const planeMat = new THREE.MeshBasicMaterial({ map: dataTextureMaterial });
planeMat.needsUpdate = true;

// The simulation runs behind a SimHost (host.js): this file and the other
// client modules only send it commands and draw the plain frames it returns.
// Root cell: the size's default simRes (map-size.js) unless ?simRes is set.
const _simResKey = _query.get('simRes') || mapDims(mapSizeKey).simRes;
// Host (host-choice.js): a Web Worker (worker-host.js) by default;
// ?worker=0 or ?host=local keeps the Sim on the main thread (LocalHost);
// ?host=remote&server=ws://... (or a VITE_SIM_HOST=remote build) connects to
// the Node server (apps/server, remote-host.js). Without Worker support, or
// if the worker or server cannot be reached before its first message, the
// app falls back to LocalHost.
// ?workerQueue=N caps ticks waiting on the worker (0 = none).
const _env = import.meta.env || {};
const _simBackend = simBackendFromQuery(location.search, _env.VITE_SIM_BACKEND);
const _wasmUrl = defaultWasmUrl(_env.BASE_URL, location.href);
const _hostOpts = {
  mapW: map_w, mapH: map_h, windAngle: wind_angle, windSpeed: wind_speed,
  simRes: _simResKey, texture: dataTextureMaterial, oversampling: texture_oversampling,
  simBackend: _simBackend, wasmUrl: _wasmUrl,
};
const _hostChoice = hostChoice(location.search, {
  hasWorker: typeof Worker === 'function', envHost: _env.VITE_SIM_HOST, envServer: _env.VITE_SIM_SERVER_URL, loc: location,
});
// Only non-default values stay in the URL.
if (_hostChoice.drop.length) {
  const q = new URLSearchParams(location.search);
  for (const k of _hostChoice.drop) q.delete(k);
  const qs = q.toString();
  history.replaceState(history.state, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
}
// Preferences are not URL state (they live in localStorage only). An old
// link's preference keys are dropped here, unapplied.
stripPrefsFromUrl(window);
const _workerQueue = Number(_query.get('workerQueue'));
function makeLocalHost() { return new LocalHost(_hostOpts); }
// A random token per server URL (the room is in the URL), kept in
// localStorage so a reload is the same client to the server.
function clientToken(server) {
  const key = 'fields.clientToken:' + server;
  try {
    let t = localStorage.getItem(key);
    if (!t || !/^[A-Za-z0-9_-]{8,64}$/.test(t)) {
      t = (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 10)).join('');
      localStorage.setItem(key, t);
    }
    return t;
  } catch {
    return null;
  }
}
let host = null;
// Client ladder / layline memo (remote rooms): rebuilt when the anchor moves, the wind direction at it changes or the side flips.
const remoteLadderCache = createLadderCache();
// ?replay=<id>: watch a recorded race (replay-host.js) instead of playing.
const _replayId = replayIdFromQuery(location.search);
try {
  if (_replayId) {
    // ?worker=0: replay on the page; ?replayMem=MB keyframe budget; ?replayScan=0 no look-ahead.
    const replayMem = Number(_query.get('replayMem'));
    host = new ReplayHost(_replayId, {
      texture: dataTextureMaterial, oversampling: texture_oversampling,
      worker: _query.get('worker') !== '0',
      memoryMB: Number.isFinite(replayMem) && replayMem > 0 ? replayMem : undefined,
      scan: _query.get('replayScan') !== '0',
      simBackend: _simBackend,
      wasmUrl: _wasmUrl,
    });
  } else if (_hostChoice.kind === 'worker') {
    host = new WorkerHost(_hostOpts, dataTextureMaterial, { maxInFlight: Number.isInteger(_workerQueue) && _workerQueue >= 0 && _query.has('workerQueue') ? _workerQueue : 4 });
  } else if (_hostChoice.kind === 'remote') {
    // scenario: loaded by the server only if this page creates the room.
    // token: this page's id in the room across drops and reloads (the
    // server keeps its boat for a grace period); reconnect: retry with backoff.
    host = new RemoteHost(_hostChoice.server, { ..._hostOpts, scenario: _scenarioParam }, dataTextureMaterial, { token: clientToken(_hostChoice.server), reconnect: true });
  }
} catch (e) {
  console.warn('sim ' + _hostChoice.kind + ' host unavailable, running on the main thread', e);
  host = null;
}
const startLocal = () => {
  if (_simBackend === 'js') {
    host = makeLocalHost();
    if (typeof window !== 'undefined') window.__simHost = host;
    startClient();
    return;
  }
  installBrowserBackend(_simBackend, { wasmUrl: _wasmUrl })
    .catch((e) => console.warn('sim backend ' + _simBackend + ' failed on main thread, using js', e && (e.message || e)))
    .then(() => {
      host = makeLocalHost();
      if (typeof window !== 'undefined') window.__simHost = host;
      startClient();
    });
};
if (!host) {
  startLocal();
} else {
  if (typeof window !== 'undefined') window.__simHost = host;
  // The client starts once the host has its info: at once on the main thread,
  // after the worker's or server's first message. A host that fails before
  // that is dropped for a LocalHost (the client has not attached to it yet).
  if (host.kind === 'local') startClient();
else if (host.kind === 'replay') {
  // No fallback: a replay that cannot load says so in its banner.
  setupReplayBanner(host);
  host.ready.then(startClient, (e) => console.warn('replay failed to load', e && (e.message || e)));
} else host.ready.then(startClient, (e) => {
  console.warn('sim ' + host.kind + ' host failed to start, running on the main thread', e && (e.message || e));
  if (host.terminate) host.terminate();
  startLocal();
});
}

function startClient() {
  // Remote: a server room (host.info: the size it was created with), its
  // room settings (host.room) and this client's role come from the server.
  const remote = host.kind === 'remote';
  if (hudFromQuery(location.search)) {
    setupClientPerfHud({ host, getFieldMode: () => fieldModeFromQuery(location.search) });
  }
  if ((remote || host.kind === 'replay') && (host.info.mapW !== map_w || host.info.mapH !== map_h)) {
    map_w = host.info.mapW;
    map_h = host.info.mapH;
    dataTextureMaterial = makeTexture(map_w, map_h);
    planeMat.map = dataTextureMaterial;
    planeMat.needsUpdate = true;
    host.setTexture(dataTextureMaterial);
  }
  // Camera and drawing toggles (view.js), client side.
  const view = new View();
  // Pan limits keep the 7.5 m margin of the 75 m map (±30); the zoom-out
  // limit shows the whole length (map-size.js cameraLimits).
  function applyCameraLimits() {
    const lim = cameraLimits(map_w, map_h);
    view.camera_position_x_max = lim.xMax; view.camera_position_x_min = -lim.xMax;
    view.camera_position_y_max = lim.yMax; view.camera_position_y_min = -lim.yMax;
    view.camera_zoom_max = lim.zoomMax;
  }
  applyCameraLimits();
  // Renderer and controls — must init renderer before controls (controls needs getCamera).
  initRenderer({ width: map_w, height: map_h }, planeMat, view);
  let lattice = remote && host.room ? host.room.lattice : host.info.lattice;
  setFluidPlaneSize(lattice.w, lattice.h);
  // Local Commit that rebuilds the lattice (simRes / refine / amr layout).
  onRoomLattice((l) => {
    if (!l) return;
    if (l.w !== lattice.w || l.h !== lattice.h) { lattice = l; setFluidPlaneSize(l.w, l.h); dataTextureMaterial.needsUpdate = true; }
    else dataTextureMaterial.needsUpdate = true;
  });
  if (remote) {
    // Connection banner: shown while the server connection is down and
    // being retried; "Reconnected" briefly once the welcome is back.
    const banner = document.getElementById('conn_banner');
    let hideTimer = null;
    host.onStatus((st) => {
      if (!banner) return;
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      if (st.status === 'reconnecting') {
        banner.classList.remove('ok');
        banner.textContent = 'Disconnected from the sim server · reconnecting in ' + Math.max(1, Math.round(st.inMs / 1000)) + ' s (attempt ' + st.attempt + ')';
        banner.hidden = false;
      } else if (st.status === 'disconnected') {
        banner.classList.remove('ok');
        banner.textContent = 'Disconnected from the sim server';
        banner.hidden = false;
      } else if (st.status === 'connected' && st.again) {
        banner.classList.add('ok');
        banner.textContent = 'Reconnected';
        banner.hidden = false;
        hideTimer = setTimeout(() => { banner.hidden = true; }, 1500);
      }
    });
    document.getElementById('admin_scope').hidden = false;
    // Live map resize (room config commit with new map dims): new texture
    // at the new size, camera limits, and the field plane; walls and marks
    // come with the new statics, boats with the restart that follows.
    host.on((ev) => {
      if (ev.type !== 'mapSize') return;
      map_w = ev.mapW; map_h = ev.mapH;
      dataTextureMaterial = makeTexture(map_w, map_h);
      planeMat.map = dataTextureMaterial;
      planeMat.needsUpdate = true;
      host.setTexture(dataTextureMaterial);
      applyCameraLimits();
      lattice = ev.info.lattice || lattice;
      resetFluidPlane(map_w, map_h, lattice.w, lattice.h, view.camera_zoom_max);
    });
    // A room-wide change (any client's): the grid may have been rebuilt.
    host.on((ev) => {
      if (ev.type !== 'room' || !ev.room.lattice) return;
      const l = ev.room.lattice;
      if (l.w !== lattice.w || l.h !== lattice.h) { lattice = l; setFluidPlaneSize(l.w, l.h); dataTextureMaterial.needsUpdate = true; }
    });
  }
  // Single player (issue #23): the scenario name and description go to the
  // chat as system lines after each local config apply (server rooms post
  // them from the server). The first apply runs inside setupControls, before
  // the chat exists, so those lines wait for it.
  let scenarioChat = null;
  const scenarioPending = [];
  if (host.kind !== 'replay') onScenarioAnnounce((sc) => {
    for (const text of scenarioChatLines(sc)) {
      const msg = { sys: true, local: true, text, at: Date.now() };
      if (scenarioChat) scenarioChat.addRule(msg); else scenarioPending.push(msg);
    }
  });
  setupControls(host, view, getCamera);
  const chat = setupChat(host);
  scenarioChat = chat;
  if (chat) for (const msg of scenarioPending.splice(0)) chat.addRule(msg);
  // Penalties and cleared penalties also go into the chat stream (every mode).
  const ruleChat = new RuleChatFeed();
  setupMobileSheet();
  setupFullscreenToggle();
  setupDevView();
  // Room settings (TOML) are committed from controls.js. Preferences are
  // saved in this browser only (player-prefs.js); the Dev TOML editor
  // (dev-prefs.js) owns tracers, trails, ghost and the autopilot holdoff.
  // Counters: live from the main-thread host, else the latest frame's.
  let lastFrame = null;
  // Remote mode (server clock) is event-driven: the overlay closes a frame per
  // server frame instead of running its own rAF loop.
  const remoteDriven = host.kind === 'remote' && host.mode !== 'client';
  setupPerfOverlay(() => (host.perfStats ? host.perfStats() : lastFrame && lastFrame.perf) || null, { external: remoteDriven });
  // Before installPlayerPrefs: the device default must be the checkbox default.
  setupTouchControls();
  setupGamepad();
  // Preferences tab → Input mapping: which boat the keyboard and each pad drive.
  const inputMapUi = setupInputMap();
  // After the WebGL canvas exists (#sim_canvas): two-finger pinch zooms the client camera.
  setupPinchZoom(view);
  // Mouse wheel / trackpad scroll over the race view zooms; panels still scroll.
  setupWheelZoom(view);
  // One-finger drag on the race view looks around, then eases back (plan M11).
  setupDragLook(view);
  // Only text fields keep keyboard focus; desktop dims the race view while
  // the boat does not have the keys (idea #27).
  setupGameFocus({ releaseKeys: releaseAllKeys });
  // Round HTML button over the canvas (index.html #autopilot_handle),
  // placed after each drawn frame (startAnimation afterRender below).
  let handleBoat = null; // render-state for the autopilot drag handle
  const apHandle = setupAutopilotHandle(view, {
    getCamera,
    getBoat: () => handleBoat,
    command: (c) => host.command(c),
    boatIndex: () => 0,
    // Preferences → Autopilot drag circle (default off, opt-in).
    enabled: () => { const b = document.getElementById('autopilot_drag'); return !!(b && b.checked); },
  });
  // Saved player prefs (localStorage) over the defaults.
  const playerPrefs = installPlayerPrefs();
  // Dev TOML: the saved document, then Apply (visuals + PID).
  // The panel layout can arrive before the instrument panel exists (local
  // Apply is synchronous): kept here and handed over once it is set up.
  let instrumentPanel = null;
  let panelLayout = null;
  const setPanelLayout = (layout) => {
    panelLayout = layout;
    if (instrumentPanel) instrumentPanel.setLayout(layout);
  };
  installDevPrefs(document, {
    host,
    replay: host.kind === 'replay',
    applyLocal: (effects) => applyDevEffects(effects, {
      view, host, setTracerParams, setBoatTrailsOn, setTrailParams, setGhostParams, setPerfOverlayOn, setPanelLayout,
    }),
  });
  setupSettingsTabs();
  if (host.kind === 'replay') {
    applyReplaySettingsView();
    host.onStatus((st) => setFlowTracersFrozen(!!(st.paused || st.done)));
  }
  setWindCeiling(windCeilingMps(_simResKey));
  if (mapSizeClamped) console.info(`map_size ${_askedMapSize} is too small for scenario ${_scenarioParam}; using ${mapSizeKey}`);
  setupMobileMenu();
  setupDesktopHud();
  setupStartHudSize();

  let currentGuides = [];
  let devMode = false;
  // Guides and body outlines: built here from the latest frame's scene state
  // (scene-build.js buildScene), the same code for every host.
  let frameBodies = [];
  let frameRowCircles = null; // right-of-way circles (row-outline.js)
  // Remote mode: no animation loop; the frame handler below draws.
  startAnimation(view, () => ({
    bodies: frameBodies,
    guides: currentGuides,
    rowCircles: frameRowCircles,
    devMode,
  }), { loop: !remoteDriven, afterRender: () => { if (apHandle) apHandle.update(); } });

  const distInfoEl = document.getElementById('dist_info');
  const startHud = document.getElementById('start_hud');
  const resultsEl = document.getElementById('finish_results');

  // The host steps the world; the loop only keeps time.
  const loop = new FixedStepLoop({ step() {} }, { tickHz: 30, maxCatchUp: 4 });
  if (typeof window !== 'undefined') { window.__simLoop = loop; window.__view = view; }

  // Race timer: the start / lifecycle lines, then the vote to restart (server
  // rooms, hud.js restartVoteHtmlOf). Two children, each rewritten only when
  // its HTML changes, so the vote button stays put between press and click.
  const startHudMain = document.createElement('div');
  const startHudVote = document.createElement('div');
  // Mute / unmute for the start countdown sounds (start-audio.js, issue #20).
  const startAudio = setupStartAudio();
  if (startHud) {
    startHud.replaceChildren(startAudio.button, startHudMain, startHudVote);
    startHudVote.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('button[data-vote]');
      if (!b || !host || !host.sendVote) return;
      b.blur();
      host.sendVote(b.dataset.vote === '1').then((r) => { if (r && r.error) console.warn('restart vote:', r.error); });
    });
  }
  const setHtml = (el, h) => { if (el.dataset.h !== h) { el.dataset.h = h; el.innerHTML = h; } };

  // Readout and HUD panels built from the frame state (hud.js hudFromState).
  function applyHud(hud) {
    if (hud.dist !== null) distInfoEl.innerHTML = hud.dist;
    setInfo(hud.info);
    const voteHtml = restartVoteHtmlOf(host && host.vote);
    if (hud.startHud || voteHtml) {
      if (startHud) {
        startHud.hidden = false;
        setHtml(startHudMain, hud.startHud ? hud.startHud.html : '');
        setHtml(startHudVote, voteHtml);
        startHud.classList.toggle('flash', !!(hud.startHud && hud.startHud.flash));
      }
    } else if (startHud && !startHud.hidden) {
      startHud.hidden = true;
    }
    if (hud.results !== null) {
      if (resultsEl) {
        resultsEl.hidden = false;
        resultsEl.innerHTML = hud.results;
      }
    } else if (resultsEl && !resultsEl.hidden) {
      resultsEl.hidden = true;
    }
    flushInfo();
  }

  // Camera follow target: boat 0 as of the last step (the old code read
  // sim.players[0], whose position a step sets), or this client's own boat
  // in a server room. Cleared with the scenario.
  let followTarget;
  let ownBoatId = null;
  let ownBoatIds = [];
  // Instrument panel (zone C): own boat by id.
  const instruments = setupInstrumentPanel({ remote: host.kind === 'remote', lockstep: () => host.mode === 'client' });
  instrumentPanel = instruments;
  if (panelLayout) instruments.setLayout(panelLayout);
  const minimap = setupMinimap({ view, getMapSize: () => [map_w, map_h], remote: host.kind === 'remote', lockstep: () => host.mode === 'client' });
  const rankChip = setupRankChip({ remote: host.kind === 'remote' });
  const mobileStrip = setupMobileStrip({ remote: host.kind === 'remote', lockstep: () => host.mode === 'client' });
  const vibrateBox = document.getElementById('vibrate');
  const haptics = createHaptics({ enabled: () => !vibrateBox || vibrateBox.checked });
  const ruleToasts = setupRuleToasts({
    remote: host.kind === 'remote', lockstep: () => host.mode === 'client', onOwnPenalty: () => haptics.onOwnPenalty(),
    onCalls: (calls, state, statics) => { if (chat) for (const m of ruleChat.messages(calls, state, statics)) chat.addRule(m); },
  });
  setupOwnBoat(host, (ids) => {
    ownBoatIds = ids;
    ownBoatId = ids[0] || null;
    instruments.setOwnId(ownBoatId);
    ruleToasts.setOwnId(ownBoatId);
    minimap.setOwnId(ownBoatId);
    mobileStrip.setOwnId(ownBoatId);
    rankChip.setOwnId(ownBoatId);
    instruments.setSpectating(ids.length === 0);
  }, { savePrefs: playerPrefs && playerPrefs.save });
  host.on((ev) => { if (ev.type === 'cleared') followTarget = undefined; });
  // Finishes and ghost spells (Sim boatStatus events) as chat system lines.
  host.on((ev) => {
    if (ev.type !== 'boatStatus' || !chat) return;
    const m = boatStatusChatMessage(ev, lastFrame && lastFrame.state, lastFrame && (lastFrame.statics || host.statics));
    if (m) chat.addRule(m);
  });
  // Bot column of Input mapping: keep each boat's computer helm in step with its box.
  const syncBotHelm = createBotHelmSync(host, inputMapUi);
  host.onFrame((frame) => {
    lastFrame = frame;
    if (frame.state) syncBotHelm(frame.state.boats, host.kind === 'remote' ? ownBoatIds : null);
    devMode = frame.devMode;
    // In a remote room with an own boat, follow that one.
    // With two own boats the camera sits at the midpoint of the two.
    const mine = frame.spawned ? ownBoatIds.map((id) => frame.spawned.find((b) => b.id === id)).filter(Boolean) : [];
    followTarget = cameraTarget(mine) || (ownBoatId ? undefined : frame.boat0) || undefined;
    if (frame.fieldSteps > 0 && isPerfOverlayOn()) recordFieldStep(frame.fieldMs);
    if (host.kind === 'remote' && frame.state && view.show_ladder
        && host.lastField && host.lastField.kind === 'vec' && !frame.state.ladder) {
      // Rebuilt only when the map bounds, the anchor (0.5 m), the wind
      // direction at the anchor (1°) or the upwind/downwind side change:
      // one field sample per frame.
      const anchors = ladderAnchorsFromState(frame.state, frame.statics, { ownId: ownBoatId });
      if (ladderDrawable(anchors)) {
        const field = host.lastField;
        const bounds = mapBoundsFromLat(frame.statics && frame.statics.lat);
        const bkey = bounds ? [bounds.xmin, bounds.xmax, bounds.ymin, bounds.ymax] : [null, null, null, null];
        const getWind = (x, y) => vectorFieldWind(field, x, y);
        const laylineCorr = {
          upwind: Number.isFinite(view.layline_upwind_corr_deg) ? view.layline_upwind_corr_deg : 0,
          downwind: Number.isFinite(view.layline_downwind_corr_deg) ? view.layline_downwind_corr_deg : 0,
        };
        const geo = remoteLadderCache([...bkey, ...ladderBuildKey(getWind, anchors, laylineCorr)], () => (
          ladderGeometry(getWind, anchors, { bounds, laylineCorr })
        ));
        frame.state.ladder = geo.ladder;
        frame.state.layline = geo.layline;
      }
    }
    if (frame.state && frame.statics) {
      // The readout shows this client's own boat in a server room.
      const scene = buildScene(frame.state, frame.statics, view, ownBoatId);
      {
        const boats = frame.state.boats || [];
        if (ownBoatId != null) handleBoat = boats.find((b) => b && b.id === ownBoatId) || null;
        else handleBoat = host.kind === 'remote' || host.kind === 'replay' ? null : (boats[0] || null);
      }
      // handleBoat feeds the HTML autopilot button: own boat in a room,
      // boat 0 locally; spectators get none.
      if (scene.hud) applyHud(scene.hud);
      // Start countdown sounds (muted by default): the scenario start clock.
      startAudio.update(frame.state.hud && frame.state.hud.st ? frame.state.hud.st.clock : null);
      currentGuides = scene.guides;
      frameBodies = scene.bodies;
      frameRowCircles = scene.rowCircles || null;
    }
    if (frame.fieldReady) dataTextureMaterial.needsUpdate = true;
    // Remote and replay: tracers advect from the vector-field message
    // (host.lastField). Local / worker still send a coarse frame.flow grid.
    // A replay seek reseeds the pool so tails do not jump across the field.
    if (host.kind === 'remote' || host.kind === 'replay') {
      if (view.show_fields && host.lastField && host.lastField.kind === 'vec') setFlowGrid(host.lastField);
      if (host.kind === 'replay' && frame.seeked) reseedFlowTracers();
    } else if (frame.flow) {
      setFlowGrid(frame.flow);
    }
    if (frame.state) updateBoatTrails(frame.state, frame.statics);
    if (frame.state) instruments.onFrame(frame.state);
    if (frame.state) ruleToasts.onFrame(frame.state, frame.statics);
    if (frame.state) minimap.onFrame(frame.state, frame.statics);
    if (frame.state) mobileStrip.onFrame(frame.state);
    if (frame.state) rankChip.onFrame(frame.state);
    if (frame.state) haptics.onReadout(readoutValues(frame.state, { ownId: ownBoatId, remote: host.kind === 'remote', lockstep: host.mode === 'client' }));
  });

  if (remoteDriven) {
    // Remote (server clock): nothing runs on a local clock. Each server frame
    // (handled above: readout, HUD, guides, perf counters, field texture)
    // moves the camera, closes a perf-overlay frame and draws once; held keys
    // and the camera go to the server when they change.
    const sendInput = () => host.sendInput({ held: heldCommands() });
    onHeldChange(sendInput);
    deferUiToFrames(true);
    host.onFrame(() => {
      view.set_camera_follow_target(followTarget);
      view.update();
      sendInput();
      perfOverlayFrame(performance.now());
      flushFrameUi();
      renderNow();
    });
    sendInput();
    // Vector field: the server sends one shared speed+direction keyframe
    // while this page wants the stream. The Show field box (and field_mode)
    // controls the colour plane (subscribe / paint / visibility). Tracers
    // and ladder lines also keep the stream open (setFlow / setLadder) even
    // when the plane is hidden. Remote paint is always speed; contrast is
    // applied client-side from the Dev TOML / plot command.
    const fieldBox = document.getElementById(SUBSCRIPTION_IDS.field);
    document.getElementById('field_plane_row').hidden = false;
    const fieldMode = fieldModeFromQuery(location.search);
    let fieldOn = null;
    let devMode = false;
    let freezeReady = false;
    const syncField = () => {
      const st = fieldModeState(fieldMode, { boxOn: fieldBox.checked, devMode, freezeReady });
      setFieldVisible(st.visible);
      host.fieldPaint = st.paint;
      if (st.subscribe !== fieldOn) { fieldOn = st.subscribe; host.setField({ on: st.subscribe }); }
    };
    host.onFrame((frame) => {
      if (fieldMode === 'freeze' && !freezeReady && host.fieldsReceived > 0) {
        freezeReady = true;
        syncField();
      }
      if (!!frame.devMode !== devMode) { devMode = !!frame.devMode; syncField(); }
    });
    fieldBox.addEventListener('change', () => {
      if (fieldBox.checked) freezeReady = false;
      syncField();
    });
    syncField();
    return;
  }

  // One 30 Hz tick: camera follow, sim step(s), then the readout. Each tick runs
  // SIM_PASSES_PER_TICK sim steps (the first with simDt); ?simPasses=1..5.
  const SIM_PASSES_PER_TICK = (() => {
    const n = Number(new URLSearchParams(location.search).get('simPasses'));
    return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1;
  })();

  loop.start((dt) => {
    for (let i = 0; i < SIM_PASSES_PER_TICK; i++) {
      view.set_camera_follow_target(followTarget);
      view.update();
      host.tick({
        dt: i === 0 ? dt : undefined,
        // The main-thread host reads held keys after the scenario frames.
        held: host.kind === 'local' ? heldCommands : heldCommands(),
        present: i === SIM_PASSES_PER_TICK - 1,
        view,
      });
    }
  });
}
