import type { GameEvent, GameLogEntry } from '@nomercy/shared';

type RouletteResolved = Extract<GameEvent, { type: 'rouletteResolved' }>;

/** The newest Color Roulette result logged after `seen`, and the newest seq to remember next. */
export function freshRouletteResult(
  log: readonly GameLogEntry[],
  seen: number,
): { seq: number; resolved: RouletteResolved | null } {
  const seq = log[log.length - 1]?.seq ?? 0;
  // A new round restarts the log while the table stays mounted, so a lower seq means "from the top".
  const since = seq < seen ? 0 : seen;
  for (let i = log.length - 1; i >= 0 && log[i]!.seq > since; i--) {
    const { event } = log[i]!;
    if (event.type === 'rouletteResolved') return { seq, resolved: event };
  }
  return { seq, resolved: null };
}
