// Issue #20: race timer sounds. Muted by default, the choice saved in
// localStorage (fields.playerPrefs start_audio) and never in the URL; unmuted,
// a tick each second before the start, a voice callout every 10 s, the bare
// number each second in the last 10 s ("10" … "1") and "Start" at the gun. Audio unlocks on the toggle tap (mobile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startAudioCues, calloutText, setupStartAudio, START_AUDIO_PREF } from '../src/start-audio.js';
import { PREFS_KEY, EXTRA_PREF_KEYS } from '../src/player-prefs.js';

test('calloutText', () => {
  assert.equal(calloutText(10), '10', 'last 10 s: the number alone');
  assert.equal(calloutText(9), '9');
  assert.equal(calloutText(1), '1');
  assert.equal(calloutText(20), '20 seconds');
  assert.equal(calloutText(50), '50 seconds');
  assert.equal(calloutText(60), '1 minute');
  assert.equal(calloutText(90), '1 minute 30');
  assert.equal(calloutText(120), '2 minutes');
  assert.equal(calloutText(240), '4 minutes');
});

test('cues: tick each second, voice every 10 s, start at the gun', () => {
  assert.deepEqual(startAudioCues(-12.05, -11.95), [{ kind: 'tick', n: 12 }]);
  assert.deepEqual(startAudioCues(-20.02, -19.98), [{ kind: 'voice', n: 20, text: '20 seconds' }]);
  assert.deepEqual(startAudioCues(-10.02, -9.98), [{ kind: 'voice', n: 10, text: '10' }]);
  assert.deepEqual(startAudioCues(-3.02, -2.98), [{ kind: 'voice', n: 3, text: '3' }]);
  assert.deepEqual(startAudioCues(-60.01, -59.98), [{ kind: 'voice', n: 60, text: '1 minute' }]);
  assert.deepEqual(startAudioCues(-0.02, 0.01), [{ kind: 'start', n: 0, text: 'Start' }]);
  assert.deepEqual(startAudioCues(-11.5, -11.4), [], 'no second boundary');
  assert.deepEqual(startAudioCues(1, 2), [], 'after the start');
  // One frame across two boundaries (a slow frame) gives both, in order.
  assert.deepEqual(startAudioCues(-12.1, -10.9).map((c) => c.n), [12, 11]);
  assert.deepEqual(startAudioCues(-2.1, -0.9).map((c) => c.text), ['2', '1']);
});

test('cues: none on a backwards step, a jump, or without a clock', () => {
  assert.deepEqual(startAudioCues(-9.9, -10.1), []);
  assert.deepEqual(startAudioCues(-120, -30), [], 'restart / seek jump');
  assert.deepEqual(startAudioCues(null, -5), []);
  assert.deepEqual(startAudioCues(-5.1, null), []);
});

test('a full countdown: 1 tick per second and callouts every 10 s', () => {
  const all = [];
  for (let c = -65; c < 1; c += 1 / 30) all.push(...startAudioCues(c - 1 / 30, c));
  const voice = all.filter((x) => x.kind === 'voice').map((x) => x.n);
  assert.deepEqual(voice, [60, 50, 40, 30, 20, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual(all.filter((x) => x.kind === 'voice').map((x) => x.text).slice(-11),
    ['20 seconds', '10', '9', '8', '7', '6', '5', '4', '3', '2', '1']);
  assert.equal(all.filter((x) => x.kind === 'start').length, 1);
  assert.equal(all.at(-1).kind, 'start');
  // n = 65 … 1 (the clock starts just before −65): 15 spoken seconds, the rest ticks.
  assert.equal(all.filter((x) => x.kind === 'tick').length, 65 - 15);
});

function memoryStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k), data };
}
function fakeDoc() {
  const listeners = {};
  return {
    listeners,
    addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
    removeEventListener: (t, fn) => { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
    createElement: () => {
      const el = { attrs: {}, _on: {}, innerHTML: '', title: '', classList: { set: new Set(), toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); } },
        setAttribute(k, v) { el.attrs[k] = v; }, getAttribute(k) { return el.attrs[k]; },
        addEventListener(t, fn) { (el._on[t] ||= []).push(fn); }, click() { for (const fn of el._on.click || []) fn({ preventDefault() {}, stopPropagation() {} }); } };
      return el;
    },
  };
}
function fakeWin() {
  const log = { tones: [], spoken: [], resumed: 0, created: 0, cancels: 0 };
  class Ctx {
    constructor() { log.created++; this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
    resume() { log.resumed++; this.state = 'running'; return Promise.resolve(); }
    createOscillator() { const o = { type: '', frequency: { value: 0 }, connect() {}, start() { log.tones.push(o.frequency.value); }, stop() {} }; return o; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  }
  class Utterance { constructor(text) { this.text = text; } }
  const speechSynthesis = { speaking: false, pending: false, speak(u) { log.spoken.push(u.text); }, cancel() { log.cancels++; } };
  return { win: { AudioContext: Ctx, SpeechSynthesisUtterance: Utterance, speechSynthesis }, log };
}

test('muted by default: no sound, no audio context', () => {
  const storage = memoryStorage();
  const { win, log } = fakeWin();
  const a = setupStartAudio({ doc: fakeDoc(), win, storage });
  assert.equal(a.isMuted(), true);
  assert.equal(a.button.getAttribute('aria-pressed'), 'false');
  a.update(-10.02);
  assert.deepEqual(a.update(-9.98), []);
  assert.equal(log.created, 0);
  assert.deepEqual(log.spoken, []);
});

test('unmute on tap: unlocks audio (gesture), saves the choice, plays cues', () => {
  const storage = memoryStorage();
  const { win, log } = fakeWin();
  const a = setupStartAudio({ doc: fakeDoc(), win, storage });
  a.button.click();
  assert.equal(a.isMuted(), false);
  assert.equal(a.button.getAttribute('aria-pressed'), 'true');
  assert.equal(log.created, 1);
  assert.equal(log.resumed, 1);
  assert.deepEqual(log.spoken, [''], 'empty utterance unlocks speech (iOS)');
  assert.equal(JSON.parse(storage.getItem(PREFS_KEY))[START_AUDIO_PREF], true);
  a.update(-10.02);
  a.update(-9.98);
  assert.deepEqual(log.tones, [1000]);
  assert.deepEqual(log.spoken, ['', '10']);
  a.update(-9.02); a.update(-8.98);
  assert.deepEqual(log.tones, [1000, 1000], 'tick with each number');
  assert.deepEqual(log.spoken, ['', '10', '9']);
  assert.ok(log.cancels >= 2, 'each number flushes the speech queue first');
  // Mute again: the saved key goes, nothing more plays.
  a.button.click();
  assert.equal(JSON.parse(storage.getItem(PREFS_KEY) || '{}')[START_AUDIO_PREF], undefined);
  a.update(-8.02); a.update(-7.98);
  assert.deepEqual(log.tones, [1000, 1000]);
  assert.deepEqual(log.spoken, ['', '10', '9']);
});

test('a saved unmute is restored and unlocks on the first gesture', () => {
  const storage = memoryStorage({ [PREFS_KEY]: JSON.stringify({ start_audio: true }) });
  const { win, log } = fakeWin();
  const doc = fakeDoc();
  const a = setupStartAudio({ doc, win, storage });
  assert.equal(a.isMuted(), false);
  assert.equal(log.created, 0, 'no context before a gesture');
  for (const fn of [...doc.listeners.pointerdown]) fn({});
  assert.equal(log.created, 1);
  assert.equal(log.resumed, 1);
  assert.equal((doc.listeners.pointerdown || []).length, 0, 'one-shot');
});

test('start_audio is kept by Preferences saves; the toggle sits in the race timer', () => {
  assert.ok(EXTRA_PREF_KEYS.includes('start_audio'));
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(main, /startHud\.replaceChildren\(startAudio\.button, startHudMain, startHudVote\)/);
  assert.match(main, /startAudio\.update\(/);
  assert.match(html, /#start_hud \.start-audio-btn \{[^}]*pointer-events: auto;/);
  const src = readFileSync(new URL('../src/start-audio.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /location|URLSearchParams|history\./, 'never URL state');
});
