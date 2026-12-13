import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const sources = (readdirSync(new URL("src", root), { recursive: true }) as string[])
  .filter((file) => /\.(ts|vue|css)$/.test(file))
  .map((file) => `src/${file}`);

// docs/PRIVACY.md 逐条列出了联网出口；这里守住清单，新增出口时必须同步改说明。
test("联网出口只有同步两处与 AI 一处，改动时同步更新 docs/PRIVACY.md", () => {
  const callers = sources.filter((file) => /\bfetch\(/.test(read(file))).sort();
  assert.deepEqual(callers, [
    "src/lib/ai-service.ts",
    "src/lib/media-sync.ts",
    "src/lib/sync-service.ts",
  ]);
  const other = /XMLHttpRequest|sendBeacon|new WebSocket|new EventSource|importScripts/;
  assert.deepEqual(sources.filter((file) => other.test(read(file))), []);
  const privacy = read("docs/PRIVACY.md");
  for (const file of callers) assert.ok(privacy.includes(file), `${file} 未写进隐私说明`);
});

test("推送和设备上报的联网出口列入隐私说明，通知脚本不读取家庭数据", () => {
  const privacy = read("docs/PRIVACY.md");
  for (const file of ["server/bot/push.ts", "public/push-sw.js", "scripts/observation-client.ts"]) {
    assert.ok(privacy.includes(file), `${file} 未写进隐私说明`);
  }
  assert.doesNotMatch(read("public/push-sw.js"), /\b(?:fetch|indexedDB|importScripts|XMLHttpRequest|sendBeacon)\b/);
});

test("页面不加载第三方脚本、字体或样式", () => {
  assert.doesNotMatch(read("index.html"), /(src|href)="(https?:)?\/\//);
  for (const file of sources.filter((name) => /\.(css|vue)$/.test(name)))
    assert.doesNotMatch(read(file), /@import\s+url\(|url\(["']?(https?:)?\/\//, file);
});

test("首次欢迎交代数据位置、备份与不诊断，并能建档", () => {
  const guide = read("src/components/FirstRunGuide.vue");
  for (const phrase of ["不用注册", "只保存在这台设备", "导出备份", "以医生为准"])
    assert.ok(guide.includes(phrase), phrase);
  assert.match(guide, /validateProfile\(/);
  assert.match(guide, /v-if="!baby\.birthDate"/);
});

test("应用内链接都从 PROJECT_URL 拼出，指向的文档确实存在", () => {
  const url = read("src/lib/links.ts").match(/"(https:\/\/github\.com\/[^"]+)"/)?.[1];
  assert.ok(url);
  assert.ok(read("README.md").includes(`${url}/issues`));
  // 同步设置里的「部署说明」锚点、家庭页的「隐私说明」
  assert.match(read("README.md"), /^## 自己部署$/m);
  assert.ok(read("src/components/SyncSettingsDialog.vue").includes("#自己部署"));
  assert.ok(read("src/views/FamilyView.vue").includes("/blob/main/docs/PRIVACY.md"));
  assert.ok(existsSync(new URL("LICENSE", root)));
});

test(".deploy.env.example 覆盖部署脚本读取的全部配置项", () => {
  const script = read("scripts/deploy.sh");
  const keys = new Set(script.match(/\b(DEPLOY_[A-Z_]+|LETSENCRYPT_EMAIL)\b/g));
  for (const internal of ["DEPLOY_SETTINGS", "DEPLOY_MODE"]) keys.delete(internal);
  const example = read(".deploy.env.example");
  for (const key of keys) assert.match(example, new RegExp(`^${key}=`, "m"), key);
  assert.equal(keys.size, 9);
});
