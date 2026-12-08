export type AssistantChannelState =
  | { mode: "local" }
  | { mode: "probing_cloud" }
  | { mode: "cloud_ready"; clientModelSupported: boolean }
  | { mode: "cloud_degraded"; clientModelSupported: boolean; reason: string };

export type AssistantChannelEvent =
  | { type: "SYNC_TOGGLED"; enabled: boolean }
  | { type: "PROBE_STARTED" }
  | { type: "PROBE_SUCCEEDED"; clientModelSupported: boolean }
  | { type: "PROBE_UNSUPPORTED" }
  | { type: "PROBE_FAILED"; reason: string };

export type AssistantActivity =
  | { kind: "idle" }
  | { kind: "sending_chat" }
  | { kind: "resolving_action"; actionId: string; op: "confirm" | "cancel" | "undo" }
  | { kind: "revoking_memory"; memoryId: string }
  | { kind: "managing_messages"; operation: "archive" | "restore" | "delete" };

export function initialAssistantChannel(syncEnabled: boolean): AssistantChannelState {
  return syncEnabled ? { mode: "probing_cloud" } : { mode: "local" };
}

export function transitionAssistantChannel(
  state: AssistantChannelState,
  event: AssistantChannelEvent,
): AssistantChannelState {
  switch (event.type) {
    case "SYNC_TOGGLED":
      if (!event.enabled) return { mode: "local" };
      return state.mode === "cloud_ready" ? state : { mode: "probing_cloud" };
    case "PROBE_STARTED":
      if (state.mode === "cloud_ready") return state;
      return { mode: "probing_cloud" };
    case "PROBE_SUCCEEDED":
      return { mode: "cloud_ready", clientModelSupported: event.clientModelSupported };
    case "PROBE_UNSUPPORTED":
      return { mode: "local" };
    case "PROBE_FAILED": {
      const clientModelSupported =
        state.mode === "cloud_ready" || state.mode === "cloud_degraded"
          ? state.clientModelSupported
          : false;
      return { mode: "cloud_degraded", clientModelSupported, reason: event.reason };
    }
  }
}

export function isCloudChannelVisible(state: AssistantChannelState): boolean {
  return state.mode === "cloud_ready" || state.mode === "cloud_degraded";
}

export function isAssistantBusy(
  channel: AssistantChannelState,
  activity: AssistantActivity,
): boolean {
  return channel.mode === "probing_cloud" || activity.kind !== "idle";
}
