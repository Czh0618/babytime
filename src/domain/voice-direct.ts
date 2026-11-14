import type { VoiceDraft } from "./care-types.ts";
import { validateVoiceDraft } from "./voice-parser.ts";

/** 只有本机规则的整批明确事实可直存；医疗和测量必须确认。 */
export function canDirectSaveVoice(drafts: VoiceDraft[], source: "local" | "ai"): boolean {
  return source === "local" && drafts.length > 0 && drafts.every(draft =>
    ["feeding", "sleep", "diaper", "note"].includes(draft.kind) &&
    !draft.needsTimeConfirmation && !validateVoiceDraft(draft));
}
