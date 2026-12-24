import { useEffect, useState } from 'react';
import type { PublicGameView } from '@nomercy/shared';
import { FINAL_BLOW_DELAY_S, finalBlowTargets } from '../lib/final-blow';
import { HAMMER_TOTAL_S } from '../lib/sound';

/**
 * How long the results popup and the win fanfare wait for the hammer to hit the losers, in seconds.
 * 0 when the round isn't won, nobody is left to hit, or motion is off (no hammer is drawn then).
 */
export function finalBlowWait(view: PublicGameView): number {
  if (view.phase.type !== 'finished') return 0;
  if (finalBlowTargets(view.players, view.phase.winnerId).length === 0) return 0;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return 0;
  return FINAL_BLOW_DELAY_S + HAMMER_TOTAL_S;
}

/**
 * Whether the hammer is still coming down on the losers, so the results popup holds back. Loading or
 * reconnecting into a finished round shows the results at once.
 */
export function useFinalBlow(view: PublicGameView): boolean {
  const finished = view.phase.type === 'finished';
  const wait = finalBlowWait(view);
  const [over, setOver] = useState(finished);
  useEffect(() => {
    if (!finished) {
      setOver(false);
      return;
    }
    const timer = window.setTimeout(() => setOver(true), wait * 1000);
    return () => window.clearTimeout(timer);
  }, [finished, wait]);
  return finished && wait > 0 && !over;
}
