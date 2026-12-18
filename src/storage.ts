import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, unlink, utimes, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BotCommandConfig, BotConfig, BotConfigV1, BotConfigV2, PushTarget } from "./types.ts";
import type { Endpoint } from "./push-ipc.ts";

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export async function privateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`目录不安全，已拒绝访问：${path}`);
  await chmod(path, 0o700);
}

export async function readPrivateJson(path: string, repairPermissions = true): Promise<unknown> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error(`私有文件无效或过大：${path}`);
    if (repairPermissions) await handle.chmod(0o600);
    try { return JSON.parse(await handle.readFile("utf8")); }
    catch { throw new Error(`私有文件的 JSON 格式无效：${path}`); }
  } finally { await handle.close(); }
}

export interface ConfigSnapshot { config: BotConfigV2; fingerprint: string }

/** Read config.json and its fingerprint from the same file descriptor/version. */
export async function readConfigSnapshot(stateDir: string): Promise<ConfigSnapshot | undefined> {
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  const path = join(stateDir, "config.json");
  for (let attempt = 0; attempt < 3; attempt++) {
    let handle;
    try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > 4 * 1024 * 1024) throw new Error(`私有文件无效或过大：${path}`);
      await handle.chmod(0o600).catch(() => {});
      const raw = await handle.readFile("utf8");
      const after = await handle.stat();
      if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs ||
        before.size !== after.size || Buffer.byteLength(raw) !== after.size) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); }
      catch { throw new Error(`私有文件的 JSON 格式无效：${path}`); }
      const config = validateConfig(parsed);
      if (config.version !== 2) throw new Error("机器人配置已损坏或降级。");
      return { config, fingerprint: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}` };
    } finally { await handle.close(); }
  }
  throw new Error("配置文件持续变化，无法读取一致快照。");
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await privateDir(dirname(path));
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally { await handle.close(); }
  try { await rename(temp, path); }
  finally { await unlink(temp).catch(() => {}); }
}

async function checkStateDirs(stateDir: string): Promise<void> {
  for (const dir of [dirname(stateDir), stateDir]) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`配置目录不安全，已拒绝访问：${dir}`);
  }
}

async function ensureIgnore(parent: string): Promise<void> {
  await mkdir(parent, { recursive: true });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("项目配置目录不能是符号链接。");
  const ignore = join(parent, ".gitignore");
  let content = "";
  try {
    if ((await lstat(ignore)).isSymbolicLink()) throw new Error("项目配置目录中的 .gitignore 不能是符号链接。");
    content = await readFile(ignore, "utf8");
  } catch (error) { if (!isMissing(error)) throw error; }
  if (!content.split(/\r?\n/).includes("/lark-bot/")) {
    const handle = await open(ignore, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o644);
    try { await handle.writeFile(`${content && !content.endsWith("\n") ? "\n" : ""}/lark-bot/\n`); }
    finally { await handle.close(); }
  }
}

/** Add ignore before any credential is created; never modify global Git configuration. */
export async function prepareState(cwd: string, configDirName: string): Promise<string> {
  const parent = join(cwd, configDirName);
  await mkdir(parent, { recursive: true });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("项目配置目录不能是符号链接。");
  await ensureIgnore(parent);
  const dir = join(parent, "lark-bot");
  await privateDir(dir);
  return dir;
}

const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validateCommandSpec(value: unknown, label = ""): BotCommandConfig {
  const spec = value as { argv?: unknown } | null;
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || !Array.isArray(spec.argv) ||
    spec.argv.length === 0 || spec.argv.length > 64 ||
    spec.argv.some((arg) => typeof arg !== "string" || !arg || arg.length > 4096 || arg.includes("\0"))) {
    throw new Error(`机器人配置无效：命令${label ? ` ${label} ` : ""}的 argv 必须是非空字符串数组。`);
  }
  return { argv: [...spec.argv as string[]] };
}

export function validateCommands(value: unknown): Record<string, BotCommandConfig> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("机器人配置无效：commands 必须是以命令名为键的对象。");
  }
  const commands: Record<string, BotCommandConfig> = {};
  for (const [name, spec] of Object.entries(value)) {
    if (!COMMAND_NAME.test(name)) throw new Error("机器人配置无效：命令名称只能包含字母、数字、下划线和连字符。");
    commands[name] = validateCommandSpec(spec, name);
  }
  return commands;
}

export function validateConfig(value: unknown): BotConfig {
  const c = value as {
    version?: unknown; brand?: unknown; domain?: unknown; appId?: unknown; appSecret?: unknown;
    enabled?: unknown; allowlist?: unknown; pushTarget?: unknown; commands?: unknown;
  } | null;
  if (!c || typeof c !== "object" || Array.isArray(c) ||
    !["feishu", "lark"].includes(c.brand as string ?? "") ||
    typeof c.appId !== "string" || !/^cli_[a-zA-Z0-9_-]+$/.test(c.appId) ||
    typeof c.appSecret !== "string" || !c.appSecret.trim() || c.appSecret.length > 4096) {
    throw new Error("机器人配置无效：请检查品牌、以 cli_ 开头的 App ID 和 App Secret。");
  }
  const brand = c.brand as "feishu" | "lark";
  const domain: { domain?: "feishu" | "lark" } = c.domain === "feishu" || c.domain === "lark" ? { domain: c.domain } : {};
  if (c.version === 1) {
    return { version: 1, brand, ...domain, appId: c.appId, appSecret: c.appSecret };
  }
  if (c.version === 2) {
    if (typeof c.enabled !== "boolean") throw new Error("机器人配置无效：enabled 必须为布尔值。");
    if (!Array.isArray(c.allowlist) || c.allowlist.some((user) => typeof user !== "string" || !user || user.length > 256)) {
      throw new Error("机器人配置无效：allowlist 必须是用户 ID 字符串数组。");
    }
    let pushTarget: PushTarget | null = null;
    if (c.pushTarget !== null && c.pushTarget !== undefined) {
      try { pushTarget = validatePushTarget(c.pushTarget); }
      catch { throw new Error("机器人配置无效：pushTarget 格式无效。"); }
    } else if (c.pushTarget === undefined) {
      throw new Error("机器人配置无效：pushTarget 必须为对象或 null。");
    }
    return {
      version: 2, brand, ...domain, appId: c.appId, appSecret: c.appSecret,
      enabled: c.enabled, allowlist: [...new Set(c.allowlist as string[])].sort(), pushTarget,
      commands: validateCommands(c.commands),
    };
  }
  throw new Error("机器人配置无效：请检查品牌、以 cli_ 开头的 App ID 和 App Secret。");
}

export async function loadConfig(stateDir: string): Promise<BotConfig | undefined> {
  try {
    await checkStateDirs(stateDir);
    return validateConfig(await readPrivateJson(join(stateDir, "config.json")));
  } catch (error) { if (isMissing(error)) return undefined; throw error; }
}

/** Allowlisted senders are user open_ids only; group chats are never authorized as a unit. */
export function validateAllowlist(value: unknown): { appId: string; users: string[] } {
  const stored = value as { appId?: unknown; users?: unknown } | null;
  if (!stored || typeof stored.appId !== "string" || !Array.isArray(stored.users) ||
    stored.users.some((user) => typeof user !== "string" || !user)) throw new Error("allowlist.json 格式无效，请检查白名单文件。");
  return { appId: stored.appId, users: stored.users as string[] };
}

export function validatePushTarget(value: unknown): PushTarget {
  const target = value as Partial<PushTarget> | null;
  if (!target || typeof target !== "object" || Array.isArray(target) || target.version !== 1 || typeof target.appId !== "string" || !target.appId ||
    typeof target.chatId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(target.chatId) ||
    (target.chatType !== "p2p" && target.chatType !== "group")) {
    throw new Error("push-target.json 格式无效：请检查 appId、chatId 和 chatType。");
  }
  return { version: 1, appId: target.appId, chatId: target.chatId, chatType: target.chatType,
    setBy: typeof target.setBy === "string" ? target.setBy : "",
    setAt: typeof target.setAt === "string" ? target.setAt : "" };
}

async function readConfigIfExists(stateDir: string): Promise<BotConfig | undefined> {
  try {
    await checkStateDirs(stateDir);
    return validateConfig(await readPrivateJson(join(stateDir, "config.json")));
  } catch (error) { if (isMissing(error)) return undefined; throw error; }
}

async function readLegacyEnabled(stateDir: string, appId: string): Promise<boolean> {
  try {
    const value = await readPrivateJson(join(stateDir, "enabled.json")) as { appId?: unknown; enabled?: unknown } | null;
    if (!value || typeof value !== "object" || typeof value.appId !== "string" || typeof value.enabled !== "boolean") {
      throw new Error("enabled.json 格式无效，请检查自动监听配置。");
    }
    return value.appId === appId && value.enabled;
  } catch (error) { if (isMissing(error)) return false; throw error; }
}

async function readLegacyAllowlist(stateDir: string, appId: string): Promise<string[]> {
  try {
    const stored = validateAllowlist(await readPrivateJson(join(stateDir, "allowlist.json")));
    return stored.appId === appId ? [...new Set(stored.users)].sort() : [];
  } catch (error) { if (isMissing(error)) return []; throw error; }
}

async function readLegacyPushTarget(stateDir: string, appId: string): Promise<PushTarget | null> {
  try {
    const target = validatePushTarget(await readPrivateJson(join(stateDir, "push-target.json")));
    return target.appId === appId ? target : null;
  } catch (error) { if (isMissing(error)) return null; throw error; }
}

const LEGACY_FILES = ["enabled.json", "allowlist.json", "push-target.json"];

const stateLocks = new Map<string, Promise<void>>();
const CONFIG_LOCK_STALE_MS = 30_000;
const CONFIG_REAPER_STALE_MS = 30_000;

async function processAlive(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function writeLockOwner(dir: string, token: string): Promise<void> {
  await writeFile(join(dir, "owner.json"), `${JSON.stringify({ pid: process.pid, token })}
`, { mode: 0o600 });
}

async function readLockOwner(dir: string): Promise<{ pid: number; token: string } | undefined> {
  try {
    const raw = await readFile(join(dir, "owner.json"), "utf8");
    const value = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    if (!value || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0 || typeof value.token !== "string") return undefined;
    return { pid: value.pid as number, token: value.token };
  } catch { return undefined; }
}

async function lockIsStale(dir: string, staleMs: number): Promise<boolean> {
  let stat;
  try { stat = await lstat(dir); }
  catch (error) { if (isMissing(error)) return false; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
  const owner = await readLockOwner(dir);
  if (owner && !await processAlive(owner.pid)) return true;
  return Date.now() - stat.mtimeMs > staleMs;
}

async function releaseOwnedLock(dir: string, token: string): Promise<void> {
  try {
    const owner = await readLockOwner(dir);
    if (owner?.token === token) await rm(dir, { recursive: true, force: true });
  } catch { /* never mask the caller's result */ }
}

async function acquireReaper(stateDir: string, deadline: number): Promise<{ dir: string; token: string } | undefined> {
  const dir = join(stateDir, ".config.lock.reap");
  const token = randomUUID();
  for (;;) {
    try {
      await mkdir(dir, { mode: 0o700 });
      await writeLockOwner(dir, token);
      return { dir, token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        await releaseOwnedLock(dir, token);
        throw error;
      }
      try {
        if (await lockIsStale(dir, CONFIG_REAPER_STALE_MS)) {
          await rm(dir, { recursive: true, force: true });
          continue;
        }
      } catch (inner) { if (!isMissing(inner)) throw inner; continue; }
      if (Date.now() > deadline) return undefined;
      await sleep(5 + Math.floor(Math.random() * 15));
    }
  }
}

/** Serialize read-modify-write config updates in-process and across processes. */
async function withStateLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const previous = stateLocks.get(stateDir) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const current = new Promise<void>((resolve) => { releaseInProcess = resolve; });
  const tail = previous.then(() => current);
  stateLocks.set(stateDir, tail);
  await previous;
  const lockDir = join(stateDir, ".config.lock");
  const token = randomUUID();
  let held = false;
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await mkdir(lockDir, { mode: 0o700 });
        try { await writeLockOwner(lockDir, token); }
        catch (error) { await rm(lockDir, { recursive: true, force: true }).catch(() => {}); throw error; }
        held = true;
        heartbeat = setInterval(() => {
          const now = new Date();
          void utimes(lockDir, now, now).catch(() => {});
        }, 5_000);
        heartbeat.unref?.();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let stale = false;
        try { stale = await lockIsStale(lockDir, CONFIG_LOCK_STALE_MS); }
        catch (inner) { if (!isMissing(inner)) throw inner; }
        if (stale) {
          const reaper = await acquireReaper(stateDir, deadline);
          if (reaper) {
            try {
              // Recheck under the reaper mutex: a successor may already hold a fresh lock.
              if (await lockIsStale(lockDir, CONFIG_LOCK_STALE_MS)) {
                await rm(lockDir, { recursive: true, force: true });
              }
            } finally { await releaseOwnedLock(reaper.dir, reaper.token); }
          }
          continue;
        }
        if (Date.now() > deadline) throw new Error("配置更新繁忙，请稍后重试。");
        await sleep(5 + Math.floor(Math.random() * 15));
      }
    }
    return await fn();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (held) await releaseOwnedLock(lockDir, token);
    releaseInProcess();
    if (stateLocks.get(stateDir) === tail) stateLocks.delete(stateDir);
  }
}

async function writeConfigAtomic(stateDir: string, config: BotConfigV2): Promise<void> {
  await privateDir(stateDir);
  const path = join(stateDir, "config.json");
  const temp = `${path}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temp, path);
    committed = true;
  } finally {
    if (!committed) await unlink(temp).catch(() => {});
  }
  await chmod(path, 0o600).catch(() => {});
}

async function cleanupStaleTemps(stateDir: string): Promise<void> {
  try {
    for (const name of await readdir(stateDir)) {
      if (/^config\.json\..*\.tmp$/.test(name)) await rm(join(stateDir, name), { force: true }).catch(() => {});
    }
  } catch (error) { if (!isMissing(error)) throw error; }
}

interface SeenState { appId: string; ids: string[] }

async function readSeenState(stateDir: string): Promise<SeenState | undefined> {
  try {
    const value = await readPrivateJson(join(stateDir, "seen.json")) as { appId?: unknown; ids?: unknown } | null;
    if (!value || typeof value !== "object" || typeof value.appId !== "string" ||
      !Array.isArray(value.ids) || value.ids.some((id) => typeof id !== "string")) {
      throw new Error("seen.json 格式无效，请检查消息去重记录。");
    }
    return { appId: value.appId, ids: value.ids as string[] };
  } catch (error) { if (isMissing(error)) return undefined; throw error; }
}

/** Remember which App ID owns the saved authorization/enabled/push state, using the existing state file. */
async function reconcileAppBindingLocked(stateDir: string, config: BotConfigV2): Promise<BotConfigV2> {
  const seen = await readSeenState(stateDir);
  if (seen && seen.appId !== config.appId) {
    const reset = validateConfig({ ...config, enabled: false, allowlist: [], pushTarget: null }) as BotConfigV2;
    await writeConfigAtomic(stateDir, reset);
    await writePrivateJson(join(stateDir, "seen.json"), { appId: reset.appId, ids: [] });
    return reset;
  }
  if (!seen) await writePrivateJson(join(stateDir, "seen.json"), { appId: config.appId, ids: [] });
  return config;
}

async function migrateConfigLocked(stateDir: string): Promise<BotConfigV2 | undefined> {
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  let config: BotConfig | undefined;
  try { config = validateConfig(await readPrivateJson(join(stateDir, "config.json"))); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  if (config.version === 2) {
    await privateDir(stateDir);
    await ensureIgnore(dirname(stateDir));
    await cleanupStaleTemps(stateDir);
    return reconcileAppBindingLocked(stateDir, config);
  }
  // Validate every legacy sidecar before touching anything, so a corrupt file never yields a partial v2.
  const enabled = await readLegacyEnabled(stateDir, config.appId);
  const allowlist = await readLegacyAllowlist(stateDir, config.appId);
  const pushTarget = await readLegacyPushTarget(stateDir, config.appId);
  const migrated = validateConfig({
    version: 2, brand: config.brand, ...(config.domain ? { domain: config.domain } : {}),
    appId: config.appId, appSecret: config.appSecret, enabled, allowlist, pushTarget, commands: {},
  }) as BotConfigV2;
  await ensureIgnore(dirname(stateDir));
  await writeConfigAtomic(stateDir, migrated);
  for (const file of LEGACY_FILES) await rm(join(stateDir, file), { force: true }).catch(() => {});
  await cleanupStaleTemps(stateDir);
  return reconcileAppBindingLocked(stateDir, migrated);
}

/** Safely merge legacy v1 config and sidecars into the single v2 config.json. Idempotent. */
export async function migrateConfig(stateDir: string): Promise<BotConfigV2 | undefined> {
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  return withStateLock(stateDir, () => migrateConfigLocked(stateDir));
}

async function updateConfigLocked(
  stateDir: string,
  mutate: (config: BotConfigV2) => BotConfigV2 | void,
): Promise<BotConfigV2 | undefined> {
  const current = await migrateConfigLocked(stateDir);
  if (!current) return undefined;
  const draft = JSON.parse(JSON.stringify(current)) as BotConfigV2;
  const returned = mutate(draft);
  const next = validateConfig(returned ?? draft);
  if (next.version !== 2) throw new Error("机器人配置无效：仅支持 version 2。");
  if (JSON.stringify(next) !== JSON.stringify(current)) await writeConfigAtomic(stateDir, next);
  await cleanupStaleTemps(stateDir);
  return next;
}

/** Atomic read-modify-write of the v2 config. Invalid mutations leave the file untouched. */
export async function updateConfig(
  stateDir: string,
  mutate: (config: BotConfigV2) => BotConfigV2 | void,
): Promise<BotConfigV2> {
  return withStateLock(stateDir, async () => {
    const next = await updateConfigLocked(stateDir, mutate);
    if (!next) throw new Error("机器人配置不存在，请先连接机器人。");
    return next;
  });
}

export async function updateCommands(
  stateDir: string, name: string, argv: unknown, appId?: string,
): Promise<BotConfigV2> {
  if (!COMMAND_NAME.test(name)) throw new Error("命令名称无效：请使用字母、数字、下划线或连字符。");
  const spec = validateCommandSpec({ argv }, name);
  return updateConfig(stateDir, (config) => {
    if (appId !== undefined && config.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
    config.commands = { ...config.commands, [name]: spec };
  });
}

/** Connect or replace credentials; a changed App ID never inherits authorization, target or enabled state. */
export async function saveCredentials(
  stateDir: string,
  credentials: Pick<BotConfigV1, "brand" | "domain" | "appId" | "appSecret">,
): Promise<BotConfigV2> {
  const validated = validateConfig({
    version: 1, brand: credentials.brand, appId: credentials.appId, appSecret: credentials.appSecret,
    ...(credentials.domain ? { domain: credentials.domain } : {}),
  }) as BotConfigV1;
  return withStateLock(stateDir, async () => {
    const existing = await migrateConfigLocked(stateDir);
    const sameApp = existing?.appId === validated.appId;
    const domain = validated.domain ?? (sameApp ? existing?.domain : undefined);
    const next = validateConfig({
      version: 2, brand: validated.brand, ...(domain ? { domain } : {}),
      appId: validated.appId, appSecret: validated.appSecret,
      enabled: sameApp ? existing!.enabled : false,
      allowlist: sameApp ? existing!.allowlist : [],
      pushTarget: sameApp ? existing!.pushTarget : null,
      commands: existing?.commands ?? {},
    }) as BotConfigV2;
    await ensureIgnore(dirname(stateDir));
    await writeConfigAtomic(stateDir, next);
    for (const file of LEGACY_FILES) await rm(join(stateDir, file), { force: true }).catch(() => {});
    await cleanupStaleTemps(stateDir);
    if (!sameApp || !await readSeenState(stateDir)) {
      await writePrivateJson(join(stateDir, "seen.json"), { appId: next.appId, ids: [] });
    }
    return next;
  });
}

export async function loadAllowlist(stateDir: string, appId: string): Promise<Set<string>> {
  const config = await readConfigIfExists(stateDir);
  if (config?.version === 2) return new Set(config.appId === appId ? config.allowlist : []);
  try {
    const stored = validateAllowlist(await readPrivateJson(join(stateDir, "allowlist.json")));
    return new Set(stored.appId === appId ? stored.users : []);
  } catch (error) { if (isMissing(error)) return new Set(); throw error; }
}

export async function saveAllowlist(stateDir: string, appId: string, users: Iterable<string>): Promise<void> {
  const sorted = [...new Set(users)].sort();
  await withStateLock(stateDir, async () => {
    const current = await migrateConfigLocked(stateDir);
    if (current) {
      if (current.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
      const next = validateConfig({ ...current, allowlist: sorted }) as BotConfigV2;
      if (JSON.stringify(next) !== JSON.stringify(current)) await writeConfigAtomic(stateDir, next);
      await cleanupStaleTemps(stateDir);
      return;
    }
    await writePrivateJson(join(stateDir, "allowlist.json"), { appId, users: sorted });
  });
}

export async function changeAllowlist(
  stateDir: string, appId: string, mutate: (users: Set<string>) => void,
): Promise<{ users: string[]; changed: boolean }> {
  return withStateLock(stateDir, async () => {
    const current = await migrateConfigLocked(stateDir);
    if (current) {
      if (current.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
      const users = new Set(current.allowlist);
      const before = JSON.stringify([...users].sort());
      mutate(users);
      const after = [...users].sort();
      const changed = JSON.stringify(after) !== before;
      if (changed) {
        const next = validateConfig({ ...current, allowlist: after }) as BotConfigV2;
        await writeConfigAtomic(stateDir, next);
      }
      await cleanupStaleTemps(stateDir);
      return { users: after, changed };
    }
    let users: Set<string>;
    try {
      const stored = validateAllowlist(await readPrivateJson(join(stateDir, "allowlist.json")));
      users = new Set(stored.appId === appId ? stored.users : []);
    } catch (error) { if (isMissing(error)) users = new Set(); else throw error; }
    const before = JSON.stringify([...users].sort());
    mutate(users);
    const after = [...users].sort();
    if (JSON.stringify(after) === before) return { users: after, changed: false };
    await writePrivateJson(join(stateDir, "allowlist.json"), { appId, users: after });
    return { users: after, changed: true };
  });
}

export async function loadPushTarget(stateDir: string, appId: string): Promise<PushTarget | undefined> {
  const config = await readConfigIfExists(stateDir);
  if (config?.version === 2) {
    if (config.appId !== appId || !config.pushTarget || config.pushTarget.appId !== appId) return undefined;
    return config.pushTarget;
  }
  try {
    const target = validatePushTarget(await readPrivateJson(join(stateDir, "push-target.json")));
    return target.appId === appId ? target : undefined;
  } catch (error) { if (isMissing(error)) return undefined; throw error; }
}

async function applyPushTargetLocked(
  stateDir: string, current: BotConfigV2, appId: string, target: PushTarget | undefined,
): Promise<void> {
  if (current.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
  if (target && target.appId !== appId) throw new Error("推送目标不属于当前机器人。");
  const next = validateConfig({ ...current, pushTarget: target ?? null }) as BotConfigV2;
  if (JSON.stringify(next) !== JSON.stringify(current)) await writeConfigAtomic(stateDir, next);
  await cleanupStaleTemps(stateDir);
}

export async function setPushTargetFor(stateDir: string, appId: string, target: PushTarget | undefined): Promise<void> {
  await withStateLock(stateDir, async () => {
    const current = await migrateConfigLocked(stateDir);
    if (current) { await applyPushTargetLocked(stateDir, current, appId, target); return; }
    const path = join(stateDir, "push-target.json");
    if (target) await writePrivateJson(path, target);
    else await rm(path, { force: true });
  });
}

export async function savePushTarget(stateDir: string, target: PushTarget | undefined, appId?: string): Promise<void> {
  await withStateLock(stateDir, async () => {
    const current = await migrateConfigLocked(stateDir);
    if (current) {
      const owner = appId ?? target?.appId ?? current.appId;
      await applyPushTargetLocked(stateDir, current, owner, target);
      return;
    }
    const path = join(stateDir, "push-target.json");
    if (target) await writePrivateJson(path, target);
    else await rm(path, { force: true });
  });
}

export async function enabledForApp(stateDir: string, appId: string): Promise<boolean> {
  const config = await readConfigIfExists(stateDir);
  if (config?.version === 2) return config.appId === appId && config.enabled;
  return readLegacyEnabled(stateDir, appId);
}

export async function setEnabledFor(stateDir: string, appId: string, enabled: boolean): Promise<void> {
  await withStateLock(stateDir, async () => {
    const current = await migrateConfigLocked(stateDir);
    if (current) {
      if (current.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
      const next = validateConfig({ ...current, enabled }) as BotConfigV2;
      if (JSON.stringify(next) !== JSON.stringify(current)) await writeConfigAtomic(stateDir, next);
      await cleanupStaleTemps(stateDir);
      return;
    }
    await writePrivateJson(join(stateDir, "enabled.json"), { appId, enabled });
  });
}

type Lock = { pid: number; token: string };
async function probe(stateDir: string, lock: Lock): Promise<"live" | "dead" | "unknown"> {
  let endpoint: Endpoint;
  try { endpoint = await readPrivateJson(join(stateDir, "push-endpoint.json"), false) as Endpoint; }
  catch (error) { return isMissing(error) ? "dead" : "unknown"; }
  if (!endpoint || typeof endpoint.token !== "string" || typeof endpoint.ownerToken !== "string" || endpoint.ownerToken !== lock.token ||
    typeof endpoint.cwd !== "string" || typeof endpoint.appId !== "string" || typeof endpoint.socket !== "string" ||
    basename(endpoint.socket) !== "push.sock") return "unknown";
  try {
    const directory = await lstat(dirname(endpoint.socket));
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() ||
      (directory.mode & 0o777) !== 0o700) return "unknown";
    const socket = await lstat(endpoint.socket);
    if (!socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o777) !== 0o600) return "unknown";
  } catch (error) { if (isMissing(error)) return "dead"; return "unknown"; }
  return new Promise((resolve) => {
    const socket = createConnection(endpoint.socket); let data = "", done = false;
    const finish = (state: "live" | "dead" | "unknown") => {
      if (done) return; done = true; clearTimeout(timer); socket.destroy(); resolve(state);
    };
    const timer = setTimeout(() => finish("unknown"), 1000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ type: "ping", token: endpoint.token, cwd: endpoint.cwd, appId: endpoint.appId }) + "\n"));
    socket.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "dead" : "unknown"));
    socket.on("close", () => finish("unknown"));
    socket.on("data", (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > 4096) { finish("unknown"); return; }
      const end = data.indexOf("\n"); if (end < 0) return;
      try {
        const response = JSON.parse(data.slice(0, end));
        finish(response.ok === true && response.type === "status" && response.ownerToken === lock.token &&
          response.cwd === endpoint.cwd && response.appId === endpoint.appId && response.socket === endpoint.socket ? "live" : "unknown");
      } catch { finish("unknown"); }
    });
  });
}

export async function inspectLock(stateDir: string): Promise<{ state: "none" | "running" | "stale" | "invalid"; pid?: number }> {
  try {
    const record = await readPrivateJson(join(stateDir, "controller.lock"), false) as Lock;
    if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.token !== "string") return { state: "invalid" };
    const peer = await probe(stateDir, record);
    if (peer === "live") return { state: "running", pid: record.pid };
    if (peer === "unknown") return { state: "invalid", pid: record.pid }; // unresponsive owners fail closed
    try { process.kill(record.pid, 0); return { state: "running", pid: record.pid }; }
    catch (error) { return { state: (error as NodeJS.ErrnoException).code === "ESRCH" ? "stale" : "running", pid: record.pid }; }
  } catch (error) { return { state: isMissing(error) ? "none" : "invalid" }; }
}

/** Atomically claim the project; recover only a provably dead owner under a recovery mutex. */
export async function acquireLock(stateDir: string): Promise<(() => Promise<void>) & { token: string }> {
  const path = join(stateDir, "controller.lock");
  const token = randomUUID();
  const claim = async () => {
    const handle = await open(path, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, token })); }
    finally { await handle.close(); }
  };
  try { await claim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if ((await inspectLock(stateDir)).state !== "stale") throw new Error("此项目已有正在运行或身份未确认的 Lark 控制端，请检查 owner 会话。");
    const mutex = join(stateDir, "controller.recovery");
    try { await mkdir(mutex, { mode: 0o700 }); }
    catch { throw new Error("正在恢复控制端，或恢复状态无法确认；请稍后重试或手动检查。"); }
    try {
      const before = await lstat(path);
      if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid?.() ||
        (before.mode & 0o777) !== 0o600) throw new Error("控制端锁文件不安全，请手动检查。");
      const record = await readPrivateJson(path, false) as Lock;
      if ((await inspectLock(stateDir)).state !== "stale") throw new Error("恢复期间控制端 owner 已变化，请重新检查。");
      const after = await lstat(path);
      if (before.ino !== after.ino || before.dev !== after.dev) throw new Error("恢复期间控制端锁文件已变化，请重新检查。");
      // Only a dead process with a missing/refused endpoint may be reclaimed.
      const endpointPath = join(stateDir, "push-endpoint.json");
      try {
        const entry = await lstat(endpointPath);
        if (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== process.getuid?.() ||
          (entry.mode & 0o777) !== 0o600) throw new Error("控制端端点文件不安全，请手动检查。");
        const endpoint = await readPrivateJson(endpointPath, false) as Endpoint;
        if (endpoint.ownerToken !== record.token) throw new Error("无法确认控制端端点的身份，请手动检查。");
        await unlink(endpointPath);
      } catch (e) { if (!isMissing(e)) throw e; }
      await unlink(path);
      await claim();
    } finally { await rmdir(mutex); }
  }
  const unlock = (async () => {
    try {
      const record = await readPrivateJson(path) as Lock;
      if (record.token === token) await unlink(path);
    } catch (error) { if (!isMissing(error)) throw error; }
  }) as (() => Promise<void>) & { token: string };
  unlock.token = token;
  return unlock;
}
