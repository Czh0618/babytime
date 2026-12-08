import assert from "node:assert/strict";
import { test } from "node:test";
import type { CareReport } from "../src/domain/care-report.ts";
import { canShareReportCard, renderReportCard, reportCardFileName, saveReportCard, shareReportCard, usesPhotoLibrarySave, wrapReportText } from "../src/lib/report-card.ts";

const report: CareReport = {
  period: "week",
  title: "照护周报",
  babyName: "豆豆",
  from: "2026-11-23",
  to: "2026-11-29",
  generatedAt: "2026-11-30T01:00:00.000Z",
  recordedDays: 5,
  totalDays: 7,
  metrics: [{ label: "喂奶", value: "21 次", detail: "合计 1800 ml" }],
  highlights: [],
  footnote: "仅汇总已记录的照护，不代表完整发生情况。",
};

const image = () => new File([new Uint8Array([137, 80, 78, 71])], "周报.png", { type: "image/png" });

test("报告图片文件名保留宝宝与周期，并去掉路径和控制字符", () => {
  assert.equal(reportCardFileName(report), "豆豆-照护周报-2026-11-23至2026-11-29.png");
  const name = reportCardFileName({ ...report, babyName: '../豆豆/\\:*?"<>|\u0000\n', title: "月报" });
  assert.doesNotMatch(name, /[\\/:*?"<>|\u0000-\u001f]/);
  assert.doesNotMatch(name, /^\./);
  assert.match(name, /豆豆/);
  assert.ok(Array.from(reportCardFileName({ ...report, babyName: "宝宝".repeat(100) })).length <= 104);
});

test("分享卡片按测量宽度换行，完整保留中文、长词、换行与表情", () => {
  const measure = (value: string) => Array.from(value).length;
  const original = "豆豆的小日子👶成长快乐";
  const lines = wrapReportText(original, 5, measure);
  assert.equal(lines.join(""), original);
  assert.ok(lines.every((line) => measure(line) <= 5));
  assert.deepEqual(wrapReportText("本周\n\nHelloWorld", 5, measure), ["本周", "", "Hello", "World"]);
});

test("绘制报告时将 UTC 和带偏移的生成时间转换为设备本地时间", async (t) => {
  const originalTimezone = process.env.TZ;
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  process.env.TZ = "Asia/Shanghai";
  t.after(() => {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const drawn: string[] = [];
  const noop = () => {};
  const context = {
    measureText: (value: string) => ({ width: Array.from(value).length * 24 }),
    fillText: (value: string) => drawn.push(value),
    fillRect: noop,
    beginPath: noop,
    roundRect: noop,
    fill: noop,
    moveTo: noop,
    lineTo: noop,
    stroke: noop,
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => context,
        toBlob: (callback: BlobCallback, type: string) => callback(new Blob(["png"], { type })),
      }),
    },
  });
  for (const [generatedAt, expected] of [
    ["2026-11-30T01:00:00.000Z", "2026-11-30 09:00"],
    ["2026-11-30T06:30:00+05:30", "2026-11-30 09:00"],
    ["2026-11-30T18:00:00.000Z", "2026-12-01 02:00"],
  ]) {
    drawn.length = 0;
    const blob = await renderReportCard({ ...report, generatedAt: generatedAt! });
    assert.equal(blob.type, "image/png");
    assert.deepEqual(drawn.filter((line) => line.startsWith("生成于 ")), [`生成于 ${expected}`]);
  }
});

test("系统文件分享仅探测 files，分享调用立即收到已生成 PNG 和标题", async () => {
  const file = image();
  const calls: ShareData[] = [];
  let started = false;
  const runtime = {
    canShare(data: ShareData) {
      assert.deepEqual(Object.keys(data), ["files"]);
      assert.deepEqual(data.files, [file]);
      return true;
    },
    async share(data: ShareData) {
      started = true;
      calls.push(data);
    },
  };
  assert.equal(canShareReportCard(file, runtime), true);
  const pending = shareReportCard(file, "豆豆的周报", runtime);
  assert.equal(started, true);
  assert.equal(await pending, "shared");
  assert.deepEqual(calls, [{ files: [file], title: "豆豆的周报" }]);
  assert.equal(calls[0]!.files![0]!.type, "image/png");
});

test("缺少文件分享能力或能力探测失败时不调用分享", async () => {
  let shared = false;
  const share = async () => { shared = true; };
  for (const runtime of [
    {},
    { share },
    { canShare: () => true },
    { canShare: () => false, share },
    { canShare: () => { throw new TypeError("unsupported data"); }, share },
  ]) {
    assert.equal(canShareReportCard(image(), runtime), false);
    assert.equal(await shareReportCard(image(), "照护周报", runtime), "unsupported");
  }
  assert.equal(shared, false);
});

test("取消分享是正常结束，不触发下载或错误回退", async () => {
  const result = await shareReportCard(image(), "照护周报", {
    canShare: () => true,
    share: async () => { throw new DOMException("用户取消", "AbortError"); },
  });
  assert.equal(result, "cancelled");
});

test("真正的系统分享失败保留错误，交给界面提示保存图片", async () => {
  const error = new DOMException("分享被拒绝", "NotAllowedError");
  await assert.rejects(shareReportCard(image(), "照护周报", {
    canShare: () => true,
    share: async () => { throw error; },
  }), (cause) => cause === error);
});

test("相册保存识别 iPhone 主屏幕环境与 iPad 桌面标识，其他设备使用下载", () => {
  assert.equal(usesPhotoLibrarySave({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", platform: "iPhone", maxTouchPoints: 5 }), true);
  assert.equal(usesPhotoLibrarySave({ userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)", platform: "iPad", maxTouchPoints: 5 }), true);
  assert.equal(usesPhotoLibrarySave({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 5 }), true);
  assert.equal(usesPhotoLibrarySave({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 0 }), false);
  assert.equal(usesPhotoLibrarySave({ userAgent: "Mozilla/5.0 (Linux; Android 15)", platform: "Linux armv8l", maxTouchPoints: 5 }), false);
});

test("iPhone 保存到相册直接传 PNG 给系统菜单，不触发文件下载", async () => {
  const file = image();
  const calls: ShareData[] = [];
  let downloaded = false;
  const pending = saveReportCard(file, "照护周报", {
    preferPhotos: true,
    download: () => { downloaded = true; },
    runtime: {
      canShare: () => true,
      share: async (data) => { calls.push(data); },
    },
  });
  assert.deepEqual(calls, [{ files: [file], title: "照护周报" }]);
  assert.equal(await pending, "shared");
  assert.equal(downloaded, false);
});

test("iPhone 保存菜单不可用、取消或失败都不自动转为文件下载", async () => {
  let downloads = 0;
  const base = { preferPhotos: true, download: () => { downloads++; } };
  const unsupported = await saveReportCard(image(), "照护周报", { ...base, runtime: {} });
  assert.equal(unsupported, "manual");
  const cancelled = await saveReportCard(image(), "照护周报", {
    ...base,
    runtime: { canShare: () => true, share: async () => { throw new DOMException("取消", "AbortError"); } },
  });
  assert.equal(cancelled, "cancelled");
  await assert.rejects(saveReportCard(image(), "照护周报", {
    ...base,
    runtime: { canShare: () => true, share: async () => { throw new DOMException("失败", "NotAllowedError"); } },
  }), { name: "NotAllowedError" });
  assert.equal(downloads, 0);
});

test("其他设备的下载图片保持文件下载，即便设备支持系统分享", async () => {
  const file = image();
  const downloaded: File[] = [];
  let shared = false;
  const result = await saveReportCard(file, "照护周报", {
    preferPhotos: false,
    download: (image) => downloaded.push(image),
    runtime: { canShare: () => true, share: async () => { shared = true; } },
  });
  assert.equal(result, "downloaded");
  assert.deepEqual(downloaded, [file]);
  assert.equal(shared, false);
});
