// Race timer sound (issue #20): a mute / unmute toggle on the race timer
// (#start_hud), muted by default. Unmuted, the page plays a short tick every
// second before the start and a voice callout every 10 seconds ("1 minute",
// "50 seconds", … "20 seconds"); in the last 10 seconds the voice says just
// the number each second ("10", "9", … "1", with the tick), and "Start" with
// a longer tone at the gun.
//
// Page-only: Web Audio for the ticks, speechSynthesis for the voice. Nothing
// here touches the sim; the clock comes from the frame (state.hud.st.clock,
// seconds from the starting signal, negative before it).
//
// The mute choice and the two volume sliders (Preferences: Voice volume,
// Tick volume) are saved in this browser only (fields.playerPrefs: key
// start_audio is true when unmuted; voice_volume / tick_volume are 0–100,
// default 100 = the original levels), never in the URL. Some phones (iOS)
// may ignore SpeechSynthesisUtterance.volume and use the system volume.
// Mobile browsers start
// audio only from a user gesture: unmuting is one (the AudioContext is
// created / resumed and an empty utterance unlocks speech on iOS), and a
// saved "unmuted" waits for the first tap or key press on the page.
import { readPlayerPref, writePlayerPref } from './player-prefs.js';

export const START_AUDIO_PREF = 'start_audio';
// A clock step longer than this (a restart, a replay seek, a stalled tab)
// is a jump: no cues for the seconds skipped.
const MAX_STEP_S = 1.5;

// The last seconds before the gun: the number alone, every second.
export const COUNTDOWN_S = 10;

// Preferences sliders (0–100%). 100% is the original tick / start-tone
// gain and SpeechSynthesisUtterance.volume = 1.
export const VOICE_VOLUME_ID = 'voice_volume';
export const TICK_VOLUME_ID = 'tick_volume';
export const VOLUME_DEFAULT = 100;
export const TICK_GAIN_TICK = 0.2;
export const TICK_GAIN_START = 0.35;

/** Percent 0–100, rounded; non-finite falls back to the default. */
export function volumeOf(raw, fallback = VOLUME_DEFAULT) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** SpeechSynthesisUtterance.volume (0–1) for a 0–100% slider. */
export function voiceGain(pct) { return volumeOf(pct) / 100; }

/** Web Audio peak gain: 100% is `base` (TICK_GAIN_TICK / TICK_GAIN_START). */
export function tickGain(pct, base) { return base * volumeOf(pct) / 100; }

/**
 * Spoken text for n whole seconds before the start: the number alone in the
 * last COUNTDOWN_S seconds ("10" … "1"), else (n a multiple of 10)
 * "1 minute 30", "50 seconds", ….
 */
export function calloutText(n) {
  if (n >= 1 && n <= COUNTDOWN_S) return String(n);
  if (n >= 60) {
    const m = Math.floor(n / 60), r = n % 60;
    const mins = m + (m === 1 ? ' minute' : ' minutes');
    return r ? mins + ' ' + r : mins;
  }
  return n + ' seconds';
}

/**
 * Cues for the clock moving from prev to clock (seconds from the start,
 * negative before it). The shown second (start.js formatStartClock) changes
 * when the clock passes −n: n = 0 is the gun ({ kind: 'start' }), n in the
 * last COUNTDOWN_S seconds or a multiple of 10 a callout ({ kind: 'voice',
 * n, text }: tick + voice), any other n a tick ({ kind: 'tick', n }).
 * Backwards steps and jumps give none.
 */
export function startAudioCues(prev, clock) {
  if (!Number.isFinite(prev) || !Number.isFinite(clock)) return [];
  const dt = clock - prev;
  if (!(dt > 0) || dt > MAX_STEP_S) return [];
  const out = [];
  // Whole n with prev < −n ≤ clock, n ≥ 0, largest first (time order).
  const hi = Math.floor(-prev - 1e-9);
  const lo = Math.max(0, Math.ceil(-clock - 1e-9));
  for (let n = hi; n >= lo; n--) {
    if (n < 0) break;
    if (n === 0) out.push({ kind: 'start', n: 0, text: 'Start' });
    else if (n <= COUNTDOWN_S || n % 10 === 0) out.push({ kind: 'voice', n, text: calloutText(n) });
    else out.push({ kind: 'tick', n });
  }
  return out;
}

const ICON_MUTED = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/><path d="M16 9l5 6M21 9l-5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>';
const ICON_ON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>';

/**
 * The toggle button and the player. doc / win / storage are injectable for
 * tests. Returns { button, update(clock), isMuted(), setMuted(on),
 * voiceVolume(), tickVolume() }.
 */
export function setupStartAudio({ doc = document, win = typeof window !== 'undefined' ? window : null, storage } = {}) {
  const store = storage !== undefined ? storage : (win && win.localStorage) || undefined;
  let muted = readPlayerPref(START_AUDIO_PREF, store) !== true;
  let ctx = null;
  let prev = null;
  const elOf = (id) => (doc.getElementById ? doc.getElementById(id) : null);
  const voiceEl = elOf(VOICE_VOLUME_ID);
  const tickEl = elOf(TICK_VOLUME_ID);
  const voiceVal = elOf(VOICE_VOLUME_ID + '_val');
  const tickVal = elOf(TICK_VOLUME_ID + '_val');
  let voicePct = VOLUME_DEFAULT;
  let tickPct = VOLUME_DEFAULT;
  const showPct = (el, val, pct) => {
    const t = pct + '%';
    if (val) val.textContent = t;
    if (el && el.setAttribute) el.setAttribute('aria-valuetext', t);
  };
  const applyVolumes = () => {
    voicePct = voiceEl ? volumeOf(voiceEl.value, VOLUME_DEFAULT) : VOLUME_DEFAULT;
    tickPct = tickEl ? volumeOf(tickEl.value, VOLUME_DEFAULT) : VOLUME_DEFAULT;
    showPct(voiceEl, voiceVal, voicePct);
    showPct(tickEl, tickVal, tickPct);
  };
  applyVolumes();

  const button = doc.createElement('button');
  button.type = 'button';
  button.id = 'start_audio';
  button.className = 'start-audio-btn';

  const render = () => {
    button.innerHTML = muted ? ICON_MUTED : ICON_ON;
    button.setAttribute('aria-pressed', muted ? 'false' : 'true');
    const label = muted ? 'Start sounds off: tap to hear the countdown' : 'Start sounds on: tap to mute';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.classList.toggle('on', !muted);
  };

  const AudioCtx = win && (win.AudioContext || win.webkitAudioContext);
  const speech = win && win.speechSynthesis;
  const Utterance = win && win.SpeechSynthesisUtterance;

  // Create / resume inside a user gesture (mobile autoplay rules).
  const unlock = () => {
    try {
      if (!ctx && AudioCtx) ctx = new AudioCtx();
      if (ctx && ctx.state === 'suspended' && ctx.resume) ctx.resume();
    } catch { ctx = null; }
    try {
      if (speech && Utterance) { const u = new Utterance(''); u.volume = 0; speech.speak(u); }
    } catch { /* no speech */ }
  };

  const tone = (freq, dur, gain = 0.25) => {
    if (!ctx || ctx.state !== 'running' || !(gain > 0)) return;
    try {
      const t = ctx.currentTime;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(gain, t + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(ctx.destination);
      o.start(t); o.stop(t + dur + 0.02);
    } catch { /* audio off */ }
  };

  const say = (text) => {
    if (!speech || !Utterance) return;
    try {
      // Never queue behind a stale callout: flush whatever is still speaking
      // or pending, so each number of the final countdown is on its second.
      speech.cancel();
      const u = new Utterance(text);
      // The bare countdown numbers are short; a little faster keeps each
      // one well inside its second.
      u.rate = /^\d+$/.test(text) ? 1.25 : 1.1;
      u.volume = voiceGain(voicePct);
      speech.speak(u);
    } catch { /* no speech */ }
  };

  const play = (cue) => {
    if (cue.kind === 'tick') tone(1000, 0.05, tickGain(tickPct, TICK_GAIN_TICK));
    else if (cue.kind === 'voice') { tone(1000, 0.05, tickGain(tickPct, TICK_GAIN_TICK)); say(cue.text); }
    else if (cue.kind === 'start') { tone(660, 0.6, tickGain(tickPct, TICK_GAIN_START)); say(cue.text); }
  };

  const setMuted = (on) => {
    muted = !!on;
    writePlayerPref(START_AUDIO_PREF, muted ? undefined : true, store);
    if (!muted) unlock();
    else if (speech) { try { speech.cancel(); } catch { /* no speech */ } }
    render();
  };

  button.addEventListener('click', (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (e && e.stopPropagation) e.stopPropagation();
    setMuted(!muted);
    if (button.blur) button.blur();
  });

  const onVolInput = () => applyVolumes();
  const onVolChange = (e) => {
    applyVolumes();
    // Preview on release only, when start sounds are unmuted and this was
    // a real edit (Reset settings dispatches change too, untrusted).
    if (!e || !e.isTrusted || muted) return;
    unlock();
    if (e.target === tickEl) play({ kind: 'tick' });
    else if (e.target === voiceEl) say('ten');
  };
  for (const el of [voiceEl, tickEl]) {
    if (!el || !el.addEventListener) continue;
    el.addEventListener('input', onVolInput);
    el.addEventListener('change', onVolChange);
  }

  // A saved "unmuted": unlock on the first gesture anywhere on the page.
  if (!muted && doc.addEventListener) {
    const first = () => {
      if (!muted) unlock();
      for (const t of ['pointerdown', 'keydown', 'touchend']) doc.removeEventListener(t, first, true);
    };
    for (const t of ['pointerdown', 'keydown', 'touchend']) doc.addEventListener(t, first, true);
  }

  render();
  return {
    button,
    isMuted: () => muted,
    setMuted,
    voiceVolume: () => voicePct,
    tickVolume: () => tickPct,
    // Each frame: the start clock (null without a start sequence).
    update(clock) {
      const c = Number.isFinite(clock) ? clock : null;
      const cues = muted ? [] : startAudioCues(prev, c);
      prev = c;
      for (const cue of cues) play(cue);
      return cues;
    },
  };
}
