import { onScopeDispose, ref, watch } from "vue";
import type { ObservationLiveSnapshot } from "../domain/observations.ts";
import { readSyncConfig, syncApiRequest, syncState } from "./sync-service.ts";

export function useObservationLive() {
  const snapshot = ref<ObservationLiveSnapshot | null>(null);
  const connected = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let generation = 0;
  let failures = 0;
  let disposed = false;
  let pending = false;
  let knownKey = readSyncConfig()?.key;

  function available() {
    return !disposed && syncState.value.configured && syncState.value.enabled &&
      !document.hidden && navigator.onLine && Boolean(readSyncConfig()?.enabled);
  }

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function suspend(clearSnapshot = false) {
    generation++;
    pending = false;
    clearTimer();
    connected.value = false;
    if (clearSnapshot) snapshot.value = null;
  }

  async function refresh(): Promise<void> {
    if (!available()) return;
    const nextKey = readSyncConfig()?.key;
    if (nextKey !== knownKey) {
      suspend(true);
      knownKey = nextKey;
      if (inFlight) pending = true;
    }
    clearTimer();
    if (inFlight) return inFlight;
    const current = generation;
    const key = readSyncConfig()?.key;
    inFlight = (async () => {
      try {
        const result = await syncApiRequest<ObservationLiveSnapshot>("GET", "/sync/observations/status");
        if (current !== generation || !available()) return;
        if (readSyncConfig()?.key !== key) {
          suspend(true);
          pending = true;
          return;
        }
        snapshot.value = result;
        connected.value = true;
        failures = 0;
      } catch {
        if (current !== generation || !available()) return;
        if (readSyncConfig()?.key !== key) {
          suspend(true);
          pending = true;
          return;
        }
        connected.value = false;
        failures++;
      } finally {
        inFlight = undefined;
        if (pending && available()) {
          pending = false;
          void refresh();
        } else if (available()) {
          timer = setTimeout(() => { void refresh(); }, Math.min(3000 * 2 ** failures, 60_000));
        }
      }
    })();
    return inFlight;
  }

  function resume() {
    if (!available()) return;
    failures = 0;
    if (inFlight) pending = true;
    else void refresh();
  }

  function visibilityChanged() {
    if (document.hidden) suspend();
    else resume();
  }

  function offline() { suspend(); }
  function online() { resume(); }

  watch(() => [syncState.value.configured, syncState.value.enabled] as const, ([configured, enabled]) => {
    if (!configured || !enabled) suspend(true);
    else resume();
  }, { flush: "sync" });
  document.addEventListener("visibilitychange", visibilityChanged);
  window.addEventListener("offline", offline);
  window.addEventListener("online", online);
  onScopeDispose(() => {
    disposed = true;
    suspend(true);
    document.removeEventListener("visibilitychange", visibilityChanged);
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", online);
  });
  resume();
  return { snapshot, connected, refresh };
}
