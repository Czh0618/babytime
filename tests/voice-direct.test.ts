import { test } from "node:test";
import assert from "node:assert/strict";
import { canDirectSaveVoice } from "../src/domain/voice-direct.ts";
import { parseVoiceTranscript, validateVoiceDraft } from "../src/domain/voice-parser.ts";
import type { CareKind, VoiceDraft } from "../src/domain/care-types.ts";
const now = new Date("2026-11-14T10:00");
const examples: Record<CareKind, Partial<VoiceDraft>> = {
  feeding: { amountMl: 90, sourceText: "刚刚喂奶90毫升" }, sleep: { sleepState: "asleep", sourceText: "宝宝睡着了" },
  diaper: { diaper: "wet", sourceText: "尿布湿了" }, note: { sourceText: "宝宝很开心" },
  temperature: { temperatureC: 38.5 }, medicine: { medicineName: "原话药名" },
  vaccination: { vaccineCode: "HepB" }, measurement: { heightCm: 60 },
};
for (const kind of Object.keys(examples) as CareKind[]) test(`直存资格 ${kind}：合法、无效和待确认时间`, () => {
  const draft: VoiceDraft = { id:kind,kind,title:"记录",note:"",capturedAt:"2026-11-14T10:00",needsTimeConfirmation:false,sourceText:"原话",...examples[kind] };
  assert.equal(validateVoiceDraft(draft), null);
  const allowed = ["feeding","sleep","diaper","note"].includes(kind);
  assert.equal(canDirectSaveVoice([draft],"local"), allowed);
  assert.equal(canDirectSaveVoice([{...draft,title:""}],"local"), false);
  assert.equal(canDirectSaveVoice([{...draft,needsTimeConfirmation:true}],"local"), false);
  assert.equal(canDirectSaveVoice([draft],"ai"), false);
});
test("指定原话与混合批次不部分直存", () => {
  const feeding = parseVoiceTranscript("刚刚喂奶九十毫升", now);
  const temperature = parseVoiceTranscript("体温38度5", now);
  assert.equal(canDirectSaveVoice(feeding,"local"), true);
  assert.equal(canDirectSaveVoice(temperature,"local"), false);
  assert.equal(canDirectSaveVoice([...feeding,...temperature],"local"), false);
  assert.equal(canDirectSaveVoice([],"local"), false);
});

test("非照护行为、剩余量、冲奶、计划和问句不能直接保存", () => {
  for (const text of ["宝宝不喝奶90毫升", "换了衣服", "奶瓶里还有 90 毫升", "冲了 120 毫升奶", "待会喂奶，稍后换尿布", "宝宝睡着了吗？"])
    assert.equal(canDirectSaveVoice(parseVoiceTranscript(text, now), "local", { allowNotes: false }), false, text);
  assert.equal(canDirectSaveVoice(parseVoiceTranscript("刚刚喂奶九十毫升", now), "local", { allowNotes: false }), true);
});

test("缺少事件依据的照护草稿不能仅凭类型直存", () => {
  const [draft] = parseVoiceTranscript("刚刚喂奶90毫升", now);
  assert.equal(canDirectSaveVoice([{ ...draft!, sourceText: "原话" }], "local"), false);
  assert.equal(canDirectSaveVoice([{ ...draft!, sourceText: "换了尿布" }], "local"), false);
  assert.equal(canDirectSaveVoice([{ ...draft!, amountMl: 120 }], "local"), false);
});

test("语音快捷保存将解析为备注的内容留给家长核对", () => {
  const feeding = parseVoiceTranscript("刚刚喂奶九十毫升", now);
  const unrecognizedTemperature = parseVoiceTranscript("刚才测了耳温三十七点五度", now);
  assert.equal(unrecognizedTemperature[0]?.kind, "note");
  assert.equal(canDirectSaveVoice(feeding, "local", { allowNotes: false }), true);
  assert.equal(canDirectSaveVoice(unrecognizedTemperature, "local"), true);
  assert.equal(canDirectSaveVoice(unrecognizedTemperature, "local", { allowNotes: false }), false);
  assert.equal(canDirectSaveVoice([...feeding, ...unrecognizedTemperature], "local", { allowNotes: false }), false);
});
