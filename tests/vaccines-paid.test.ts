import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyWorkspace } from "../src/domain/seed.ts";
import { parseBackup } from "../src/domain/workspace-schema.ts";
import {
  PAID_VACCINES,
  PAID_VACCINE_DISCLAIMER,
  PAID_VACCINE_PRICE_HINT,
  PAID_VACCINE_SOURCE,
  matchPaidVaccine,
} from "../src/data/vaccines-paid.ts";
import {
  VACCINE_CAUTIONS,
  VACCINE_CAUTIONS_DISCLAIMER,
  VACCINE_CAUTIONS_SOURCE,
} from "../src/data/vaccine-cautions.ts";
import {
  applyPaidSubstitution,
  defaultVaccinePlan,
  paidCoverageBy,
  pendingVaccinesOn,
  setDoseOverride,
  substitutedVaccinesOn,
  summarizeVaccines,
  unlinkRecordFromPlan,
  vaccineTasks,
} from "../src/domain/vaccines.ts";
import { buildVisitSummary } from "../src/domain/summary.ts";
import type { BabyProfile, VaccinationRecord } from "../src/types.ts";

test("自费疫苗目录：id 唯一、字段齐全、剂次数为正", () => {
  assert.ok(PAID_VACCINES.length >= 8, "目录至少要覆盖常见几支自费疫苗");
  const ids = new Set<string>();
  for (const item of PAID_VACCINES) {
    assert.ok(!ids.has(item.id), `id 重复：${item.id}`);
    ids.add(item.id);
    assert.ok(item.name.trim().length > 0, `${item.id} 缺名称`);
    assert.ok(item.protects.trim().length > 0, `${item.id} 缺预防说明`);
    assert.ok(item.schedule.trim().length > 0, `${item.id} 缺程序说明`);
    assert.ok(
      Number.isInteger(item.doses) && item.doses >= 1,
      `${item.id} 剂次数不对`,
    );
  }
});

test("自费目录不写死价格，只留边界说明与来源", () => {
  for (const item of PAID_VACCINES)
    assert.doesNotMatch(
      `${item.name}${item.schedule}${item.note ?? ""}`,
      /元/,
      `${item.id} 不该内置价格`,
    );
  assert.match(PAID_VACCINE_DISCLAIMER, /没有国家统一接种程序/);
  assert.match(PAID_VACCINE_SOURCE, /2026-11-11/);
  assert.match(PAID_VACCINE_PRICE_HINT, /门诊/);
});

test("接种注意事项三组都有内容，并标明来源与免责说明", () => {
  assert.ok(VACCINE_CAUTIONS.before.length >= 3);
  assert.ok(VACCINE_CAUTIONS.after.length >= 3);
  assert.ok(VACCINE_CAUTIONS.seekCare.length >= 2);
  assert.ok(
    VACCINE_CAUTIONS.after.some((line) => line.includes("30 分钟")),
    "接种后留观 30 分钟是官方科普的固定表述，不该丢",
  );
  assert.match(VACCINE_CAUTIONS_SOURCE, /疾控/);
  assert.match(VACCINE_CAUTIONS_SOURCE, /2026-11-11/);
  assert.match(VACCINE_CAUTIONS_DISCLAIMER, /接种门诊/);
});

test("接种记录的花费字段随备份往返，非法值被拒", () => {
  const workspace = emptyWorkspace();
  workspace.vaccinations = [
    {
      id: "v1",
      code: "custom",
      name: "13 价肺炎球菌多糖结合疫苗",
      dose: 1,
      date: "2026-11-01",
      cost: 618,
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
      deviceId: "dev-a",
    },
  ];
  const restored = parseBackup(JSON.stringify(workspace));
  assert.equal(restored.vaccinations?.[0]?.cost, 618);

  const noCost = emptyWorkspace();
  noCost.vaccinations = [{ ...workspace.vaccinations[0]!, cost: undefined }];
  assert.equal(
    parseBackup(JSON.stringify(noCost)).vaccinations?.[0]?.cost,
    undefined,
    "不填花费的老记录仍然有效",
  );

  const bad = emptyWorkspace();
  bad.vaccinations = [
    { ...workspace.vaccinations[0]!, cost: "618" as unknown as number },
  ];
  assert.throws(
    () => parseBackup(JSON.stringify(bad)),
    /字段缺失、类型错误/,
    "花费必须是数字",
  );
});

test("自费疫苗名称与别名识别：五联/四联/流脑不被 Hib 误抢", () => {
  assert.equal(matchPaidVaccine("五联疫苗（百白破-脊灰-Hib）")?.id, "dtap-ipv-hib");
  assert.equal(matchPaidVaccine("今天打了五联")?.id, "dtap-ipv-hib");
  assert.equal(matchPaidVaccine("四联疫苗")?.id, "dtap-hib");
  assert.equal(matchPaidVaccine("Hib")?.id, "hib");
  assert.equal(matchPaidVaccine("AC结合流脑")?.id, "mpsv-ac-conj");
  assert.equal(matchPaidVaccine("ACYW135流脑")?.id, "mpv-acyw135");
});

test("五联/四联/流脑替代方案：替代对应规划剂次，保留 6 岁百白破第 5 剂，支持互斥与单剂恢复", () => {
  const baby: BabyProfile = { name: "小满", birthDate: "2025-01-01", sex: "male" };
  const paidRecord: VaccinationRecord = {
    id: "paid-1",
    code: "custom",
    paidId: "dtap-ipv-hib",
    name: "五联疫苗（百白破-脊灰-Hib）",
    dose: 1,
    date: "2025-03-01",
    createdAt: "2025-03-01T10:00:00Z",
  };

  let plan = applyPaidSubstitution(defaultVaccinePlan(), "dtap-ipv-hib", true);
  const tasks = vaccineTasks(baby, plan, [paidRecord], "2026-12-17");
  const statusOf = (code: string, dose: number) =>
    tasks.find((item) => item.code === code && item.dose === dose);

  for (const dose of [1, 2, 3, 4]) {
    const task = statusOf("DTaP", dose);
    assert.equal(task?.status, "substituted");
    assert.equal(task?.substitution?.label, "五联疫苗");
    assert.equal(task?.substitution?.linkedCount, 1);
    assert.equal(task?.substitution?.expectedDoses, 4);
  }
  assert.equal(statusOf("DTaP", 5)?.status, "upcoming", "6 岁百白破第 5 剂保留");
  assert.equal(statusOf("IPV", 1)?.status, "substituted");
  assert.equal(statusOf("IPV", 2)?.status, "substituted");
  assert.equal(statusOf("bOPV", 1)?.status, "substituted");
  assert.equal(statusOf("bOPV", 2)?.status, "substituted");

  const summary = summarizeVaccines(tasks);
  assert.equal(summary.substituted, 8);

  // 单剂恢复 bOPV 第 2 剂（应对个别门诊要求）
  const restoredPlan = setDoseOverride(plan, "bOPV", 2, null);
  const restoredTasks = vaccineTasks(baby, restoredPlan, [paidRecord], "2029-06-01");
  assert.equal(
    restoredTasks.find((item) => item.code === "bOPV" && item.dose === 2)?.status,
    "overdue",
  );
  assert.equal(
    restoredTasks.find((item) => item.code === "bOPV" && item.dose === 1)?.status,
    "substituted",
  );

  // 五联与四联互斥
  const quadPlan = applyPaidSubstitution(plan, "dtap-hib", true);
  assert.deepEqual(quadPlan.paidSubstitutions, ["dtap-hib"]);
  const quadTasks = vaccineTasks(baby, quadPlan, [], "2026-12-17");
  assert.equal(
    quadTasks.find((item) => item.code === "DTaP" && item.dose === 1)?.status,
    "substituted",
  );
  assert.equal(
    quadTasks.find((item) => item.code === "IPV" && item.dose === 1)?.status,
    "overdue",
  );

  // 流脑两支自费替代可同时启用
  plan = applyPaidSubstitution(plan, "mpsv-ac-conj", true);
  plan = applyPaidSubstitution(plan, "mpv-acyw135", true);
  const menTasks = vaccineTasks(baby, plan, [paidRecord], "2026-12-17");
  assert.equal(menTasks.find((t) => t.code === "MPSV-A" && t.dose === 1)?.status, "substituted");
  assert.equal(menTasks.find((t) => t.code === "MPSV-A" && t.dose === 2)?.status, "substituted");
  assert.equal(menTasks.find((t) => t.code === "MPSV-AC" && t.dose === 1)?.status, "substituted");
  assert.equal(menTasks.find((t) => t.code === "MPSV-AC" && t.dose === 2)?.status, "substituted");
});

test("自费目录覆盖、单剂关联、入托核对与就诊摘要同步排除替代剂次", () => {
  const baby: BabyProfile = { name: "小满", birthDate: "2025-01-01", sex: "male" };
  const paidRecord: VaccinationRecord = {
    id: "paid-5in1",
    code: "custom",
    paidId: "dtap-ipv-hib",
    name: "五联疫苗（百白破-脊灰-Hib）",
    dose: 1,
    date: "2025-03-01",
    createdAt: "2025-03-01T10:00:00Z",
  };
  const plan = applyPaidSubstitution(defaultVaccinePlan(), "dtap-ipv-hib", true);

  // 自费目录里 Hib 与四联标记为已含于五联
  const coverage = paidCoverageBy(plan, [paidRecord]);
  assert.equal(coverage.hib?.id, "dtap-ipv-hib");
  assert.equal(coverage["dtap-hib"]?.id, "dtap-ipv-hib");
  assert.equal(coverage["dtap-ipv-hib"], undefined);

  // 入托入学核对不列被替代的剂次，并在摘要中列出说明
  const pending = pendingVaccinesOn(baby, plan, [paidRecord], "2026-12-17");
  assert.equal(pending.some((item) => item.code === "DTaP" && item.dose <= 4), false);
  assert.equal(pending.some((item) => item.code === "IPV"), false);
  assert.equal(pending.some((item) => item.code === "bOPV" && item.dose === 1), false);
  const subSummary = substitutedVaccinesOn(baby, plan, [paidRecord], "2026-12-17");
  assert.equal(subSummary.totalDoses, 7, "到 2026-12-17 为止应种的 DTaP 1-4、IPV 1-2、bOPV 1 共 7 剂");
  assert.equal(subSummary.groups[0]?.label, "五联疫苗");
  assert.equal(subSummary.groups[0]?.linkedCount, 1);

  // 就诊摘要包含自费替代计数且待办不含被替代剂次
  const visit = buildVisitSummary([], baby, [paidRecord], plan, new Date(2026, 11, 17, 12, 0));
  assert.equal(visit.vaccines.substituted, 8);
  assert.deepEqual(visit.vaccines.substitutedLabels, ["五联疫苗"]);
  assert.equal(visit.vaccines.upcoming.some((item) => item.name.includes("百白破")), false);

  // 单剂关联与删除解除
  const dosePlan = setDoseOverride(defaultVaccinePlan(), "DTaP", 1, {
    label: "五联疫苗",
    paidId: "dtap-ipv-hib",
    recordId: "paid-5in1",
  });
  const unlinked = unlinkRecordFromPlan(dosePlan, "paid-5in1");
  assert.equal(unlinked.doseOverrides, undefined);
});

test("自费替代计划与 paidId 随备份往返，非法值被拒；健康页中自费疫苗紧跟疫苗计划下方", () => {
  const workspace = emptyWorkspace();
  workspace.profiles[0]!.vaccinePlan = {
    specialProgram: false,
    choices: {},
    paidSubstitutions: ["dtap-ipv-hib"],
    doseOverrides: {
      "bOPV:2": null,
      "MPSV-A:1": { label: "AC 结合流脑", paidId: "mpsv-ac-conj", recordId: "v2" },
    },
  };
  workspace.vaccinations = [
    {
      id: "v2",
      code: "custom",
      paidId: "mpsv-ac-conj",
      name: "A 群 C 群流脑多糖结合疫苗",
      dose: 1,
      date: "2026-06-01",
      createdAt: "2026-06-01T00:00:00Z",
      updatedAt: "2026-06-01T00:00:00Z",
      deviceId: "dev-a",
    },
  ];
  const restored = parseBackup(JSON.stringify(workspace));
  assert.deepEqual(
    ("profiles" in restored ? restored.profiles[0]!.vaccinePlan : undefined)?.paidSubstitutions,
    ["dtap-ipv-hib"],
  );
  assert.equal(
    ("profiles" in restored ? restored.profiles[0]!.vaccinePlan : undefined)?.doseOverrides?.["bOPV:2"],
    null,
  );
  assert.equal(restored.vaccinations?.[0]?.paidId, "mpsv-ac-conj");

  const badOverride = emptyWorkspace();
  badOverride.profiles[0]!.vaccinePlan = {
    specialProgram: false,
    choices: {},
    doseOverrides: { "DTaP:1": { label: "" } },
  };
  assert.throws(
    () => parseBackup(JSON.stringify(badOverride)),
    /字段缺失、类型错误/,
    "空 label 的替代覆盖必须被拒",
  );

  const healthView = readFileSync(
    new URL("../src/views/HealthView.vue", import.meta.url),
    "utf8",
  );
  const planIndex = healthView.indexOf('title="疫苗计划"');
  const paidIndex = healthView.indexOf('title="自费疫苗"');
  const checkIndex = healthView.indexOf('title="体检日程"');
  assert.ok(planIndex >= 0 && paidIndex > planIndex && checkIndex > paidIndex, "自费疫苗紧跟在疫苗计划下方");
});
