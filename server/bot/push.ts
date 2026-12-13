import { createECDH, createPrivateKey, sign } from "node:crypto";
import { request } from "node:https";

export interface PushSubscriptionData {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export class PushError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Web Push 返回 ${status}`);
    this.status = status;
  }
}

const providers = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);

function decodeKey(value: string, length: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("无效的推送密钥");
  const result = Buffer.from(value, "base64url");
  if (result.length !== length || result.toString("base64url") !== value) throw new Error("无效的推送密钥");
  return result;
}

export function validatePushSubscription(value: PushSubscriptionData): PushSubscriptionData {
  if (!value || typeof value.endpoint !== "string" || value.endpoint.length > 4096) throw new Error("无效的推送地址");
  const url = new URL(value.endpoint);
  if (url.protocol !== "https:" || !providers.has(url.hostname) || url.username || url.password || url.port || url.hash || url.hostname.endsWith(".")) throw new Error("不支持的推送地址");
  const publicKey = decodeKey(value.keys?.p256dh, 65);
  if (publicKey[0] !== 4) throw new Error("无效的推送公钥");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  try { ecdh.computeSecret(publicKey); } catch { throw new Error("无效的推送公钥"); }
  decodeKey(value.keys?.auth, 16);
  return { endpoint: url.href, keys: { p256dh: value.keys.p256dh, auth: value.keys.auth } };
}

type Transport = (endpoint: string, headers: Record<string, string>, body: Buffer) => Promise<number>;

const httpsTransport: Transport = (endpoint, headers, body) => new Promise((resolve, reject) => {
  const req = request(endpoint, { method: "POST", headers, timeout: 10_000 }, (res) => {
    res.resume();
    res.on("end", () => resolve(res.statusCode ?? 0));
    res.on("error", reject);
  });
  req.on("timeout", () => req.destroy(new Error("Web Push 超时")));
  req.on("error", reject);
  req.end(body);
});

export function createWebPush(options: { enabled?: boolean; publicKey?: string; privateKey?: string; subject?: string; transport?: Transport; clock?: () => number } = {}) {
  const enabled = options.enabled === true;
  let signingKey: ReturnType<typeof createPrivateKey> | undefined;
  if (enabled) {
    const publicKey = decodeKey(options.publicKey ?? "", 65);
    const privateKey = decodeKey(options.privateKey ?? "", 32);
    if (publicKey[0] !== 4) throw new Error("无效的 VAPID 公钥");
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(privateKey);
    if (!ecdh.getPublicKey().equals(publicKey)) throw new Error("VAPID 密钥不匹配");
    if (!options.subject || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(options.subject)) throw new Error("无效的 VAPID 联系方式");
    signingKey = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: publicKey.subarray(1, 33).toString("base64url"), y: publicKey.subarray(33).toString("base64url"), d: privateKey.toString("base64url") } });
  }
  return {
    enabled,
    publicKey: enabled ? options.publicKey! : null,
    async send(value: PushSubscriptionData) {
      if (!enabled || !signingKey) throw new Error("Web Push 未启用");
      const sub = validatePushSubscription(value);
      const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
      const header = encode({ typ: "JWT", alg: "ES256" });
      const payload = encode({ aud: new URL(sub.endpoint).origin, exp: Math.floor((options.clock ?? Date.now)() / 1000) + 12 * 60 * 60, sub: options.subject });
      const unsigned = `${header}.${payload}`;
      const signature = sign("sha256", Buffer.from(unsigned), { key: signingKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
      const status = await (options.transport ?? httpsTransport)(sub.endpoint, { Authorization: `vapid t=${unsigned}.${signature}, k=${options.publicKey}`, TTL: "0", "Content-Length": "0" }, Buffer.alloc(0));
      if (status < 200 || status >= 300) throw new PushError(status);
    },
  };
}
