import type { Gender } from '@nomercy/shared';
import hammerUrl from '../assets/sounds/flesh-impact.mp3';

/**
 * The game sounds. Each is synthesized with Web Audio, or spoken by the browser's own speech voices
 * for the UNO call. The one exception is the hammer, a short recorded hit bundled with the client,
 * so it still plays with no internet.
 */
export type SoundKind =
  | 'cardPlay'
  | 'discardAll'
  | 'cardDraw'
  | 'deal'
  | 'reshuffle'
  | 'rouletteHit'
  | 'unoCall'
  | 'yourTurn'
  | 'turnReminder'
  | 'handExchange'
  | 'penalty'
  | 'hammer'
  | 'knockout'
  | 'win'
  | 'chatMessage'
  | 'playerFound';

/** Which sounds the player has switched on, and whether all of them are muted. */
export type SoundPrefs = Record<SoundKind, boolean> & { muted: boolean };

declare global {
  interface Window {
    /** Safari before 14.1 only has the prefixed constructor. */
    webkitAudioContext?: typeof AudioContext;
  }
}

// Undefined where there's no Web Audio at all (some in-app webviews); every sound is then skipped.
const AudioContextCtor: typeof AudioContext | undefined =
  window.AudioContext ?? window.webkitAudioContext;

let ctx: AudioContext | null = null;
/** The player's "Mute all": the game's own audio is held suspended, never the device's volume. */
let gameMuted = false;

/**
 * Browsers keep audio suspended until the player interacts, so call this from a click, tap or key
 * press. It returns at once while audio runs, and resumes a context the OS suspended (a phone sent
 * to the background) on the next tap. It stays silent while the game is muted.
 */
export function unlockAudio(): void {
  if (!AudioContextCtor || gameMuted || ctx?.state === 'running') return;
  ctx ??= new AudioContextCtor();
  void ctx.resume();
  loadHammer(ctx);
}

/** The recorded hammer hit, decoded once the first time audio is unlocked. */
let hammer: AudioBuffer | null = null;
/** Seconds of near-silence before the hit's transient, skipped so the thud lands on the strike. */
let hammerOnset = 0;
let hammerLoading = false;

function loadHammer(ac: AudioContext): void {
  if (hammer || hammerLoading) return;
  hammerLoading = true;
  fetch(hammerUrl)
    .then((res) => res.arrayBuffer())
    .then((bytes) => ac.decodeAudioData(bytes))
    .then((buffer) => {
      hammerOnset = findOnset(buffer);
      hammer = buffer;
    })
    // A failed load leaves the hammer silent; the next unlock tries again.
    .catch(() => {
      hammerLoading = false;
    });
}

/** Where the recording first gets loud, less a few milliseconds so the attack isn't clipped. */
function findOnset(buffer: AudioBuffer): number {
  const samples = buffer.getChannelData(0);
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const threshold = peak * 0.2;
  const first = samples.findIndex((s) => Math.abs(s) >= threshold);
  return first <= 0 ? 0 : Math.max(0, first / buffer.sampleRate - 0.004);
}

/** How long the hammer is on screen, wind-up to fade-out, matching `HammerHit.tsx`. */
export const HAMMER_TOTAL_S = 1.6;
/** When the mallet meets the head, from the start of the wind-up: 40% of `hammer-swing`. */
export const HAMMER_IMPACT_S = 0.64;

/** The recorded hit, once, timed to the moment the mallet lands. */
function playHammer(ac: AudioContext, at: number): void {
  if (!hammer) return;
  const source = ac.createBufferSource();
  source.buffer = hammer;
  const amp = ac.createGain();
  amp.gain.value = 0.95;
  source.connect(amp).connect(ac.destination);
  releaseWhenDone(source, source, amp);
  source.start(at + HAMMER_IMPACT_S, hammerOnset);
}

/**
 * Disconnects a sound's nodes once its source has finished. A game night plays thousands of sounds,
 * so each chain is let go explicitly instead of staying wired to the speakers.
 */
function releaseWhenDone(source: AudioScheduledSourceNode, ...nodes: AudioNode[]): void {
  source.addEventListener('ended', () => nodes.forEach((node) => node.disconnect()), {
    once: true,
  });
}

/** One enveloped oscillator note, optionally gliding to `endHz`. Returns it, to await its end. */
function tone(
  ac: AudioContext,
  out: AudioNode,
  type: OscillatorType,
  at: number,
  duration: number,
  peak: number,
  hz: number,
  endHz = hz,
): OscillatorNode {
  const osc = ac.createOscillator();
  const amp = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(hz, at);
  if (endHz !== hz) osc.frequency.exponentialRampToValueAtTime(endHz, at + duration);
  amp.gain.setValueAtTime(0.0001, at);
  amp.gain.exponentialRampToValueAtTime(peak, at + 0.012);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  osc.connect(amp).connect(out);
  osc.start(at);
  osc.stop(at + duration + 0.05);
  releaseWhenDone(osc, osc, amp);
  return osc;
}

/**
 * A burst of white noise through a band-pass sweeping from `fromHz` to `toHz`. `attack` is the share
 * of the burst spent swelling to its peak; keep it small for a sharp hit.
 */
function noise(
  ac: AudioContext,
  at: number,
  duration: number,
  peak: number,
  fromHz: number,
  toHz: number,
  attack = 0.3,
): void {
  const buffer = ac.createBuffer(1, Math.ceil(ac.sampleRate * duration), ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const source = ac.createBufferSource();
  const band = ac.createBiquadFilter();
  const amp = ac.createGain();
  source.buffer = buffer;
  band.type = 'bandpass';
  band.Q.value = 0.9;
  band.frequency.setValueAtTime(fromHz, at);
  band.frequency.exponentialRampToValueAtTime(toHz, at + duration);
  amp.gain.setValueAtTime(0.0001, at);
  amp.gain.linearRampToValueAtTime(peak, at + duration * attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  source.connect(band).connect(amp).connect(ac.destination);
  source.start(at);
  releaseWhenDone(source, source, band, amp);
}

/**
 * A plunger-muted trombone note: a sawtooth through a resonant low-pass that opens and closes, so it
 * says "wah". `wobble` adds a vibrato that also shakes the mute, for a drawn-out last note.
 */
function wah(
  ac: AudioContext,
  at: number,
  duration: number,
  hz: number,
  endHz: number,
  wobble = 0,
): void {
  const osc = ac.createOscillator();
  const mute = ac.createBiquadFilter();
  const amp = ac.createGain();
  osc.type = 'sawtooth';
  osc.frequency.setValueAtTime(hz, at);
  osc.frequency.linearRampToValueAtTime(endHz, at + duration);
  mute.type = 'lowpass';
  mute.Q.value = 7;
  mute.frequency.setValueAtTime(320, at);
  mute.frequency.exponentialRampToValueAtTime(1700, at + duration * 0.3);
  mute.frequency.exponentialRampToValueAtTime(380, at + duration);
  amp.gain.setValueAtTime(0.0001, at);
  amp.gain.exponentialRampToValueAtTime(0.13, at + 0.03);
  amp.gain.setValueAtTime(0.13, at + duration * 0.75);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  if (wobble > 0) {
    const lfo = ac.createOscillator();
    const pitchDepth = ac.createGain();
    const muteDepth = ac.createGain();
    lfo.frequency.value = 6.5;
    pitchDepth.gain.value = wobble;
    muteDepth.gain.value = 350;
    lfo.connect(pitchDepth).connect(osc.frequency);
    lfo.connect(muteDepth).connect(mute.frequency);
    lfo.start(at);
    lfo.stop(at + duration + 0.05);
    releaseWhenDone(lfo, lfo, pitchDepth, muteDepth);
  }
  osc.connect(mute).connect(amp).connect(ac.destination);
  osc.start(at);
  osc.stop(at + duration + 0.05);
  releaseWhenDone(osc, osc, mute, amp);
}

// Voices whose names give them away, for the systems that ship them (Windows, macOS, iOS, Android,
// Chrome). "female" is tested first because it contains "male".
const FEMALE_VOICE =
  /female|woman|zira|aria|jenny|libby|sonia|hazel|susan|samantha|victoria|karen|moira|tessa|fiona|serena|google us english/i;
const MALE_VOICE =
  /\bmale\b|\bman\b|david|mark|guy|ryan|george|james|daniel|alex|fred|oliver|rishi|thomas/i;

const speech: SpeechSynthesis | undefined = window.speechSynthesis;
// Chrome fills the voice list in the background after the first ask, so ask now, well before the
// first UNO is called.
speech?.getVoices();

/** Picks an English voice that sounds like the player, or null when the device has none to tell apart. */
function voiceFor(gender: Gender): SpeechSynthesisVoice | null {
  const english = (speech?.getVoices() ?? []).filter((v) => v.lang.toLowerCase().startsWith('en'));
  const female = english.filter((v) => FEMALE_VOICE.test(v.name));
  const male = english.filter((v) => !FEMALE_VOICE.test(v.name) && MALE_VOICE.test(v.name));
  const pool = gender === 'female' ? female : male;
  return pool.find((v) => v.localService) ?? pool[0] ?? null;
}

/**
 * A short, bright shout of "UNO!" in a man's or a woman's voice. Without a matching voice it uses the
 * default one, pitched down for a man and up for a woman, so the two still sound different.
 */
function sayUno(gender: Gender, delay: number): void {
  if (!speech) return;
  const utterance = new SpeechSynthesisUtterance('Uno!');
  const voice = voiceFor(gender);
  if (voice) utterance.voice = voice;
  utterance.lang = voice?.lang ?? 'en-US';
  utterance.pitch = voice ? (gender === 'female' ? 1.15 : 0.9) : gender === 'female' ? 1.6 : 0.6;
  utterance.rate = 1.1;
  const timer = window.setTimeout(() => {
    pendingSpeech.delete(timer);
    speech.speak(utterance);
  }, delay * 1000);
  pendingSpeech.add(timer);
}

/** UNO calls waiting on their delay, so muting can drop them before they are spoken. */
const pendingSpeech = new Set<number>();

/**
 * Mutes or unmutes the game alone. Muting suspends the game's audio (cutting off anything still
 * ringing) and drops queued UNO calls; other tabs and apps keep their sound.
 */
export function setGameMuted(muted: boolean): void {
  gameMuted = muted;
  if (muted) {
    void ctx?.suspend();
    pendingSpeech.forEach((timer) => window.clearTimeout(timer));
    pendingSpeech.clear();
    // Only cancels this page's own speech.
    speech?.cancel();
  } else if (ctx) {
    void ctx.resume();
  }
}

const SOUNDS: Record<
  Exclude<SoundKind, 'unoCall' | 'hammer'>,
  (ac: AudioContext, at: number) => void
> = {
  // A card slapped down on the table: a quick "fwip" as it leaves the hand, then a crisp crack, a
  // papery thwap and a light thump as the toss lands. Most of the energy sits in 1-4 kHz so it cuts
  // through laptop and phone speakers. Each play varies a little, so a run never sounds machine-made.
  cardPlay(ac, at) {
    const vary = (v: number) => v * (0.88 + Math.random() * 0.24);
    const land = at + 0.15 + Math.random() * 0.03;
    noise(ac, at, 0.12, vary(0.18), vary(1800), vary(4200), 0.6);
    noise(ac, land, 0.05, vary(0.9), vary(3800), vary(2400), 0.02);
    noise(ac, land, 0.09, vary(0.8), vary(1100), vary(700), 0.03);
    noise(ac, land + 0.03, 0.02, 0.25, vary(5000), vary(4500), 0.1);
    tone(ac, ac.destination, 'sine', land, 0.07, 0.35, vary(170), 80);
  },
  // A Discard All dumping a handful of cards on the pile: a "fwip", a quick run of slaps that tumble
  // lower as they land, a broad papery settle with a soft thump, and a light rising flick at the end
  // because the hand just got lighter.
  discardAll(ac, at) {
    const out = ac.destination;
    const vary = (v: number) => v * (0.9 + Math.random() * 0.2);
    noise(ac, at, 0.1, vary(0.16), vary(1800), vary(4200), 0.6);
    for (let i = 0; i < 5; i++) {
      const hit = at + 0.1 + i * 0.05;
      noise(
        ac,
        hit,
        0.035,
        vary(0.65 - i * 0.07),
        vary(3600 - i * 280),
        vary(2200 - i * 180),
        0.02,
      );
    }
    const land = at + 0.38;
    noise(ac, land, 0.22, vary(0.45), vary(1300), vary(320), 0.05);
    tone(ac, out, 'sine', land, 0.18, 0.3, vary(130), 60);
    tone(ac, out, 'triangle', land + 0.06, 0.2, 0.07, 660, 1320);
  },
  // A card slid off the draw pile: a soft papery swish falling in pitch, then a light tick as it
  // lands in the hand. No crack or thump, so it never sounds like a card being played.
  // One card dealt: a crisp flick off the top of the deck and a soft tap as it lands in front of a
  // player. Short, so a whole table's deal stays a quick patter.
  deal(ac, at) {
    const vary = (v: number) => v * (0.85 + Math.random() * 0.3);
    noise(ac, at, 0.05, vary(0.22), vary(4200), vary(2200), 0.2);
    noise(ac, at + 0.045, 0.03, vary(0.12), vary(1100), vary(700), 0.1);
  },
  cardDraw(ac, at) {
    const vary = (v: number) => v * (0.9 + Math.random() * 0.2);
    noise(ac, at, 0.16, vary(0.32), vary(3400), vary(1300), 0.3);
    noise(ac, at + 0.14, 0.025, vary(0.16), vary(2400), vary(1900), 0.1);
  },
  // The discards gathered into a new deck: a broad sweep across the felt, two riffles (a burst of
  // flicks that speeds up as the halves interleave), and a double tap as the deck is squared up.
  reshuffle(ac, at) {
    const out = ac.destination;
    const vary = (v: number) => v * (0.9 + Math.random() * 0.2);
    noise(ac, at, 0.3, vary(0.28), vary(900), vary(2600), 0.4);
    for (const start of [at + 0.3, at + 0.62]) {
      for (let i = 0; i < 12; i++) {
        noise(ac, start + i * (0.026 - i * 0.0011), 0.02, vary(0.2), vary(3000), vary(4400), 0.1);
      }
      noise(ac, start + 0.2, 0.06, vary(0.3), vary(1600), vary(900), 0.05);
    }
    for (const tap of [at + 0.92, at + 1.0]) {
      noise(ac, tap, 0.03, vary(0.4), vary(2200), vary(1400), 0.02);
      tone(ac, out, 'sine', tap, 0.06, 0.2, vary(160), 90);
    }
  },
  // Color Roulette found its color: a quick bright "ding-ding" a fifth apart, C6 then G6, in
  // triangle so it sounds like a bell rather than the softer sine chime of your turn.
  rouletteHit(ac, at) {
    const out = ac.destination;
    tone(ac, out, 'triangle', at, 0.14, 0.22, 1046.5);
    tone(ac, out, 'triangle', at + 0.1, 0.4, 0.24, 1568);
    tone(ac, out, 'sine', at + 0.1, 0.25, 0.04, 3136);
  },
  // A soft rising chime, A5 then E6, in pure sine so it stays clear without being shrill. A faint
  // octave above the second note gives it a little shine.
  yourTurn(ac, at) {
    const out = ac.destination;
    tone(ac, out, 'sine', at, 0.32, 0.2, 880);
    tone(ac, out, 'sine', at + 0.14, 0.6, 0.22, 1318.5);
    tone(ac, out, 'sine', at + 0.14, 0.35, 0.03, 2637);
  },
  // Two knuckle knocks on the rail, then a small brass bell.
  turnReminder(ac, at) {
    const out = ac.destination;
    tone(ac, out, 'triangle', at, 0.1, 0.5, 190, 70);
    tone(ac, out, 'triangle', at + 0.15, 0.1, 0.5, 190, 70);
    tone(ac, out, 'sine', at + 0.36, 0.9, 0.18, 1046.5);
    tone(ac, out, 'sine', at + 0.36, 0.5, 0.05, 2890);
  },
  // A riffle as the cards slide across the felt: one long sweep with flicks along it.
  handExchange(ac, at) {
    noise(ac, at, 0.5, 0.35, 700, 3800);
    for (let i = 0; i < 7; i++) noise(ac, at + 0.04 + i * 0.06, 0.03, 0.22, 2600, 4200);
  },
  // The table laughing at whoever took the cards: a cheeky slap-bass lick, then a sad trombone
  // wah-wah-wah-ing down to a long, wobbling last note.
  penalty(ac, at) {
    const out = ac.destination;
    [82.41, 164.81, 98, 110].forEach((hz, i) => {
      noise(ac, at + i * 0.09, 0.02, 0.12, 2500, 1500, 0.05);
      tone(ac, out, 'square', at + i * 0.09, 0.09, 0.09, hz, hz * 0.94);
    });
    const horn = at + 0.45;
    [233.08, 220, 207.65].forEach((hz, i) => wah(ac, horn + i * 0.32, 0.28, hz, hz * 0.98));
    wah(ac, horn + 0.96, 1.1, 196, 180, 5);
  },
  // Danger: a heavy hit as the hand reaches 25, then three klaxon whoops rising over a sinking drone.
  knockout(ac, at) {
    const out = ac.destination;
    const klaxon = ac.createBiquadFilter();
    klaxon.type = 'lowpass';
    klaxon.frequency.value = 2200;
    klaxon.connect(out);
    tone(ac, out, 'sine', at, 0.7, 0.45, 120, 38);
    noise(ac, at, 0.3, 0.3, 700, 120, 0.02);
    for (let i = 0; i < 3; i++) {
      tone(ac, klaxon, 'sawtooth', at + 0.18 + i * 0.42, 0.38, 0.12, 440, 880);
      tone(ac, klaxon, 'square', at + 0.18 + i * 0.42, 0.38, 0.04, 445, 890);
    }
    // The drone ends last, so the shared filter goes with it.
    releaseWhenDone(tone(ac, klaxon, 'sawtooth', at + 0.18, 1.3, 0.07, 110, 55), klaxon);
  },
  // A brass fanfare up to a held C major chord, with a few sparkles on top.
  win(ac, at) {
    const brass = ac.createBiquadFilter();
    brass.type = 'lowpass';
    brass.frequency.value = 2400;
    brass.connect(ac.destination);
    [392, 523.25, 659.25, 783.99].forEach((hz, i) =>
      tone(ac, brass, 'sawtooth', at + i * 0.12, 0.18, 0.14, hz),
    );
    const chord = [523.25, 659.25, 783.99, 1046.5].map((hz) =>
      tone(ac, brass, 'sawtooth', at + 0.5, 1.2, 0.1, hz),
    );
    // The held chord ends last, so the shared filter goes with it.
    if (chord[0]) releaseWhenDone(chord[0], brass);
    for (let i = 0; i < 6; i++) {
      tone(ac, ac.destination, 'sine', at + 0.6 + i * 0.13, 0.2, 0.05, 2000 + Math.random() * 2000);
    }
  },
  // A Play global player found: the bubble they arrive in pops, a quick upward "plop" and a tiny
  // wet click, with a faint shimmer after it.
  playerFound(ac, at) {
    const out = ac.destination;
    tone(ac, out, 'sine', at, 0.08, 0.3, 380, 1500);
    noise(ac, at, 0.025, 0.12, 3200, 2600, 0.05);
    tone(ac, out, 'sine', at + 0.06, 0.25, 0.05, 2093);
  },
  // A new lobby chat message: a clear two-note "ding-dong" like a phone's message tone, E6 down to
  // B5, loud enough to notice and short enough for a busy chat.
  chatMessage(ac, at) {
    const out = ac.destination;
    tone(ac, out, 'triangle', at, 0.18, 0.38, 1318.5);
    tone(ac, out, 'triangle', at + 0.12, 0.42, 0.38, 987.8);
    tone(ac, out, 'sine', at + 0.12, 0.25, 0.06, 1975.5);
  },
};

/**
 * Plays a sound now, or `delay` seconds from now so sounds from one move can follow each other.
 * Skipped until the player has interacted, rather than queued for later. `voice` is whose voice
 * calls UNO.
 */
export function playSound(kind: SoundKind, delay = 0, voice: Gender = 'male'): void {
  if (ctx?.state !== 'running') return;
  if (kind === 'unoCall') return sayUno(voice, delay);
  if (kind === 'hammer') return playHammer(ctx, ctx.currentTime + 0.02 + delay);
  SOUNDS[kind](ctx, ctx.currentTime + 0.02 + delay);
}
