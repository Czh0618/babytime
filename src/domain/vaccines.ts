import {
  HEPB_SPECIAL_DOSES,
  VACCINES_2026,
  VACCINE_BY_CODE,
  type VaccineDoseSpec,
  type VaccineSpec,
} from "../data/vaccines-2026.ts";
import {
  PAID_SUBSTITUTION_VACCINES,
  PAID_VACCINE_BY_ID,
  matchPaidVaccine,
  paidVaccineLabel,
  type PaidVaccine,
} from "../data/vaccines-paid.ts";
import type {
  BabyProfile,
  VaccinationRecord,
  VaccinePlan,
  VaccineSubstitution,
} from "../types.ts";
import { localDate } from "./date.ts";

/**
 * 疫苗日程：全部由静态程序 + 生日推算，确定性计算，不经过 AI。
 * 「6 月龄」按自然月加 6 处理，月末顺延到当月最后一天。
 */

export type VaccineStatus =
  | "done"
  | "substituted"
  | "due-soon"
  | "overdue"
  | "upcoming";

export const SOON_DAYS = 30;

const EXCLUSIVE_SUBSTITUTION_GROUPS: ReadonlyArray<readonly string[]> = [
  ["dtap-ipv-hib", "dtap-hib"],
];

export function doseKey(code: string, dose: number): string {
  return `${code}:${dose}`;
}

export function recordsForPaid(
  records: VaccinationRecord[],
  paidId: string,
): VaccinationRecord[] {
  return records.filter(
    (record) =>
      record.code === "custom" &&
      matchPaidVaccine(record.name, record.paidId)?.id === paidId,
  );
}

export function paidCoverageBy(
  plan: VaccinePlan,
  records: VaccinationRecord[],
): Record<string, PaidVaccine> {
  const activeIds = new Set(plan.paidSubstitutions ?? []);
  const sources: PaidVaccine[] = [];
  const seen = new Set<string>();
  const addSource = (paid: PaidVaccine | undefined) => {
    if (!paid || !paid.replacesPaid?.length || seen.has(paid.id)) return;
    seen.add(paid.id);
    sources.push(paid);
  };
  for (const id of activeIds) addSource(PAID_VACCINE_BY_ID[id]);
  for (const record of records) {
    if (record.code !== "custom") continue;
    addSource(matchPaidVaccine(record.name, record.paidId));
  }
  const covered: Record<string, PaidVaccine> = {};
  for (const source of sources) {
    for (const targetId of source.replacesPaid ?? []) {
      if (targetId === source.id || activeIds.has(targetId) || covered[targetId])
        continue;
      covered[targetId] = source;
    }
  }
  return covered;
}

export function substitutablePaidVaccines(
  code: string,
  dose: number,
): PaidVaccine[] {
  return PAID_SUBSTITUTION_VACCINES.filter((paid) =>
    paid.replacesProgram?.some(
      (entry) => entry.code === code && entry.doses.includes(dose),
    ),
  );
}

function planCoversDose(plan: VaccinePlan, code: string, dose: number): boolean {
  for (const paidId of plan.paidSubstitutions ?? []) {
    const paid = PAID_VACCINE_BY_ID[paidId];
    if (
      paid?.replacesProgram?.some(
        (entry) => entry.code === code && entry.doses.includes(dose),
      )
    )
      return true;
  }
  return false;
}

export function normalizeVaccinePlan(plan: VaccinePlan): VaccinePlan {
  const paidSubstitutions = [
    ...new Set(
      (plan.paidSubstitutions ?? []).filter(
        (id) => typeof id === "string" && id.trim().length > 0,
      ),
    ),
  ];
  const doseOverrides: Record<string, VaccineSubstitution | null> = {};
  for (const [key, value] of Object.entries(plan.doseOverrides ?? {})) {
    if (!key) continue;
    if (value === null) {
      doseOverrides[key] = null;
    } else if (value && typeof value.label === "string" && value.label.trim()) {
      doseOverrides[key] = {
        label: value.label.trim(),
        ...(value.paidId ? { paidId: value.paidId } : {}),
        ...(value.recordId ? { recordId: value.recordId } : {}),
      };
    }
  }
  return {
    specialProgram: Boolean(plan.specialProgram),
    choices: { ...plan.choices },
    ...(paidSubstitutions.length ? { paidSubstitutions } : {}),
    ...(Object.keys(doseOverrides).length ? { doseOverrides } : {}),
  };
}

export function applyPaidSubstitution(
  plan: VaccinePlan,
  paidId: string,
  enabled: boolean,
): VaccinePlan {
  const nextSubs = new Set(plan.paidSubstitutions ?? []);
  const nextOverrides: Record<string, VaccineSubstitution | null> = {
    ...(plan.doseOverrides ?? {}),
  };
  if (enabled) {
    for (const group of EXCLUSIVE_SUBSTITUTION_GROUPS) {
      if (group.includes(paidId)) {
        for (const other of group) {
          if (other !== paidId) nextSubs.delete(other);
        }
      }
    }
    nextSubs.add(paidId);
    const paid = PAID_VACCINE_BY_ID[paidId];
    for (const entry of paid?.replacesProgram ?? []) {
      for (const dose of entry.doses) {
        const key = doseKey(entry.code, dose);
        if (nextOverrides[key] === null) delete nextOverrides[key];
      }
    }
  } else {
    nextSubs.delete(paidId);
    const paid = PAID_VACCINE_BY_ID[paidId];
    for (const entry of paid?.replacesProgram ?? []) {
      for (const dose of entry.doses) {
        const key = doseKey(entry.code, dose);
        if (nextOverrides[key] === null) delete nextOverrides[key];
      }
    }
  }
  return normalizeVaccinePlan({
    ...plan,
    paidSubstitutions: [...nextSubs],
    doseOverrides: nextOverrides,
  });
}

export function setDoseOverride(
  plan: VaccinePlan,
  code: string,
  dose: number,
  override: VaccineSubstitution | null | undefined,
): VaccinePlan {
  const key = doseKey(code, dose);
  const nextOverrides: Record<string, VaccineSubstitution | null> = {
    ...(plan.doseOverrides ?? {}),
  };
  if (override === undefined) {
    delete nextOverrides[key];
  } else if (override === null) {
    if (planCoversDose(plan, code, dose)) nextOverrides[key] = null;
    else delete nextOverrides[key];
  } else {
    nextOverrides[key] = { ...override };
  }
  return normalizeVaccinePlan({ ...plan, doseOverrides: nextOverrides });
}

export function unlinkRecordFromPlan(
  plan: VaccinePlan,
  recordId: string,
  disablePaidId?: string,
): VaccinePlan {
  const nextOverrides: Record<string, VaccineSubstitution | null> = {};
  for (const [key, value] of Object.entries(plan.doseOverrides ?? {})) {
    if (value && value.recordId === recordId) continue;
    nextOverrides[key] = value;
  }
  let next: VaccinePlan = normalizeVaccinePlan({
    ...plan,
    doseOverrides: nextOverrides,
  });
  if (disablePaidId) next = applyPaidSubstitution(next, disablePaidId, false);
  return next;
}

export function addMonths(date: string, months: number): string {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  const target = new Date(year!, month! - 1 + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day!, lastDay));
  return localDate(target);
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  const target = new Date(year!, month! - 1, day! + days);
  return localDate(target);
}

export function dosesFor(
  spec: VaccineSpec,
  specialProgram = false,
): readonly VaccineDoseSpec[] {
  return spec.code === "HepB" && specialProgram
    ? HEPB_SPECIAL_DOSES
    : spec.doses;
}

/** 算出这支疫苗每一剂的应种日期。 */
export function doseDates(
  spec: VaccineSpec,
  birthDate: string,
  specialProgram = false,
): Array<{ dose: number; dueDate: string; note?: string }> {
  const result: Array<{ dose: number; dueDate: string; note?: string }> = [];
  let previous: string | undefined;
  for (const item of dosesFor(spec, specialProgram)) {
    let due: string;
    if (item.monthsAfterPrevious !== undefined && previous)
      due = addMonths(previous, item.monthsAfterPrevious);
    else if (item.daysAfterPrevious !== undefined && previous)
      due = addDays(previous, item.daysAfterPrevious);
    else due = addMonths(birthDate, item.months);
    result.push({ dose: item.dose, dueDate: due, note: item.note });
    previous = due;
  }
  return result;
}

export interface VaccineTaskSubstitution {
  paidId?: string;
  label: string;
  recordId?: string;
  source: "plan" | "dose";
  linkedCount?: number;
  expectedDoses?: number;
}

export interface VaccineTask {
  code: string;
  name: string;
  dose: number;
  dueDate: string;
  status: VaccineStatus;
  note?: string;
  /** 二选一还没选时，提示家长先确定用哪一支。 */
  pendingChoice?: boolean;
  record?: VaccinationRecord;
  substitution?: VaccineTaskSubstitution;
}

export function recordFor(
  records: VaccinationRecord[],
  code: string,
  dose: number,
): VaccinationRecord | undefined {
  return records.find((item) => item.code === code && item.dose === dose);
}

export function substitutionForDose(
  plan: VaccinePlan,
  records: VaccinationRecord[],
  code: string,
  dose: number,
): VaccineTaskSubstitution | undefined {
  const key = doseKey(code, dose);
  const overrides = plan.doseOverrides;
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
    const entry = overrides[key];
    if (entry === null || entry === undefined) return undefined;
    const paid = entry.paidId ? PAID_VACCINE_BY_ID[entry.paidId] : undefined;
    return {
      ...entry,
      source: "dose",
      ...(paid
        ? {
            linkedCount: recordsForPaid(records, paid.id).length,
            expectedDoses: paid.doses,
          }
        : {}),
    };
  }
  for (const paidId of plan.paidSubstitutions ?? []) {
    const paid = PAID_VACCINE_BY_ID[paidId];
    if (
      paid?.replacesProgram?.some(
        (entry) => entry.code === code && entry.doses.includes(dose),
      )
    ) {
      return {
        paidId: paid.id,
        label: paidVaccineLabel(paid),
        source: "plan",
        linkedCount: recordsForPaid(records, paid.id).length,
        expectedDoses: paid.doses,
      };
    }
  }
  return undefined;
}

export function statusFor(
  dueDate: string,
  record: VaccinationRecord | undefined,
  today = localDate(),
  substitution?: VaccineTaskSubstitution,
): VaccineStatus {
  if (record) return "done";
  if (substitution) return "substituted";
  if (dueDate < today) return "overdue";
  if (dueDate <= addDays(today, SOON_DAYS)) return "due-soon";
  return "upcoming";
}

export const STATUS_LABELS: Record<VaccineStatus, string> = {
  done: "已接种",
  substituted: "自费替代",
  "due-soon": "即将到期",
  overdue: "已过期未种",
  upcoming: "未到时间",
};

/** 当前需要显示的程序疫苗：排除不适用性别，二选一按家长选择收敛。 */
export function visibleVaccines(
  profile: BabyProfile,
  plan: VaccinePlan,
): VaccineSpec[] {
  return VACCINES_2026.filter((spec) => {
    if (spec.femaleOnly && profile.sex !== "female") return false;
    if (spec.group === "je" && plan.choices.je && plan.choices.je !== spec.code)
      return false;
    if (
      spec.group === "hepatitis-a" &&
      plan.choices.hepa &&
      plan.choices.hepa !== spec.code
    )
      return false;
    return true;
  });
}

export function vaccineTasks(
  profile: BabyProfile,
  plan: VaccinePlan,
  records: VaccinationRecord[],
  today = localDate(),
): VaccineTask[] {
  if (!profile.birthDate) return [];
  const tasks: VaccineTask[] = [];
  for (const spec of visibleVaccines(profile, plan)) {
    const pendingChoice = Boolean(
      spec.group === "je"
        ? !plan.choices.je
        : spec.group === "hepatitis-a"
          ? !plan.choices.hepa
          : false,
    );
    for (const item of doseDates(spec, profile.birthDate, plan.specialProgram)) {
      const record = recordFor(records, spec.code, item.dose);
      const substitution = record
        ? undefined
        : substitutionForDose(plan, records, spec.code, item.dose);
      tasks.push({
        code: spec.code,
        name: spec.name,
        dose: item.dose,
        dueDate: item.dueDate,
        status: statusFor(item.dueDate, record, today, substitution),
        note: item.note,
        pendingChoice,
        record,
        ...(substitution ? { substitution } : {}),
      });
    }
  }
  return tasks.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

export interface VaccineSummary {
  overdue: number;
  dueSoon: number;
  done: number;
  substituted: number;
  total: number;
}

export function summarizeVaccines(tasks: VaccineTask[]): VaccineSummary {
  return {
    overdue: tasks.filter((item) => item.status === "overdue").length,
    dueSoon: tasks.filter((item) => item.status === "due-soon").length,
    done: tasks.filter((item) => item.status === "done").length,
    substituted: tasks.filter((item) => item.status === "substituted").length,
    total: tasks.length,
  };
}

/** 语音说「打了百白破」时，关联到这支疫苗下一剂未种的剂次。 */
export function nextDose(
  records: VaccinationRecord[],
  code: string,
  specialProgram = false,
): number | undefined {
  const spec = VACCINE_BY_CODE[code];
  if (!spec) return undefined;
  for (const item of dosesFor(spec, specialProgram))
    if (!recordFor(records, code, item.dose)) return item.dose;
  return undefined;
}

/**
 * P8.6.1：到目标日期按国家免疫规划应种、但本机没有接种记录的剂次。
 * 只看应种日期不晚于该日期的剂次；二选一还没选时两组都列出并标「待选」，
 * 乙肝特殊程序沿用计划里的开关；已标记由自费疫苗替代的剂次不列为缺剂次。
 * 各省增加的疫苗不在程序里，应用无从得知。
 */
export interface SchoolCheckItem {
  code: string;
  name: string;
  dose: number;
  dueDate: string;
  pendingChoice?: boolean;
}

export interface SubstitutedCheckGroup {
  label: string;
  paidId?: string;
  doseCount: number;
  linkedCount?: number;
  expectedDoses?: number;
}

export interface SubstitutedCheckSummary {
  totalDoses: number;
  groups: SubstitutedCheckGroup[];
}

export function pendingVaccinesOn(
  profile: BabyProfile,
  plan: VaccinePlan,
  records: VaccinationRecord[],
  targetDate = localDate(),
): SchoolCheckItem[] {
  if (!profile.birthDate) return [];
  const items: SchoolCheckItem[] = [];
  for (const spec of visibleVaccines(profile, plan)) {
    const pendingChoice = Boolean(
      spec.group === "je"
        ? !plan.choices.je
        : spec.group === "hepatitis-a"
          ? !plan.choices.hepa
          : false,
    );
    for (const dose of doseDates(spec, profile.birthDate, plan.specialProgram)) {
      if (dose.dueDate > targetDate) continue;
      if (recordFor(records, spec.code, dose.dose)) continue;
      if (substitutionForDose(plan, records, spec.code, dose.dose)) continue;
      items.push({
        code: spec.code,
        name: spec.name,
        dose: dose.dose,
        dueDate: dose.dueDate,
        ...(pendingChoice ? { pendingChoice: true } : {}),
      });
    }
  }
  return items.sort(
    (a, b) =>
      a.dueDate.localeCompare(b.dueDate) ||
      a.code.localeCompare(b.code) ||
      a.dose - b.dose,
  );
}

export function substitutedVaccinesOn(
  profile: BabyProfile,
  plan: VaccinePlan,
  records: VaccinationRecord[],
  targetDate = localDate(),
): SubstitutedCheckSummary {
  if (!profile.birthDate) return { totalDoses: 0, groups: [] };
  const map = new Map<string, SubstitutedCheckGroup>();
  let totalDoses = 0;
  for (const spec of visibleVaccines(profile, plan)) {
    for (const dose of doseDates(spec, profile.birthDate, plan.specialProgram)) {
      if (dose.dueDate > targetDate) continue;
      if (recordFor(records, spec.code, dose.dose)) continue;
      const sub = substitutionForDose(plan, records, spec.code, dose.dose);
      if (!sub) continue;
      totalDoses += 1;
      const groupKey = sub.paidId ?? sub.label;
      const existing = map.get(groupKey);
      if (existing) {
        existing.doseCount += 1;
      } else {
        map.set(groupKey, {
          label: sub.label,
          ...(sub.paidId ? { paidId: sub.paidId } : {}),
          doseCount: 1,
          ...(sub.linkedCount !== undefined
            ? { linkedCount: sub.linkedCount, expectedDoses: sub.expectedDoses }
            : {}),
        });
      }
    }
  }
  return { totalDoses, groups: [...map.values()] };
}

export function defaultVaccinePlan(): VaccinePlan {
  return { specialProgram: false, choices: {} };
}
