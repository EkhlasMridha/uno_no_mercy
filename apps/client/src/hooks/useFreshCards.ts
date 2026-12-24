import { useEffect, useRef, useState } from 'react';
import type { Card, GameLogEntry } from '@nomercy/shared';
import { nextFresh, NO_FRESH, type FreshState } from '../lib/fresh-cards';

/**
 * The cards of your latest pickup from the deck, for the hand to mark until anyone plays a card.
 * Purely presentational: it compares the hand you see with the one before and reads the public
 * log, so a reload starts clean.
 */
export function useFreshCards(
  hand: readonly Card[],
  meId: string,
  log: readonly GameLogEntry[],
  dealing: boolean,
): ReadonlySet<string> {
  const state = useRef<FreshState | null>(null);
  const [fresh, setFresh] = useState(NO_FRESH);
  // Keyed on the ids, not the array: the hand is rebuilt every render during the deal and a reveal.
  const key = hand.map((c) => c.id).join(',');

  useEffect(() => {
    const handIds = key ? key.split(',') : [];
    state.current = nextFresh(state.current, { handIds, meId, log, dealing });
    setFresh(state.current.fresh);
  }, [key, meId, log, dealing]);

  return fresh;
}
