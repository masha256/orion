import type { AdapterWarning } from './types.js';

/**
 * Warnings by key: the first sighting's detail plus `days`, every day it was seen (or that day's figures, when given):
 * run.ts keeps one warning per key per request, so a run's days fold into it.
 */
export class Warnings {
  private byKey = new Map<string, { detail: Record<string, unknown>; seen: Set<string>; days: unknown[] }>();
  add(key: string, day: string, detail: Record<string, unknown>, perDay?: Record<string, unknown>): void {
    let w = this.byKey.get(key);
    if (!w) {
      w = { detail, seen: new Set(), days: [] };
      this.byKey.set(key, w);
    }
    if (w.seen.has(day)) return;
    w.seen.add(day);
    w.days.push(perDay ? { day, ...perDay } : day);
  }
  list(): AdapterWarning[] {
    return [...this.byKey].map(([dedupeKey, w]) => ({ dedupeKey, detail: { ...w.detail, days: w.days } }));
  }
}
