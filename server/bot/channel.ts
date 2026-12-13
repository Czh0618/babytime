import type { BotMessage, BotTurnResult, ProactiveRuleKind } from "./types.ts";

export interface BotInboundMessage {
  channel: string;
  senderId: string;
  babyId?: string;
  text: string;
  receivedAt: Date;
}

export interface ProactiveNotice {
  babyId: string;
  ruleKind: ProactiveRuleKind;
  message: BotMessage;
}

export interface BotChannelAdapter {
  readonly name: string;
  handleReply(target: string, reply: BotTurnResult): Promise<void>;
  sendProactive(target: string, notice: ProactiveNotice): Promise<void>;
}

export class InAppChannelAdapter implements BotChannelAdapter {
  readonly name = "in-app";

  async handleReply(): Promise<void> {}

  async sendProactive(): Promise<void> {}
}

export async function dispatchWebPush(
  delivery: ReturnType<typeof import("./delivery.ts").openDeliveryStore>,
  push: ReturnType<typeof import("./push.ts").createWebPush>,
  limit?: number,
): Promise<number> {
  if (!push.enabled) return 0;
  return delivery.dispatch((item) => push.send(item.subscription), limit);
}
