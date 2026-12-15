import { describe, expect, it } from 'vitest';
import type { Card, GameEvent, GameLogEntry } from '@nomercy/shared';
import { freshRouletteResult } from './roulette-result';

const VICTIM = 'victim';
const RED: Card = { id: 'r1', kind: 'number', color: 'red', value: 5 };
const BLUE: Card = { id: 'b1', kind: 'number', color: 'blue', value: 2 };
const GREEN: Card = { id: 'g1', kind: 'number', color: 'green', value: 7 };

const filler: GameEvent = { type: 'turnSkipped', playerId: 'p' };
const resolved: GameEvent = {
  type: 'rouletteResolved',
  victimId: VICTIM,
  color: 'red',
  revealed: 3,
  matched: true,
  cards: [BLUE, GREEN, RED],
};

/** Entries numbered `from`..`to`, with `event` at the seq `at` and filler everywhere else. */
function logOf(from: number, to: number, at: number, event: GameEvent = resolved): GameLogEntry[] {
  return Array.from({ length: to - from + 1 }, (_, i) => ({
    seq: from + i,
    event: from + i === at ? event : filler,
  }));
}

describe('freshRouletteResult', () => {
  it('returns a fresh match with every card, the matching last one included', () => {
    const { seq, resolved: found } = freshRouletteResult(logOf(1, 10, 9), 7);
    expect(seq).toBe(10);
    expect(found?.matched).toBe(true);
    expect(found?.cards).toEqual([BLUE, GREEN, RED]);
    expect(found?.cards.at(-1)).toEqual(RED);
  });

  it('does not return a result again once it has been seen', () => {
    expect(freshRouletteResult(logOf(1, 5, 5), 4).resolved).not.toBeNull();
    expect(freshRouletteResult(logOf(1, 8, 5), 5)).toEqual({ seq: 8, resolved: null });
  });

  it('returns a result in a new round, when the log has started over below what was seen', () => {
    const { seq, resolved: found } = freshRouletteResult(logOf(1, 50, 45), 300);
    expect(seq).toBe(50);
    expect(found?.cards.at(-1)).toEqual(RED);
  });

  it('treats a result already in the log when the table opens as history', () => {
    const log = logOf(1, 30, 12);
    expect(freshRouletteResult(log, log[log.length - 1]!.seq)).toEqual({
      seq: 30,
      resolved: null,
    });
  });
});
