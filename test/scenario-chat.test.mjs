// Issue #23: the scenario card is gone; the scenario name and description are
// chat system lines right after "Room seed N" (room.js _chatScenario, same
// _chatSystem / _chatPush path), on a config apply / room start and on every
// restart. Single player gets the same lines on the page (controls.js
// onScenarioAnnounce → main.js → chat addRule).
import './dom-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Room } from '../apps/server/room.js';
import { parseServerMessage } from '../src/wire-codec.js';
import { scenarioChatLines, scenarioOfSim } from '../src/scenario-chat.js';

const mute = (f) => { const l = console.log; console.log = () => {}; try { return f(); } finally { console.log = l; } };

test('scenarioChatLines: "Scenario N · Title", then the description', () => {
  assert.deepEqual(scenarioChatLines({ index: 3, title: 'Port-starboard', description: 'Two boats\n  cross.' }), ['Scenario 3 · Port-starboard', 'Two boats cross.']);
  assert.deepEqual(scenarioChatLines({ index: 0, title: 'Open water', description: '' }), ['Scenario 0 · Open water']);
  assert.deepEqual(scenarioChatLines({ index: 'custom', title: 'Race course', description: 'Windward-leeward.' }), ['Scenario · Race course', 'Windward-leeward.']);
  assert.deepEqual(scenarioChatLines(null), []);
  assert.deepEqual(scenarioChatLines({ index: 1, title: '' }), []);
});

test('scenarioOfSim: numbered and custom scenarios', () => {
  assert.equal(scenarioOfSim(null), null);
  const sim = { scenarioIndex: 1, scenarios: [{ title: 'A' }, { title: 'B', description: 'b' }] };
  assert.deepEqual(scenarioOfSim(sim), { index: 1, title: 'B', description: 'b' });
  assert.deepEqual(scenarioOfSim({ scenarioIndex: 'custom', customLayout: { description: 'c' } }), { index: 'custom', title: 'Custom course', description: 'c' });
  assert.equal(scenarioOfSim({ scenarioIndex: 99, scenarios: [] }), null);
});

function roomWithClient(name) {
  const room = new Room(name, { lockstep: true, graceMs: 0 });
  const got = [];
  const client = { send(s) { got.push(parseServerMessage(s)); } };
  room.join(client);
  mute(() => room.message(client, { type: 'init', opts: { mapW: 100, mapH: 200, simRes: '2f', scenario: 0 } }));
  const chats = () => got.filter((m) => m.type === 'event' && m.ev && m.ev.type === 'chat').map((m) => m.ev.msg);
  return { room, client, got, chats };
}

test('room start / config apply: scenario lines right after "Room seed N"', () => {
  const { room, got, chats } = roomWithClient('scn-chat-apply');
  got.length = 0;
  mute(() => room.applyTomlConfig('scenario = 2\nmap_width_m = 100\nmap_height_m = 200\nwind_schedule = true\nwind_schedule_seed = [5, 0]\n'));
  const msgs = chats();
  const i = msgs.findIndex((m) => /^Room seed 5$/.test(m.text));
  assert.ok(i >= 0, JSON.stringify(msgs.map((m) => m.text)));
  const want = scenarioChatLines(scenarioOfSim(room.core.sim));
  assert.ok(want.length >= 1 && want[0].startsWith('Scenario 2 · '), JSON.stringify(want));
  assert.deepEqual(msgs.slice(i + 1, i + 1 + want.length).map((m) => m.text), want);
  for (const m of msgs.slice(i, i + 1 + want.length)) {
    assert.equal(m.sys, true);
    assert.ok(Number.isInteger(m.seq) && m.seq > 0, 'same _chatPush path: seq');
  }
  // In the room's chat history too (new joiners and replays).
  assert.ok(room.chat.some((m) => m.text === want[0]));
});

test('restart: "Room seed N" then the scenario lines', () => {
  const { room, client, got, chats } = roomWithClient('scn-chat-restart');
  mute(() => room.applyTomlConfig('scenario = 0\nmap_width_m = 100\nmap_height_m = 200\nwind_schedule = true\nwind_schedule_seed = [8, 0]\n'));
  got.length = 0;
  mute(() => room.message(client, { type: 'command', id: 3, c: { type: 'restart', scenario: 1 } }));
  const texts = chats().map((m) => m.text);
  const want = scenarioChatLines(scenarioOfSim(room.core.sim));
  assert.ok(want[0].startsWith('Scenario 1 · '), JSON.stringify(want));
  assert.deepEqual(texts.slice(-1 - want.length), ['Room seed 8', ...want]);
});

test('the scenario card UI is gone; local mode posts the lines from the page', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const controls = readFileSync(new URL('../src/controls.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /scenario_card|scenario-card/);
  assert.doesNotMatch(controls, /scenario_card|renderScenarioCard/);
  assert.match(controls, /export function onScenarioAnnounce\(fn\)/);
  assert.match(main, /onScenarioAnnounce\(\(sc\) => \{/);
  assert.match(main, /scenarioChatLines\(sc\)/);
});
