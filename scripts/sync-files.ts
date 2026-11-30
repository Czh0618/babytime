import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

export function collectSyncFiles(entryRelative = "server/sync.ts"): string[] {
  const files = new Set<string>();
  const collect = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(
      /(?:^|\n)\s*(?:import|export)\s+(?:(type)\s+)?(?:[^;]*?\s+from\s+)?["'](\.[^"']+)["']/g,
    )) {
      if (!match[1] && match[2]) collect(resolve(dirname(file), match[2]));
    }
  };
  collect(resolve(root, entryRelative));
  return [...files].map((file) => relative(root, file));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const file of collectSyncFiles()) console.log(file);
}
