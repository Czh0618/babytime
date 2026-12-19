import { test } from "node:test";
import assert from "node:assert/strict";
import { observationHarness } from "./observation-harness.ts";

test("手记已结束的睡眠不能被一段较早上报的声音改短", async context => {
  const fixture = await observationHarness();
  context.after(fixture.close);
  const records = (["18:00", "20:00"] as const).map((time, index) => ({
    id: time, kind: "entry", payload: { id: time, babyId: "baby-a", capturedAt: `2026-12-12T${time}`,
      care: { kind: "sleep", sleepState: index === 0 ? "asleep" : "awake", sourceText: "家人记录" } },
  }));
  fixture.store.push({ deviceId: "phone", records });
  const { token } = await fixture.pair();
  await fixture.call("/sync/observations", "POST", { ...fixture.event(), occurredAt: "2026-12-12T11:20:00Z" }, token);
  const item = (await fixture.call("/sync/observations/candidates")).body.candidates[0];
  const result = await fixture.call(`/sync/observations/candidates/${item.id}/resolve`, "POST", {
    version: 1, operationId: "shorten", decision: "accept", care: { kind: "sleep", sleepState: "awake" },
  });
  assert.equal(result.status, 409);
  assert.ok(fixture.store.botData().entries.every(entry => !entry.care?.durationMinutes));
});

test("房间候选先选宝宝，确认幂等且撤销不覆盖人工修改", async () => {
  const h = await observationHarness();
  try {
    const asleep = { id: "sleep", babyId: "baby-a", title: "睡着", note: "", capturedAt: "2026-12-12T18:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
    const { token } = await h.pair({ room: "卧室" });
    const event = await h.call("/sync/observations", "POST", h.event(), token);
    assert.equal(event.status, 201);
    const list = await h.call("/sync/observations/candidates");
    const candidate = list.body.candidates[0];
    assert.equal(candidate.babyId, null);
    const body = { version: candidate.version, operationId: "op-1", decision: "accept", care: { kind: "sleep", sleepState: "awake" } };
    assert.equal((await h.call(`/sync/observations/candidates/${candidate.id}/resolve`, "POST", body)).status, 400);
    const confirmed = await h.call(`/sync/observations/candidates/${candidate.id}/resolve`, "POST", { ...body, babyId: "baby-a" });
    assert.equal(confirmed.status, 200);
    assert.equal(h.store.botData().entries.length, 1);
    assert.deepEqual((await h.call(`/sync/observations/candidates/${candidate.id}/resolve`, "POST", { ...body, babyId: "baby-a" })).body, confirmed.body);
    const entry = h.store.botData().entries[0]!;
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: entry.id, payload: { ...entry, title: "人工修改" } }] });
    assert.equal((await h.call(`/sync/observations/candidates/${candidate.id}/resolve`, "POST", { version: confirmed.body.candidate.version, operationId: "op-2", decision: "undo" })).status, 409);
    assert.equal(h.store.botData().entries[0]!.title, "人工修改");
  } finally { await h.close(); }
});

test("手记附近的候选必须合并，竞争处理仅一次成功", async () => {
  const h = await observationHarness();
  try {
    const manual = { id: "manual", babyId: "baby-a", title: "醒来", note: "", capturedAt: "2026-12-12T19:59", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "awake" }, updatedAt: "2026-12-12T12:00:00Z" };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: manual.id, payload: manual }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    assert.equal((await h.call(path, "POST", { version: 1, operationId: "accept", decision: "accept", care: { kind: "sleep", sleepState: "awake" } })).status, 409);
    const results = await Promise.all([h.call(path, "POST", { version: 1, operationId: "merge", decision: "merge", recordId: "manual", recordUpdatedAt: manual.updatedAt }), h.call(path, "POST", { version: 1, operationId: "ignore", decision: "ignore" })]);
    assert.deepEqual(results.map((item) => item.status).sort(), [200, 409]);
    assert.equal(h.store.botData().entries.length, 1);
  } finally { await h.close(); }
});

test("确认明确醒来更新进行中睡眠并可安全撤销", async () => {
  const h = await observationHarness();
  try {
    const asleep = { id: "sleep", babyId: "baby-a", title: "睡着", note: "", capturedAt: "2026-12-12T18:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    const saved = await h.call(path, "POST", { version: 1, operationId: "wake", decision: "accept", care: { kind: "sleep", sleepState: "awake" } });
    assert.equal(saved.status, 200);
    assert.equal(h.store.botData().entries.length, 1);
    assert.equal(h.store.botData().entries[0]!.care?.durationMinutes, 119);
    assert.equal((await h.call(path, "POST", { version: 2, operationId: "undo-wake", decision: "undo" })).status, 200);
    assert.deepEqual(h.store.botData().entries[0], asleep);
  } finally { await h.close(); }
});

test("清理已处理证据同时清除重放结果中的证据正文", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    const body = { version: 1, operationId: "privacy", decision: "ignore" };
    assert.equal((await h.call(path, "POST", body)).status, 200);
    h.advance(91 * 86400000);
    await h.call("/sync/observations/cleanup", "POST", {});
    const replay = await h.call(path, "POST", body);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.candidate.evidence, []);
    assert.equal(h.store.db.prepare("select response from observation_operations where operation_id='privacy'").get()?.response?.toString().includes('cry'), false);
  } finally { await h.close(); }
});

test("观察全部到期时清理撤销快照，保留正式睡眠且拒绝过期撤销", async context => {
  const fixture = await observationHarness();
  context.after(fixture.close);
  const start = { id: "start", babyId: "baby-a", capturedAt: "2026-12-12T18:00", note: "只保留在正式记录",
    care: { kind: "sleep", sleepState: "asleep", sourceText: "睡着" } };
  fixture.store.push({ deviceId: "family", records: [{ kind: "entry", id: start.id, payload: start }] });
  const { token } = await fixture.pair();
  await fixture.call("/sync/observations", "POST", fixture.event(), token);
  const item = (await fixture.call("/sync/observations/candidates")).body.candidates[0];
  const path = `/sync/observations/candidates/${item.id}/resolve`;
  const saved = await fixture.call(path, "POST", { operationId: "save", version: 1, decision: "accept", care: {kind:"sleep",sleepState:"awake"} });
  assert.equal(saved.status, 200);
  fixture.advance(91 * 86_400_000);
  fixture.router.purge(Date.parse("2027-03-13T12:00:00Z"));
  const row = fixture.store.db.prepare("select * from observation_candidates where id=?").get(item.id);
  assert.equal(row?.before_json, null);
  assert.equal(row?.after_json, null);
  assert.equal((await fixture.call(path, "POST", { operationId: "undo", version: 2, decision: "undo" })).status, 409);
  assert.equal(fixture.store.botData().entries[0]?.care?.durationMinutes, 119);
});

test("同步写入被拒绝时事务回滚记录与候选", async () => {
  const h = await observationHarness(":memory:", true);
  try {
    const asleep = { id: "sleep", babyId: "baby-a", title: "睡着", note: "", capturedAt: "2026-12-12T18:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const result = await h.call(`/sync/observations/candidates/${item.id}/resolve`, "POST", { version: 1, operationId: "fail-write", decision: "accept", care: { kind: "sleep", sleepState: "awake" } });
    assert.equal(result.status, 409);
    assert.deepEqual(h.store.botData().entries, [asleep]);
    assert.equal(h.store.db.prepare("select count(*) as count from observation_operations").get()?.count, 0);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates[0].status, "pending");
  } finally { await h.close(); }
});

test("连续同类声音合并证据，乱序与重放不重复，已处理候选不被改变", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair({ room: "卧室" });
    const later = { ...h.event("later"), occurredAt: "2026-12-12T11:59:40Z" };
    await h.call("/sync/observations", "POST", later, token);
    await h.call("/sync/observations", "POST", h.event("early"), token);
    await h.call("/sync/observations", "POST", h.event("early"), token);
    let items = (await h.call("/sync/observations/candidates")).body.candidates;
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].evidence.map((e: { eventId: string }) => e.eventId), ["early", "later"]);
    assert.equal((await h.call(`/sync/observations/candidates/${items[0].id}/resolve`, "POST", { version: items[0].version, operationId: "ignore-sounds", decision: "ignore" })).status, 200);
    await h.call("/sync/observations", "POST", { ...h.event("new"), occurredAt: "2026-12-12T11:59:50Z" }, token);
    items = (await h.call("/sync/observations/candidates")).body.candidates;
    assert.equal(items.length, 1);
    assert.equal(items.find((item: { status: string }) => item.status === "ignored").evidence.length, 2);
    await h.call("/sync/observations", "POST", { ...h.event("different"), occurredAt: "2026-12-12T11:59:52Z", data: { sound: "other" } }, token);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 2);
  } finally { await h.close(); }
});

test("同宝宝两台设备 5 分钟内哭声合并为一条候选，处理后冷却 5 分钟不重复弹出", async () => {
  const h = await observationHarness();
  try {
    const mom = await h.pair({ name: "妈妈手机", babyId: "baby-a" });
    const dad = await h.pair({ name: "爸爸手机", babyId: "baby-a" });
    await h.call("/sync/observations", "POST", { ...h.event("m1"), occurredAt: "2026-12-12T11:50:00Z" }, mom.token);
    await h.call("/sync/observations", "POST", { ...h.event("d1"), occurredAt: "2026-12-12T11:53:00Z" }, dad.token);
    let items = (await h.call("/sync/observations/candidates")).body.candidates;
    assert.equal(items.length, 1);
    assert.equal(items[0].evidence.length, 2);
    assert.deepEqual(items[0].evidence.map((e: { deviceId: string }) => e.deviceId).sort(), [dad.device.id, mom.device.id].sort());

    const resolved = await h.call(`/sync/observations/candidates/${items[0].id}/resolve`, "POST", {
      version: items[0].version, operationId: "settle-cry", decision: "ignore",
    });
    assert.equal(resolved.status, 200);

    await h.call("/sync/observations", "POST", { ...h.event("d2"), occurredAt: "2026-12-12T11:56:00Z" }, dad.token);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 1);

    await h.call("/sync/observations", "POST", { ...h.event("m2"), occurredAt: "2026-12-12T11:59:30Z" }, mom.token);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 2);
  } finally { await h.close(); }
});

test("声音只能确认结束正在进行的睡眠，已结束不能产生第二次醒来", async () => {
  const h = await observationHarness();
  try {
    const finished = { id: "done", babyId: "baby-a", title: "睡眠", note: "", capturedAt: "2026-12-12T18:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep", durationMinutes: 60, sourceText: "" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: "done", payload: finished }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    assert.equal((await h.call(path, "POST", { version: 1, operationId: "bad-kind", decision: "accept", care: { kind: "temperature", temperatureC: 37.5 } })).status, 400);
    assert.equal((await h.call(path, "POST", { version: 1, operationId: "bad-ml", decision: "accept", care: { kind: "feeding", amountMl: 5000 } })).status, 400);
    assert.equal((await h.call(path, "POST", { version: 1, operationId: "bad-note", decision: "accept", care: { kind: "note", sourceText: "   " } })).status, 400);
    assert.equal((await h.call(path, "POST", { version: 1, operationId: "no-sleep", decision: "accept", care: { kind: "sleep", sleepState: "awake", sourceText: "" } })).status, 409);
    assert.equal(h.store.botData().entries.length, 1);
  } finally { await h.close(); }
});

test("声音候选支持落账为喂奶、换尿布或哭闹备注，防重复且支持无损撤销", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", { ...h.event("cry-feed"), occurredAt: "2026-12-12T10:00:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("cry-diaper"), occurredAt: "2026-12-12T10:30:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("cry-note"), occurredAt: "2026-12-12T11:00:00Z" }, token);
    const list = (await h.call("/sync/observations/candidates")).body.candidates as Array<{ id: string; version: number; evidence: Array<{ occurredAt: string }> }>;
    const byTime = new Map(list.map((c) => [c.evidence[0]!.occurredAt, c]));

    const feedItem = byTime.get("2026-12-12T10:00:00Z")!;
    const feedRes = await h.call(`/sync/observations/candidates/${feedItem.id}/resolve`, "POST", {
      version: feedItem.version, operationId: "feed-1", decision: "accept",
      care: { kind: "feeding", feedingMethod: "bottle-formula", amountMl: 120, sourceText: "饿了喝奶" },
    });
    assert.equal(feedRes.status, 200);
    const feedEntry = h.store.botData().entries.find((e) => e.id === feedRes.body.candidate.recordId);
    assert.equal(feedEntry?.care?.kind, "feeding");
    assert.equal(feedEntry?.care?.amountMl, 120);

    const diaperItem = byTime.get("2026-12-12T10:30:00Z")!;
    const diaperRes = await h.call(`/sync/observations/candidates/${diaperItem.id}/resolve`, "POST", {
      version: diaperItem.version, operationId: "diaper-1", decision: "accept",
      care: { kind: "diaper", diaper: "dirty", sourceText: "拉粑粑" },
    });
    assert.equal(diaperRes.status, 200);
    const diaperEntry = h.store.botData().entries.find((e) => e.id === diaperRes.body.candidate.recordId);
    assert.equal(diaperEntry?.care?.kind, "diaper");
    assert.equal(diaperEntry?.care?.diaper, "dirty");

    const noteItem = byTime.get("2026-12-12T11:00:00Z")!;
    const noteRes = await h.call(`/sync/observations/candidates/${noteItem.id}/resolve`, "POST", {
      version: noteItem.version, operationId: "note-1", decision: "accept",
      care: { kind: "note", sourceText: "肠胀气" },
    });
    assert.equal(noteRes.status, 200);
    const noteEntry = h.store.botData().entries.find((e) => e.id === noteRes.body.candidate.recordId);
    assert.equal(noteEntry?.care?.kind, "note");
    assert.equal(noteEntry?.note, "肠胀气");

    const undone = await h.call(`/sync/observations/candidates/${feedItem.id}/resolve`, "POST", {
      version: feedRes.body.candidate.version, operationId: "feed-undo", decision: "undo",
    });
    assert.equal(undone.status, 200);
    assert.equal(h.store.botData().entries.some((e) => e.id === feedRes.body.candidate.recordId), false);
    assert.equal(h.store.botData().entries.length, 2);
  } finally { await h.close(); }
});

test("声响候选不得跨已知缺口补齐睡眠", async context => {
  const fixture = await observationHarness();
  context.after(fixture.close);
  const asleep = { id: "asleep", babyId: "baby-a", capturedAt: "2026-12-12T18:00", care: { kind: "sleep", sleepState: "asleep" } };
  fixture.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
  const { token } = await fixture.pair();
  for (const time of ["10:00", "11:58"]) {
    const event = { ...fixture.event(time.replace(":", "")), occurredAt: `2026-12-12T${time}:00Z`, kind: "heartbeat", data: {} };
    await fixture.call("/sync/observations", "POST", event, token);
  }
  await fixture.call("/sync/observations", "POST", fixture.event(), token);
  const item = (await fixture.call("/sync/observations/candidates")).body.candidates[0];
  const reply = await fixture.call(`/sync/observations/candidates/${item.id}/resolve`, "POST", {
    version: item.version, operationId: "across-gap", decision: "accept", care: { kind: "sleep", sleepState: "awake" },
  });
  assert.equal(reply.status, 409);
  assert.match(reply.body.error, /缺口/);
  assert.deepEqual(fixture.store.botData().entries, [asleep]);
});

test("发现断线后拆开跨缺口的待核对声音", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    const heartbeat = (id: string, occurredAt: string) => ({ ...h.event(id), kind: "heartbeat", occurredAt, data: {} });
    await h.call("/sync/observations", "POST", { ...h.event("before"), occurredAt: "2026-12-12T11:57:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("after"), occurredAt: "2026-12-12T11:57:50Z" }, token);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 1);
    await h.call("/sync/observations", "POST", heartbeat("h1", "2026-12-12T11:54:50Z"), token);
    await h.call("/sync/observations", "POST", heartbeat("h2", "2026-12-12T11:58:00Z"), token);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 2);
  } finally { await h.close(); }
});

test("只有显式调整可以改变已绑定候选的宝宝", async () => {
  const h = await observationHarness();
  try {
    const asleep = { id: "sleep-b", babyId: "baby-b", title: "睡着", note: "", capturedAt: "2026-12-12T18:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    const body = { version: item.version, babyId: "baby-b", care: { kind: "sleep", sleepState: "awake", sourceText: "声音" } };
    assert.equal((await h.call(path, "POST", { ...body, operationId: "wrong-baby", decision: "accept" })).status, 409);
    assert.deepEqual(h.store.botData().entries, [asleep]);
    const adjusted = await h.call(path, "POST", { ...body, operationId: "adjust-baby", decision: "adjust" });
    assert.equal(adjusted.status, 200);
    assert.equal(adjusted.body.candidate.babyId, "baby-b");
    assert.equal(h.store.botData().entries[0]!.care?.durationMinutes, 119);
  } finally { await h.close(); }
});

test("拒绝无效或未来的确认时间", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    for (const [index, capturedAt] of ["2026-02-30T10:00", "2026-12-12T20:01"].entries()) {
      const result = await h.call(path, "POST", { version: item.version, operationId: `invalid-${index}`, decision: "adjust", capturedAt, care: { kind: "sleep", sleepState: "awake" } });
      assert.equal(result.status, 400);
    }
  } finally { await h.close(); }
});

test("事件时区的本地睡眠时长不受服务器夏令时影响", async () => {
  const h = await observationHarness();
  try {
    const asleep = { id: "dst", babyId: "baby-a", title: "睡着", note: "", capturedAt: "2026-03-08T01:30", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", { ...h.event(), occurredAt: "2026-03-07T19:30:00Z" }, token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const result = await h.call(`/sync/observations/candidates/${item.id}/resolve`, "POST", { version: item.version, operationId: "dst", decision: "accept", care: { kind: "sleep", sleepState: "awake" } });
    assert.equal(result.status, 200);
    assert.equal(h.store.botData().entries[0]!.care?.durationMinutes, 120);
  } finally { await h.close(); }
});

test("新声音不改写无关候选的证据关联", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", { ...h.event("old"), occurredAt: "2026-12-12T11:00:00Z" }, token);
    h.store.db.exec("create table changed_links (id text); create trigger count_link_deletion after delete on observation_candidate_events begin insert into changed_links values (old.event_id); end");
    await h.call("/sync/observations", "POST", h.event("new"), token);
    assert.equal(h.store.db.prepare("select count(*) as count from changed_links").get()?.count, 0);
    assert.equal((await h.call("/sync/observations/candidates")).body.candidates.length, 2);
  } finally { await h.close(); }
});

test("部分证据过期时保留新证据和待核对状态并更新版本", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event("old"), token);
    h.advance(91 * 86400000);
    await h.call("/sync/observations", "POST", { ...h.event("new"), occurredAt: "2026-12-12T11:59:30Z" }, token);
    const before = (await h.call("/sync/observations/candidates")).body.candidates[0];
    assert.equal(before.evidence.length, 2);
    await h.call("/sync/observations/cleanup", "POST", {});
    const after = (await h.call("/sync/observations/candidates")).body.candidates[0];
    assert.equal(after.status, "pending");
    assert.equal(after.version, before.version + 1);
    assert.deepEqual(after.evidence.map((event: { eventId: string }) => event.eventId), ["new"]);
  } finally { await h.close(); }
});

test("已删除的关联记录不能合并，撤销忽略不写入正式记录", async () => {
  const h = await observationHarness();
  try {
    const manual = { id: "manual", babyId: "baby-a", title: "醒来", note: "", capturedAt: "2026-12-12T19:59", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "awake" }, updatedAt: "2026-12-12T12:00:00Z" };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: manual.id, payload: manual }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: manual.id, deleted: true }] });
    assert.equal((await h.call(path, "POST", { version: item.version, operationId: "deleted", decision: "merge", recordId: manual.id, recordUpdatedAt: manual.updatedAt })).status, 409);
    const ignored = await h.call(path, "POST", { version: item.version, operationId: "ignore-deleted", decision: "ignore" });
    assert.equal(ignored.status, 200);
    assert.equal((await h.call(path, "POST", { version: ignored.body.candidate.version, operationId: "undo-ignore", decision: "undo" })).status, 200);
    assert.equal(h.store.botData().entries.length, 0);
  } finally { await h.close(); }
});

test("并发重放同一确认只更新一次，记录删除后不能撤销覆盖", async () => {
  const h = await observationHarness();
  try {
    const asleep = { id: "sleep", babyId: "baby-a", title: "睡着", note: "", capturedAt: "2026-12-12T18:00", tag: "", milestone: false, favorite: false, care: { kind: "sleep", sleepState: "asleep" } };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, payload: asleep }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", h.event(), token);
    const item = (await h.call("/sync/observations/candidates")).body.candidates[0];
    const path = `/sync/observations/candidates/${item.id}/resolve`;
    const body = { version: item.version, operationId: "same-confirm", decision: "accept", care: { kind: "sleep", sleepState: "awake" } };
    const results = await Promise.all(Array.from({ length: 5 }, () => h.call(path, "POST", body)));
    assert.ok(results.every((result) => result.status === 200));
    assert.ok(results.every((result) => JSON.stringify(result.body) === JSON.stringify(results[0]!.body)));
    assert.equal(h.store.botData().entries[0]!.care?.durationMinutes, 119);
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: asleep.id, deleted: true }] });
    assert.equal((await h.call(path, "POST", { version: results[0]!.body.candidate.version, operationId: "undo-deleted", decision: "undo" })).status, 409);
    assert.equal(h.store.botData().entries.length, 0);
  } finally { await h.close(); }
});

test("多段观察原子合并结算只生成一条记录，支持幂等重放、安全撤销与冲突回滚", async () => {
  const h = await observationHarness();
  try {
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", { ...h.event("b1"), occurredAt: "2026-12-12T10:00:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("b2"), occurredAt: "2026-12-12T10:12:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("b3"), occurredAt: "2026-12-12T10:25:00Z" }, token);
    const list = ((await h.call("/sync/observations/candidates")).body.candidates as Array<{ id: string; version: number; evidence: Array<{ occurredAt: string }> }>)
      .sort((a, b) => Date.parse(a.evidence[0]!.occurredAt) - Date.parse(b.evidence[0]!.occurredAt));
    assert.equal(list.length, 3);

    // 重复 ID 拒绝
    const dup = await h.call("/sync/observations/candidates/resolve-batch", "POST", {
      operationId: "batch-dup",
      items: [{ id: list[0]!.id, version: list[0]!.version }, { id: list[0]!.id, version: list[0]!.version }],
      decision: "ignore",
    });
    assert.equal(dup.status, 400);

    // 任一版本过期时整批原子回滚，不写入记录
    const stale = await h.call("/sync/observations/candidates/resolve-batch", "POST", {
      operationId: "batch-stale",
      items: [{ id: list[0]!.id, version: list[0]!.version }, { id: list[1]!.id, version: list[1]!.version + 9 }],
      decision: "accept",
      care: { kind: "note", sourceText: "闹觉（18:00–18:12，2 次，约 12 分钟）" },
    });
    assert.equal(stale.status, 409);
    assert.equal(h.store.botData().entries.length, 0);
    assert.ok((await h.call("/sync/observations/candidates")).body.candidates.every((item: { status: string }) => item.status === "pending"));

    // 正常合并为一条正式备注，幂等重放不重复写入
    const payload = {
      operationId: "batch-note-1",
      items: list.map((item) => ({ id: item.id, version: item.version })),
      decision: "accept",
      care: { kind: "note", sourceText: "闹觉（18:00–18:25，3 次，约 25 分钟）" },
    };
    const saved = await h.call("/sync/observations/candidates/resolve-batch", "POST", payload);
    assert.equal(saved.status, 200);
    assert.equal(h.store.botData().entries.length, 1);
    assert.equal(h.store.botData().entries[0]!.note, "闹觉（18:00–18:25，3 次，约 25 分钟）");
    assert.equal(saved.body.candidates.filter((c: { status: string }) => c.status === "accepted").length, 1);
    assert.equal(saved.body.candidates.filter((c: { status: string }) => c.status === "merged").length, 2);
    assert.deepEqual((await h.call("/sync/observations/candidates/resolve-batch", "POST", payload)).body, saved.body);
    assert.equal(h.store.botData().entries.length, 1);

    // 撤销从属候选不删除共享记录；撤销主候选安全删除记录
    const primary = saved.body.candidates.find((c: { status: string }) => c.status === "accepted");
    const secondary = saved.body.candidates.find((c: { status: string }) => c.status === "merged");
    const undoSecondary = await h.call(`/sync/observations/candidates/${secondary.id}/resolve`, "POST", {
      version: secondary.version, operationId: "undo-sec", decision: "undo",
    });
    assert.equal(undoSecondary.status, 200);
    assert.equal(h.store.botData().entries.length, 1);

    const undoPrimary = await h.call(`/sync/observations/candidates/${primary.id}/resolve`, "POST", {
      version: primary.version, operationId: "undo-pri", decision: "undo",
    });
    assert.equal(undoPrimary.status, 200);
    assert.equal(h.store.botData().entries.length, 0);
  } finally { await h.close(); }
});

test("批量关联手记与批量忽略，且到期清理同步清除批量重放中的证据正文", async () => {
  const h = await observationHarness();
  try {
    const manual = { id: "m-entry", babyId: "baby-a", title: "喂奶", note: "", capturedAt: "2026-12-12T18:10", tag: "喂奶", milestone: false, favorite: false, care: { kind: "feeding", amountMl: 120, sourceText: "奶" }, updatedAt: "2026-12-12T10:15:00Z" };
    h.store.push({ deviceId: "family", records: [{ kind: "entry", id: manual.id, payload: manual }] });
    const { token } = await h.pair();
    await h.call("/sync/observations", "POST", { ...h.event("lm1"), occurredAt: "2026-12-12T10:00:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("lm2"), occurredAt: "2026-12-12T10:20:00Z" }, token);
    const list = (await h.call("/sync/observations/candidates")).body.candidates as Array<{ id: string; version: number }>;

    const merged = await h.call("/sync/observations/candidates/resolve-batch", "POST", {
      operationId: "batch-merge-manual",
      items: list.map((item) => ({ id: item.id, version: item.version })),
      decision: "merge",
      babyId: "baby-a",
      recordId: manual.id,
      recordUpdatedAt: manual.updatedAt,
    });
    assert.equal(merged.status, 200);
    assert.ok(merged.body.candidates.every((c: { status: string; recordId: string }) => c.status === "merged" && c.recordId === manual.id));
    assert.equal(h.store.botData().entries.length, 1);

    await h.call("/sync/observations", "POST", { ...h.event("ig1"), occurredAt: "2026-12-12T11:00:00Z" }, token);
    await h.call("/sync/observations", "POST", { ...h.event("ig2"), occurredAt: "2026-12-12T11:15:00Z" }, token);
    const pending = ((await h.call("/sync/observations/candidates")).body.candidates as Array<{ id: string; version: number; status: string }>)
      .filter((item) => item.status === "pending");
    const igPayload = {
      operationId: "batch-ignore-privacy",
      items: pending.map((item) => ({ id: item.id, version: item.version })),
      decision: "ignore",
    };
    assert.equal((await h.call("/sync/observations/candidates/resolve-batch", "POST", igPayload)).status, 200);

    h.advance(91 * 86400000);
    await h.call("/sync/observations/cleanup", "POST", {});
    const replay = await h.call("/sync/observations/candidates/resolve-batch", "POST", igPayload);
    assert.equal(replay.status, 200);
    assert.ok(replay.body.candidates.every((c: { evidence: unknown[] }) => c.evidence.length === 0));
    assert.equal(h.store.db.prepare("select response from observation_operations where operation_id='batch-ignore-privacy'").get()?.response?.toString().includes("cry"), false);
  } finally { await h.close(); }
});
