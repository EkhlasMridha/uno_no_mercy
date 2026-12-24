import { useEffect, useRef, useState } from 'react';
import type { Gender, PublicGameView } from '@nomercy/shared';
import type { TableAvatars } from '../lib/avatar';
import { FINAL_BLOW_DELAY_S } from '../lib/final-blow';
import { HAMMER_IMPACT_S, playSound, type SoundKind } from '../lib/sound';
import { getState } from '../state/store';
import { finalBlowWait } from './useFinalBlow';

const REMINDER_MS = 10_000;

function isOn(kind: SoundKind): boolean {
  const prefs = getState().sound;
  return !prefs.muted && prefs[kind];
}

/** Plays a sound unless the player switched it off or muted them all. */
export function playIfOn(kind: SoundKind, delay = 0): void {
  if (isOn(kind)) playSound(kind, delay);
}

/** The voice that calls a player's UNO: their own, or a fixed one per computer, which has no gender. */
function voiceOf(avatarOf: TableAvatars, playerId: string): Gender {
  const face = avatarOf(playerId);
  if (face.kind === 'person') return face.gender;
  return [...playerId].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 2 === 0 ? 'male' : 'female';
}

/**
 * The idle turn reminder's nudge for the hand. `count` only grows, one per reminder, so each one can
 * replay the hop; `active` stays true until anything happens at the table.
 */
export interface IdleNudge {
  count: number;
  active: boolean;
}

/**
 * Plays the card play, Discard All, card draw, reshuffle, roulette hit, UNO call, your turn, turn reminder, hand exchange, penalty, knockout and win sounds the player has
 * switched on, and returns the idle nudge so the hand can shake with the reminder. Purely
 * presentational: every trigger is state the server already sent.
 */
export function useGameSounds(
  view: PublicGameView,
  meId: string,
  mustAct: boolean,
  version: number,
  /** Each player's face, whose gender picks the voice that calls their UNO. */
  avatarOf: TableAvatars,
): IdleNudge {
  const [tick, setTick] = useState({ count: 0, version: -1 });
  // `version` changes on every move, so anything happening at the table restarts the countdown.
  useEffect(() => {
    if (!mustAct) return;
    const timer = window.setInterval(() => {
      playIfOn('turnReminder');
      // The shake is a visual nudge, so it happens even when the knock is off.
      setTick((t) => ({ count: t.count + 1, version }));
    }, REMINDER_MS);
    return () => window.clearInterval(timer);
  }, [mustAct, version]);

  // Above 0 when a round was won with losers for the hammer to hit; the fanfare waits for it.
  const blowWait = finalBlowWait(view);

  const lastSeq = useRef<number | null>(null);
  // Starts as the current state, so loading or reconnecting into your own turn stays quiet.
  const actingBefore = useRef(mustAct);
  useEffect(() => {
    const newest = view.log[view.log.length - 1]?.seq ?? 0;
    // A new round restarts the log while this page stays mounted, so a lower seq means "from the top".
    const since =
      lastSeq.current === null ? newest : newest < lastSeq.current ? 0 : lastSeq.current;
    lastSeq.current = newest;
    const fresh = view.log.filter((e) => e.seq > since);
    // Every card played gets its own slap, a beat apart when several arrive in one update.
    // A Discard All has its own sound: a handful of cards hitting the pile.
    const plays = fresh.flatMap((e): SoundKind[] =>
      e.event.type === 'cardPlayed'
        ? [e.event.card.kind === 'discardAll' ? 'discardAll' : 'cardPlay']
        : [],
    );
    plays.slice(0, 3).forEach((kind, i) => playIfOn(kind, i * 0.12));
    const played = plays.length > 0;
    // Drawing from the pile, so everyone can tell the player is drawing: one swish per card drawn
    // on their own (one per Draw), and one per Color Roulette reveal. Penalty draws have the
    // trombone instead, and the roulette's closing `cardsDrawn` only totals the reveals.
    const draws = fresh.reduce((n, e) => {
      if (e.event.type === 'rouletteCardRevealed') return n + 1;
      if (e.event.type === 'cardsDrawn' && e.event.reason === 'noPlayableCard') {
        return n + e.event.count;
      }
      return n;
    }, 0);
    // The pile ran out: the discards are gathered and riffled before the next card comes off it.
    const reshuffled = fresh.some((e) => e.event.type === 'drawPileReshuffled');
    if (reshuffled) playIfOn('reshuffle', played ? 0.25 : 0);
    const drawFrom = reshuffled ? (played ? 1.35 : 1.1) : 0;
    for (let i = 0; i < Math.min(draws, 3); i++) playIfOn('cardDraw', drawFrom + i * 0.12);
    // The reveal that turns up the named color: ding once its card has slid in.
    const rouletteHit = fresh.some((e) => e.event.type === 'rouletteResolved' && e.event.matched);
    if (rouletteHit) playIfOn('rouletteHit', 0.2);
    // A 0 or 7 is played and passed in one update: let the card land before the hands move.
    const exchanged = fresh.some(
      (e) => e.event.type === 'handsSwapped' || e.event.type === 'handsPassed',
    );
    if (exchanged) playIfOn('handExchange', played ? 0.25 : 0);
    // Everyone hears the UNO call in the caller's voice, after their card lands when it came with one.
    const caller = fresh.find((e) => e.event.type === 'unoCalled');
    if (caller?.event.type === 'unoCalled' && isOn('unoCall')) {
      playSound('unoCall', played ? 0.25 : 0, voiceOf(avatarOf, caller.event.playerId));
    }
    // Everyone hears it when someone takes a stacked penalty or is caught without calling UNO.
    const penalized = fresh.some(
      (e) =>
        e.event.type === 'cardsDrawn' &&
        (e.event.reason === 'penalty' || e.event.reason === 'unoPenalty'),
    );
    // Reaching 25 cards knocks a player out (docs/RULES.md, Mercy Rule): the alarm sounds, then the
    // table mocks them with the trombone. The penalty that caused it gets no trombone of its own.
    const knockedOut = fresh.some(
      (e) => e.event.type === 'playerEliminated' && e.event.reason === 'mercy',
    );
    // The hammer comes down on the penalized player, or on a won round's losers, first, in time with `HammerHit`; the
    // table's reaction follows the thud while the stars are still circling.
    const finalBlow = blowWait > 0 && fresh.some((e) => e.event.type === 'gameWon');
    let at = finalBlow ? FINAL_BLOW_DELAY_S : played ? 0.3 : 0;
    if ((penalized || finalBlow) && isOn('hammer')) {
      playSound('hammer', at);
      at += HAMMER_IMPACT_S + 0.55;
    }
    if (knockedOut) {
      if (isOn('knockout')) {
        playSound('knockout', at);
        at += 1.6;
      }
      playIfOn('penalty', at);
    } else if (penalized) playIfOn('penalty', at);

    // Your turn: when the move comes round to you, or straight back (a Skip with two players).
    const othersPlayed = fresh.some(
      (e) => e.event.type === 'cardPlayed' && e.event.playerId !== meId,
    );
    if (mustAct && (!actingBefore.current || othersPlayed)) {
      // Chime once the card has landed and any hands or the roulette ding have finished.
      playIfOn('yourTurn', exchanged || rouletteHit ? 0.8 : played ? 0.3 : 0);
    }
    actingBefore.current = mustAct;
  }, [view.log, mustAct, meId, avatarOf, blowWait]);

  // Everyone cheers whoever wins, as the results open after the hammer; reloading into a finished
  // game stays quiet.
  const someoneWon = view.phase.type === 'finished' && view.phase.winnerId !== null;
  const wonBefore = useRef(someoneWon);
  useEffect(() => {
    if (someoneWon && !wonBefore.current) playIfOn('win', blowWait || 0.3);
    wonBefore.current = someoneWon;
  }, [someoneWon, blowWait]);

  // Worked out here rather than reset in an effect: a move only drops the class, so nothing remounts
  // and a card drawn right after a nudge still slides in.
  return { count: tick.count, active: tick.count > 0 && tick.version === version };
}
