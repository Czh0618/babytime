/** ponytail: 只解析 JPEG 前 128KB 的 APP1 EXIF；不读取 HEIC/PNG，也不扫描整张原片。 */
export const EXIF_HEADER_BYTES = 128 * 1024;

function exifDate(value: string): Date | undefined {
  const match = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return;
  const [y, m, d, h, min, sec] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const date = new Date(y, m - 1, d, h, min, sec);
  if (date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d &&
    date.getHours() === h && date.getMinutes() === min && date.getSeconds() === sec) return date;
}

export function parseExifDate(header: Uint8Array): Date | undefined {
  const bytes = header.subarray(0, EXIF_HEADER_BYTES);
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fallback: Date | undefined;
  for (let pos = 2; pos + 4 <= bytes.length;) {
    if (bytes[pos++] !== 0xff) break;
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || marker === 0xd8 || (marker! >= 0xd0 && marker! <= 0xd7)) continue;
    if (pos + 2 > bytes.length) break;
    const length = view.getUint16(pos);
    const end = pos + length;
    if (length < 2 || end > bytes.length) break;
    const start = pos + 2;
    pos = end;
    if (marker !== 0xe1 || end - start < 14 ||
      String.fromCharCode(...bytes.subarray(start, start + 6)) !== "Exif\0\0") continue;
    const base = start + 6;
    const order = view.getUint16(base);
    if (order !== 0x4949 && order !== 0x4d4d) continue;
    const little = order === 0x4949;
    const fits = (offset: number, count: number) => offset >= base && offset + count <= end;
    const u16 = (offset: number) => view.getUint16(offset, little);
    const u32 = (offset: number) => view.getUint32(offset, little);
    if (u16(base + 2) !== 42) continue;
    let original: Date | undefined;
    const visited = new Set<number>();
    function readIfd(relative: number, child = false) {
      const offset = base + relative;
      if (visited.has(offset) || !fits(offset, 2)) return;
      visited.add(offset);
      const count = u16(offset);
      if (!fits(offset + 2, count * 12)) return;
      for (let i = 0; i < count; i++) {
        const entry = offset + 2 + i * 12;
        const tag = u16(entry);
        if (tag === 0x8769 && !child && u16(entry + 2) === 4 && u32(entry + 4) === 1)
          readIfd(u32(entry + 8), true);
        if ((tag !== 0x9003 && tag !== 0x0132) || u16(entry + 2) !== 2) continue;
        const size = u32(entry + 4);
        if (size !== 20) continue;
        const textAt = base + u32(entry + 8);
        if (!fits(textAt, size)) continue;
        const date = exifDate(String.fromCharCode(...bytes.subarray(textAt, textAt + 19)));
        if (tag === 0x9003) original ??= date;
        else fallback ??= date;
      }
    }
    readIfd(u32(base + 4));
    if (original) return original;
  }
  return fallback;
}
