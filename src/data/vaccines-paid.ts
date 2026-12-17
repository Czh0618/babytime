/**
 * 常见非免疫规划（自费）疫苗目录。
 *
 * 来源（2026-11-11 检索官方站点原文）：
 * - 广东省预防医学会《非免疫规划疫苗参考接种时间表》原文写明：「以上非免疫
 *   规划疫苗没有国家规定的接种程序，上述接种时间安排是参考疫苗使用说明书、
 *   广东省非免疫规划疫苗接种方案及被替代疫苗的免疫程序做出的安排，仅供参考
 *   ……请以当地接种门诊医生安排的时间为准！」
 * - 福建省卫生健康委员会《这 7 个自费疫苗花钱也得打》（2021-04-27）
 * - 广东省疾病预防控制中心《关于接种疫苗，我们有话说》（2024-04-25）
 *
 * 本目录只描述常见程序，**不参与日期推算**：同一支疫苗不同厂家的起始月龄与
 * 间隔不同（13 价肺炎有 2/4/6 与 3/4/5 两套、Hib 有 2 月龄与 3 月龄起步），
 * 硬推会算错日子。价格由各省招标后、接种门诊逐家公示，逐省逐厂家逐批次不同，
 * 因此不内置数字，由家长在接种记录里填实际花费。
 */

export interface PaidVaccineProgramReplacement {
  code: string;
  doses: readonly number[];
}

export interface PaidVaccine {
  id: string;
  name: string;
  /** 用于徽标与按钮的简短名称。 */
  shortName?: string;
  /** 预防什么，一句话。 */
  protects: string;
  /** 常见接种程序，仅作文字参考，不用于算日期。 */
  schedule: string;
  /** 常见剂次数，用于预填「第几剂」。 */
  doses: number;
  /** 替代关系或特别提示。 */
  note?: string;
  /** 完整接种该自费程序时，默认可替代的国家免疫规划剂次（具体以接种门诊为准）。 */
  replacesProgram?: readonly PaidVaccineProgramReplacement[];
  /** 同源或已涵盖的其他自费疫苗 id，用于目录内提示避免重复。 */
  replacesPaid?: readonly string[];
  /** 替代范围的简短人类可读说明。 */
  replacesSummary?: string;
  /** 识别手动输入或历史自费记录名称的正则。 */
  aliases?: RegExp;
}

export const PAID_VACCINES: readonly PaidVaccine[] = [
  {
    id: "pcv13",
    name: "13 价肺炎球菌多糖结合疫苗",
    protects: "肺炎球菌引起的肺炎、脑膜炎、败血症、中耳炎",
    schedule: "常见 2、4、6 月龄各 1 剂，12～15 月龄加强 1 剂",
    doses: 4,
    note: "部分厂家 3、4、5 月龄起步，间隔也不同；一般不建议与其他疫苗同时接种",
    aliases: /13\s*价肺炎|pcv\s*13/i,
  },
  {
    id: "ppv23",
    name: "23 价肺炎球菌多糖疫苗",
    protects: "肺炎球菌引起的感染，血清型覆盖更广",
    schedule: "2 岁以上高风险儿童，通常 1 剂",
    doses: 1,
    aliases: /23\s*价肺炎|ppv\s*23/i,
  },
  {
    id: "hib",
    name: "b 型流感嗜血杆菌疫苗（Hib）",
    shortName: "Hib 疫苗",
    protects: "Hib 引起的脑膜炎、肺炎、败血症",
    schedule: "常见 2、3、4 月龄各 1 剂，18 月龄加强 1 剂",
    doses: 4,
    note: "有的厂家 3 月龄起步；可用四联、五联疫苗替代",
    aliases: /(?:^|[^\w-])hib(?:$|[^\w-])|b\s*型流感嗜血杆菌/i,
  },
  {
    id: "dtap-ipv-hib",
    name: "五联疫苗（百白破-脊灰-Hib）",
    shortName: "五联疫苗",
    protects: "百白破、脊灰、Hib 三类一起覆盖，一针顶三针",
    schedule: "常见 2、3、4 月龄各 1 剂，18 月龄加强 1 剂",
    doses: 4,
    note: "接种后不必再打被替代的百白破、脊灰疫苗，中途不建议换回分开接种",
    replacesProgram: [
      { code: "DTaP", doses: [1, 2, 3, 4] },
      { code: "IPV", doses: [1, 2] },
      { code: "bOPV", doses: [1, 2] },
    ],
    replacesPaid: ["hib", "dtap-hib"],
    replacesSummary: "百白破第 1–4 剂、脊灰灭活第 1–2 剂与脊灰减毒第 1–2 剂（6 岁百白破第 5 剂仍保留）",
    aliases: /五联|dtap-?ipv-?hib/i,
  },
  {
    id: "dtap-hib",
    name: "四联疫苗（百白破-Hib）",
    shortName: "四联疫苗",
    protects: "百白破与 Hib",
    schedule: "常见 3、4、5 月龄各 1 剂，18 月龄加强 1 剂",
    doses: 4,
    note: "接种后不必再打被替代的百白破疫苗与 Hib",
    replacesProgram: [{ code: "DTaP", doses: [1, 2, 3, 4] }],
    replacesPaid: ["hib", "dtap-ipv-hib"],
    replacesSummary: "百白破第 1–4 剂（6 岁百白破第 5 剂仍保留）",
    aliases: /四联|dtap-?hib/i,
  },
  {
    id: "varicella",
    name: "水痘减毒活疫苗",
    shortName: "水痘疫苗",
    protects: "水痘",
    schedule: "12 月龄起 1 剂，建议 4 岁加强 1 剂",
    doses: 2,
    note: "部分地区按当地程序只接种 1 剂",
    aliases: /水痘/,
  },
  {
    id: "ev71",
    name: "肠道病毒 71 型灭活疫苗（手足口）",
    shortName: "手足口（EV71）",
    protects: "EV71 引起的重症手足口病",
    schedule: "6 月龄起 2 剂，间隔 1 个月",
    doses: 2,
    note: "越早接种越好，建议 1 周岁前完成",
    aliases: /ev\s*71|手足口|肠道病毒/i,
  },
  {
    id: "influenza",
    name: "流感疫苗",
    protects: "季节性流感及其并发症",
    schedule: "6 月龄起每年接种",
    doses: 1,
    note: "首次接种的 6 月龄～8 岁儿童可能需 2 剂、间隔 4 周；通常在每年 9 月至次年 3 月接种",
    aliases: /流感/,
  },
  {
    id: "rotavirus",
    name: "口服轮状病毒活疫苗",
    shortName: "轮状病毒",
    protects: "轮状病毒引起的婴幼儿腹泻",
    schedule: "单价：2 月龄起每年 1 剂；五价：6～12 周龄起 3 剂，间隔 4～10 周",
    doses: 3,
    note: "口服疫苗，单价与五价的程序不能互换，五价需在 32 周龄内完成",
    aliases: /轮状/,
  },
  {
    id: "mpsv-ac-conj",
    name: "A 群 C 群流脑多糖结合疫苗",
    shortName: "AC 结合流脑",
    protects: "A、C 群脑膜炎球菌",
    schedule: "各厂家程序不同，常见 3 月龄起",
    doses: 2,
    note: "接种后可替代免疫规划的 A 群流脑多糖疫苗，以门诊安排为准",
    replacesProgram: [{ code: "MPSV-A", doses: [1, 2] }],
    replacesSummary: "A 群流脑多糖疫苗第 1–2 剂",
    aliases: /a\s*群?\s*c\s*群?.*结合|ac\s*结合|流脑.*结合/i,
  },
  {
    id: "mpv-acyw135",
    name: "ACYW135 群脑膜炎球菌多糖疫苗",
    shortName: "ACYW135 流脑",
    protects: "A、C、Y、W135 群脑膜炎球菌",
    schedule: "常见 3 岁、6 岁各 1 剂",
    doses: 2,
    note: "可替代免疫规划的 A 群 C 群流脑多糖疫苗，以门诊安排为准",
    replacesProgram: [{ code: "MPSV-AC", doses: [1, 2] }],
    replacesSummary: "A 群 C 群流脑多糖疫苗第 1–2 剂",
    aliases: /acyw\s*135|四价流脑/i,
  },
];

export const PAID_VACCINE_BY_ID: Readonly<Record<string, PaidVaccine>> =
  Object.fromEntries(PAID_VACCINES.map((item) => [item.id, item]));

export const PAID_SUBSTITUTION_VACCINES: readonly PaidVaccine[] =
  PAID_VACCINES.filter((item) => Boolean(item.replacesProgram?.length));

export function paidVaccineLabel(item: PaidVaccine): string {
  return item.shortName ?? item.name;
}

export function matchPaidVaccine(
  name?: string,
  paidId?: string,
): PaidVaccine | undefined {
  if (paidId && PAID_VACCINE_BY_ID[paidId]) return PAID_VACCINE_BY_ID[paidId];
  const trimmed = name?.trim();
  if (!trimmed) return undefined;
  const exact = PAID_VACCINES.find(
    (item) => item.name === trimmed || item.shortName === trimmed,
  );
  if (exact) return exact;
  // 先匹配五联/四联等组合苗，避免“五联疫苗（百白破-脊灰-Hib）”被 Hib 正则抢走。
  const ordered = [
    ...PAID_SUBSTITUTION_VACCINES,
    ...PAID_VACCINES.filter((item) => !item.replacesProgram?.length),
  ];
  return ordered.find((item) => item.aliases?.test(trimmed));
}

export const PAID_VACCINE_SOURCE =
  "常见程序整理自广东省预防医学会非免疫规划疫苗参考接种时间表、广东省疾控中心与福建省卫生健康委员会科普，2026-11-11 核对。";

export const PAID_VACCINE_DISCLAIMER =
  "非免疫规划疫苗没有国家统一接种程序，各厂家与接种门诊安排不同，这里只列常见程序作参考，具体以疫苗说明书和接种门诊安排为准。";

/** 价格由各省招标、门诊公示，逐省逐厂家逐批次不同，因此不内置数字。 */
export const PAID_VACCINE_PRICE_HINT =
  "价格为各省招标后由接种门诊公示，同一支疫苗不同厂家差价很大（例如同一城市 13 价肺炎每剂 468～708 元），所以这里不写死数字：接种后把实际花费填进记录即可。";
