import type { BotStore } from "./store.ts";
import type { BotMemory, MemoryCategory, MemoryScope } from "./types.ts";

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  "preference",
  "allergy_food",
  "routine",
  "family",
];

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preference: "照护偏好",
  allergy_food: "辅食与过敏",
  routine: "作息习惯",
  family: "家庭分工",
};

export const MEMORY_SCOPES: readonly MemoryScope[] = ["baby", "family"];
export const MAX_MEMORY_CONTENT_CHARS = 160;
export const MAX_MEMORIES_PER_SCOPE = 60;
export const MAX_PROMPT_MEMORY_CHARS = 1500;

export function normalizeMemoryInput(input: {
  category?: unknown;
  scope?: unknown;
  content?: unknown;
  babyId: string;
}): {
  ok: true;
  category: MemoryCategory;
  scope: MemoryScope;
  content: string;
  babyId: string;
} | {
  ok: false;
  error: string;
} {
  const rawContent = typeof input.content === "string" ? input.content.trim().replace(/\s+/g, " ") : "";
  if (!rawContent) return { ok: false, error: "记忆内容不能为空。" };
  const content = rawContent.slice(0, MAX_MEMORY_CONTENT_CHARS);
  const category = MEMORY_CATEGORIES.includes(input.category as MemoryCategory)
    ? (input.category as MemoryCategory)
    : "preference";
  const defaultScope: MemoryScope = category === "family" ? "family" : "baby";
  const scope = MEMORY_SCOPES.includes(input.scope as MemoryScope)
    ? (input.scope as MemoryScope)
    : defaultScope;
  return {
    ok: true,
    category,
    scope,
    content,
    babyId: scope === "family" ? "" : input.babyId,
  };
}

export function saveMemoryEntry(
  botStore: BotStore,
  input: {
    category?: unknown;
    scope?: unknown;
    content?: unknown;
    babyId: string;
    sourceMsgId?: string | null;
  },
): { ok: true; memory: BotMemory; deduplicated: boolean } | { ok: false; error: string } {
  const normalized = normalizeMemoryInput(input);
  if (!normalized.ok) return normalized;

  const existing = botStore
    .listMemories(input.babyId)
    .filter((item) => item.scope === normalized.scope && item.babyId === normalized.babyId);

  const same = existing.find(
    (item) => item.category === normalized.category && item.content === normalized.content,
  );
  if (same) return { ok: true, memory: same, deduplicated: true };

  if (existing.length >= MAX_MEMORIES_PER_SCOPE) {
    const oldest = existing[existing.length - 1];
    if (oldest) botStore.deleteMemory(oldest.id);
  }

  const memory = botStore.insertMemory({
    scope: normalized.scope,
    babyId: normalized.babyId,
    category: normalized.category,
    content: normalized.content,
    sourceMsgId: input.sourceMsgId ?? null,
  });
  return { ok: true, memory, deduplicated: false };
}

export function formatMemoriesForPrompt(
  memories: BotMemory[],
  maxChars = MAX_PROMPT_MEMORY_CHARS,
): string {
  if (!memories.length) return "";
  const lines: string[] = [];
  let length = 0;
  for (const category of MEMORY_CATEGORIES) {
    const items = memories.filter((item) => item.category === category);
    if (!items.length) continue;
    const header = `[${MEMORY_CATEGORY_LABELS[category]}]`;
    if (length + header.length > maxChars) break;
    lines.push(header);
    length += header.length + 1;
    for (const item of items) {
      const line = `- (${item.id}) ${item.content}`;
      if (length + line.length + 1 > maxChars) return lines.join("\n");
      lines.push(line);
      length += line.length + 1;
    }
  }
  return lines.join("\n");
}

const EXPLICIT_MEMORY_RE = /^(?:请)?(?:帮我)?(?:记住|记一下|记下来|记录习惯)[:：\s]+(.+)$/;

export function parseExplicitMemoryCommand(text: string): {
  category: MemoryCategory;
  scope: MemoryScope;
  content: string;
} | null {
  const match = EXPLICIT_MEMORY_RE.exec(text.trim());
  if (!match) return null;
  const content = match[1]?.trim() ?? "";
  if (!content) return null;
  if (/过敏|辅食|米粉|蛋|奶泥|果泥|菜泥|忌口/.test(content)) {
    return { category: "allergy_food", scope: "baby", content };
  }
  if (/爸爸|妈妈|奶奶|爷爷|外婆|外公|阿姨|轮流|负责|分工|称呼/.test(content)) {
    return { category: "family", scope: "family", content };
  }
  if (/睡|作息|点醒|午睡|夜醒|早起/.test(content)) {
    return { category: "routine", scope: "baby", content };
  }
  return { category: "preference", scope: "baby", content };
}
