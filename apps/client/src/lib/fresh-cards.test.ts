import { describe, expect, it } from 'vitest';
import type { Card, DrawReason, GameEvent, GameLogEntry } from '@nomercy/shared';
import { nextFresh, type FreshState } from './fresh-cards';

const ME = 'me';
const BOT = 'bot';
const CARD: Card = { id: 'x', kind: 'number', color: 'red', value: 5 };

const drawn = (playerId: string, count = 1, reason: DrawReason = 'noPlayableCard'): GameEvent => ({
  type: 'cardsDrawn',
  playerId,
  count,
  reason,
});
const played = (playerId: string): GameEvent => ({
  type: 'cardPlayed',
  playerId,
  card: CARD,
  chosenColor: null,
});

/** Feeds states through nextFresh the way the hook does, with the server's 40-entry log. */
function table() {
  let log: GameLogEntry[] = [];
  let seq = 0;
  let state: FreshState | null = null;
  return {
    /** One state from the server: the hand you see after `events`. Returns the marked ids. */
    see(hand: string[], events: GameEvent[] = [], dealing = false): string[] {
      log = [...log, ...events.map((event) => ({ seq: ++seq, event }))].slice(-40);
      state = nextFresh(state, { handIds: hand, meId: ME, log, dealing });
      return [...state.fresh].sort();
    },
    newRound() {
      log = [];
      seq = 0;
    },
    get fresh() {
      return state?.fresh;
    },
  };
}

describe('nextFresh', () => {
  it('marks nothing on a first look, through the deal, or for the card landing as it ends', () => {
    const t = table();
    expect(t.see([], [], true)).toEqual([]);
    expect(t.see(['a', 'b'], [], true)).toEqual([]);
    expect(t.see(['a', 'b', 'c'], [], false)).toEqual([]);
    expect(t.see(['a', 'b', 'c'])).toEqual([]);
    expect(t.see(['a', 'b', 'c', 'n1'], [drawn(ME)])).toEqual(['n1']);
  });

  it('marks nothing on a reload into a game in progress', () => {
    const t = table();
    expect(t.see(['a', 'b', 'c'], [played(BOT), drawn(ME)])).toEqual([]);
  });

  it('adds up the draws of one turn, a reshuffle between them included', () => {
    const t = table();
    t.see(['a']);
    expect(t.see(['a', 'n1'], [drawn(ME)])).toEqual(['n1']);
    expect(
      t.see(['a', 'n1', 'n2'], [{ type: 'drawPileReshuffled', cards: 30 }, drawn(ME)]),
    ).toEqual(['n1', 'n2']);
  });

  it('replaces the marks with a pickup on a later turn', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    t.see(['a', 'n1'], [played(BOT)]);
    expect(t.see(['a', 'n1', 'n2'], [drawn(ME)])).toEqual(['n2']);
  });

  it('marks exactly the cards of a penalty taken', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    t.see(['a', 'n1'], [played(BOT)]);
    expect(
      t.see(
        ['a', 'n1', 'p1', 'p2', 'p3', 'p4'],
        [drawn(ME, 4, 'penalty'), { type: 'penaltyAccepted', playerId: ME, total: 4, drawn: 4 }],
      ),
    ).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('marks the cards you are made to draw when caught not calling UNO', () => {
    const t = table();
    t.see(['a']);
    expect(
      t.see(
        ['a', 'u1', 'u2'],
        [{ type: 'unoCaught', playerId: ME, catcherId: BOT }, drawn(ME, 2, 'unoPenalty')],
      ),
    ).toEqual(['u1', 'u2']);
  });

  it('clears the marks once another player plays', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1', 'n2'], [drawn(ME, 2, 'penalty')]);
    expect(t.see(['a', 'n1', 'n2'], [played(BOT)])).toEqual([]);
  });

  it('clears a penalty pickup when the next player plays, and marks only a later pickup', () => {
    const t = table();
    t.see(['a']);
    expect(
      t.see(
        ['a', 'p1', 'p2', 'p3', 'p4'],
        [drawn(ME, 4, 'penalty'), { type: 'penaltyAccepted', playerId: ME, total: 4, drawn: 4 }],
      ),
    ).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(t.see(['a', 'p1', 'p2', 'p3', 'p4'], [played(BOT)])).toEqual([]);
    expect(t.see(['a', 'p1', 'p2', 'p3', 'p4', 'n1'], [drawn(ME)])).toEqual(['n1']);
  });

  it('clears every mark when you play a card', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    t.see(['a', 'n1', 'n2'], [drawn(ME)]);
    expect(t.see(['a', 'n1'], [played(ME)])).toEqual([]);
    expect(t.see(['a', 'n1'], [played(BOT)])).toEqual([]);
  });

  it('marks only what you drew after your play when both arrive at once', () => {
    const t = table();
    t.see(['a', 'b']);
    t.see(['a', 'b', 'n1'], [drawn(ME)]);
    expect(t.see(['a', 'n1', 'n2'], [played(ME), played(BOT), drawn(ME)])).toEqual(['n2']);
  });

  it('marks Color Roulette cards when they join the hand, replacing the old marks', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    t.see(
      ['a', 'n1'],
      [
        played(BOT),
        { type: 'rouletteStarted', playerId: BOT, victimId: ME },
        { type: 'rouletteColorNamed', victimId: ME, color: 'green' },
      ],
    );
    // Revealed cards stay face up on the table, out of the hand you see, until the reveal ends.
    t.see(
      ['a', 'n1'],
      [drawn(ME, 1, 'roulette'), { type: 'rouletteCardRevealed', victimId: ME, card: CARD }],
    );
    expect(
      t.see(
        ['a', 'n1', 'r1', 'r2'],
        [
          drawn(ME, 1, 'roulette'),
          { type: 'rouletteCardRevealed', victimId: ME, card: CARD },
          {
            type: 'rouletteResolved',
            victimId: ME,
            color: 'green',
            revealed: 2,
            matched: true,
            cards: [CARD, CARD],
          },
        ],
      ),
    ).toEqual(['r1', 'r2']);
  });

  it('marks nothing for a hand swapped or passed to you, and clears the old marks', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    expect(
      t.see(['x', 'y', 'z'], [played(BOT), { type: 'handsSwapped', playerId: BOT, targetId: ME }]),
    ).toEqual([]);
    t.see(['x', 'y', 'z', 'n2'], [played(BOT), drawn(ME)]);
    expect(
      t.see(
        ['q', 'r'],
        [played(BOT), { type: 'handsPassed', direction: 1, passes: [{ fromId: BOT, toId: ME }] }],
      ),
    ).toEqual([]);
  });

  it('starts over in a new round', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    t.see(['a', 'n1'], [played(BOT), played(BOT)]);
    t.newRound();
    expect(t.see(['z1', 'z2'], [played(BOT)])).toEqual([]);
    expect(t.see(['z1', 'z2', 'z3'], [drawn(ME)])).toEqual(['z3']);
  });

  it('marks nothing when the log skipped past entries that could hide a swap', () => {
    const t = table();
    t.see(['a']);
    const flood = Array.from({ length: 45 }, () => played(BOT));
    expect(t.see(['a', 'b', 'c'], [...flood, drawn(ME)])).toEqual([]);
  });

  it('keeps the same set while nothing changes, so React can skip the render', () => {
    const t = table();
    t.see(['a']);
    t.see(['a', 'n1'], [drawn(ME)]);
    const before = t.fresh;
    t.see(['a', 'n1']);
    t.see(['a', 'n1'], [{ type: 'unoCalled', playerId: BOT }]);
    expect(t.fresh).toBe(before);
  });
});
