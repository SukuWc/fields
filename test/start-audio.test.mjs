// Issue #20: race timer sounds. Muted by default, the choice saved in
// localStorage (fields.playerPrefs start_audio) and never in the URL; unmuted,
// a tick each second before the start, a voice callout every 10 s, the bare
// number each second in the last 10 s ("10" … "1") and "Start" at the gun. Audio unlocks on the toggle tap (mobile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startAudioCues, calloutText, setupStartAudio, START_AUDIO_PREF, volumeOf, voiceGain, tickGain, TICK_GAIN_TICK, TICK_GAIN_START, VOLUME_DEFAULT, VOICE_VOLUME_ID, TICK_VOLUME_ID } from '../src/start-audio.js';
import { PREFS_KEY, EXTRA_PREF_KEYS, installPlayerPrefs } from '../src/player-prefs.js';
import { SETTINGS } from '../src/settings-registry.js';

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
  const log = { tones: [], spoken: [], volumes: [], gains: [], resumed: 0, created: 0, cancels: 0 };
  class Ctx {
    constructor() { log.created++; this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
    resume() { log.resumed++; this.state = 'running'; return Promise.resolve(); }
    createOscillator() { const o = { type: '', frequency: { value: 0 }, connect() {}, start() { log.tones.push(o.frequency.value); }, stop() {} }; return o; }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime(v) { log.gains.push(v); } }, connect() {} };
    }
  }
  class Utterance { constructor(text) { this.text = text; this.volume = 1; } }
  const speechSynthesis = { speaking: false, pending: false, speak(u) { log.spoken.push(u.text); log.volumes.push(u.volume); }, cancel() { log.cancels++; } };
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

test('volumeOf / voiceGain / tickGain: 0–100%, 100% is the original level', () => {
  assert.equal(volumeOf(100), 100);
  assert.equal(volumeOf('40'), 40);
  assert.equal(volumeOf(-5), 0);
  assert.equal(volumeOf(150), 100);
  assert.equal(volumeOf('x'), VOLUME_DEFAULT);
  assert.equal(voiceGain(100), 1);
  assert.equal(voiceGain(50), 0.5);
  assert.equal(voiceGain(0), 0);
  assert.equal(tickGain(100, TICK_GAIN_TICK), TICK_GAIN_TICK);
  assert.equal(tickGain(50, TICK_GAIN_TICK), TICK_GAIN_TICK * 0.5);
  assert.equal(tickGain(0, TICK_GAIN_START), 0);
});

function slider(id, value, defaultValue = '100') {
  const el = {
    id, tagName: 'INPUT', type: 'range', value: String(value), defaultValue: String(defaultValue),
    attrs: {}, _on: {},
    setAttribute(k, v) { el.attrs[k] = v; },
    addEventListener(t, fn) { (el._on[t] ||= []).push(fn); },
    fire(type, trusted = true) { for (const fn of el._on[type] || []) fn({ type, target: el, isTrusted: trusted }); },
    dispatchEvent(e) { el.fire(e.type, !!(e && e.isTrusted)); return true; },
  };
  return el;
}

test('slider values are applied to the utterance and the tick gain', () => {
  const voice = slider(VOICE_VOLUME_ID, 40);
  const tick = slider(TICK_VOLUME_ID, 50);
  const els = { [VOICE_VOLUME_ID]: voice, [TICK_VOLUME_ID]: tick };
  const doc = { ...fakeDoc(), getElementById: (id) => els[id] || null };
  const storage = memoryStorage();
  const { win, log } = fakeWin();
  const a = setupStartAudio({ doc, win, storage });
  assert.equal(a.voiceVolume(), 40);
  assert.equal(a.tickVolume(), 50);
  assert.equal(voice.attrs['aria-valuetext'], '40%');
  assert.equal(voice.title, 'Voice volume: 40%');
  assert.equal(tick.attrs['aria-valuetext'], '50%');
  assert.equal(tick.title, 'Tick volume: 50%');
  a.button.click();
  a.update(-10.02);
  a.update(-9.98);
  assert.deepEqual(log.spoken, ['', '10']);
  // Unlock utterance is silent (volume 0); the callout uses the voice slider.
  assert.equal(log.volumes.at(-1), 0.4);
  assert.ok(log.gains.includes(TICK_GAIN_TICK * 0.5), JSON.stringify(log.gains));
  // A live edit applies immediately (including mid-drag input).
  voice.value = '0';
  voice.fire('input', false);
  assert.equal(a.voiceVolume(), 0);
  a.update(-9.02); a.update(-8.98);
  assert.equal(log.volumes.at(-1), 0);
  // Preview on a trusted release when unmuted: tick slider plays a tick.
  const tones = log.tones.length;
  tick.value = '25';
  tick.fire('change', true);
  assert.equal(a.tickVolume(), 25);
  assert.equal(tick.attrs['aria-valuetext'], '25%');
  assert.equal(tick.title, 'Tick volume: 25%');
  assert.ok(log.tones.length > tones, 'preview tick');
  assert.ok(log.gains.includes(TICK_GAIN_TICK * 0.25), JSON.stringify(log.gains));
  // Voice preview speaks "ten" at the new volume; Reset (untrusted) does not preview.
  const spoken = log.spoken.length;
  voice.value = '80';
  voice.fire('change', false);
  assert.equal(log.spoken.length, spoken);
  voice.fire('change', true);
  assert.equal(log.spoken.at(-1), 'ten');
  assert.equal(log.volumes.at(-1), 0.8);
});

test('volume sliders persist in playerPrefs and Reset settings restores 100%', () => {
  const voice = slider(VOICE_VOLUME_ID, 100);
  const tick = slider(TICK_VOLUME_ID, 100);
  const reset = { _on: {}, addEventListener(t, fn) { (this._on[t] ||= []).push(fn); } };
  const settings = { contains: (el) => el === voice || el === tick };
  const els = { [VOICE_VOLUME_ID]: voice, [TICK_VOLUME_ID]: tick, reset_settings: reset, settings };
  const docListeners = { input: [], change: [] };
  const storage = memoryStorage();
  const doc = {
    getElementById: (id) => els[id] || null,
    addEventListener: (t, fn, cap) => { (docListeners[t] ||= []).push(fn); },
  };
  const saved = { localStorage: globalThis.localStorage };
  globalThis.localStorage = storage;
  try {
    installPlayerPrefs(doc);
    voice.value = '30';
    tick.value = '70';
    for (const fn of docListeners.input) fn({ type: 'input', target: voice, isTrusted: true });
    for (const fn of docListeners.input) fn({ type: 'input', target: tick, isTrusted: true });
    const stored = JSON.parse(storage.getItem(PREFS_KEY));
    assert.equal(Number(stored.voice_volume), 30);
    assert.equal(Number(stored.tick_volume), 70);
    // Reload: saved values come back.
    const voice2 = slider(VOICE_VOLUME_ID, 100);
    const tick2 = slider(TICK_VOLUME_ID, 100);
    els[VOICE_VOLUME_ID] = voice2; els[TICK_VOLUME_ID] = tick2;
    els.settings = { contains: (el) => el === voice2 || el === tick2 };
    installPlayerPrefs({ getElementById: (id) => els[id] || null, addEventListener() {} });
    assert.equal(voice2.value, '30');
    assert.equal(tick2.value, '70');
    for (const fn of reset._on.click) fn();
    assert.equal(voice2.value, '100');
    assert.equal(tick2.value, '100');
    assert.equal(storage.getItem(PREFS_KEY), null);
  } finally {
    if (saved.localStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = saved.localStorage;
  }
});

test('Preferences Sound group: Voice and Tick volume sliders, default 100%', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="sound_group"/);
  assert.match(html, /Voice volume/);
  assert.match(html, /Tick volume/);
  assert.match(html, /id="voice_volume" type="range"/);
  assert.match(html, /id="tick_volume" type="range"/);
  assert.doesNotMatch(html, /voice_volume_val|tick_volume_val|setting-volume-val/);
  assert.match(html, /Some phones \(iOS\) may ignore this/);
  // Desktop drawer is 280 px: the range shrinks (Chrome's intrinsic 129 px
  // plus the old "100%" overflowed the panel at every desktop width).
  assert.match(html, /#settings \.setting-volume input\[type="range"\] \{\n\s+flex: 1 1 0; min-width: 0;/);
  const voice = SETTINGS.find((s) => s.id === 'voice_volume');
  const tick = SETTINGS.find((s) => s.id === 'tick_volume');
  assert.equal(voice.default, 100);
  assert.equal(tick.default, 100);
  assert.equal(voice.min, 0);
  assert.equal(voice.max, 100);
  assert.equal(voice.panel, 'player');
  assert.equal(tick.panel, 'player');
  assert.ok(!EXTRA_PREF_KEYS.includes('voice_volume') && !EXTRA_PREF_KEYS.includes('tick_volume'),
    'registry controls, saved by installPlayerPrefs like the other sliders would be');
});
