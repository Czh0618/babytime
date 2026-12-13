import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export type ObservationInput = {
  eventId?: string;
  kind: "sound" | "heartbeat";
  occurredAt?: string;
  timeZone: string;
  data?: { sound?: "cry" | "other" };
};

type ClientOptions = {
  dbPath: string;
  serverUrl: string;
  deviceId: string;
  bindingVersion: number;
  token: string;
  fetch?: typeof fetch;
  Database?: typeof DatabaseSync;
};

function endpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("服务地址无效"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("服务地址必须是 HTTPS 源地址，HTTP 仅允许本机回环地址");
  }
  return `${url.origin}/sync/observations`;
}

function validCalendarTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(value);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  const date = new Date(0);
  date.setUTCFullYear(parts[0], parts[1] - 1, parts[2]);
  date.setUTCHours(parts[3], parts[4], parts[5], 0);
  return date.getUTCFullYear() === parts[0] && date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2] && date.getUTCHours() === parts[3] && date.getUTCMinutes() === parts[4] && date.getUTCSeconds() === parts[5];
}

function validateInput(input: ObservationInput, bindingVersion: number) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !["eventId", "kind", "occurredAt", "timeZone", "data"].includes(key))) throw new Error("事件格式无效");
  const eventId = input.eventId ?? randomUUID();
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  if (typeof eventId !== "string" || !/^[\w-]{1,128}$/.test(eventId) || !["sound", "heartbeat"].includes(input.kind) ||
    typeof occurredAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(occurredAt) ||
    !validCalendarTime(occurredAt) || !Number.isFinite(Date.parse(occurredAt)) || typeof input.timeZone !== "string" || input.timeZone.length > 100) throw new Error("事件格式无效");
  try { new Intl.DateTimeFormat("en", { timeZone: input.timeZone }); } catch { throw new Error("事件时区无效"); }
  const data = input.data;
  if (data !== undefined && (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => key !== "sound") ||
    (data.sound !== undefined && !["cry", "other"].includes(data.sound)) || (input.kind === "heartbeat" && Object.keys(data).length > 0))) throw new Error("事件数据无效");
  return { eventId, kind: input.kind, occurredAt, timeZone: input.timeZone, ...(data === undefined ? {} : { data }), bindingVersion };
}

export function createObservationClient(options: ClientOptions) {
  const url = endpoint(options.serverUrl);
  if (!isAbsolute(options.dbPath) || !/^[\w-]{1,128}$/.test(options.deviceId) || !Number.isSafeInteger(options.bindingVersion) || options.bindingVersion < 1 || !/^[A-Za-z0-9_-]{43}$/.test(options.token)) throw new Error("客户端配置无效");
  const identity = JSON.stringify([url, options.deviceId, options.bindingVersion, createHash("sha256").update(options.token).digest("hex")]);
  const fd = openSync(options.dbPath, "a", 0o600);
  closeSync(fd);
  const db = new (options.Database ?? DatabaseSync)(options.dbPath);
  try {
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS observation_identity (identity TEXT NOT NULL); CREATE TABLE IF NOT EXISTS observation_queue (event_id TEXT PRIMARY KEY, body TEXT NOT NULL)");
    db.exec("BEGIN IMMEDIATE");
    const existing = db.prepare("SELECT identity FROM observation_identity").get();
    if (existing && existing.identity !== identity) throw new Error("队列身份不匹配，请为当前绑定使用新的数据库");
    if (!existing) db.prepare("INSERT INTO observation_identity (identity) VALUES (?)").run(identity);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    db.close();
    throw error;
  }
  const count = () => Number(db.prepare("SELECT count(*) AS count FROM observation_queue").get()!.count);
  let flushing = false;
  return {
    enqueue(input: ObservationInput) {
      const body = validateInput(input, options.bindingVersion);
      const serialized = JSON.stringify(body);
      const previous = db.prepare("SELECT body FROM observation_queue WHERE event_id=?").get(body.eventId);
      if (previous) {
        if (previous.body !== serialized) throw new Error("事件编号已用于不同内容");
      } else db.prepare("INSERT INTO observation_queue (event_id, body) VALUES (?, ?)").run(body.eventId, serialized);
      return body.eventId;
    },
    async flush() {
      if (flushing) throw new Error("投递正在进行");
      flushing = true;
      let sent = 0;
      try {
        const rows = db.prepare("SELECT event_id, body FROM observation_queue ORDER BY rowid").all() as Array<{ event_id: string; body: string }>;
        for (const row of rows) {
          try {
            const response = await (options.fetch ?? globalThis.fetch)(url, { method: "POST", headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" }, body: row.body, redirect: "error", signal: AbortSignal.timeout(10000) });
            if (response.status !== 200 && response.status !== 201) break;
            const receipt: unknown = await response.json();
            if (!receipt || typeof receipt !== "object" || !("id" in receipt) || typeof receipt.id !== "string" || !receipt.id.trim()) break;
            sent += Number(db.prepare("DELETE FROM observation_queue WHERE event_id=? AND body=?").run(row.event_id, row.body).changes);
          } catch { break; }
        }
        return { sent, pending: count() };
      } finally { flushing = false; }
    },
    close() { if (flushing) throw new Error("投递正在进行"); db.close(); },
  };
}

async function main() {
  const command = process.argv[2];
  if (!command || !["enqueue", "flush"].includes(command) || process.argv.length !== 3) throw new Error("用法：observation-client.ts enqueue|flush");
  const client = createObservationClient({ dbPath: process.env.OBSERVATION_DB ?? "", serverUrl: process.env.OBSERVATION_SERVER ?? "", deviceId: process.env.OBSERVATION_DEVICE_ID ?? "", bindingVersion: Number(process.env.OBSERVATION_BINDING_VERSION), token: process.env.OBSERVATION_TOKEN ?? "" });
  try {
    if (command === "enqueue") {
      let input = "";
      for await (const chunk of process.stdin) {
        input += chunk;
        if (Buffer.byteLength(input) > 4096) throw new Error("输入过大");
      }
      let parsed: ObservationInput;
      try { parsed = JSON.parse(input); } catch { throw new Error("输入必须是 JSON 对象"); }
      client.enqueue(parsed);
    }
    const result = await client.flush();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.pending) process.exitCode = 1;
  } finally { client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.stderr.write("操作失败：请检查输入、配置及本地数据库。\n"); process.exitCode = 1; });
}
