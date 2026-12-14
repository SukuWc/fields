// Bot overlays for helm bots (scene-state.js): a player boat set to Bot
// (botHelm, sim.helmBots) gets the same aim / zn / pth / ... fields as a
// scenario's own computer player. Checked in a local SimCore and through a
// server room (remote client), where the frame state is built on the server.
import './dom-stub.mjs';
import { LocalHost } from '../src/host.js';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};
const present = { dt: 1 / 30, held: [], present: true, view: {} };

{
  const core = new LocalHost({ mapW: 100, mapH: 200, texture: { image: { data: new Uint8Array(0) } } });
  core.commandSync({ type: 'devMode', on: true });
  core.commandSync({ type: 'restart', scenario: 26 });
  core.tick(present);
  core.core.sim.raceBots = [];
  core.commandSync({ type: 'spawnBoat', name: 'P' });
  const sp = core.core.sim.players.find((b) => b.spawnId);
  let f = core.tick(present);
  const before = f.state.boats.find((b) => b.id === sp.spawnId) || {};
  check('player boat before Bot: no aim', !Array.isArray(before.aim));
  core.commandSync({ type: 'botHelm', boatId: sp.spawnId, on: true });
  for (let i = 0; i < 60; i++) f = core.tick(present);
  const hb = core.core.sim.helmBots.get(sp.spawnId);
  const e = f.state.boats.find((b) => b.id === sp.spawnId) || {};
  check('helm bot is a CourseBot keyed by boat id', hb && hb.boatId === sp.spawnId);
  check('local: helm-bot boat gets aim in the scene state', Array.isArray(e.aim) && e.aim.length === 2 && e.aim.every(Number.isFinite), JSON.stringify({ aim: e.aim, pth: e.pth && e.pth.length, zn: e.zn && e.zn.length, bl: e.bl }));
  check('local: planned path (pth / pl) present', Array.isArray(e.pth) && e.pth.length > 1 && Number.isFinite(e.pl));
  core.commandSync({ type: 'botHelm', boatId: sp.spawnId, on: false });
  f = core.tick(present);
  check('back to manual: aim gone', !(f.state.boats.find((b) => b.id === sp.spawnId) || {}).aim);
}

{
  const { WebSocket } = await import('ws');
  const { startServer } = await import('../apps/server/index.js');
  const { RemoteHost } = await import('../src/remote-host.js');
  const srv = await startServer({ port: 0, adminGate: false, fieldHz: 0 });
  const A = new RemoteHost(`ws://127.0.0.1:${srv.port}/?room=helm`, { mapW: 100, mapH: 200, simRes: '4f' }, { image: { data: new Uint8Array(0) } }, { WebSocketImpl: WebSocket });
  await A.ready;
  await A.command({ type: 'restart', scenario: 26 });
  const r = await A.command({ type: 'spawnBoat', name: 'P' });
  let last = null;
  A.onFrame((f) => { last = f; });
  const mine = () => last && last.state && last.state.boats && last.state.boats.find((b) => b.id === r.id);
  for (let i = 0; i < 60 && !mine(); i++) await new Promise((s) => setTimeout(s, 50));
  await A.command({ type: 'botHelm', boat: 0, on: true });
  for (let i = 0; i < 120 && !(mine() && Array.isArray(mine().aim)); i++) await new Promise((s) => setTimeout(s, 50));
  const e = mine() || {};
  check('remote: helm-bot own boat gets aim / pth in the server-built frame state', Array.isArray(e.aim) && Array.isArray(e.pth), JSON.stringify({ bh: e.bh, aim: e.aim, pth: e.pth && e.pth.length }));
  A.terminate();
  await srv.close();
}

process.exitCode = failed ? 1 : 0;
