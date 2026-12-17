<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import {
  Clapperboard,
  HardDrive,
  HeartPulse,
  LockKeyhole,
  NotebookPen,
  Mic,
  Plus,
  UserRound,
} from "@lucide/vue";
import TimeView from "./views/TimeView.vue";
import RecapView from "./views/RecapView.vue";
import FamilyView from "./views/FamilyView.vue";
import HealthView from "./views/HealthView.vue";
import ImportDialog from "./components/ImportDialog.vue";
import EntryEditor from "./components/EntryEditor.vue";
import EntryDetail from "./components/EntryDetail.vue";
import RecapPreview from "./components/RecapPreview.vue";
import ModalDialog from "./components/ModalDialog.vue";
import VoiceEntryDialog from "./components/VoiceEntryDialog.vue";
import VoiceEntryCard from "./components/VoiceEntryCard.vue";
import AiSettingsDialog from "./components/AiSettingsDialog.vue";
import SyncSettingsDialog from "./components/SyncSettingsDialog.vue";
import { refreshSyncState, syncState } from "./lib/sync-service";
import { refreshMediaSyncState } from "./lib/media-sync";
import BackupReminder from "./components/BackupReminder.vue";
import QuickLogCard from "./components/QuickLogCard.vue";
import AgentHome from "./components/AgentHome.vue";
import ReminderInbox from "./components/ReminderInbox.vue";
import ObservationInbox from "./components/ObservationInbox.vue";
import { careReminderState } from "./domain/timer";
import { homeMode, setHomeMode } from "./lib/home-mode";
import { LEGACY_PROFILE_ID } from "./domain/profiles";
import type { EditProposal } from "./domain/agent-edit";
import FirstRunGuide from "./components/FirstRunGuide.vue";
import TodayCareSummary from "./components/TodayCareSummary.vue";
import AgeGuideCard from "./components/AgeGuideCard.vue";
import VisitSummary from "./components/VisitSummary.vue";
import AnniversaryCard from "./components/AnniversaryCard.vue";
import HandoffCard from "./components/HandoffCard.vue";
import type { ParentActivity } from "./data/age-guides";
import type { VoiceDraft } from "./domain/care-types";
import {
  pauseTimer as pauseActiveTimer,
  resumeTimer as resumeActiveTimer,
  startTimer as createTimer,
  switchTimerSide,
  timerDraft,
  type ActiveTimer,
  type TimerSide,
} from "./domain/timer";
import { findLinkedVaccination, findLinkedVaccinationEntry } from "./domain/care-records";
import { voiceDraftToEntry } from "./domain/voice-parser";
import {
  manualSleepDraft,
  quickContext,
  repeatFeedingDraft,
  quickActionLabel,
  quickCareDraft,
  wakeUpCare,
  type QuickKind,
} from "./domain/quick";
import { resolveQuickLink } from "./domain/quick-link";
import { ongoingSleep } from "./domain/sleep";
import {
  ACTIVE_TIMER_STORAGE_KEY,
  readActiveTimers,
  writeActiveTimers,
} from "./lib/timer";
import { localDateTime } from "./domain/date";
import { ageOn } from "./domain/age";
import { useWorkspace } from "./lib/workspace";
import {
  aiAvailable,
  refreshAIStatus,
} from "./lib/ai-service";
import {
  ensurePersistenceRequested,
  initializePersistenceStatus,
} from "./lib/persistence";
import { shouldRemindBackup } from "./domain/backup-reminder";
import {
  defaultVaccinePlan,
  recordsForPaid,
  unlinkRecordFromPlan,
  type VaccineTask,
} from "./domain/vaccines";
import { matchPaidVaccine, paidVaccineLabel } from "./data/vaccines-paid";
import { measurementDraft } from "./domain/growth";
import { toggleMilestone } from "./domain/milestones";
import { buildVaccineIcs, icsFileName } from "./lib/ics";
import { downloadBlob } from "./lib/export";
import { buildVisitSummary } from "./domain/summary";
import { buildEntriesCsv } from "./lib/csv";
import { findAnniversary } from "./domain/anniversary";
import { buildHandoffSummary } from "./domain/handoff";
import { isNightTime } from "./domain/night";
import { exportLegacyRecords, exportRecap, exportRecords } from "./lib/export";
import type {
  BabyProfile,
  HealthCheckRecord,
  EntryDraft,
  GrowthEntry,
  MediaAsset,
  MediaSlotInput,
  Recap,
  RecapDraft,
  Tab,
  VaccinationRecord,
  VaccinePlan,
} from "./types";

type Overlay =
  | { kind: "reminders" }
  | { kind: "import" }
  | { kind: "voice"; text?: string }
  | { kind: "batchEdit"; ids: string[] }
  | {
      kind: "editor";
      entry?: GrowthEntry;
      initialDraft?: EntryDraft;
    }
  | { kind: "detail"; id: string }
  | { kind: "recap"; id: string }
  | { kind: "aiSettings" }
  | { kind: "syncSettings" }
  | {
      kind: "confirm";
      title: string;
      description: string;
      originalOption?: boolean;
      linkedOptionLabel?: string;
      confirmLabel?: string;
      success?: string;
      action: () => Promise<void>;
    };

const model = useWorkspace();
const {
  workspace,
  loading,
  storageError,
  importing,
  importProgress,
  hasDemo,
  stats,
  profiles,
  activeProfile,
  entries,
  media,
  recaps,
  vaccinations,
  milestones,
  healthChecks,
  warningSigns,
  vaccinePlan,
  unreferencedMediaCount,
} = model;
const tabs = [
  { id: "time", name: "今天", icon: NotebookPen },
  { id: "health", name: "健康", icon: HeartPulse },
  { id: "recap", name: "回顾", icon: Clapperboard },
  { id: "family", name: "我的", icon: UserRound },
] as const;
const currentTab = () =>
  tabs.some((tab) => tab.id === location.hash.slice(1))
    ? (location.hash.slice(1) as Tab)
    : "time";
const tab = ref<Tab>(currentTab());
const overlay = shallowRef<Overlay | null>(null);
const operations = ref(0);
const busy = computed(() => operations.value > 0 || importing.value);
const notice = ref("");
const failed = ref(false);
const formError = ref("");
const importErrors = ref<string[]>([]);
const importWarnings = ref<string[]>([]);
const originalChoice = ref(false);
const linkedChoice = ref(true);
const aiReady = computed(() => aiAvailable());
const backupDismissed = ref(false);
const lastBackupAt = ref<string | null>(null);
const contextNow = ref(new Date());
const quickState = computed(() => quickContext(entries.value, contextNow.value));
const night = ref(isNightTime(new Date()));
let nightTimer: ReturnType<typeof setInterval> | undefined;
function refreshNight() {
  contextNow.value = new Date();
  night.value = isNightTime(new Date());
}
const showBackupReminder = computed(() =>
  shouldRemindBackup({
    hasRecords: stats.value.entries > 0 || stats.value.media > 0,
    lastBackupAt: lastBackupAt.value,
    now: new Date(),
    dismissed: backupDismissed.value,
  }),
);

function refreshBackupState() {
  try {
    lastBackupAt.value = localStorage.getItem("babytime.lastBackupAt");
  } catch {
    lastBackupAt.value = null;
  }
}

function markBackupDone() {
  const stamp = new Date().toISOString();
  try {
    localStorage.setItem("babytime.lastBackupAt", stamp);
  } catch {
    // 隐私模式下写不进去，本次会话仍用内存里的值抑制提醒。
  }
  lastBackupAt.value = stamp;
}

const detail = computed(() => {
  const current = overlay.value;
  return current?.kind === "detail"
    ? workspace.value.entries.find((entry) => entry.id === current.id)
    : undefined;
});
const recap = computed(() => {
  const current = overlay.value;
  return current?.kind === "recap"
    ? workspace.value.recaps.find((item) => item.id === current.id)
    : undefined;
});
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function say(message: string, error = false) {
  notice.value = message;
  failed.value = error;
  clearTimeout(toastTimer);
  if (!error)
    toastTimer = setTimeout(() => {
      notice.value = "";
      failed.value = false;
    }, 5500);
}

function dismissNotice() {
  clearTimeout(toastTimer);
  notice.value = "";
  failed.value = false;
}

async function perform(action: () => Promise<unknown>, success = "") {
  operations.value++;
  formError.value = "";
  try {
    await action();
    if (success) say(success);
    void ensurePersistenceRequested();
    return true;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "这次没能保存，请再试一次。";
    formError.value = message;
    say(message, true);
    return false;
  } finally {
    operations.value--;
  }
}

function navigate(destination: Tab) {
  if (tab.value !== destination) location.hash = destination;
  tab.value = destination;
}
function consumeQuickLink() {
  if (location.hash === "#bot" && !loading.value && !busy.value) {
    history.replaceState(history.state, "", "#time");
    tab.value = "time";
    overlay.value = { kind: "reminders" };
    return;
  }
  const action = resolveQuickLink(location.hash, !loading.value && !storageError.value && !busy.value);
  if (!action) return;
  history.replaceState(history.state, "", action.nextHash);
  tab.value = "time";
  quickLog(action.kind);
}
function onHashChange() {
  tab.value = currentTab();
  visitOpen.value = false;
  if (!busy.value) {
    overlay.value = null;
    formError.value = "";
  }
  consumeQuickLink();
}
function openImport() {
  importErrors.value = [];
  importWarnings.value = [];
  formError.value = "";
  overlay.value = { kind: "import" };
}
function openVoice() {
  formError.value = "";
  overlay.value = { kind: "voice" };
}
function openVoiceWith(text?: string) {
  formError.value = "";
  overlay.value = { kind: "voice", text };
}
/** 每个宝宝各有一条计时；旧状态没有 babyId 时归当前宝宝。 */
const activeTimers = ref<ActiveTimer[]>(readActiveTimers());
const babyOfTimer = (timer: ActiveTimer) =>
  timer.babyId ?? activeProfile.value.id;
const currentTimer = computed(
  () =>
    activeTimers.value.find(
      (timer) => babyOfTimer(timer) === activeProfile.value.id,
    ) ?? null,
);

const reminders = computed(() => careReminderState(currentTimer.value, entries.value, syncState.value, contextNow.value));

async function reviewTimer() {
  setHomeMode("classic");
  await nextTick();
  document.querySelector(".timer-running")?.scrollIntoView({ block: "center" });
}

function putTimer(next: ActiveTimer) {
  const babyId = babyOfTimer(next);
  activeTimers.value = [
    ...activeTimers.value.filter((item) => babyOfTimer(item) !== babyId),
    next,
  ];
  writeActiveTimers(activeTimers.value);
}

function dropCurrentTimer() {
  const babyId = activeProfile.value.id;
  activeTimers.value = activeTimers.value.filter(
    (item) => babyOfTimer(item) !== babyId,
  );
  writeActiveTimers(activeTimers.value);
}

/** 计时只存开始时间，页面被杀掉后重新打开仍能算回原时长。 */
function startTimer(side: TimerSide = "left") {
  if (currentTimer.value) return;
  putTimer(createTimer(new Date(), side, activeProfile.value.id));
  say("已开始亲喂计时，可以随时换边。");
}

function switchTimer(side: TimerSide) {
  if (!currentTimer.value) return;
  putTimer(switchTimerSide(currentTimer.value, side, new Date()));
}

function pauseTimer() {
  if (!currentTimer.value) return;
  putTimer(pauseActiveTimer(currentTimer.value, new Date()));
}

function resumeTimer() {
  if (!currentTimer.value) return;
  putTimer(resumeActiveTimer(currentTimer.value, new Date()));
}

function syncTimersFromStorage(event: StorageEvent) {
  if (event.key !== ACTIVE_TIMER_STORAGE_KEY && event.key !== null) return;
  activeTimers.value = readActiveTimers();
}

/** 结束计时走现有确认流程：先给草稿，家长确认后按当前宝宝落库。 */
function finishTimer() {
  const timer = currentTimer.value;
  if (!timer) return;
  const draft = voiceDraftToEntry(
    timerDraft(timer, new Date()),
    `timer-${Date.now()}`,
  );
  dropCurrentTimer();
  formError.value = "";
  overlay.value = { kind: "editor", initialDraft: draft };
}

function cancelTimer() {
  if (!currentTimer.value) return;
  dropCurrentTimer();
  say("已放弃这次计时，没有生成记录。");
}

function readFlag(key: string) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string) {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // 隐私模式下每次都显示引导，不影响功能。
  }
}

const recentQuick = ref<{
  id: string;
  label: string;
  at: string;
  previousDraft?: EntryDraft;
  ids?: string[];
  editLabel?: string;
  undoMessage?: string;
} | null>(null);
let quickTimer: ReturnType<typeof setTimeout> | undefined;
const guideSeen = ref(readFlag("babytime.guideSeen"));
const showFirstRun = computed(
  () =>
    !loading.value &&
    !workspace.value.entries.length &&
    !hasDemo.value &&
    !guideSeen.value,
);

/** 一键快记：默认当前时间，记完可以立刻补充详情或撤销；点「醒来」可闭合进行中的睡眠。 */
function quickLog(kind: QuickKind, repeat = false) {
  const now = new Date();
  if (kind === "awake") {
    const sleeping = ongoingSleep(entries.value, now);
    if (sleeping && sleeping.care) {
      const previousDraft: EntryDraft = {
        title: sleeping.title,
        note: sleeping.note,
        capturedAt: sleeping.capturedAt,
        tag: sleeping.tag,
        milestone: sleeping.milestone,
        start: sleeping.start,
        end: sleeping.end,
        care: { ...sleeping.care },
        activityId: sleeping.activityId,
      };
      const updatedCare = wakeUpCare(sleeping.care, sleeping.capturedAt, now);
      void perform(async () => {
        await model.saveEntry(
          { ...previousDraft, care: updatedCare },
          sleeping,
        );
        recentQuick.value = {
          id: sleeping.id,
          label: `睡醒（共 ${updatedCare.durationMinutes} 分钟）`,
          at: localDateTime(now),
          previousDraft,
        };
        clearTimeout(quickTimer);
        quickTimer = setTimeout(() => (recentQuick.value = null), 12_000);
      });
      return;
    }
  }
  const draft = repeat && quickState.value.repeat
    ? repeatFeedingDraft(quickState.value.repeat, now) : quickCareDraft(kind, now);
  contextNow.value = now;
  void perform(async () => {
    const id = await model.addQuickEntry(draft);
    recentQuick.value = { id, label: quickActionLabel(kind), at: draft.capturedAt };
    clearTimeout(quickTimer);
    quickTimer = setTimeout(() => (recentQuick.value = null), 12_000);
  });
}

function undoQuick(id: string) {
  const batch = recentQuick.value?.ids;
  if (batch) {
    void perform(() => model.undoImport(batch), "已撤销这批语音记录。");
    recentQuick.value = null;
    clearTimeout(quickTimer);
    return;
  }
  const entry = workspace.value.entries.find((item) => item.id === id);
  const previousDraft =
    recentQuick.value?.id === id ? recentQuick.value.previousDraft : undefined;
  const undoMessage = recentQuick.value?.undoMessage ?? "已恢复为睡着状态。";
  recentQuick.value = null;
  clearTimeout(quickTimer);
  if (!entry) return;
  if (previousDraft) {
    void perform(
      () => model.saveEntry(previousDraft, entry),
      undoMessage,
    );
  } else {
    void perform(() => model.deleteEntry(entry), "已撤销这条快记。");
  }
}

function editQuick(id: string) {
  if (recentQuick.value?.ids && recentQuick.value.ids.length > 1) {
    overlay.value = { kind: "batchEdit", ids: recentQuick.value.ids };
    return;
  }
  const entry = workspace.value.entries.find((item) => item.id === id);
  recentQuick.value = null;
  clearTimeout(quickTimer);
  if (!entry) return;
  formError.value = "";
  overlay.value = { kind: "editor", entry };
}

function manualSleep(asleep: string, awake: string) {
  const draft = manualSleepDraft(asleep, awake, new Date());
  if (!draft) {
    say("请填写不同的入睡与醒来时间。", true);
    return;
  }
  void perform(async () => {
    const id = await model.addQuickEntry(draft);
    recentQuick.value = {
      id,
      label: `补记睡眠（${draft.care?.durationMinutes ?? 0} 分钟）`,
      at: draft.capturedAt,
    };
    clearTimeout(quickTimer);
    quickTimer = setTimeout(() => (recentQuick.value = null), 12_000);
  });
}

function dismissGuide() {
  guideSeen.value = true;
  writeFlag("babytime.guideSeen");
}

function openActivity(activity: ParentActivity) {
  formError.value = "";
  overlay.value = {
    kind: "editor",
    initialDraft: {
      title: activity.title,
      note: "",
      capturedAt: localDateTime(),
      tag: "亲子互动",
      milestone: false,
      activityId: activity.id,
    },
  };
}

/** P7.1：按记录里的顺序取回全部素材，第一张是封面。 */
function mediaListFor(ids?: string[]): MediaAsset[] {
  return (ids ?? [])
    .map((id) => workspace.value.media.find((media) => media.id === id))
    .filter((item): item is MediaAsset => Boolean(item));
}

/** 手动或开启后同步一轮；结果用一句话告诉家长，失败不影响本机记录。 */
async function syncNow(manual = false) {
  try {
    const outcome = await model.syncNow();
    if (!outcome || !manual && !outcome.kept && !outcome.removed) return;
    const parts = [`拉取 ${outcome.pulled} 项`, `推送 ${outcome.pushed} 项`];
    if (outcome.kept) parts.push(`${outcome.kept} 条两边都改过，保留了这台设备的版本`);
    if (outcome.removed) parts.push(`${outcome.removed} 条已在另一台设备删除`);
    say(`同步完成：${parts.join("，")}。`);
  } catch (error) {
    if (manual) say(error instanceof Error ? error.message : "同步失败。", true);
  }
}
function syncWhenVisible() {
  if (document.visibilityState === "visible") void syncNow();
}
const syncOnline = () => void syncNow();

function openAiSettings() {
  formError.value = "";
  overlay.value = { kind: "aiSettings" };
}

const lastImport = ref<string[]>([]);
async function undoImport() {
  if (await perform(() => model.undoImport(lastImport.value), "已撤销本次导入。")) lastImport.value = [];
}

async function importFiles(files: File[]) {
  importErrors.value = [];
  importWarnings.value = [];
  try {
    const result = await model.importFiles(files);
    importErrors.value = result.errors;
    importWarnings.value = result.warnings;
    if (result.count) {
      lastImport.value = result.entryIds;
      navigate("time");
      say(`已收进 ${result.days} 天的记录`);
      void ensurePersistenceRequested();
      if (!result.errors.length) overlay.value = null;
    }
  } catch (error) {
    importErrors.value = [
      error instanceof Error ? error.message : "素材暂时没能保存。",
    ];
  }
}

async function saveEntry(draft: EntryDraft, slots: MediaSlotInput[]) {
  const current = overlay.value;
  if (current?.kind !== "editor") return;
  if (
    await perform(
      () => model.saveEntry(draft, current.entry, slots),
      "已收进成长时光，你的修改已保留。",
    )
  ) {
    overlay.value = null;
    navigate("time");
  }
}

async function saveVoice(drafts: VoiceDraft[], batchId: string, direct = false) {
  let count = 0;
  const saved = await perform(async () => {
    count = await model.saveVoiceEntries(drafts, batchId);
  });
  if (saved) {
    overlay.value = null;
    navigate("time");
    if (direct && count) {
      const inputIds = new Set(drafts.map(draft => `${batchId}:${draft.id}`));
      const saved = entries.value.filter(entry => inputIds.has(entry.care?.inputId ?? ""));
      recentQuick.value = { id: saved[0]!.id, ids: saved.map(entry => entry.id), label: `${count} 条`, at: localDateTime(), editLabel: "修改" };
      clearTimeout(quickTimer);
      quickTimer = setTimeout(() => recentQuick.value = null, 12_000);
    } else say(count ? `已保存 ${count} 条照护记录。` : "这批照护记录已经保存。");
  }
  return saved;
}

/** 助手模式里家长确认过的修改：走和编辑窗口相同的保存，12 秒内可撤销回原样。 */
async function applyAgentEdit(proposal: EditProposal) {
  const saved = await perform(() => model.saveEntry(proposal.draft, proposal.entry));
  if (saved) {
    recentQuick.value = {
      id: proposal.entry.id,
      label: "修改",
      at: localDateTime(),
      previousDraft: proposal.previous,
      undoMessage: "已撤销这次修改。",
    };
    clearTimeout(quickTimer);
    quickTimer = setTimeout(() => (recentQuick.value = null), 12_000);
  }
  return saved;
}

async function createRecap(draft: RecapDraft) {
  let saved: Recap | undefined;
  if (
    await perform(async () => {
      saved = await model.createRecap(draft);
    }, "图文回顾已保存在本机。")
  )
    overlay.value = { kind: "recap", id: saved!.id };
}

function openConfirm(config: Omit<Extract<Overlay, { kind: "confirm" }>, "kind">) {
  originalChoice.value = false;
  linkedChoice.value = true;
  formError.value = "";
  overlay.value = { kind: "confirm", ...config };
}

function askDelete(entry: GrowthEntry) {
  const linked = findLinkedVaccination(entry, workspace.value.vaccinations ?? []);
  openConfirm({
    title: "删除这条成长记录？",
    description:
      "删除后会从时间轴和引用它的回顾中移除。默认保留原片；也可以只删掉这条记录独有的原片，其它记录还在用的会保留。",
    originalOption: Boolean(entry.mediaIds?.length),
    ...(linked
      ? {
          linkedOptionLabel: `同时撤销健康页对应的「${linked.name || linked.code} 第 ${linked.dose} 剂」接种记录`,
        }
      : {}),
    action: () =>
      model.deleteEntry(entry, originalChoice.value, Boolean(linked) && linkedChoice.value),
  });
}

function askClear() {
  openConfirm({
    title: "清空本机的全部时光？",
    description:
      "这会删除当前浏览器里的宝宝资料、原片、成长记录、回顾和助手对话，无法撤销。建议先在上方导出备份 JSON。开启了多设备同步时，本机的家庭密钥也会一并清除，服务器和家人设备上的记录不受影响。",
    action: async () => {
      await model.reset();
      navigate("time");
    },
  });
}

function askRestore(file: File) {
  openConfirm({
    title: "用备份覆盖当前记录？",
    description:
      "当前的宝宝资料、成长记录和回顾会被备份内容替换，无法撤销。如需保留，请先导出。",
    confirmLabel: "确认恢复",
    success: "",
    action: async () => {
      const missing = await model.restore(file);
      void syncNow();
      say(
        missing
          ? `已恢复记录，有 ${missing} 个素材缺少原片。可在记录的“编辑记录”中补回照片或视频。`
          : "已从备份恢复记录和原片。",
      );
      navigate("time");
    },
  });
}

async function downloadLegacyBackup() {
  const ok = await perform(async () => {
    const { name, missing } = await exportLegacyRecords(workspace.value);
    say(
      missing
        ? `已导出 ${name}，但其中有 ${missing} 个素材缺少原片。回退旧版本后可用它恢复当前宝宝的记录。`
        : `已导出 ${name}，可用于回退旧版本时恢复当前宝宝。`,
      missing > 0,
    );
  });
  if (ok) markBackupDone();
}

async function downloadBackup() {
  const ok = await perform(async () => {
    const missing = await exportRecords(workspace.value);
    say(
      missing
        ? `已导出备份，但有 ${missing} 个素材的原片不在本机（可能只在服务器上），未包含在文件中。打开这些照片的大图取回原片后，可重新备份。`
        : "已准备备份 JSON，包含记录和本机原片。",
      missing > 0,
    );
  });
  if (ok) markBackupDone();
}

function downloadVaccineEvent(task: VaccineTask) {
  const event = {
    code: task.code,
    name: task.name,
    dose: task.dose,
    dueDate: task.dueDate,
  };
  downloadBlob(
    new Blob([buildVaccineIcs(event)], { type: "text/calendar;charset=utf-8" }),
    icsFileName(event),
  );
  say("已生成日历文件，导入后会提前一天提醒。");
}

function addProfile(baby: BabyProfile) {
  void perform(async () => {
    await model.addProfile(baby);
  }, "已添加宝宝并切换过去，记录会分开保存。");
}

function askRemoveProfile(id: string) {
  const profile = profiles.value.find((item) => item.id === id);
  if (!profile) return;
  openConfirm({
    title: `删除「${profile.name}」的档案？`,
    description:
      "这会从这台设备移除该宝宝的资料、记录、接种与素材，并同步到家人的设备；另一个设备上的原片仍各自保留。至少保留一个宝宝档案。",
    confirmLabel: "确认删除",
    action: () => model.deleteProfile(id),
  });
}

function askDeleteRecap(id: string) {
  openConfirm({
    title: "删除这份回顾？",
    description: "只删除这份回顾，成长记录和原片会保留。",
    action: () => model.deleteRecap(id),
  });
}

function askCleanupMedia() {
  const count = unreferencedMediaCount.value;
  if (!count) return;
  openConfirm({
    title: `清理 ${count} 个未归档素材？`,
    description:
      "这些素材不在任何成长记录里，多来自删除记录时保留了原片。清理后会从本机和已开启同步的服务器移除，无法撤销。",
    confirmLabel: "确认清理",
    success: "已清理未归档素材。",
    action: async () => {
      await model.cleanupUnreferencedMedia();
    },
  });
}

function saveVaccinePlan(plan: VaccinePlan) {
  void perform(() => model.saveVaccinePlan(plan));
}

function addVaccination(record: Omit<VaccinationRecord, "id" | "createdAt">) {
  void perform(() => model.addVaccination(record), "接种记录已保存。");
}

function removeVaccination(id: string) {
  const record = (workspace.value.vaccinations ?? []).find((item) => item.id === id);
  const linked = record ? findLinkedVaccinationEntry(record, workspace.value.entries) : undefined;
  if (linked) {
    openConfirm({
      title: "撤销这剂接种记录？",
      description: "这剂接种来自记录录入，是否一并删除时间轴里对应的记录？",
      confirmLabel: "确认撤销",
      success: "已撤销这剂接种记录。",
      linkedOptionLabel: "同时删除时间轴对应的接种记录",
      action: () => model.removeVaccination(id, linkedChoice.value),
    });
    return;
  }
  if (record?.code === "custom") {
    const matchedPaid = matchPaidVaccine(record.name, record.paidId);
    const activeSubs = vaccinePlan.value.paidSubstitutions ?? [];
    const isLastForActiveSub = Boolean(
      matchedPaid &&
        activeSubs.includes(matchedPaid.id) &&
        recordsForPaid(vaccinations.value, matchedPaid.id).length <= 1,
    );
    const hasLinkedOverride = Object.values(vaccinePlan.value.doseOverrides ?? {}).some(
      (item) => item !== null && item.recordId === id,
    );
    if (isLastForActiveSub || hasLinkedOverride) {
      const paidName = matchedPaid ? paidVaccineLabel(matchedPaid) : record.name || "该自费疫苗";
      openConfirm({
        title: "删除这条自费疫苗记录？",
        description: isLastForActiveSub
          ? `这是当前最后一条「${paidName}」记录，是否同时取消「疫苗计划」里对应的自费替代标记？`
          : "这条记录已关联到「疫苗计划」中的单剂自费替代，是否同时解除关联？",
        confirmLabel: "确认删除",
        success: "已删除这条自费疫苗记录。",
        linkedOptionLabel: isLastForActiveSub
          ? `同时取消「疫苗计划」里的「${paidName}」替代`
          : "同时解除「疫苗计划」里的单剂替代关联",
        action: async () => {
          await model.removeVaccination(id);
          if (linkedChoice.value) {
            await model.saveVaccinePlan(
              unlinkRecordFromPlan(
                vaccinePlan.value,
                id,
                isLastForActiveSub && matchedPaid ? matchedPaid.id : undefined,
              ),
            );
          }
        },
      });
      return;
    }
  }
  void perform(() => model.removeVaccination(id), "已撤销这剂接种记录。");
}

function saveMeasurement(values: {
  weightKg?: number;
  heightCm?: number;
  headCm?: number;
}) {
  void perform(
    () => model.saveEntry(measurementDraft(values)),
    "已记下这次测量。",
  );
}

function toggleMilestoneKey(key: string) {
  const next = toggleMilestone(milestones.value, key);
  void perform(() => model.saveMilestones(next));
}

/** P8：体检完成记录 / 发育观察都存进当前宝宝档案，走同一条同步与备份链路。 */
function saveHealthChecks(records: Record<string, HealthCheckRecord>) {
  void perform(() => model.saveHealthChecks(records));
}

function saveWarningSigns(signs: Record<string, string>) {
  void perform(() => model.saveWarningSigns(signs));
}

const visitOpen = ref(false);
const anniversaryDismissed = ref(false);
const anniversary = computed(() =>
  findAnniversary(activeProfile.value, entries.value),
);
const handoff = computed(() =>
  buildHandoffSummary(entries.value, {
    name: activeProfile.value.name,
  }),
);
const ageMonths = computed(() => {
  const age = ageOn(activeProfile.value.birthDate);
  return age.valid ? age.months : undefined;
});
const visitSummary = computed(() =>
  buildVisitSummary(
    entries.value,
    activeProfile.value,
    vaccinations.value,
    vaccinePlan.value,
  ),
);

/** 切换当前宝宝只影响本机显示，不重载页面、也不进同步。 */
function switchBaby(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  clearTimeout(quickTimer);
  recentQuick.value = null;
  lastImport.value = [];
  anniversaryDismissed.value = false;
  void perform(() => model.switchProfile(id));
}

function printVisit() {
  window.print();
}

function exportCsv() {
  const name = activeProfile.value.name || "宝宝";
  downloadBlob(
    new Blob([buildEntriesCsv(entries.value)], {
      type: "text/csv;charset=utf-8",
    }),
    `${name}-照护记录.csv`,
  );
  say("已导出 CSV，可用 Excel 打开。");
}

async function confirmAction() {
  const current = overlay.value;
  if (
    current?.kind === "confirm" &&
    (await perform(current.action, current.success ?? "已完成清理。"))
  )
    overlay.value = null;
}

onMounted(() => {
  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("storage", syncTimersFromStorage);
  refreshAIStatus();
  refreshSyncState();
  refreshMediaSyncState();
  initializePersistenceStatus();
  refreshBackupState();
  document.addEventListener("visibilitychange", refreshNight);
  document.addEventListener("visibilitychange", syncWhenVisible);
  window.addEventListener("online", syncOnline);
  nightTimer = setInterval(refreshNight, 60_000);
  void model.load().then(() => {
    consumeQuickLink();
    return syncNow();
  });
});
onBeforeUnmount(() => {
  window.removeEventListener("hashchange", onHashChange);
  window.removeEventListener("storage", syncTimersFromStorage);
  document.removeEventListener("visibilitychange", refreshNight);
  document.removeEventListener("visibilitychange", syncWhenVisible);
  window.removeEventListener("online", syncOnline);
  clearInterval(nightTimer);
  clearTimeout(toastTimer);
  clearTimeout(quickTimer);
});
</script>

<template>
  <div
    class="app-shell"
    :data-app-state="loading ? 'loading' : storageError ? 'storage_error' : busy ? 'busy' : 'ready'"
    :data-overlay="overlay?.kind ?? (visitOpen ? 'visit' : 'none')"
  >
    <aside class="sidebar">
      <header class="brand">
        <a href="#time" class="wordmark" aria-label="BabyTime 宝宝时光首页"
          >babytime<span>宝宝时光</span></a
        ><button
          v-if="tab !== 'time'"
          class="button button-secondary mobile-record"
          type="button"
          :disabled="loading || busy || !!storageError"
          @click="openVoice"
        >
          <Mic :size="16" />语音记录
        </button>
        <button
          class="icon-button mobile-import"
          type="button"
          aria-label="导入照片或写文字"
          :disabled="loading || busy || !!storageError"
          @click="openImport"
        >
          <Plus :size="19" />
        </button>
      </header>
      <p class="desktop-subtitle">开口记下日常，<br />一起陪伴每一点长大。</p>
      <nav class="app-nav" aria-label="主导航">
        <a
          v-for="item in tabs"
          :key="item.id"
          :href="`#${item.id}`"
          :aria-current="tab === item.id ? 'page' : undefined"
          ><component :is="item.icon" :size="20" :stroke-width="1.6" /><span>{{
            item.name
          }}</span
          ></a
        >
      </nav>
      <button
        class="button button-primary sidebar-add"
        type="button"
        :disabled="loading || busy || !!storageError"
        @click="openVoice"
      >
        <Mic :size="17" />说一句记下来
      </button>
      <button
        class="button button-secondary sidebar-import"
        type="button"
        :disabled="loading || busy || !!storageError"
        @click="openImport"
      >
        <Plus :size="16" />照片或文字
      </button>
      <div class="sidebar-foot">
        <template v-if="!syncState.enabled">
          <span><HardDrive :size="14" />仅保存在当前浏览器</span
          ><span><LockKeyhole :size="14" />素材不自动上传</span>
        </template>
        <span v-else
          ><HardDrive :size="14" />保存在本机与你的同步服务器</span
        >
        <p>日子慢慢过，<br />你在悄悄长大。</p>
      </div>
    </aside>
    <main class="content" id="main-content">
      <div v-if="loading" class="loading-state">
        <span class="wordmark">babytime</span>
        <p>正在打开这本成长手记…</p>
      </div>
      <template v-else>
        <div v-if="storageError" class="error-box" role="alert">
          <strong>暂时无法使用本机存储</strong>
          <p>{{ storageError }}</p>
          <p>已有内容未被改动，请允许浏览器存储后刷新页面。</p>
        </div>
        <div v-if="profiles.length > 1" class="profile-switch">
          <label for="profile-select">当前宝宝</label>
          <select id="profile-select" :value="activeProfile.id" :disabled="busy" @change="switchBaby">
            <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
              {{ profile.name }}
            </option>
          </select>
        </div>
        <div v-if="hasDemo && tab !== 'family'" class="demo-banner">
          <span>当前包含示例记录，不是真实宝宝影像。</span
          ><button type="button" @click="navigate('family')">
            管理示例 <span aria-hidden="true">↗</span>
          </button>
        </div>
        <div
          v-if="notice"
          :class="['toast', { error: failed }]"
          :role="failed ? 'alert' : 'status'"
        >
          {{ notice }}
          <button v-if="failed" class="link-button" type="button" @click="dismissNotice">知道了</button>
        </div>
        <p v-if="lastImport.length" class="toast" role="status">已收进本次记录 <button class="link-button" :disabled="busy" @click="undoImport">撤销本次导入</button></p>
        <TimeView
          v-if="tab === 'time'"
          :baby="activeProfile"
          :entries="entries"
          :media="media"
          :night="night"
          :minimal="homeMode === 'agent'"
          @add="openImport"
          @demo="perform(model.loadDemo, '已加载示例，可随时在「我的」页清除。')"
          @favorite="(id) => perform(() => model.toggleFavorite(id))"
          @open="(entry) => (overlay = { kind: 'detail', id: entry.id })"
        >
          <template #today>
            <FirstRunGuide
              v-if="showFirstRun"
              :baby="activeProfile"
              :busy="busy"
              @voice="openVoice"
              @demo="perform(model.loadDemo, '已加载示例，可随时在「我的」页清除。')"
              @profile="
                (baby) =>
                  perform(() => model.saveProfile(baby), '宝宝资料已保存。')
              "
              @sync="overlay = { kind: 'syncSettings' }"
              @dismiss="dismissGuide"
            />
            <div class="home-mode" role="group" aria-label="今天页布局">
              <button type="button" :aria-pressed="homeMode === 'agent'" @click="setHomeMode('agent')">助手</button>
              <button type="button" :aria-pressed="homeMode === 'classic'" @click="setHomeMode('classic')">经典</button>
            </div>
            <div v-if="reminders.feeding || reminders.sleep" class="care-checks">
              <div v-if="reminders.feeding">
                <span>本机亲喂计时从 {{ reminders.feeding.startedAt.replace("T", " ") }} 开始，尚未结束。</span>
                <button type="button" class="button button-secondary" @click="reviewTimer">核对计时</button>
              </div>
              <div v-if="reminders.sleep">
                <template v-if="reminders.needsSync">
                  <span>有一条睡眠未结束，请先同步家人的记录。</span>
                  <button class="button button-secondary" type="button" :disabled="syncState.running"
                    @click="syncState.enabled ? syncNow(true) : overlay = { kind: 'syncSettings' }">
                    {{ syncState.enabled ? "立即同步" : "同步设置" }}
                  </button>
                </template>
                <template v-else>
                  <span>{{ reminders.sleep.capturedAt.replace("T", " ") }} 的睡眠还没有结束时间。</span>
                  <button type="button" class="button button-secondary" @click="overlay = { kind: 'detail', id: reminders.sleep.id }">核对睡眠</button>
                </template>
              </div>
            </div>
            <ObservationInbox v-if="syncState.enabled && activeProfile.id" :key="activeProfile.id"
              :baby-id="activeProfile.id" :profiles="profiles" :entries="workspace.entries" :sync="() => syncNow(false)" />
            <template v-if="homeMode === 'classic'">
              <QuickLogCard
                :key="activeProfile.id"
                :timer="currentTimer"
                :context="quickState"
                :recent="recentQuick"
                :night="night"
                @quick="quickLog"
                @repeat="quickLog('feeding', true)"
                @undo="undoQuick"
                @edit="editQuick"
                @manual-sleep="manualSleep"
                @start="startTimer"
                @switch="switchTimer"
                @pause="pauseTimer"
                @resume="resumeTimer"
                @finish="finishTimer"
                @cancel="cancelTimer"
              />
              <VoiceEntryCard @start="openVoice" />
            </template>
            <BackupReminder
              v-if="showBackupReminder"
              @export="downloadBackup"
              @dismiss="backupDismissed = true"
            />
            <AgentHome
              v-if="homeMode === 'agent'"
              :key="activeProfile.id"
              :profile-id="activeProfile.id ?? LEGACY_PROFILE_ID"
              :entries="entries"
              :age-months="ageMonths"
              :baby-name="activeProfile.name"
              :recent="recentQuick"
              :sync-enabled="syncState.enabled"
              :on-pull-sync="() => syncNow(false)"
              :save="(drafts, batchId) => saveVoice(drafts, batchId, true)"
              :apply-edit="applyAgentEdit"
              @voice="openVoiceWith"
              @classic="setHomeMode('classic')"
              @open="(entry) => (overlay = { kind: 'detail', id: entry.id })"
              @undo="undoQuick"
              @edit="editQuick"
            />
            <template v-else>
              <AnniversaryCard
                v-if="anniversary && !anniversaryDismissed"
                :key="activeProfile.id"
                :anniversary="anniversary"
                :ai-ready="aiReady"
                :baby-name="activeProfile.name"
                @dismiss="anniversaryDismissed = true"
              />
              <TodayCareSummary
                :entries="entries"
                :night="night"
                :age-months="ageMonths"
                @voice="openVoice"
                @open="(entry) => (overlay = { kind: 'detail', id: entry.id })"
              />
              <HandoffCard
                v-if="handoff"
                :summary="handoff"
                :ai-ready="aiReady"
                :baby-name="activeProfile.name"
              />
              <AgeGuideCard
                :baby="activeProfile"
                :milestones="milestones"
                @record="openActivity"
                @milestone="toggleMilestoneKey"
              />
            </template>
          </template>
        </TimeView>
        <RecapView
          v-else-if="tab === 'recap'"
          :key="activeProfile.id"
          :entries="entries"
          :media="media"
          :recaps="recaps"
          :busy="busy"
          :error="formError"
          :age-months="ageMonths"
          :ai-ready="aiReady"
          :baby-name="activeProfile.name"
          @create="createRecap"
          @open="(item) => (overlay = { kind: 'recap', id: item.id })"
          @download="
            (item) =>
              perform(
                () => exportRecap(item, workspace),
                '图文回顾已准备下载。',
              )
          "
          @remove="askDeleteRecap"
        />
        <HealthView
          v-else-if="tab === 'health'"
          :key="activeProfile.id"
          :baby="activeProfile"
          :plan="vaccinePlan"
          :records="vaccinations"
          :entries="entries"
          :milestones="milestones"
          :health-checks="healthChecks"
          :warning-signs="warningSigns"
          :busy="busy"
          :ai-ready="aiReady"
          @save-plan="saveVaccinePlan"
          @save-health-checks="saveHealthChecks"
          @save-warning-signs="saveWarningSigns"
          @add-record="addVaccination"
          @remove-record="removeVaccination"
          @calendar="downloadVaccineEvent"
          @measure="saveMeasurement"
          @visit="visitOpen = true"
          @csv="exportCsv"
        />
        <FamilyView
          v-else
          :key="activeProfile.id"
          :baby="activeProfile"
          :profiles="profiles"
          :stats="stats"
          :has-demo="hasDemo"
          :unreferenced-count="unreferencedMediaCount"
          :busy="busy"
          @save="
            (baby) => perform(() => model.saveProfile(baby), '宝宝资料已保存。')
          "
          @clear-demo="
            perform(model.clearDemo, '已移除示例，真实记录仍然保留。')
          "
          @add-profile="addProfile"
          @remove-profile="askRemoveProfile"
          @clear-data="askClear"
          @cleanup-media="askCleanupMedia"
          @restore-data="askRestore"
          @export-data="downloadBackup"
          @export-legacy="downloadLegacyBackup"
          @open-ai-settings="openAiSettings"
          @open-sync-settings="overlay = { kind: 'syncSettings' }"
          @sync-now="syncNow(true)"
        />
      </template>
    </main>
    <ReminderInbox v-if="overlay?.kind === 'reminders'" :profiles="profiles" :enabled="syncState.enabled" @close="overlay = null" />
    <VisitSummary
      v-if="visitOpen"
      :baby-name="activeProfile.name"
      :summary="visitSummary"
      @close="visitOpen = false"
      @print="printVisit"
      @csv="exportCsv"
    />
    <ImportDialog
      v-if="overlay?.kind === 'import'"
      :busy="busy"
      :progress="importProgress"
      :errors="importErrors"
      :warnings="importWarnings"
      @close="overlay = null"
      @import="importFiles"
      @manual="overlay = { kind: 'editor' }"
    />
    <ModalDialog v-if="overlay?.kind === 'batchEdit'" title="修改刚记下的记录" @close="overlay = null">
      <div class="batch-edit-list">
        <template v-for="id in overlay.ids" :key="id">
          <button v-if="entries.find(entry => entry.id === id)" class="button button-secondary full-width" @click="overlay = { kind: 'editor', entry: entries.find(entry => entry.id === id) }">
            {{ entries.find(entry => entry.id === id)?.title }}
          </button>
        </template>
      </div>
    </ModalDialog>
    <VoiceEntryDialog
      v-if="overlay?.kind === 'voice'"
      :busy="busy"
      :initial-text="overlay.text"
      :error="formError"
      @close="overlay = null"
      @save="saveVoice"
    />
    <AiSettingsDialog
      v-if="overlay?.kind === 'aiSettings'"
      @close="overlay = null"
      @saved="say('AI 服务已保存在本机，可以开始使用了。')"
    />
    <SyncSettingsDialog
      v-if="overlay?.kind === 'syncSettings'"
      @close="overlay = null"
      @saved="syncNow(true)"
    />
    <EntryEditor
      v-if="overlay?.kind === 'editor'"
      :entry="overlay.entry"
      :initial-draft="overlay.initialDraft"
      :media="mediaListFor(overlay.entry?.mediaIds)"
      :busy="busy"
      :save-error="formError"
      @close="overlay = null"
      @save="saveEntry"
    />
    <EntryDetail
      v-if="overlay?.kind === 'detail' && detail"
      :entry="detail"
      :media="mediaListFor(detail.mediaIds)"
      :busy="busy"
      @close="overlay = null"
      @edit="
        formError = '';
        overlay = { kind: 'editor', entry: detail };
      "
      @favorite="perform(() => model.toggleFavorite(detail!.id))"
      @remove="askDelete(detail)"
    />
    <RecapPreview
      v-if="overlay?.kind === 'recap' && recap"
      :recap="recap"
      :entries="entries"
      :media="media"
      :baby-name="activeProfile.name"
      :busy="busy"
      :error="formError"
      @close="overlay = null"
      @download="
        perform(() => exportRecap(recap!, workspace), '图文回顾已准备下载。')
      "
    />
    <ModalDialog
      v-if="overlay?.kind === 'confirm'"
      :title="overlay.title"
      :busy="busy"
      @close="overlay = null"
      ><p class="confirm-copy">{{ overlay.description }}</p>
      <label v-if="overlay.originalOption" class="check-field"
        ><input
          v-model="originalChoice"
          type="checkbox"
        />同时删除这条记录独有的原片</label
      >
      <label v-if="overlay.linkedOptionLabel" class="check-field"
        ><input
          v-model="linkedChoice"
          type="checkbox"
        />{{ overlay.linkedOptionLabel }}</label
      >
      <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>
      <div class="confirm-actions">
        <button
          class="button button-secondary"
          type="button"
          :disabled="busy"
          @click="overlay = null"
        >
          先保留</button
        ><button
          class="button button-danger"
          type="button"
          :disabled="busy"
          @click="confirmAction"
        >
          {{ busy ? "正在处理…" : (overlay.confirmLabel ?? "确认删除") }}
        </button>
      </div></ModalDialog
    >
  </div>
</template>
