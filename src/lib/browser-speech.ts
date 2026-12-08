export type BrowserSpeechError =
  | "not-allowed"
  | "service-not-allowed"
  | "no-speech"
  | "network"
  | "audio-capture"
  | "aborted"
  | "language-not-supported"
  | "unknown";

export interface BrowserSpeechCallbacks {
  onText: (text: string, isFinal: boolean) => void;
  onState: (state: "listening" | "stopped") => void;
  onError: (error: BrowserSpeechError) => void;
}

interface SpeechAlternativeLike {
  transcript: string;
}

interface SpeechResultLike {
  isFinal: boolean;
  [index: number]: SpeechAlternativeLike;
}

interface SpeechResultEventLike extends Event {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechResultLike };
}

interface SpeechErrorEventLike extends Event {
  error?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: SpeechErrorEventLike) => void) | null;
}

export interface SpeechRecognitionConstructor {
  new (): SpeechRecognitionLike;
}

export type BrowserSpeechAvailability =
  | "available"
  | "needs-https"
  | "unsupported";

interface SpeechRuntime {
  isSecureContext?: boolean;
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

function getConstructor(
  runtime = window as unknown as SpeechRuntime,
): SpeechRecognitionConstructor | undefined {
  return runtime.SpeechRecognition ?? runtime.webkitSpeechRecognition;
}

// 录音只在 HTTPS（或 localhost）可用：iPhone 的 Safari/Chrome 在 http 页面
// 直接移除识别和麦克风接口，不弹权限提示；桌面 Chrome 保留接口但会拒绝麦克风。
export function getBrowserSpeechAvailability(
  runtime = window as unknown as SpeechRuntime,
): BrowserSpeechAvailability {
  if (runtime.isSecureContext === false) return "needs-https";
  return getConstructor(runtime) ? "available" : "unsupported";
}

export function createBrowserSpeech(
  callbacks: BrowserSpeechCallbacks,
  injectedConstructor?: SpeechRecognitionConstructor,
) {
  const Constructor = injectedConstructor ?? getConstructor();
  if (!Constructor) return undefined;

  const recognition = new Constructor();
  recognition.lang = "zh-CN";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  type SpeechEnginePhase = "idle" | "starting" | "listening" | "draining" | "destroyed";
  let phase: SpeechEnginePhase = "idle";
  let restartTimer: ReturnType<typeof setTimeout> | undefined;

  const stopTimer = () => {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = undefined;
  };

  const emitStoppedOnce = () => {
    if (phase === "idle" || phase === "destroyed") return;
    phase = "idle";
    stopTimer();
    callbacks.onState("stopped");
  };

  recognition.onstart = () => {
    if (phase !== "starting" && phase !== "listening") return;
    phase = "listening";
    callbacks.onState("listening");
  };

  recognition.onresult = (event) => {
    if (phase !== "starting" && phase !== "listening" && phase !== "draining") return;
    let finalText = "";
    let interimText = "";
    for (
      let index = event.resultIndex;
      index < event.results.length;
      index += 1
    ) {
      const result = event.results[index];
      const text = result?.[0]?.transcript ?? "";
      if (result?.isFinal) finalText += text;
      else interimText += text;
    }
    if (finalText) callbacks.onText(finalText, true);
    if (interimText) callbacks.onText(interimText, false);
  };

  recognition.onerror = (event) => {
    if (phase === "idle" || phase === "destroyed") return;
    const error = (event.error ?? "unknown") as BrowserSpeechError;
    phase = "draining";
    stopTimer();
    callbacks.onError(error);
  };

  recognition.onend = () => {
    if (phase === "destroyed" || phase === "idle") return;
    if (phase === "draining") {
      emitStoppedOnce();
      return;
    }
    stopTimer();
    restartTimer = setTimeout(() => {
      if (phase !== "starting" && phase !== "listening") return;
      try {
        recognition.start();
      } catch {
        emitStoppedOnce();
      }
    }, 120);
  };

  return {
    start() {
      if (phase === "destroyed") return;
      stopTimer();
      if (phase === "draining") {
        try {
          recognition.abort();
        } catch {}
      }
      phase = "starting";
      try {
        recognition.start();
      } catch (error) {
        phase = "idle";
        callbacks.onError(
          error instanceof DOMException &&
            ["NotAllowedError", "SecurityError"].includes(error.name)
            ? "not-allowed"
            : "unknown",
        );
        callbacks.onState("stopped");
      }
    },
    stop() {
      if (phase !== "starting" && phase !== "listening") return;
      phase = "draining";
      stopTimer();
      try {
        recognition.stop();
      } catch {
        callbacks.onError("unknown");
        emitStoppedOnce();
      }
    },
    abort() {
      if (phase === "idle" || phase === "destroyed") return;
      phase = "idle";
      stopTimer();
      try {
        recognition.abort();
      } catch {}
      callbacks.onState("stopped");
    },
    destroy() {
      phase = "destroyed";
      stopTimer();
      recognition.onstart = null;
      recognition.onend = null;
      recognition.onresult = null;
      recognition.onerror = null;
      try {
        recognition.abort();
      } catch {}
    },
  };
}
