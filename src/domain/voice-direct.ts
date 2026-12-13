import type { VoiceDraft } from "./care-types.ts";
import { parseVoiceTranscript, validateVoiceDraft } from "./voice-parser.ts";
import { careIntent, writeDecision } from "./care-intent.ts";

const EVIDENCE_FIELDS = ["amountMl", "durationMinutes", "sleepState", "diaper", "feedingMethod", "breastSide", "leftMinutes", "rightMinutes", "feedingMinutes", "sleepKind", "food", "reaction"] as const;

function hasFieldEvidence(draft: VoiceDraft): boolean {
  return parseVoiceTranscript(draft.sourceText).some((parsed) =>
    parsed.kind === draft.kind && EVIDENCE_FIELDS.every((field) => draft[field] === undefined || draft[field] === parsed[field]));
}

/** 只有本机规则的整批明确事实可直存；医疗和测量必须确认。 */
export function canDirectSaveVoice(
  drafts: VoiceDraft[],
  source: "local" | "ai",
  { allowNotes = true } = {},
): boolean {
  return source === "local" && drafts.length > 0 && drafts.every(draft =>
    (["feeding", "sleep", "diaper"].includes(draft.kind) || (allowNotes && draft.kind === "note")) &&
    (writeDecision(draft.sourceText, draft.kind, draft.needsTimeConfirmation) === "save" ||
      (draft.kind === "note" && careIntent(draft.sourceText) === "other" && !draft.needsTimeConfirmation)) &&
    (draft.kind === "note" || hasFieldEvidence(draft)) &&
    !validateVoiceDraft(draft));
}
