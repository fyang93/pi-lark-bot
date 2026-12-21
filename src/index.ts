import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { lstatSync, watch, type FSWatcher } from "node:fs";
import { acquireLock, inspectLock, loadConfig, loadPushTarget, migrateConfig, prepareState, saveCredentials, setEnabledFor, updateConfig } from "./storage.ts";
import type { BotController } from "./controller.ts";
import { registerPushTools } from "./push-tools.ts";
import { pushViaOwner, servePush } from "./push-ipc.ts";
import { requireHerdr } from "./herdr.ts";
import { missingBotPermissions, permissionInstructions, probeRegistrationDomain } from "./registration.ts";

const commands = ["link", "on", "off", "push", "help"];
const help = [
  "/lark-bot — Show project configuration, listener, sessions and push target",
  "/lark-bot link — Connect a bot in herdr; scan the official QR code to bind its admin",
  "/lark-bot on — Enable automatic listening for this project (requires herdr)",
  "/lark-bot off — Disable automatic listening and close panes, preserving history",
  "/lark-bot push — Show the global push target",
  "Only the admin can change access or the push target, in Feishu/Lark chat.",
].join("\n");
const missingAdmin = "未绑定管理员，无法启动监听。请在本机重新执行 /lark-bot link，扫码连接此机器人并确认。";

function inHerdr(): boolean {
  return process.env.HERDR_ENV === "1" && !!process.env.HERDR_PANE_ID;
}

/** Loading only registers commands, tools and hooks; no sockets, timers or auth. */
export default function larkBot(pi: ExtensionAPI): void {
  if (process.env.PI_LARK_BOT_WORKER === "1") return;
  let controller: BotController | undefined;
  let release: ((() => Promise<void>) & { token: string }) | undefined;
  let closePush: (() => Promise<void>) | undefined;
  let started: { cwd: string; appId: string } | undefined;
  let operation = false;
  let shuttingDown = false;
  let statusTimer: NodeJS.Timeout | undefined;
  let statusCwd: string | undefined;
  let peerStatus: string | undefined;
  function stopPolling(ctx: ExtensionContext): void {
    clearInterval(statusTimer);
    statusTimer = undefined;
    statusCwd = undefined;
    if (peerStatus) ctx.ui.setStatus("lark-bot", undefined);
    peerStatus = undefined;
  }
  // Watch directory entries (config writes are atomic renames). A peer can
  // predate even .pi/; idle projects must not create state or start a poller.
  let unwatch: (() => void) | undefined;
  let pendingWake: (() => void) | undefined;
  function flushWake(): void {
    if (restoring || operation || shuttingDown) return;
    const wake = pendingWake;
    pendingWake = undefined;
    wake?.();
  }
  function watchEnablement(ctx: ExtensionContext, cwd: string, stateDir: string): void {
    unwatch?.();
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    const watchers: FSWatcher[] = [];
    const close = () => { for (const watcher of watchers.splice(0)) watcher.close(); };
    const wake = () => {
      if (!closed && !shuttingDown) void restore(ctx, cwd, stateDir).catch(() => {});
    };
    function changed() {
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (closed || shuttingDown) return;
        bind();
        pendingWake = wake;
        flushWake();
      }, 30);
      timer.unref();
    }
    function bind() {
      close();
      let dir = cwd;
      // Install the parent watch before checking for a child, so mkdir +
      // immediate config writes cannot fall between discovery and subscription.
      for (const name of [CONFIG_DIR_NAME, "lark-bot", "config.json"]) {
        try {
          if (!lstatSync(dir).isDirectory()) break;
          const watcher = watch(dir, { persistent: false }, (_, entry) => {
            if (!entry || String(entry) === name) changed();
          });
          watcher.on("error", () => watcher.close());
          watchers.push(watcher);
          dir = join(dir, name);
        } catch { break; } // Missing directories are normal before linking.
      }
    }
    unwatch = () => {
      closed = true;
      clearTimeout(timer);
      if (pendingWake === wake) pendingWake = undefined;
      close();
    };
    bind();
  }
  let restoring = false;
  let restoringTask: Promise<void> | undefined;
  async function restore(ctx: ExtensionContext, cwd: string, stateDir: string): Promise<void> {
    if (restoring || operation || shuttingDown || (controller?.status.active && started?.cwd === cwd)) return;
    restoring = true;
    const task = (async () => {
      if (!ctx.isProjectTrusted() || !inHerdr()) { stopPolling(ctx); return; }
      const config = await loadConfig(stateDir).catch((error) => { stopPolling(ctx); throw error; });
      if (shuttingDown || operation) return;
      if (config?.version !== 2 || !config.enabled || !config.adminId) {
        stopPolling(ctx);
        if (config?.version === 2 && config.enabled && !config.adminId) ctx.ui.notify(missingAdmin, "warning");
        return;
      }
      // Only enabled projects participate in owner election and takeover.
      if (statusCwd !== cwd) {
        stopPolling(ctx);
        requireHerdr();
        statusCwd = cwd;
        statusTimer = setInterval(() => { void restore(ctx, cwd, stateDir).catch(() => {}); }, 1500);
        statusTimer.unref();
      }
      const lock = await inspectLock(stateDir);
      if (shuttingDown || operation || statusCwd !== cwd) return;
      if (lock.state === "none" || lock.state === "stale") await run("on", ctx, config.appId, true);
      else {
        // A live PID alone blocks takeover, but only a verified socket earns a status badge.
        const peer = lock.peer;
        const status = peer?.cwd === cwd && peer.appId === config.appId
          ? `🐤 ${config.brand === "lark" ? "Lark" : "Feishu"}` : undefined;
        if (!controller && status !== peerStatus) {
          peerStatus = status;
          ctx.ui.setStatus("lark-bot", status);
        }
      }
    })();
    restoringTask = task;
    try { await task; }
    finally {
      if (restoringTask === task) restoringTask = undefined;
      restoring = false;
      flushWake();
    }
  }
  let lastAutomaticError: string | undefined;
  let stopInFlight: Promise<void> | undefined;
  const setupAbort = new AbortController();
  /** Unified idempotent shutdown: always clear refs, close IPC and release the lock. */
  async function stop(instance?: BotController): Promise<void> {
    if (instance && controller !== instance) return;
    if (stopInFlight) return stopInFlight;
    if (!controller && !closePush && !release) return;
    const old = controller; controller = undefined; started = undefined;
    const close = closePush; closePush = undefined;
    const unlock = release; release = undefined;
    const task = (async () => {
      let firstError: unknown;
      const closing = Promise.resolve().then(async () => {
        try { await close?.(); } catch (error) { firstError ??= error; }
      });
      try { await old?.stop(); } catch (error) { firstError ??= error; }
      try { await unlock?.(); } catch (error) { firstError ??= error; }
      await closing;
      if (firstError) throw firstError;
    })();
    stopInFlight = task;
    try { await task; } finally { if (stopInFlight === task) stopInFlight = undefined; }
  }
  // Session replacement stops this listener; enabled projects can start again in the fresh runtime.
  async function confirmReplacement(ctx: { ui: { confirm(title: string, body: string): Promise<boolean> } } | undefined) {
    if (shuttingDown || !controller?.status.active || !ctx) return undefined;
    const ok = await ctx.ui.confirm("Stop the Lark bot?",
      "Replacing this pi session stops the listener, closes every worker pane and drops queued messages. Chat history is preserved; run /lark-bot on afterwards to start listening again. Continue?");
    return ok ? undefined : { cancel: true as const };
  }
  pi.on("session_before_switch", (event, ctx) => event.reason === "new" ? undefined : confirmReplacement(ctx));
  pi.on("session_before_fork", (_event, ctx) => confirmReplacement(ctx));
  pi.on("session_shutdown", async (event, ctx) => {
    shuttingDown = true; setupAbort.abort(); clearInterval(statusTimer); unwatch?.();
    if (controller || peerStatus) ctx?.ui.setStatus("lark-bot", undefined);
    await restoringTask?.catch(() => {});
    await stop();
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.isProjectTrusted() || !inHerdr() || shuttingDown) return;
    try {
      const cwd = await realpath(ctx.cwd);
      const stateDir = join(cwd, CONFIG_DIR_NAME, "lark-bot");
      if (shuttingDown) return;
      watchEnablement(ctx, cwd, stateDir);
      await restore(ctx, cwd, stateDir);
    } catch {
      ctx.ui.notify("无法恢复 Lark 机器人，请执行 /lark-bot on 重试。", "error");
    }
  });
  // Every local Pi exposes the tool; non-owners send through the sole owner's
  // outbound endpoint, so the controller remains the authority for target and rate.
  registerPushTools(pi, { push: async (text, ctx) => {
    if (!ctx.isProjectTrusted()) return { ok: false, text: "请先信任当前项目，再使用 Lark 推送。" };
    if (!inHerdr() || shuttingDown) return { ok: false, text: "请在 herdr 中运行 Pi 后再使用 Lark 推送。" };
    const cwd = await realpath(ctx.cwd);
    const stateDir = join(cwd, CONFIG_DIR_NAME, "lark-bot");
    const config = await loadConfig(stateDir);
    if (config?.version !== 2 || !config.enabled || !config.adminId)
      return { ok: false, text: "此项目的 Lark 机器人当前未在监听。" };
    if (controller && started?.cwd === cwd && started.appId === config.appId) return controller.push(text);
    return pushViaOwner(stateDir, cwd, config.appId, text);
  } });
  // One local utterance -> one registration request -> QR. Never route
  // forwarded messages, RPC, or a discussion about setup into a dialog.
  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive" || event.images?.length || ctx.mode !== "tui" ||
        !inHerdr() || !ctx.isProjectTrusted() || shuttingDown) return;
    if (!/^(?:(?:请\s*)?(?:帮我\s*|给我\s*|我要\s*|我想\s*)?(?:配置|连接|绑定|初始化)(?:一下|一个)?\s*|(?:please )?(?:set up|setup|configure|connect|link) (?:a |the )?)(?:lark|飞书|feishu)[ -]*(?:bot|机器人)[。！!.]?$/i.test(event.text.trim())) return;
    await run("link", ctx);
    return { action: "handled" };
  });
  pi.registerCommand("lark-bot", {
    description: "Project-local Feishu/Lark bot: link, on, off",
    getArgumentCompletions(prefix) {
      return commands.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    handler: (args, ctx) => run(args, ctx),
  });
  async function run(args: string, ctx: ExtensionContext, restoreAppId?: string, automatic = false): Promise<void> {
      if (ctx.mode !== "tui") { ctx.ui.notify("/lark-bot 需要在交互式 Pi 终端中使用。", "error"); return; }
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const [command] = parts;
      const rest = parts.slice(1).join(" ");
      if (command === "help") { ctx.ui.notify(help, "info"); return; }
      if (command && !commands.includes(command)) { ctx.ui.notify(help, "warning"); return; }
      if (!ctx.isProjectTrusted()) { ctx.ui.notify("请先信任当前项目。", "error"); return; }
      if (!inHerdr()) { ctx.ui.notify("请先在 herdr 中启动 Pi，再使用 /lark-bot。", "error"); return; }
      if (operation || shuttingDown) { if (!automatic) ctx.ui.notify("另一个操作尚未完成，请稍后重试。", "warning"); return; }
      operation = true;
      try {
        if (stopInFlight) await stopInFlight.catch(() => {});
        const cwd = await realpath(ctx.cwd);
        const stateDir = join(cwd, CONFIG_DIR_NAME, "lark-bot");
        if (controller && !controller.status.active) await stop(controller).catch(() => {});
        if (!command) {
          const config = await loadConfig(stateDir), status = controller?.status;
          const current = config?.version === 2 ? config : undefined;
          const target = status?.pushTarget ?? (config ? await loadPushTarget(stateDir, config.appId) : undefined);
          const lock = await inspectLock(stateDir);
          const listener = status?.active ? "enabled in this pi"
            : lock.state === "running" ? `another pi holds the project lock (PID ${lock.pid})`
            : lock.state === "none" ? "stopped"
            : lock.state === "stale" ? "dead owner; next start will verify and recover the lock"
            : "unverified project owner; inspect it manually before retrying";
          ctx.ui.notify([
            `Project: ${cwd}`,
            `Credentials: ${config ? `${config.brand} / ${config.appId}` : "not connected; run /lark-bot link"}`,
            `Listener: ${listener} · Connection: ${status?.connection ?? "stopped"}`,
            `Admin: ${current?.adminId ?? "not bound; scan QR via /lark-bot link"}`,
            `Authorized users: ${current?.allowlist.length ?? 0} · Groups: ${current?.groups?.length ?? 0} · Chats: ${status?.users ?? 0} · Pending handoffs: ${status?.queued ?? 0}`,
            `Push target: ${target ? `${target.chatType === "group" ? "group" : "direct chat"} ${target.chatId}` : "none (pushing disabled)"}`,
            ...(status?.sessions.map((session) => `${session.userId} → pane ${session.paneId ?? "starting"} · ${session.connected ? "connected" : "disconnected"}`) ?? []),
            `Storage: ${stateDir}`,
          ].join("\n"), "info");
          return;
        }
        if (command === "off") {
          if (!controller && (await inspectLock(stateDir)).state === "running") throw new Error("另一个 Pi 持有项目锁，请在该会话执行 /lark-bot off。");
          // A non-owner cannot turn off somebody else's live controller.
          let persistError: unknown;
          try {
            if (controller) await setEnabledFor(stateDir, started!.appId, false);
            else if (await loadConfig(stateDir)) {
              const unlock = await acquireLock(stateDir);
              try {
                const config = await migrateConfig(stateDir);
                if (config) await setEnabledFor(stateDir, config.appId, false);
              } finally { await unlock(); }
            }
          } catch (error) { persistError = error; }
          stopPolling(ctx);
          if (controller) ctx.ui.setStatus("lark-bot", undefined);
          await stop();
          if (persistError) {
            const detail = persistError instanceof Error ? persistError.message : "unknown error";
            ctx.ui.notify(`Lark bot stopped locally; saving the disabled state failed: ${detail}`, "warning");
          } else {
            ctx.ui.notify("Lark bot stopped. Automatic listening disabled; session history preserved.", "info");
          }
          return;
        }
        if (command === "push") {
          if (rest) { ctx.ui.notify("用法：/lark-bot push。只有管理员能在飞书或 Lark 聊天中更改或清除推送目标。", "warning"); return; }
          const config = await loadConfig(stateDir);
          if (!config) throw new Error("请先执行 /lark-bot link 连接机器人。");
          const current = controller?.status.pushTarget ?? await loadPushTarget(stateDir, config.appId);
          ctx.ui.notify(current
            ? `Push target: ${current.chatType === "group" ? "group" : "direct chat"} ${current.chatId}`
            : "No push target configured. The admin can set it in Feishu/Lark chat.", "info");
          return;
        }
        if (controller) { ctx.ui.notify("请先执行 /lark-bot off，再修改配置或重启监听。", "warning"); return; }
        if (command === "link") {
          await prepareState(cwd, CONFIG_DIR_NAME);
          const unlock = await acquireLock(stateDir);
          try {
            if (await loadConfig(stateDir) && !await ctx.ui.confirm("Reconnect or replace this project's bot?", "Reconnecting the same bot keeps its existing admin. Existing sessions will be preserved.", { signal: setupAbort.signal })) return;
            const { connectBot, requestBotPermissions } = await import("./setup.ts");
            const config = await connectBot(ctx, setupAbort.signal);
            if (!config || shuttingDown) return;
            const saved = await saveCredentials(stateDir, config);
            ctx.ui.notify("Credentials saved in project .pi/lark-bot/. Checking bot permissions…", "info");
            let missing = await missingBotPermissions(config, setupAbort.signal);
            if (missing?.length && !shuttingDown) {
              missing = await requestBotPermissions(ctx, config, missing, setupAbort.signal);
            }
            if (shuttingDown) return;
            if (missing?.length === 0) {
              if (saved.adminId) ctx.ui.notify(`Admin: ${saved.adminId}. Required bot permissions are granted. Run /lark-bot on to start listening.`, "info");
            } else {
              const title = missing ? "机器人权限尚未确认生效" : "无法确认机器人权限";
              const note = missing ? permissionInstructions(config, missing)
                : "连接已保存。请稍后重试 /lark-bot link，或在开放平台核对机器人权限。";
              ctx.ui.notify(`${title}\n${note}`, "warning");
            }
            if (!saved.adminId && !shuttingDown) ctx.ui.notify(missingAdmin, "warning");
          } finally { await unlock(); }
          return;
        }
        const initial = await loadConfig(stateDir);
        if (!initial) throw new Error("请先执行 /lark-bot link 连接机器人。");
        if (initial.version !== 2 || !initial.adminId) throw new Error(missingAdmin);
        if (!automatic) requireHerdr();
        if (restoreAppId !== undefined && initial.appId !== restoreAppId) throw new Error("机器人配置已变化，请重新执行 /lark-bot on。");
        if (!automatic && !await ctx.ui.confirm("Enable remote code execution?", "The admin and authorized users, including members of authorized groups, can read and modify project files and run code. Group replies are visible to all members. Only the admin can manage access and the push target.", { signal: setupAbort.signal })) return;
        if (shuttingDown) return;
        release = await acquireLock(stateDir);
        try {
          // Configuration may have changed during the confirmation dialog.
          const locked = await loadConfig(stateDir);
          if (locked?.version !== 2 || !locked.adminId) throw new Error(missingAdmin);
          if (locked.appId !== initial.appId || locked.adminId !== initial.adminId) throw new Error("配置已变化，请检查后重试。");
          if (automatic && !locked.enabled) { await stop(); return; }
          const domain = locked.domain ?? await probeRegistrationDomain(locked, locked.brand);
          // Recheck identity in the same transaction as enabling. A queued
          // takeover must never undo a concurrent off or admin removal.
          const config = await updateConfig(stateDir, (current) => {
            if (!current.adminId) throw new Error(missingAdmin);
            if (current.appId !== initial.appId || current.adminId !== initial.adminId) throw new Error("配置已变化，请检查后重试。");
            if (!automatic) current.enabled = true;
            if (current.enabled && domain) current.domain ??= domain;
          });
          if (!config.enabled) { await stop(); return; }
          const [{ LarkTransport }, { HerdrWorkers }, { BotController }] = await Promise.all([
            import("./lark.ts"), import("./panes.ts"), import("./controller.ts"),
          ]);
          if (shuttingDown) { await stop(); return; }
          let lastErrorAt = 0;
          const onError = (error: unknown) => {
            if (Date.now() - lastErrorAt < 5000 || shuttingDown) return;
            lastErrorAt = Date.now();
            // Only our sanitized transport and herdr errors may reach the UI.
            const detail = error instanceof Error && /^(Lark (接口|连接)|herdr |无法读取 herdr)/.test(error.message)
              ? `（${error.message.slice(0, 240)}）` : "";
            ctx.ui.notify(`Lark 机器人操作失败${detail}，请检查网络、应用权限和对应的 herdr 标签页。历史已保存在本机。`, "error");
          };
          const brand = config.brand === "lark" ? "Lark" : "Feishu";
          const transport = new LarkTransport(config, onError, undefined, join(stateDir, "attachments"), cwd);
          // Only outbound delivery uses worker IPC; management requires a sender event.
          let served: BotController | undefined;
          const workers = new HerdrWorkers({ cwd, stateDir, appId: config.appId, brand: config.brand,
            model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            thinkingLevel: pi.getThinkingLevel(),
            onRequest: (key, request) => served
              ? served.handleWorkerRequest(key, request)
              : Promise.resolve({ ok: false, text: "Lark 控制端尚未就绪。" }) });
          const instance = new BotController({ config, stateDir, transport, workers,
            defaultModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            availableModels: ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, id: model.id })),
            onError,
            onNotice: (text) => { if (!shuttingDown) ctx.ui.notify(text, "info"); },
            onStatus: () => {
              if (shuttingDown) return;
              ctx.ui.setStatus("lark-bot", controller?.status.active ? ctx.ui.theme.fg("accent", `🐤 ${brand}`) : undefined);
            },
            onStopped: () => {
              const stopped = controller;
              if (!stopped) return;
              void stop(stopped).then(() => {
                if (shuttingDown) return;
                peerStatus = undefined;
                ctx.ui.setStatus("lark-bot", undefined);
                ctx.ui.notify("Lark 监听已停止；本地锁与推送端点已释放，修复配置后可重新执行 /lark-bot on。", "warning");
              }).catch((error) => {
                if (!shuttingDown) ctx.ui.notify(`Lark 监听已停止，但清理本地资源失败：${error instanceof Error ? error.message : "unknown error"}`, "error");
              });
            },
          });
          transport.setCardActionHandler((messageId, chatId, operatorId, value) => instance.handleModelCardAction(messageId, chatId, operatorId, value));
          served = instance;
          controller = instance;
          peerStatus = undefined;
          await instance.start();
          if (shuttingDown) { await stop(); return; }
          closePush = await servePush(stateDir, cwd, config.appId, release!.token, (text) => instance.push(text));
          started = { cwd, appId: config.appId };
          lastAutomaticError = undefined;
          ctx.ui.notify("Lark bot enabled. Only the admin can manage access and the push target. Group messages require an @mention of this bot. Run /lark-bot off to disable.", "info");
        } catch (error) { await stop(); throw error; }
      } catch (error) {
        const text = error instanceof Error ? error.message : "Lark 机器人操作失败，请检查配置后重试。";
        // Automatic takeovers retry every poll: another Pi winning the lock is
        // expected, and a persistent failure is reported once.
        if (automatic && (/已有正在运行或身份未确认|正在恢复控制端/.test(text) || text === lastAutomaticError)) return;
        if (automatic) lastAutomaticError = text;
        ctx.ui.notify(text, "error");
      } finally { operation = false; flushWake(); }
  }
}
