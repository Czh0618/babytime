import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openStore } from "../server/sync.ts";
import { createObservationRouter } from "../server/observations/routes.ts";

export async function observationHarness(file = ":memory:", rejectWrites = false) {
  let now = Date.parse("2026-12-12T12:00:00Z");
  const clock = () => now;
  const store = openStore(file, clock);
  store.push({ deviceId: "family", singletons: { profiles: [{ id: "baby-a", name: "A", birthDate: "2025-01-01" }, { id: "baby-b", name: "B", birthDate: "2025-01-01" }] } });
  const router = createObservationRouter({ db: store.db, loadData: store.botData, pushRecords: (records) => { const result = store.push({ deviceId: "observation", records }); return rejectWrites ? { ...result, rejected: [{ kind: "entry", id: "injected" }] } : result; }, clock, secretKey: "family",
    readJsonBody: async (req) => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk)); try { return { body: JSON.parse(Buffer.concat(chunks).toString() || "{}") }; } catch { return { status: 400, error: "JSON" }; } },
    send: (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); },
  });
  const server = createServer((req, res) => { const url = new URL(req.url!, "http://localhost"); void router.handle(req, res, url.pathname, url.searchParams, req.headers.authorization === "Bearer family"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function call(path: string, method = "GET", body?: unknown, token = "family") {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as any };
  }
  async function pair(binding: Record<string, unknown> = { babyId: "baby-a" }) { return (await call("/sync/observations/devices", "POST", { name: "Monitor", ...binding, heartbeatIntervalMs: 60000 })).body; }
  const event = (eventId = "event-1") => ({ eventId, bindingVersion: 1, kind: "sound", occurredAt: "2026-12-12T11:59:00Z", timeZone: "Asia/Shanghai", data: { sound: "cry" } });
  return { store, router, call, pair, event, advance(ms: number) { now += ms; }, async close() { await new Promise<void>((resolve) => server.close(() => resolve())); store.close(); } };
}

