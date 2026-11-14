import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveQuickLink } from "../src/domain/quick-link.ts";
import { readFileSync } from "node:fs";
test("快记链接四种合法值，未知/额外参数/加载中忽略", () => {
  for (const kind of ["feeding","diaper","asleep","awake"])
    assert.deepEqual(resolveQuickLink(`#quick=${kind}`,true), {kind,nextHash:"#time"});
  for (const hash of ["#quick=unknown","#quick=feeding&x=1","#time",""])
    assert.equal(resolveQuickLink(hash,true),null);
  assert.equal(resolveQuickLink("#quick=feeding",false),null);
});
test("消费后替换的 hash 不会重复触发，manifest 四项快捷方式都可解析", () => {
  const first=resolveQuickLink("#quick=feeding",true)!;
  assert.equal(resolveQuickLink(first.nextHash,true),null);
  const manifest=JSON.parse(readFileSync(new URL('../public/manifest.webmanifest',import.meta.url),'utf8'));
  assert.equal(manifest.shortcuts.length,4);
  for (const shortcut of manifest.shortcuts) {
    assert.ok(resolveQuickLink(new URL(shortcut.url,'https://example.com').hash,true));
  }
});
