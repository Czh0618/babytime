import { randomUUID } from "node:crypto";
import type { ChatReply } from "../../src/domain/agent.ts";
import { BotWriteConflict } from "./actions.ts";
import type { BotChatFn, BotModelRequest, BotModelResponse } from "./types.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export function createBotModelExchange() {
  const cancellation = new AbortController();
  let next = deferred<{ modelRequest: BotModelRequest }>();
  let waiting: { id: string; resolve: (reply: ChatReply) => void } | undefined;
  const answered = new Set<string>();

  const chat: BotChatFn = async (messages, tools, signal = cancellation.signal) => {
    signal.throwIfAborted();
    const id = randomUUID();
    const reply = deferred<ChatReply>();
    const onAbort = () => reply.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    waiting = { id, resolve: reply.resolve };
    next.resolve({ modelRequest: { id, messages: [...messages], tools } });
    try {
      return await reply.promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  function cancel() {
    cancellation.abort(new BotWriteConflict("这轮 AI 对话已取消，请重新发送。"));
  }

  function submit({ id, reply }: BotModelResponse): "advanced" | "cancelled" {
    if (answered.has(id)) return "advanced";
    if (waiting?.id !== id) throw new BotWriteConflict("这条模型回复不属于当前对话步骤。");
    if (reply === null) {
      cancel();
      return "cancelled";
    }
    const { resolve } = waiting;
    waiting = undefined;
    answered.add(id);
    next = deferred();
    resolve(reply);
    return "advanced";
  }

  return { chat, cancel, submit, signal: cancellation.signal, next: () => next.promise };
}
