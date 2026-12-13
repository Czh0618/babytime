import type { ObservationLiveDevice } from "./observations.ts";

export const shortcutAsset = "/BabyTime.shortcut";
export const probeDuration = 60_000;
export interface ConnectionProbe {
  id: string;
  deviceId: string;
  bindingVersion: number;
  startedAt: number;
}

export function configurationText(origin: string, token: string): string {
  const site = new URL(origin);
  if (site.protocol !== "https:" || site.origin !== origin || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("请从 iPhone 可访问的 HTTPS 站点获取安装配置。");
  }
  return JSON.stringify({ url: `${origin}/sync/observations/iphone`, authorization: `Bearer ${token}` });
}

export function shortcutTestLink(id: string) {
  if (!/^test-[a-f0-9-]{36}$/i.test(id)) throw new Error("测试编号无效。");
  return `shortcuts://run-shortcut?name=BabyTime&input=text&text=${encodeURIComponent(id)}`;
}

export function testResult(
  probe: ConnectionProbe,
  live: Pick<ObservationLiveDevice, "id" | "status" | "bindingVersion" | "lastTestId" | "lastTestAt"> | undefined,
  connected: boolean,
  now: number,
) {
  if (!connected) return "offline";
  if (!live || live.id !== probe.deviceId || live.bindingVersion !== probe.bindingVersion || live.status !== "active") return "invalid";
  const received = live.lastTestAt ? Date.parse(live.lastTestAt) : NaN;
  if (live.lastTestId === probe.id && received >= probe.startedAt && received <= probe.startedAt + probeDuration) return "passed";
  return now >= probe.startedAt + probeDuration ? "timeout" : "waiting";
}
