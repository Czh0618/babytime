import { test } from "node:test";
import assert from "node:assert/strict";
import { parseExifDate } from "../src/domain/exif.ts";
import { captureTime, groupPhotos, photoEntryTitle } from "../src/domain/photo-import.ts";

function jpeg(little: boolean, original = true) {
  const bytes = new Uint8Array(112);
  const v = new DataView(bytes.buffer);
  bytes.set([255, 216, 255, 225]); v.setUint16(4, 108);
  bytes.set([69, 120, 105, 102, 0, 0], 6);
  const base = 12;
  v.setUint16(base, little ? 0x4949 : 0x4d4d);
  const u16 = (p: number, n: number) => v.setUint16(base + p, n, little);
  const u32 = (p: number, n: number) => v.setUint32(base + p, n, little);
  u16(2, 42); u32(4, 8); u16(8, 2);
  u16(10, 0x0132); u16(12, 2); u32(14, 20); u32(18, 60);
  u16(22, 0x8769); u16(24, 4); u32(26, 1); u32(30, 38);
  u16(38, 1); u16(40, original ? 0x9003 : 0x0001); u16(42, 2); u32(44, 20); u32(48, 80);
  bytes.set(new TextEncoder().encode("2026:11:10 23:59:00\0"), base + 60);
  bytes.set(new TextEncoder().encode("2026:11:09 06:30:00\0"), base + 80);
  return bytes;
}
for (const little of [false, true]) test(`EXIF ${little ? "小端" : "大端"} 优先原拍摄时间并回退 DateTime`, () => {
  assert.equal(parseExifDate(jpeg(little))?.getDate(), 9);
  assert.equal(parseExifDate(jpeg(little, false))?.getDate(), 10);
});
test("无 EXIF、非 JPEG、截断或越界安全返回", () => {
  assert.equal(parseExifDate(new Uint8Array([255,216,255,217])), undefined);
  assert.equal(parseExifDate(new Uint8Array([137,80,78,71])), undefined);
  assert.equal(parseExifDate(jpeg(true).slice(0,90)), undefined);
  const bad = jpeg(true); new DataView(bad.buffer).setUint32(16, 0xffffffff, true);
  assert.equal(parseExifDate(bad), undefined);
});
test("照片本地日分组跨午夜、逆序、同日超过九张不丢失", () => {
  const photos = Array.from({length: 19}, (_, i) => ({ id: i, capturedAt: `2026-11-10T10:${String(i).padStart(2,"0")}` }));
  const groups = groupPhotos([...photos].reverse());
  assert.deepEqual(groups.map(g => g.length), [9,9,1]);
  assert.equal(groups[0]![0]!.id, 0);
  assert.equal(groupPhotos([{capturedAt:"2026-11-10T23:59"},{capturedAt:"2026-11-11T00:01"}]).length, 2);
  const thirty = Array.from({length:30},(_,i)=>({capturedAt:`2026-11-${10+Math.floor(i/6)}T12:00`}));
  assert.equal(groupPhotos(thirty).length, 5);
});
test("无时间统一回退 now，拍摄时间优先 EXIF 再文件再现在", () => {
  const now = new Date("2026-11-10T10:00");
  assert.equal(groupPhotos([{}, {capturedAt:"bad"}], now).length, 1);
  assert.equal(captureTime(undefined, 0, now), now);
  assert.equal(captureTime(now, 1), now);
  assert.equal(captureTime(undefined, 1).getTime(), 1);
  assert.match(photoEntryTitle("2026-10-10", "2026-11-10T10:00"), /11月10日 · 1个月0天/);
});
