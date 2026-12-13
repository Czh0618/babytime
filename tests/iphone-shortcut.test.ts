import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { buildShortcut } from "../scripts/iphone-shortcut.ts";
import { configurationText, shortcutTestLink, shortcutAsset, testResult } from "../src/domain/iphone-shortcut.ts";

test("通用快捷指令通过一个导入问题读取配置，只发送受限信号和 ISO 时间", () => {
  const flow = buildShortcut();
  assert.equal(flow.WFWorkflowImportQuestions.length, 1);
  const question = flow.WFWorkflowImportQuestions[0]!;
  const actions = flow.WFWorkflowActions;
  assert.equal(actions[question.ActionIndex]?.WFWorkflowActionIdentifier, "is.workflow.actions.gettext");
  assert.equal(question.ParameterKey, "WFTextActionText");
  const requests = actions.filter(action => action.WFWorkflowActionIdentifier === "is.workflow.actions.downloadurl");
  assert.equal(requests.length, 1);
  const parameters = requests[0]!.WFWorkflowActionParameters;
  assert.equal(parameters.WFHTTPMethod, "POST");
  assert.equal(parameters.WFHTTPBodyType, "JSON");
  assert.equal(parameters.ShowHeaders, true);
  assert.match(JSON.stringify(parameters.WFHTTPHeaders), /Authorization/);
  assert.match(JSON.stringify(parameters.WFJSONValues), /occurredAt/);
  assert.match(JSON.stringify(parameters.WFJSONValues), /signal/);
  assert.doesNotMatch(JSON.stringify(parameters), /ExtensionInput/);
  assert.doesNotMatch(JSON.stringify(flow), /https?:\/\/|clipboard|recordaudio|babytime\.sync/i);
  const outputs = new Map(
    actions
      .filter(item => typeof item.WFWorkflowActionParameters.UUID === "string")
      .map(item => [item.WFWorkflowActionParameters.UUID as string, item.WFWorkflowActionParameters.CustomOutputName]),
  );
  const refs: Array<{ OutputUUID?: unknown; OutputName?: unknown }> = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const record = node as Record<string, unknown>;
    if (record.Type === "ActionOutput") refs.push(record);
    Object.values(record).forEach(walk);
  };
  walk(actions);
  assert.ok(refs.length >= 6);
  for (const ref of refs) {
    assert.equal(typeof ref.OutputUUID, "string");
    assert.equal(typeof ref.OutputName, "string");
    assert.ok((ref.OutputName as string).length > 0);
    assert.equal(outputs.get(ref.OutputUUID as string), ref.OutputName);
  }
});

test("导入配置只含设备专用授权，测试跳转不含令牌，非 HTTPS 站点拒绝安装", () => {
  const token = "t".repeat(43);
  const config = JSON.parse(configurationText("https://family.example", token));
  assert.deepEqual(config, { url: "https://family.example/sync/observations/iphone", authorization: `Bearer ${token}` });
  assert.throws(() => configurationText("http://family.example", token));
  assert.throws(() => configurationText("https://example.org/path?token=bad", token));
  const link = new URL(shortcutTestLink("test-11111111-2222-4333-8444-555555555555"));
  assert.equal(link.protocol, "shortcuts:");
  assert.equal(link.hostname, "run-shortcut");
  assert.equal(link.searchParams.get("name"), "BabyTime");
  assert.equal(link.searchParams.get("text"), "test-11111111-2222-4333-8444-555555555555");
  assert.ok(!link.href.includes(token));
});

test("只接受本次测试的回执，过期、断线或设备换绑不能误报成功", () => {
  const probe = { id: "test-a", deviceId: "one", bindingVersion: 2, startedAt: 1000 };
  const receipt = { id: "one", bindingVersion: 2, status: "active" as const, lastTestId: "test-a", lastTestAt: new Date(5000).toISOString() };
  assert.equal(testResult(probe, receipt, true, 5500), "passed");
  assert.equal(testResult(probe, { ...receipt, id: "two" }, true, 5500), "invalid");
  assert.equal(testResult(probe, { ...receipt, bindingVersion: 3 }, true, 5500), "invalid");
  assert.equal(testResult(probe, { ...receipt, lastTestId: "old" }, true, 5500), "waiting");
  assert.equal(testResult(probe, { ...receipt, lastTestId: "old" }, true, 62000), "timeout");
  assert.equal(testResult(probe, receipt, false, 5500), "offline");
});

test("分发资源为签名文件，构建源与签名清单一致", () => {
  const file = new URL(`../public${shortcutAsset}`, import.meta.url);
  assert.ok(existsSync(file));
  const data = readFileSync(file);
  assert.ok(data.length > 256);
  assert.equal(data.subarray(0, 4).toString(), "AEA1");
  const manifest = JSON.parse(readFileSync(new URL("../scripts/iphone-shortcut.sha256.json", import.meta.url), "utf8"));
  assert.equal(createHash("sha256").update(data).digest("hex"), manifest.signed);
  assert.equal(createHash("sha256").update(JSON.stringify(buildShortcut())).digest("hex"), manifest.source);
});
