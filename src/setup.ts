import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, matchesKey } from "@earendil-works/pi-tui";
import { missingBotPermissions, registerBot, type PermissionFailure, type RegisteredBot } from "./registration.ts";
import type { BotConfig } from "./types.ts";
import { validateConfig } from "./storage.ts";
import { renderQrCode } from "./qr.ts";

type ConnectedBot = BotConfig & { adminId?: string };

/** Verify grants independently of device authorization, using the original credentials. */
export async function requestBotPermissions(ctx: ExtensionContext, config: RegisteredBot, missing: string[], signal: AbortSignal,
  onRecheck?: (failure: PermissionFailure | undefined) => void) {
  if (signal.aborted) return undefined;
  return ctx.ui.custom<string[] | undefined>((tui, _theme, _keys, done) => {
    const controller = new AbortController();
    let remaining: string[] | undefined = missing;
    let checking = false;
    let timer: ReturnType<typeof setTimeout>;
    const dispose = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      signal.removeEventListener("abort", finish);
      controller.abort();
    };
    function finish() {
      if (controller.signal.aborted) return;
      dispose();
      done(remaining);
    }
    const deadline = setTimeout(finish, 180_000);
    signal.addEventListener("abort", finish, { once: true });
    let text = "正在获取飞书 / Lark 授权二维码…";
    void registerBot({ brand: config.brand, appId: config.appId, scopes: missing, signal: controller.signal,
      onUrl(url, expiresIn) {
        if (controller.signal.aborted) return;
        text = `请应用管理员扫码确认权限，按需审批或发布：${missing.join(", ")} · 二维码有效期 ${expiresIn}s（本界面最多等待 3 分钟）\n${renderQrCode(url)}\n二维码显示不全时打开：\n${url}`;
        tui.requestRender();
      },
    }).then(() => {
      if (controller.signal.aborted) return;
      text = "扫码流程已完成，正在核对权限。";
      void check();
    }).catch(() => {
      if (controller.signal.aborted) return;
      text = "扫码流程失败、被拒绝或已过期；仍可手动授权并复查，按 Esc 返回。";
      tui.requestRender();
    });
    async function check() {
      if (checking || controller.signal.aborted) return;
      clearTimeout(timer);
      checking = true;
      let failure: PermissionFailure | undefined;
      const result = await missingBotPermissions(config, controller.signal, value => { failure = value; });
      if (controller.signal.aborted) return;
      checking = false;
      remaining = result;
      onRecheck?.(failure);
      if (failure?.code === 21001 || result?.length === 0) return finish();
      timer = setTimeout(check, 5000);
      tui.requestRender();
    }
    timer = setTimeout(check, 5000);
    if (signal.aborted) queueMicrotask(finish);
    return {
      render(width: number) {
        const status = remaining ? "等待授权生效" : "暂时无法查询权限";
        return new Text(`${text}\n${status} · 每 5 秒复查，最多 3 分钟 · Enter 立即复查 · Esc 稍后处理`, 0, 0).render(width);
      },
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) finish();
        else if (matchesKey(data, "enter")) void check();
      },
      dispose,
    };
  });
}

export async function connectBot(ctx: ExtensionContext, signal: AbortSignal): Promise<ConnectedBot | undefined> {
  if (signal.aborted) return;
  return ctx.ui.custom<ConnectedBot | undefined>((tui, _theme, _keys, done) => {
    const controller = new AbortController();
    const abort = () => { controller.abort(); finish(undefined); };
    let finished = false;
    const finish = (value: ConnectedBot | undefined) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", abort);
      done(value);
    };
    let text = "正在获取飞书 / Lark 二维码… · Esc 取消";
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); }
    else void registerBot({ brand: "feishu", signal: controller.signal,
      // Let the official page offer both creation and selection after scanning.
      allowExistingApp: true,
      onUrl(url, expiresIn) {
        if (finished) return;
        text = `用飞书 / Lark 扫码创建或连接机器人 · ${expiresIn}s · Esc 取消\n首次绑定时扫码账号将成为管理员，请勿分享二维码或链接。\n${renderQrCode(url)}\n若二维码显示不全，请加宽终端或打开：\n${url}`;
        tui.requestRender();
      },
    }).then((result) => {
      if (finished) return;
      const config = validateConfig({ version: 1, ...result });
      finish(result.adminId ? { ...config, adminId: result.adminId } : config);
    }).catch(() => {
      if (finished) return;
      text = "授权失败、被拒绝或已过期。按 Esc 返回并重新扫码。";
      tui.requestRender();
    });
    return {
      render: (width: number) => new Text(text, 0, 0).render(width),
      invalidate() {},
      handleInput(data: string) { if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) abort(); },
      dispose() { controller.abort(); signal.removeEventListener("abort", abort); },
    };
  });
}
