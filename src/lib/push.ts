export interface BrowserPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

function supported(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function applicationKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("无效的推送公钥");
  const decoded = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
  const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error("无效的推送公钥");
  return bytes;
}

export function pushAvailable(): boolean {
  return supported();
}

export async function enablePush(publicKey: string, save: (subscription: BrowserPushSubscription) => Promise<void>): Promise<void> {
  if (!supported()) throw new Error("当前设备不支持系统通知");
  const key = applicationKey(publicKey);
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("未获得通知权限");
  const registration = await navigator.serviceWorker.register("/push-sw.js", { scope: "/" });
  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    const oldKey = existing.options.applicationServerKey;
    const bytes = oldKey ? new Uint8Array(oldKey) : null;
    if (!bytes || bytes.length !== key.length || bytes.some((value, index) => value !== key[index])) {
      throw new Error("推送公钥已变更，请先关闭系统通知后重新开启");
    }
  }
  const subscription = existing ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const serialized = subscription.toJSON();
  if (!serialized.endpoint || !serialized.keys?.p256dh || !serialized.keys.auth) throw new Error("推送订阅无效");
  try {
    await save({ endpoint: serialized.endpoint, keys: { p256dh: serialized.keys.p256dh, auth: serialized.keys.auth } });
  } catch (error) {
    if (!existing) await subscription.unsubscribe();
    throw error;
  }
}

export async function disablePush(remove: (endpoint: string) => Promise<void>): Promise<void> {
  if (!supported()) throw new Error("当前设备不支持系统通知");
  const registration = await navigator.serviceWorker.getRegistration("/");
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  try {
    await remove(subscription.endpoint);
  } finally {
    if (!await subscription.unsubscribe()) throw new Error("无法取消本机推送订阅");
  }
}
