// Browser check: in a replay, flow tracers freeze while paused (and after
// a seek while paused they show the new tick but do not animate), then
// move again when playing. Also the Preferences drawer hides non-display
// settings.
//   node scripts/replay-tracers-pause.mjs [--engine chromium|firefox]
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import playwright from 'playwright';

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const engine = arg('engine', 'firefox');
const record = JSON.parse(readFileSync(new URL('../test/fixtures/replay-europe-1-mww066n9-1.json', import.meta.url).pathname, 'utf8'));

const port = 9500 + Math.floor(Math.random() * 80);
const srv = spawn(process.execPath, ['dist-server/server.mjs', '--port', String(port), '--static', 'dist-app'], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('server')), 15000);
  srv.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); resolve(); } });
});
const summary = { id: record.id, room: record.room, startedAt: record.startedAt, endedAt: record.endedAt, durationS: record.durationS, ticks: record.ticks, players: record.players, buildVersion: record.buildVersion, endReason: record.endReason, seed: record.seed, bytes: Buffer.byteLength(JSON.stringify(record)) };
const browser = await playwright[engine].launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.route('**/api/replays', (r) => r.fulfill({ json: [summary] }));
await page.route('**/api/replays/*', (r) => (r.request().url().endsWith('/' + record.id) ? r.fulfill({ json: record }) : r.fulfill({ status: 404, json: { error: 'not found' } })));
await page.goto(`http://127.0.0.1:${port}/play/?replay=${record.id}`);
await page.waitForFunction(() => window.__simHost && window.__simHost.status && window.__simHost.status().t > 20, null, { timeout: 60000 });

const hide = await page.evaluate(() => {
  const hid = (id) => { const el = document.getElementById(id); return !el || el.hidden || !!(el.closest && el.closest('[hidden]')); };
  const dev = (document.getElementById('dev_config') || {}).value || '';
  return {
    touch: hid('touch'),
    gamepad: hid('gamepad'),
    vibrate: hid('vibrate'),
    autopilot_drag: hid('autopilot_drag'),
    input_map: hid('input_map_group'),
    roomTab: hid('settings_tab_room'),
    camera: hid('camera_follow'),
    field: hid('field_plane'),
    replayClass: !!(document.getElementById('settings') && document.getElementById('settings').classList.contains('replay-session')),
    devHasContrast: /contrast/.test(dev),
    devHasAutopilot: /autopilot_kp/.test(dev),
  };
});
console.log('prefs', hide);
if (!hide.touch || !hide.gamepad || !hide.vibrate || !hide.autopilot_drag || !hide.input_map || !hide.roomTab) {
  console.log('RESULT', { engine, ok: false, reason: 'non-display prefs still visible', hide });
  await browser.close(); srv.kill(); process.exit(2);
}
if (hide.camera || !hide.replayClass || !hide.devHasContrast || hide.devHasAutopilot) {
  console.log('RESULT', { engine, ok: false, reason: 'display prefs or dev toml wrong', hide });
  await browser.close(); srv.kill(); process.exit(2);
}

await page.waitForFunction(() => {
  const t = window.__tracers && window.__tracers();
  const s = window.__tracerSnapshot && window.__tracerSnapshot();
  return t && t.visible && s && s.length > 10;
}, null, { timeout: 30000 });

const snap = () => page.evaluate(() => window.__tracerSnapshot());
const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);

await page.evaluate(() => window.__simHost.setPaused(false));
await page.waitForTimeout(400);
const movingA = await snap();
await page.waitForTimeout(400);
const movingB = await snap();
if (equal(movingA, movingB)) {
  console.log('RESULT', { engine, ok: false, reason: 'tracers did not move while playing' });
  await browser.close(); srv.kill(); process.exit(2);
}

await page.evaluate(() => window.__simHost.setPaused(true));
await page.waitForTimeout(50);
const frozen = await page.evaluate(() => !!(window.__tracers && window.__tracers().frozen));
const pausedA = await snap();
await page.waitForTimeout(500);
const pausedB = await snap();
if (!frozen || !equal(pausedA, pausedB)) {
  console.log('RESULT', { engine, ok: false, reason: 'tracers moved while paused', frozen, same: equal(pausedA, pausedB) });
  await browser.close(); srv.kill(); process.exit(2);
}

await page.evaluate((t) => window.__simHost.seek(t), 400);
await page.waitForFunction(() => {
  const s = window.__simHost.status();
  return s && !s.seeking && Math.abs(s.t - 400) <= 2;
}, null, { timeout: 120000 });
await page.waitForTimeout(50);
const seekedA = await snap();
if (equal(seekedA, pausedB)) {
  console.log('RESULT', { engine, ok: false, reason: 'seek while paused did not reseed tracers' });
  await browser.close(); srv.kill(); process.exit(2);
}
await page.waitForTimeout(500);
const seekedB = await snap();
const stillFrozen = await page.evaluate(() => !!(window.__tracers && window.__tracers().frozen));
if (!stillFrozen || !equal(seekedA, seekedB)) {
  console.log('RESULT', { engine, ok: false, reason: 'tracers animated after a paused seek', stillFrozen, same: equal(seekedA, seekedB) });
  await browser.close(); srv.kill(); process.exit(2);
}

await page.evaluate(() => window.__simHost.setPaused(false));
await page.waitForTimeout(500);
const playing = await snap();
if (equal(playing, seekedB)) {
  console.log('RESULT', { engine, ok: false, reason: 'tracers did not resume after play' });
  await browser.close(); srv.kill(); process.exit(2);
}

console.log('RESULT', { engine, ok: true, frozen: true, reseeded: true });
await browser.close();
srv.kill();
