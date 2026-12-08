import type { CareReport } from "../domain/care-report.ts";
import { localDateTime } from "../domain/date.ts";
import { isIOS } from "../domain/pwa.ts";

export interface ReportShareRuntime {
  canShare?: (data: ShareData) => boolean;
  share?: (data: ShareData) => Promise<void>;
}

export function usesPhotoLibrarySave(
  device: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints"> = navigator,
): boolean {
  return isIOS(device.userAgent) || (device.platform === "MacIntel" && device.maxTouchPoints > 1);
}

export function reportCardFileName(report: CareReport): string {
  const name = [report.babyName, report.title, `${report.from}至${report.to}`]
    .filter(Boolean)
    .join("-")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .trim();
  return `${Array.from(name || "宝宝时光-照护报告").slice(0, 100).join("")}.png`;
}

export function wrapReportText(
  text: string,
  width: number,
  measure: (value: string) => number,
): string[] {
  return text.split(/\r?\n/).flatMap((paragraph) => {
    const lines: string[] = [];
    let line = "";
    for (const char of paragraph) {
      if (line && measure(line + char) > width) {
        lines.push(line);
        line = char;
      } else line += char;
    }
    return [...lines, line];
  });
}

export function canShareReportCard(file: File, runtime: ReportShareRuntime = navigator): boolean {
  if (!runtime.share || !runtime.canShare) return false;
  try {
    return runtime.canShare({ files: [file] });
  } catch {
    return false;
  }
}

export async function shareReportCard(
  file: File,
  title: string,
  runtime: ReportShareRuntime = navigator,
): Promise<"shared" | "cancelled" | "unsupported"> {
  if (!canShareReportCard(file, runtime)) return "unsupported";
  try {
    await runtime.share!({ files: [file], title });
    return "shared";
  } catch (error) {
    if (error && typeof error === "object" && "name" in error && error.name === "AbortError") {
      return "cancelled";
    }
    throw error;
  }
}

export async function saveReportCard(
  file: File,
  title: string,
  options: {
    preferPhotos: boolean;
    download: (file: File) => void;
    runtime?: ReportShareRuntime;
  },
): Promise<"shared" | "cancelled" | "manual" | "downloaded"> {
  if (!options.preferPhotos) {
    options.download(file);
    return "downloaded";
  }
  const result = await shareReportCard(file, title, options.runtime);
  return result === "unsupported" ? "manual" : result;
}

interface CardText {
  lines: string[];
  x: number;
  y: number;
  font: string;
  lineHeight: number;
  color: string;
}

interface CardPanel {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
}

const CARD_WIDTH = 1080;
const CARD_PADDING = 72;
const CARD_BODY_WIDTH = CARD_WIDTH - CARD_PADDING * 2;
const CARD_FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
const COLORS = {
  background: "#fff6d8",
  paper: "#fffdf2",
  ink: "#392d2b",
  muted: "#70605a",
  line: "#ddc5a6",
  accent: "#a93628",
  panels: ["#ffe8c9", "#e9e2ff", "#deefd9"],
};

export function renderReportCard(report: CareReport): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = CARD_WIDTH;
  const context = canvas.getContext("2d");
  if (!context) return Promise.reject(new Error("当前浏览器无法生成分享图片。"));
  const texts: CardText[] = [];
  const panels: CardPanel[] = [];
  const text = (
    value: string,
    x: number,
    y: number,
    width: number,
    size: number,
    lineHeight: number,
    color = COLORS.ink,
    weight = 400,
  ): number => {
    const font = `${weight} ${size}px ${CARD_FONT}`;
    context.font = font;
    const lines = wrapReportText(value, width, (line) => context.measureText(line).width);
    texts.push({ lines, x, y, font, lineHeight, color });
    return y + lines.length * lineHeight;
  };

  let y = text("BABYTIME · 宝宝时光", CARD_PADDING, 76, CARD_BODY_WIDTH, 26, 38, COLORS.accent, 700);
  y = text(report.title, CARD_PADDING, y + 30, CARD_BODY_WIDTH, 64, 84, COLORS.ink, 800);
  y = text(`${report.babyName}的照护手记`, CARD_PADDING, y + 14, CARD_BODY_WIDTH, 34, 48);
  y = text(`${report.from} — ${report.to}`, CARD_PADDING, y + 14, CARD_BODY_WIDTH, 28, 42, COLORS.muted);
  y = text(`记录覆盖 ${report.recordedDays} / ${report.totalDays} 天`, CARD_PADDING, y + 16, CARD_BODY_WIDTH, 28, 42, COLORS.accent, 600);
  y += 34;

  const gap = 24;
  const panelWidth = (CARD_BODY_WIDTH - gap) / 2;
  for (let index = 0; index < report.metrics.length; index += 2) {
    let rowHeight = 168;
    const rowPanels: CardPanel[] = [];
    for (let col = 0; col < 2 && index + col < report.metrics.length; col++) {
      const metric = report.metrics[index + col]!;
      const x = CARD_PADDING + col * (panelWidth + gap);
      let bottom = text(metric.label, x + 28, y + 26, panelWidth - 56, 26, 38, COLORS.muted);
      bottom = text(metric.value, x + 28, bottom + 10, panelWidth - 56, 44, 60, COLORS.ink, 750);
      if (metric.detail) bottom = text(metric.detail, x + 28, bottom + 10, panelWidth - 56, 24, 36, COLORS.muted);
      rowHeight = Math.max(rowHeight, bottom + 28 - y);
      rowPanels.push({ x, y, width: panelWidth, height: 0, color: COLORS.panels[(index + col) % COLORS.panels.length]! });
    }
    panels.push(...rowPanels.map((panel) => ({ ...panel, height: rowHeight })));
    y += rowHeight + gap;
  }

  if (report.highlights.length) {
    y = text("这一段时光", CARD_PADDING, y + 20, CARD_BODY_WIDTH, 30, 46, COLORS.accent, 700);
    for (const highlight of report.highlights) {
      y = text(`· ${highlight}`, CARD_PADDING, y + 16, CARD_BODY_WIDTH, 28, 44);
    }
    y += 22;
  }
  y = text(report.footnote, CARD_PADDING, y + 24, CARD_BODY_WIDTH, 24, 38, COLORS.muted);
  const footerY = y + 38;
  y = text(`生成于 ${localDateTime(new Date(report.generatedAt)).replace("T", " ")}`, CARD_PADDING, footerY + 26, CARD_BODY_WIDTH, 23, 36, COLORS.muted);
  y = text("把平常的照护，留成成长的记忆。", CARD_PADDING, y + 12, CARD_BODY_WIDTH, 25, 38, COLORS.accent);
  canvas.height = Math.ceil(y + 72);

  context.fillStyle = COLORS.background;
  context.fillRect(0, 0, CARD_WIDTH, canvas.height);
  context.fillStyle = COLORS.paper;
  context.beginPath();
  context.roundRect(32, 32, CARD_WIDTH - 64, canvas.height - 64, 32);
  context.fill();
  for (const panel of panels) {
    context.fillStyle = panel.color;
    context.beginPath();
    context.roundRect(panel.x, panel.y, panel.width, panel.height, 24);
    context.fill();
  }
  context.strokeStyle = COLORS.line;
  context.lineWidth = 2;
  context.beginPath();
  context.moveTo(CARD_PADDING, footerY);
  context.lineTo(CARD_WIDTH - CARD_PADDING, footerY);
  context.stroke();
  context.textBaseline = "top";
  for (const block of texts) {
    context.font = block.font;
    context.fillStyle = block.color;
    block.lines.forEach((line, index) => context.fillText(line, block.x, block.y + index * block.lineHeight));
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("分享图片生成失败，请重试。"));
    }, "image/png");
  });
}
