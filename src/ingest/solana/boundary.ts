import { addDays, dayStartMs, utcDay } from '../time.js';

/**
 * UTC days for the Solana fee-drain readers. Day d covers the transactions at/after its boundary B(d) and strictly
 * before B(d+1), where B(d) is `SolanaReader.dayBoundary(dayStartMs(d))`: a block of the chain, never a run-time instant.
 */
export { dayStartMs };

/** The `n` closed UTC days before `nowIso`'s day, oldest first (the day `nowIso` falls in is still open). */
export function closedDays(nowIso: string, n: number): string[] {
  const nowMs = Date.parse(nowIso);
  if (Number.isNaN(nowMs)) throw new Error(`closedDays: ${nowIso} is not a time`);
  if (!Number.isInteger(n) || n < 0) throw new Error(`closedDays: ${n} is not a day count`);
  const today = utcDay(nowMs);
  const days: string[] = [];
  for (let k = n; k >= 1; k--) days.push(addDays(today, -k));
  return days;
}
