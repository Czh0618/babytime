import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const sources = ["src", "server"].flatMap((dir) =>
  (readdirSync(new URL(`${dir}/`, root), { recursive: true }) as string[])
    .filter((file) => /\.(ts|vue)$/.test(file))
    .map((file) => `${dir}/${file}`),
);

function duplicateDefinitions(
  pattern: RegExp,
  canonical: string,
  hint: string,
): string[] {
  return sources
    .filter((file) => file !== canonical)
    .flatMap((file) =>
      read(file)
        .split("\n")
        .flatMap((line, index) =>
          pattern.test(line) ? [`${file}:${index + 1} 请复用 ${hint}`] : [],
        ),
    );
}

test("日期偏移 helper 只从 src/domain/date.ts 导出", () => {
  const found = duplicateDefinitions(
    /\b(?:function|const|let|var)\s+(?:shiftDate|addDays)\b/,
    "src/domain/date.ts",
    "src/domain/date.ts 的 addDays",
  );
  assert.deepEqual(found, []);
});

test("clampInt 只从 src/domain/agent-tools.ts 导出", () => {
  const found = duplicateDefinitions(
    /\b(?:function|const|let|var)\s+clampInt\b/,
    "src/domain/agent-tools.ts",
    "src/domain/agent-tools.ts 的 clampInt",
  );
  assert.deepEqual(found, []);
});

test("工具失败结果 fail 只从 src/domain/agent-tools.ts 导出", () => {
  const found = duplicateDefinitions(
    /\bfunction\s+fail\s*\(\s*message\b|\b(?:const|let|var)\s+fail\b\s*(?::[^=\n]*)?=\s*(?:\(\s*message\b|function\s*\(\s*message\b)/,
    "src/domain/agent-tools.ts",
    "src/domain/agent-tools.ts 导出的 fail",
  );
  assert.deepEqual(found, []);
});
