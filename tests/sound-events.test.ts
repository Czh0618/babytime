import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CRY_GROUP_GAP_MS, SOUND_GROUP_GAP_MS, groupSoundEvents, soundGapMs,
} from "../src/domain/sound-events.ts";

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

test("哭声按 5 分钟聚合且支持同宝宝/同房间跨设备合并，其他声响保持 60 秒", () => {
  const cry = (eventId: string, minutes: number, deviceId = "mom", extra: Record<string, unknown> = {}) => ({
    eventId, deviceId, kind: "sound", bindingVersion: 1, babyId: "baby-a",
    occurredAt: new Date(Date.parse("2026-12-11T18:00:00Z") + minutes * 60_000).toISOString(),
    data: { sound: "cry" },
    ...extra,
  });
  const other = (eventId: string, minutes: number) => ({
    eventId, deviceId: "mom", kind: "sound", bindingVersion: 1, babyId: "baby-a",
    occurredAt: new Date(Date.parse("2026-12-11T18:00:00Z") + minutes * 60_000).toISOString(),
    data: { sound: "other" },
  });
  assert.equal(CRY_GROUP_GAP_MS, 5 * 60_000);
  assert.equal(SOUND_GROUP_GAP_MS, 60_000);

  const grouped = groupSoundEvents(
    [
      cry("c1", 0, "mom"),
      cry("c2", 3, "dad"),
      cry("c3", 7, "mom"),
      cry("c4", 13, "mom"),
      cry("c5", 1, "other-baby-phone", { babyId: "baby-b" }),
      cry("c6", 2, "mom", { bindingVersion: 2 }),
      other("o1", 0),
      other("o2", 2),
    ],
    undefined,
    [],
    { crossDeviceCry: true, gapFor: soundGapMs },
  );
  assert.deepEqual(
    grouped.map(group => group.map(item => item.eventId)),
    [["c1", "c2", "c3"], ["o1"], ["c5"], ["c6"], ["o2"], ["c4"]],
  );

  const roomGrouped = groupSoundEvents(
    [
      cry("r1", 0, "phone-a", { babyId: null, room: "卧室" }),
      cry("r2", 4, "phone-b", { babyId: null, room: "卧室" }),
      cry("r3", 4, "phone-c", { babyId: null, room: "客厅" }),
    ],
    undefined,
    [],
    { crossDeviceCry: true, gapFor: soundGapMs },
  );
  assert.deepEqual(roomGrouped.map(group => group.map(item => item.eventId)), [["r1", "r2"], ["r3"]]);
});
