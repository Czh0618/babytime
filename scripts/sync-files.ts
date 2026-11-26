// 打印同步服务运行时要用到的全部文件：从 server/sync.ts 出发的相对 import 闭包，每行一个相对路径。
// 服务端不打包，scripts/deploy.sh 按这份清单原样拷贝并保留目录结构；tests/sync-deploy.test.ts 用同一份清单验证。
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const files = new Set<string>();

function collect(file: string) {
  if (files.has(file)) return;
  files.add(file);
  // 整句 `import type` 在 Node 直接运行 .ts 时会被擦掉，对应的文件运行时用不到。
  for (const [, typeOnly, target] of readFileSync(file, "utf8").matchAll(
    /^import\s+(type\s)?[^;]*?from\s+"(\.[^"]+)";/gm,
  ))
    if (!typeOnly) collect(resolve(dirname(file), target!));
}

collect(resolve(root, "server/sync.ts"));
for (const file of files) console.log(relative(root, file));
