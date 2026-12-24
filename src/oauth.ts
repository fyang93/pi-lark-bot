import { setTimeout as sleep } from "node:timers/promises";
import { DOMAINS, OPEN_DOMAINS, scopeApplyUrl } from "./registration.ts";
import type { BotConfig } from "./types.ts";

export interface UserGrant {
  token: string;
  expiresAt: number;
}

export class WorkspaceError extends Error {}

/** The controller sends the official verification link directly. Neither the
 * device code nor the resulting bearer token belongs in a Pi conversation. */
export async function authorizeUser(
  config: BotConfig, sender: string, scopes: string[], send: (message: string) => Promise<void>, signal: AbortSignal,
): Promise<UserGrant> {
  const accounts = "https://" + DOMAINS[config.brand];
  const { appId: client_id, appSecret: client_secret } = config;
  const apply = new WorkspaceError("无法获得所需用户权限。请应用管理员检查并开通用户身份权限，审批发布后重试：" + scopeApplyUrl(config, scopes));
  const retry = new WorkspaceError("个人授权失败，请检查网络或应用授权策略后在私聊重试。");
  const expired = new WorkspaceError("授权链接已过期，请重新发起任务获取新链接。");
  const request = async (url: string, authorization?: string, form?: Record<string, string>) => {
    const response = await fetch(url, {
      method: form ? "POST" : "GET", redirect: "error",
      headers: authorization ? { Authorization: authorization } : {},
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status >= 500) throw new Error("Lark temporarily unavailable");
    if (!form && !response.ok) throw retry;
    const data = await response.json() as Record<string, unknown>;
    if (!data || typeof data !== "object" || (!response.ok && !data.error)) throw retry;
    if (data.error === "invalid_scope" || data.error === "unauthorized_client") throw apply;
    return data;
  };
  const auth = "Basic " + Buffer.from(client_id + ":" + client_secret).toString("base64");
  const device = await request(accounts + "/oauth/v1/device_authorization", auth, { client_id, scope: scopes.join(" ") });
  const link = device.verification_uri_complete || device.verification_uri;
  if (device.error || typeof link !== "string" || !link.startsWith(accounts + "/") || /[\s()\\]/.test(link) ||
      typeof device.device_code !== "string" || !device.device_code) throw retry;
  const code = !device.verification_uri_complete && typeof device.user_code === "string" && /^[\w-]+$/.test(device.user_code)
    ? "，输入验证码 " + device.user_code : "";
  const deadline = Date.now() + Math.min(300, Number(device.expires_in ?? 240)) * 1000;
  let interval = Math.max(1, Number(device.interval) || 5);
  if (Date.now() >= deadline) throw expired;
  await send(`请用当前私聊账号[点击授权](${link})${code}，确认后自动继续。链接最多有效 5 分钟，请勿转发。\n本次申请：${scopes.join("、")}。如非本人发起，请拒绝或发送 /stop。`);
  while (Date.now() + interval * 1000 < deadline) {
    await sleep(interval * 1000, undefined, { signal });
    if (Date.now() >= deadline) break;
    let result;
    try {
      result = await request(accounts + "/oauth/v3/token", undefined, {
        client_id, client_secret, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkspaceError) throw error;
      interval = Math.min(interval + 1, 30);
      continue;
    }
    if (result.error === "authorization_pending") continue;
    if (result.error === "slow_down") { interval += 5; continue; }
    if (result.error === "expired_token" || result.error === "invalid_grant") throw expired;
    if (result.error === "access_denied") throw new WorkspaceError("用户拒绝了授权，任务未执行。需要时可重新发起。");
    const token = result.access_token;
    if (result.error || typeof token !== "string" || !token || Number(result.expires_in) <= 0) throw retry;
    const granted = typeof result.scope === "string" ? result.scope.split(/[ ,]+/).filter(Boolean) : scopes;
    const missing = scopes.filter(s => !granted.includes(s));
    if (missing.length) throw new WorkspaceError("未获得所需权限，请确认已勾选并重新授权。如应用尚未开通，请管理员检查：" + scopeApplyUrl(config, missing));
    const ttl = Number(result.expires_in);
    const expiresAt = Date.now() + (Number.isFinite(ttl) ? Math.min(7200, ttl) - 60 : 0) * 1000;
    // Retry only the idempotent account lookup. Never replay a token exchange or CLI write.
    for (let attempt = 0; ; attempt++) {
      try {
        const info = await request("https://" + OPEN_DOMAINS[config.brand] + "/open-apis/authen/v1/user_info", "Bearer " + token);
        if (info.code !== 0 || (info.data as { open_id?: string } | undefined)?.open_id !== sender)
          throw new WorkspaceError("未能核对授权账号与私聊发送者一致，未执行。请用当前私聊账号重新授权。");
        return { token, expiresAt };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof WorkspaceError) throw error;
        if (attempt >= 2) throw retry;
        await sleep(500 * (attempt + 1), undefined, { signal });
      }
    }
  }
  throw expired;
}
