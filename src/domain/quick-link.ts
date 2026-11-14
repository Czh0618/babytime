import type { QuickKind } from "./quick.ts";

/** 加载后才能消费；调用方先替换 nextHash 再保存，重复事件/刷新自然失效。 */
export function resolveQuickLink(hash: string, ready: boolean): { kind: QuickKind; nextHash: string } | null {
  if (!ready) return null;
  const match = /^#quick=(feeding|diaper|asleep|awake)$/.exec(hash);
  return match ? { kind: match[1] as QuickKind, nextHash: "#time" } : null;
}
