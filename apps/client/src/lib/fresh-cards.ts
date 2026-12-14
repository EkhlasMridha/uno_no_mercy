import type { GameEvent, GameLogEntry } from '@nomercy/shared';

/** The hand as last seen, and which of its cards came off the deck in your latest pickup. */
export interface FreshState {
  /** Card ids in the hand last time. */
  ids: ReadonlySet<string>;
  /** The newest log seq seen. */
  seq: number;
  wasDealing: boolean;
  /** The newest log seq when the current marks were set. */
  batchSeq: number;
  fresh: ReadonlySet<string>;
}

export interface FreshInput {
  /** The hand you see, which leaves out Color Roulette cards still face up on the table. */
  handIds: readonly string[];
  meId: string;
  log: readonly GameLogEntry[];
  dealing: boolean;
}

export const NO_FRESH: ReadonlySet<string> = new Set();

/** The marks on cards still in the hand: the same set when none has left. */
function kept(fresh: ReadonlySet<string>, ids: ReadonlySet<string>): ReadonlySet<string> {
  const left = [...fresh].filter((id) => ids.has(id));
  if (left.length === fresh.size) return fresh;
  return left.length > 0 ? new Set(left) : NO_FRESH;
}

/** Cards from another hand, not the deck: a 7 swapped with you, or a 0 passed every hand on. */
function handMoved(event: GameEvent, meId: string): boolean {
  return (
    event.type === 'handsPassed' ||
    (event.type === 'handsSwapped' && (event.playerId === meId || event.targetId === meId))
  );
}

/** Your own draws while you keep drawing, and the deck being rebuilt for them: no turn ended. */
function stillDrawing(event: GameEvent, meId: string): boolean {
  return (
    (event.type === 'cardsDrawn' && event.playerId === meId) ||
    event.type === 'drawPileReshuffled' ||
    event.type === 'drawPileExhausted'
  );
}

/** The seq of your newest play among the entries after `after`, or 0 when you haven't played. */
function lastOwnPlay(log: readonly GameLogEntry[], after: number, meId: string): number {
  let at = 0;
  for (const e of log) {
    if (e.seq > after && e.event.type === 'cardPlayed' && e.event.playerId === meId) at = e.seq;
  }
  return at;
}

/**
 * Works out which cards to mark as new after the hand or the log changed. Draws one after another
 * in the same turn add up, a pickup on a later turn replaces the marks, and playing a card clears
 * them. Cards that arrive any other way (the deal, a swap, a reload) are never marked.
 */
export function nextFresh(prev: FreshState | null, input: FreshInput): FreshState {
  const { handIds, meId, log, dealing } = input;
  const ids = new Set(handIds);
  const seq = log[log.length - 1]?.seq ?? 0;
  const oldest = log[0]?.seq ?? 0;
  // A first look (or a reload) has nothing to compare with; a new round starts its log again.
  if (!prev || seq < prev.seq) {
    return { ids, seq, wasDealing: dealing, batchSeq: seq, fresh: NO_FRESH };
  }
  const unchanged: FreshState = {
    ids,
    seq,
    wasDealing: dealing,
    batchSeq: prev.batchSeq,
    fresh: kept(prev.fresh, ids),
  };
  // The render after the deal can still land its last card. Entries lost off the front of the
  // log could hide a swap, so a gap marks nothing.
  if (dealing || prev.wasDealing || oldest > prev.seq + 1) return unchanged;
  if (log.some((e) => e.seq > prev.seq && handMoved(e.event, meId))) {
    return { ...unchanged, batchSeq: seq, fresh: NO_FRESH };
  }
  const added = handIds.filter((id) => !prev.ids.has(id));
  // Your play clears the marks. Only cards drawn after it, should both arrive at once, are new.
  const played = lastOwnPlay(log, prev.seq, meId);
  if (played > 0) {
    const drewSince = log.some(
      (e) => e.seq > played && e.event.type === 'cardsDrawn' && e.event.playerId === meId,
    );
    return {
      ...unchanged,
      batchSeq: seq,
      fresh: drewSince && added.length > 0 ? new Set(added) : NO_FRESH,
    };
  }
  if (added.length === 0) return unchanged;
  const sameTurn =
    oldest <= prev.batchSeq + 1 &&
    log.every((e) => e.seq <= prev.batchSeq || stillDrawing(e.event, meId));
  return {
    ...unchanged,
    batchSeq: seq,
    fresh: new Set(sameTurn ? [...unchanged.fresh, ...added] : added),
  };
}
