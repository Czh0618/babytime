import {
  parseActiveTimers,
  type ActiveTimer,
} from "../domain/timer.ts";

export const ACTIVE_TIMER_STORAGE_KEY = "babytime.activeTimer";

export function readActiveTimers(): ActiveTimer[] {
  try {
    return parseActiveTimers(localStorage.getItem(ACTIVE_TIMER_STORAGE_KEY));
  } catch {
    return [];
  }
}

export function writeActiveTimers(timers: ActiveTimer[]): void {
  try {
    if (timers.length) localStorage.setItem(ACTIVE_TIMER_STORAGE_KEY, JSON.stringify(timers));
    else localStorage.removeItem(ACTIVE_TIMER_STORAGE_KEY);
  } catch {
  }
}
