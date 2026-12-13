import { test } from "node:test";
import assert from "node:assert/strict";
import { groupSoundEvents } from "../src/domain/sound-events.ts";

const sound = (eventId: string, seconds: number, deviceId = "room") => ({
  eventId, deviceId, kind: "sound", bindingVersion: 1,
  occurredAt: new Date(Date.parse("2026-12-11T18:13Z") + seconds * 1000).toISOString(),
});

test("同一来源的相邻声音按发生时间归组，重放不重复，阈值外另起一段", () => {
  const events = [sound("end", 121), sound("start", 0), sound("mid", 60), sound("start", 0)];
  const groups = groupSoundEvents(events, 60_000);
  assert.deepEqual(groups.map(group => group.map(event => event.eventId)), [["start", "mid"], ["end"]]);
  assert.deepEqual(groupSoundEvents(events.reverse(), 60_000), groups);
});

test("不同设备、绑定、事件类型和中断时段的声音不合并", () => {
  const events = [sound("first", 0), sound("first", 2, "other"), { ...sound("rebound", 3), bindingVersion: 2 },
    { ...sound("movement", 4), kind: "activity" }, sound("second", 10)];
  assert.equal(groupSoundEvents(events, 60_000).length, 4);
  assert.equal(groupSoundEvents(events, 60_000, [{ deviceId: "room", from: sound("gap", 6).occurredAt, to: sound("up", 8).occurredAt }]).length, 5);
});
