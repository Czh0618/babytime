import { test } from "node:test";
import assert from "node:assert/strict";
import { canDirectSaveVoice } from "../src/domain/voice-direct.ts";
import { parseVoiceTranscript, validateVoiceDraft } from "../src/domain/voice-parser.ts";
import type { CareKind, VoiceDraft } from "../src/domain/care-types.ts";
const now = new Date("2026-11-14T10:00");
const examples: Record<CareKind, Partial<VoiceDraft>> = {
  feeding: { amountMl: 90 }, sleep: { sleepState: "asleep" }, diaper: { diaper: "wet" }, note: {},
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

test("语音快捷保存将解析为备注的内容留给家长核对", () => {
  const feeding = parseVoiceTranscript("刚刚喂奶九十毫升", now);
  const unrecognizedTemperature = parseVoiceTranscript("刚才测了耳温三十七点五度", now);
  assert.equal(unrecognizedTemperature[0]?.kind, "note");
  assert.equal(canDirectSaveVoice(feeding, "local", { allowNotes: false }), true);
  assert.equal(canDirectSaveVoice(unrecognizedTemperature, "local"), true);
  assert.equal(canDirectSaveVoice(unrecognizedTemperature, "local", { allowNotes: false }), false);
  assert.equal(canDirectSaveVoice([...feeding, ...unrecognizedTemperature], "local", { allowNotes: false }), false);
});
