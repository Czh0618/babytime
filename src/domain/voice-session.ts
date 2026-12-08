export type VoiceSessionPhase =
  | "idle"
  | "requesting_mic"
  | "listening"
  | "stopping"
  | "parsing_ai";

export type VoiceSessionState = { hasStoppedOnce: boolean } & (
  | { phase: Exclude<VoiceSessionPhase, "stopping"> }
  | { phase: "stopping"; saveOnStop: boolean }
);

export type VoiceSessionEvent =
  | { type: "REQUEST_MIC" }
  | { type: "SPEECH_LISTENING" }
  | { type: "REQUEST_STOP"; saveOnStop: boolean }
  | { type: "SPEECH_STOPPED" }
  | { type: "ABORT_MIC" }
  | { type: "PAGE_HIDDEN" }
  | { type: "START_AI_PARSE" }
  | { type: "FINISH_AI_PARSE" };

export function initialVoiceSessionState(): VoiceSessionState {
  return { phase: "idle", hasStoppedOnce: false };
}

export function transitionVoiceSession(
  state: VoiceSessionState,
  event: VoiceSessionEvent,
): VoiceSessionState {
  switch (event.type) {
    case "REQUEST_MIC":
      if (state.phase !== "idle") return state;
      return { phase: "requesting_mic", hasStoppedOnce: state.hasStoppedOnce };
    case "SPEECH_LISTENING":
      if (state.phase !== "requesting_mic" && state.phase !== "listening") return state;
      return { phase: "listening", hasStoppedOnce: state.hasStoppedOnce };
    case "REQUEST_STOP":
      if (state.phase !== "listening") return state;
      return { phase: "stopping", hasStoppedOnce: state.hasStoppedOnce, saveOnStop: event.saveOnStop };
    case "SPEECH_STOPPED":
      if (
        state.phase !== "requesting_mic" &&
        state.phase !== "listening" &&
        state.phase !== "stopping"
      ) {
        return state;
      }
      return {
        phase: "idle",
        hasStoppedOnce: state.hasStoppedOnce || state.phase === "listening" || state.phase === "stopping",
      };
    case "ABORT_MIC":
    case "PAGE_HIDDEN":
      if (
        state.phase !== "requesting_mic" &&
        state.phase !== "listening" &&
        state.phase !== "stopping"
      ) {
        return state;
      }
      return {
        phase: "idle",
        hasStoppedOnce: state.hasStoppedOnce || state.phase === "listening",
      };
    case "START_AI_PARSE":
      if (state.phase !== "idle") return state;
      return { phase: "parsing_ai", hasStoppedOnce: state.hasStoppedOnce };
    case "FINISH_AI_PARSE":
      if (state.phase !== "parsing_ai") return state;
      return { phase: "idle", hasStoppedOnce: state.hasStoppedOnce };
  }
}

export function canStartVoiceRecording(
  state: VoiceSessionState,
  supported: boolean,
  externalBusy: boolean,
): boolean {
  return supported && !externalBusy && state.phase === "idle";
}

export function canParseVoiceTranscript(
  state: VoiceSessionState,
  transcript: string,
  externalBusy: boolean,
): boolean {
  return !externalBusy && state.phase === "idle" && transcript.trim().length > 0;
}

export function canSaveVoiceDraftList(
  state: VoiceSessionState,
  hasValidDrafts: boolean,
  externalBusy: boolean,
): boolean {
  return !externalBusy && state.phase === "idle" && hasValidDrafts;
}
