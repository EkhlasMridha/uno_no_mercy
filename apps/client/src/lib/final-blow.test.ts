import { describe, expect, it } from 'vitest';
import type { EliminationReason } from '@nomercy/shared';
import { finalBlowTargets } from './final-blow';

const player = (id: string, eliminationReason: EliminationReason | null = null) => ({
  id,
  eliminationReason,
});

describe('finalBlowTargets', () => {
  it('hits everyone but the winner, knocked-out players included', () => {
    const players = [player('winner'), player('loser'), player('out', 'mercy')];
    expect(finalBlowTargets(players, 'winner')).toEqual(['loser', 'out']);
  });

  it('spares players who left', () => {
    expect(finalBlowTargets([player('winner'), player('gone', 'forfeit')], 'winner')).toEqual([]);
  });

  it('hits nobody when the round has no winner', () => {
    expect(finalBlowTargets([player('a', 'mercy'), player('b')], null)).toEqual([]);
  });
});
