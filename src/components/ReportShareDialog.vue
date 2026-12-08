<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { Download, RefreshCw, Share2 } from "@lucide/vue";
import type { CareReport } from "../domain/care-report";
import { downloadBlob } from "../lib/export";
import { blobToDataUrl } from "../lib/media";
import { canShareReportCard, renderReportCard, reportCardFileName, saveReportCard, shareReportCard, usesPhotoLibrarySave } from "../lib/report-card";
import ModalDialog from "./ModalDialog.vue";

const props = defineProps<{ report: CareReport }>();
const emit = defineEmits<{ close: [] }>();
const file = shallowRef<File>();
const previewUrl = ref("");
const previewImage = ref<HTMLImageElement>();
const preferPhotos = usesPhotoLibrarySave();
const loading = ref(true);
const sharing = ref(false);
const error = ref("");
const info = ref("");
let renderSeq = 0;

const supportsShare = computed(() => Boolean(file.value && canShareReportCard(file.value)));
const imageDescription = computed(() => [
  `${props.report.babyName}的${props.report.title}，${props.report.from}至${props.report.to}`,
  `记录覆盖 ${props.report.recordedDays} / ${props.report.totalDays} 天`,
  ...props.report.metrics.map((metric) => `${metric.label}：${metric.value}${metric.detail ? `，${metric.detail}` : ""}`),
  ...props.report.highlights,
  props.report.footnote,
].join("。"));

function releasePreview() {
  previewUrl.value = "";
  file.value = undefined;
}

async function prepare() {
  const seq = ++renderSeq;
  const report = props.report;
  releasePreview();
  loading.value = true;
  error.value = "";
  info.value = "";
  try {
    const blob = await renderReportCard(report);
    if (seq !== renderSeq) return;
    const prepared = new File([blob], reportCardFileName(report), { type: "image/png" });
    const dataUrl = await blobToDataUrl(prepared);
    if (seq !== renderSeq) return;
    file.value = prepared;
    previewUrl.value = dataUrl;
  } catch {
    if (seq === renderSeq) error.value = "分享图片生成失败，请重新生成。";
  } finally {
    if (seq === renderSeq) loading.value = false;
  }
}

async function share() {
  if (!file.value || sharing.value) return;
  sharing.value = true;
  error.value = "";
  info.value = "";
  try {
    const result = await shareReportCard(file.value, props.report.title);
    if (result === "shared") info.value = "卡片已交给系统分享。";
    if (result === "unsupported") info.value = preferPhotos
      ? "请长按上方卡片，选择「存储图像」或「添加到照片」。"
      : "当前浏览器不支持文件分享，可以下载图片后发送给家人。";
  } catch {
    error.value = preferPhotos
      ? "暂时无法打开系统分享，请长按上方卡片，选择「存储图像」或「添加到照片」。"
      : "暂时无法打开系统分享，可以下载图片后发送给家人。";
  } finally {
    sharing.value = false;
  }
}

function showPhotoSaveGuide() {
  info.value = "请长按上方卡片，选择「存储图像」或「添加到照片」，再到「照片」中查看。";
  void nextTick(() => previewImage.value?.scrollIntoView({ block: "center", behavior: "smooth" }));
}

async function save() {
  if (!file.value || sharing.value) return;
  sharing.value = true;
  error.value = "";
  info.value = "";
  try {
    const result = await saveReportCard(file.value, props.report.title, {
      preferPhotos,
      download: (image) => downloadBlob(image, image.name),
    });
    if (result === "shared") info.value = "如已选择「存储图像」或「添加到照片」，可到「照片」中查看。";
    if (result === "manual") showPhotoSaveGuide();
    if (result === "downloaded") info.value = "已请求下载图片，请查看浏览器的下载记录。";
  } catch {
    if (preferPhotos) showPhotoSaveGuide();
    else error.value = "暂时无法下载，可以长按预览图片保存。";
  } finally {
    sharing.value = false;
  }
}

onMounted(() => void prepare());
watch(() => props.report, () => void prepare());
onBeforeUnmount(() => {
  renderSeq++;
  releasePreview();
});
</script>

<template>
  <ModalDialog title="分享照护报告" subtitle="LITTLE DAYS, BIG MEMORIES" :busy="sharing" @close="emit('close')">
    <p class="modal-lead">{{ preferPhotos
      ? "点「保存到相册」，在系统菜单中选择「存储图像」或「添加到照片」；也可以长按卡片保存。"
      : "卡片在这台设备上生成，可以下载为图片，也可以通过系统分享给家人。" }}</p>
    <div class="report-preview" :aria-busy="loading">
      <p v-if="loading" class="report-progress" role="status">正在生成分享卡片…</p>
      <img v-else-if="previewUrl" ref="previewImage" :src="previewUrl" :alt="imageDescription" />
    </div>
    <p v-if="file && !supportsShare" class="report-hint">{{ preferPhotos
      ? "当前系统菜单不可用，请长按卡片，选择「存储图像」或「添加到照片」。"
      : "当前浏览器不支持直接分享，可以下载图片后发送，或长按图片保存。" }}</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="info" class="report-hint" role="status">{{ info }}</p>
    <div class="report-share-actions">
      <button v-if="!file && !loading" class="button button-secondary" type="button" @click="prepare">
        <RefreshCw :size="17" />重新生成
      </button>
      <button class="button button-primary" type="button" :disabled="!file || !supportsShare || sharing" @click="share">
        <Share2 :size="17" />{{ sharing ? "正在分享…" : "分享卡片" }}
      </button>
      <button class="button button-secondary" type="button" :disabled="!file || sharing" @click="save">
        <Download :size="17" />{{ preferPhotos ? "保存到相册" : "下载图片" }}
      </button>
    </div>
  </ModalDialog>
</template>

<style scoped>
.report-preview {
  margin-block: 20px;
  min-width: 0;
}
.report-preview img {
  display: block;
  width: 100%;
  height: auto;
  border: 1px solid var(--line);
  border-radius: 16px;
  -webkit-touch-callout: default;
  user-select: auto;
}
.report-progress,
.report-hint {
  color: var(--muted);
  font-size: 13px;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.report-progress {
  padding-block: 28px;
  text-align: center;
}
.report-share-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 18px;
}
.report-share-actions .button {
  flex: 1 1 120px;
  min-height: 44px;
}
</style>
