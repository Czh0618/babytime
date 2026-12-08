import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filterManagedMessages,
  messageCategory,
  type ManagedMessage,
} from "../src/domain/message-management.ts";

test("消息分类互斥，报告快照和旧版报告规则优先于主动提醒", () => {
  assert.equal(messageCategory({ id: "chat" }), "chat");
  assert.equal(messageCategory({ id: "reminder", proactive: true }), "reminders");
  assert.equal(messageCategory({ id: "report", report: {}, proactive: true }), "reports");
  for (const ruleKind of ["daily_digest", "weekly_digest", "monthly_digest", "handoff_summary"]) {
    assert.equal(messageCategory({ id: ruleKind, ruleKind, proactive: true }), "reports");
  }
  for (const report of [null, undefined, false, 0, "", []]) {
    assert.equal(messageCategory({ id: "invalid-report", report, proactive: true }), "reminders");
  }
  assert.equal(messageCategory({ id: "health", ruleKind: "health_reminder", proactive: true }), "reminders");
});

test("消息筛选只返回匹配视图和类别的未删除消息，epoch 零时间戳仍生效", () => {
  const items: ManagedMessage[] = [
    { id: "active-chat" },
    { id: "active-reminder", proactive: true, archivedMs: null },
    { id: "active-report", report: {} },
    { id: "archive-chat", archivedMs: 0 },
    { id: "archive-report", ruleKind: "daily_digest", archivedMs: 100 },
    { id: "deleted-active", deletedMs: 0 },
    { id: "deleted-archive", archivedMs: 100, deletedMs: 101 },
  ];
  const snapshot = JSON.stringify(items);
  assert.deepEqual(filterManagedMessages(items, "active", "all").map((item) => item.id), ["active-chat", "active-reminder", "active-report"]);
  assert.deepEqual(filterManagedMessages(items, "active", "chat").map((item) => item.id), ["active-chat"]);
  assert.deepEqual(filterManagedMessages(items, "active", "reminders").map((item) => item.id), ["active-reminder"]);
  assert.deepEqual(filterManagedMessages(items, "active", "reports").map((item) => item.id), ["active-report"]);
  assert.deepEqual(filterManagedMessages(items, "archived", "all").map((item) => item.id), ["archive-chat", "archive-report"]);
  assert.deepEqual(filterManagedMessages(items, "archived", "reports").map((item) => item.id), ["archive-report"]);
  assert.deepEqual(filterManagedMessages(items, "archived", "reminders"), []);
  assert.equal(JSON.stringify(items), snapshot);
  assert.equal(filterManagedMessages(items, "active", "chat")[0], items[0]);
});
