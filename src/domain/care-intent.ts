import type { CareKind } from "./care-types.ts";

const QUESTION = /[?？]|(?:吗|么|呢)\s*$|几点|几次|几回|多少|多久|多长|什么时候|啥时候|怎么样|如何|有没有|是不是|要不要|能不能|正常|算多|算少/;
const PLAN = /准备|打算|晚点|稍后|待会儿?|一会儿|明天|后天|等会儿?|计划|将要|还没|尚未|没有|未曾|拒绝|(?:没|不|未)(?:肯|愿意|想|要|再)?(?:喂|喝|吃|睡|醒|换|入睡)/;
const UNCERTAIN = /可能|也许|大概|好像|似乎|不确定|剩|还有|冲(?:了|调|泡)|泡(?:了|奶)|配(?:了|奶)/;
const EVENT = /喂|喝|吃奶|亲喂|吸奶|挤奶|辅食|睡着|入睡|睡了|睡的|醒|午睡|小睡|尿布|尿不湿|便便|拉臭|体重|身高|身长|头围|量了|称了|体温|发烧|发热|疫苗|接种|打针|药|℃/;

export function careIntent(text: string): "event" | "question" | "uncertain" | "other" {
  if (QUESTION.test(text)) return "question";
  if (PLAN.test(text) || UNCERTAIN.test(text)) return "uncertain";
  return EVENT.test(text) && !/奶奶/.test(text) ? "event" : "other";
}

export function writeDecision(text: string, kind: CareKind, needsTimeConfirmation: boolean): "reject" | "review" | "save" {
  const intent = careIntent(text);
  if (intent === "question" || PLAN.test(text)) return "reject";
  if (intent === "uncertain" || needsTimeConfirmation) return "review";
  if (kind === "note") return /^(?:记(?:录|下|一下)|备注)/.test(text.trim()) ? "save" : "review";
  if (intent !== "event" || ["temperature", "medicine", "vaccination", "measurement"].includes(kind)) return "review";
  return "save";
}
