import type { PublicPlayerView } from '@nomercy/shared';

/** The winning card lands before the hammer starts its swing, in seconds. */
export const FINAL_BLOW_DELAY_S = 0.3;

/**
 * Who the hammer hits when a round is won: everyone who lost it, knocked-out players included.
 * Players who left have no head at the table to hit, and a round with no winner has no blow.
 */
export function finalBlowTargets(
  players: readonly Pick<PublicPlayerView, 'id' | 'eliminationReason'>[],
  winnerId: string | null,
): string[] {
  if (winnerId === null) return [];
  return players
    .filter((p) => p.id !== winnerId && p.eliminationReason !== 'forfeit')
    .map((p) => p.id);
}
