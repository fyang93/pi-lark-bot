import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BotConfig, BotConfigV1, BotConfigV2, Endpoint, PushTarget } from "./types.ts";
import { validateCommands } from "./commands.ts";

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export async function privateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`目录不安全，已拒绝访问：${path}`);
  if ((stat.mode & 0o777) !== 0o700) await chmod(path, 0o700);
}

async function privateHandle(path: string, repairPermissions: boolean) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error(`私有文件无效或过大：${path}`);
    if (repairPermissions && (stat.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function readPrivateJson(path: string, repairPermissions = true): Promise<unknown> {
  const handle = await privateHandle(path, repairPermissions);
  try {
    try { return JSON.parse(await handle.readFile("utf8")); }
    catch { throw new Error(`私有文件的 JSON 格式无效：${path}`); }
  } finally { await handle.close(); }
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

export function isUserOpenId(value: unknown): value is string {
  return typeof value === "string" && /^ou_[A-Za-z0-9_-]{1,125}$/.test(value);
}

function validateAdminId(value: unknown): string | undefined {
  if (value === undefined || isUserOpenId(value)) return value;
  throw new Error("机器人配置无效：adminId 必须是用户 open_id。");
}

export function validateConfig(value: unknown): BotConfig {
  const c = value as {
    version?: unknown; brand?: unknown; domain?: unknown; appId?: unknown; appSecret?: unknown;
    adminId?: unknown; groups?: unknown; allowlist?: unknown; pushTarget?: unknown; commands?: unknown;
  } | null;
  if (!c || typeof c !== "object" || Array.isArray(c) ||
    !["feishu", "lark"].includes(c.brand as string ?? "") ||
    typeof c.appId !== "string" || !/^cli_[a-zA-Z0-9_-]+$/.test(c.appId) ||
    typeof c.appSecret !== "string" || !c.appSecret.trim() || c.appSecret.length > 4096) {
    throw new Error("机器人配置无效：请检查品牌、以 cli_ 开头的 App ID 和 App Secret。");
  }
  const brand = c.brand as "feishu" | "lark";
  const domain: { domain?: "feishu" | "lark" } = c.domain === "feishu" || c.domain === "lark" ? { domain: c.domain } : {};
  if (c.version === 1) return { version: 1, brand, ...domain, appId: c.appId, appSecret: c.appSecret };
  if (c.version !== 2) throw new Error("机器人配置无效：请检查品牌、以 cli_ 开头的 App ID 和 App Secret。");
  const adminId = validateAdminId(c.adminId);
  if (c.groups !== undefined && (!Array.isArray(c.groups) ||
    c.groups.some((id) => typeof id !== "string" || !/^oc_[A-Za-z0-9_-]{1,125}$/.test(id)))) {
    throw new Error("机器人配置无效：groups 必须是群聊 ID 数组。");
  }
  if (!Array.isArray(c.allowlist) || c.allowlist.some((user) => typeof user !== "string" || !user || user.length > 256)) {
    throw new Error("机器人配置无效：allowlist 必须是用户 ID 字符串数组。");
  }
  let pushTarget: PushTarget | null = null;
  if (c.pushTarget !== null && c.pushTarget !== undefined) {
    try { pushTarget = validatePushTarget(c.pushTarget); }
    catch { throw new Error("机器人配置无效：pushTarget 格式无效。"); }
  } else if (c.pushTarget === undefined) throw new Error("机器人配置无效：pushTarget 必须为对象或 null。");
  return {
    version: 2, brand, ...domain, appId: c.appId, appSecret: c.appSecret,
    ...(adminId ? { adminId } : {}),
    ...(c.groups ? { groups: [...new Set(c.groups as string[])].sort() } : {}),
    allowlist: [...new Set(c.allowlist as string[])].filter((id) => id !== adminId).sort(), pushTarget,
    commands: validateCommands(c.commands),
  };
}

async function checkStateDirs(stateDir: string): Promise<void> {
  for (const dir of [dirname(stateDir), stateDir]) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`配置目录不安全，已拒绝访问：${dir}`);
  }
}

async function readConfig(stateDir: string): Promise<BotConfig | undefined> {
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  try { return validateConfig(await readPrivateJson(join(stateDir, "config.json"))); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

export async function loadConfig(stateDir: string): Promise<BotConfig | undefined> {
  return readConfig(stateDir);
}

/** Read config.json and its fingerprint from the same file descriptor/version. */
export async function readConfigSnapshot(stateDir: string): Promise<{ config: BotConfigV2; fingerprint: string } | undefined> {
  const path = join(stateDir, "config.json");
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  for (let attempt = 0; attempt < 3; attempt++) {
    let handle;
    try { handle = await privateHandle(path, true); }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
    try {
      const before = await handle.stat(), raw = await handle.readFile("utf8"), after = await handle.stat();
      if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs ||
        before.size !== after.size || Buffer.byteLength(raw) !== after.size) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new Error(`私有文件的 JSON 格式无效：${path}`); }
      const config = validateConfig(parsed);
      if (config.version !== 2) throw new Error("机器人配置已损坏或降级。");
      return { config, fingerprint: `${after.dev}:${after.ino}:${after.mtimeMs}:${after.size}` };
    } finally { await handle.close(); }
  }
  throw new Error("配置文件持续变化，无法读取一致快照。");
}

/** Legacy allowlists contain individual grants only, separate from v2 group grants. */
export function validateAllowlist(value: unknown): { appId: string; users: string[] } {
  const stored = value as { appId?: unknown; users?: unknown } | null;
  if (!stored || typeof stored.appId !== "string" || !Array.isArray(stored.users) ||
    stored.users.some((user) => typeof user !== "string" || !user)) throw new Error("allowlist.json 格式无效，请检查白名单文件。");
  return { appId: stored.appId, users: stored.users as string[] };
}

export function validatePushTarget(value: unknown): PushTarget {
  const target = value as Partial<PushTarget> | null;
  if (!target || typeof target !== "object" || Array.isArray(target) || target.version !== 1 ||
    typeof target.appId !== "string" || !target.appId ||
    typeof target.chatId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(target.chatId) ||
    (target.chatType !== "p2p" && target.chatType !== "group")) {
    throw new Error("push-target.json 格式无效：请检查 appId、chatId 和 chatType。");
  }
  return { version: 1, appId: target.appId, chatId: target.chatId, chatType: target.chatType,
    setBy: typeof target.setBy === "string" ? target.setBy : "",
    setAt: typeof target.setAt === "string" ? target.setAt : "" };
}

export const STATE_DIR_NAME = "lark";
const LEGACY_STATE_DIR = "lark-bot";

async function ensureIgnore(parent: string): Promise<void> {
  await mkdir(parent, { recursive: true });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("项目配置目录不能是符号链接。");
  const ignore = join(parent, ".gitignore");
  let content = "";
  try {
    if ((await lstat(ignore)).isSymbolicLink()) throw new Error("项目配置目录中的 .gitignore 不能是符号链接。");
    content = await readFile(ignore, "utf8");
  } catch (error) { if (!isMissing(error)) throw error; }
  const pattern = `/${STATE_DIR_NAME}/`;
  if (!content.split(/\r?\n/).includes(pattern)) {
    const handle = await open(ignore, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o644);
    try { await handle.writeFile(`${content && !content.endsWith("\n") ? "\n" : ""}${pattern}\n`); }
    finally { await handle.close(); }
  }
}

export class StateMigrationError extends Error {}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if (isMissing(error)) return false; throw error; }
}

/** Move the whole private tree once, under the same lock used by old listeners.
 * Projects without state stay untouched. Never merge two sets of credentials. */
export async function resolveStateDir(cwd: string, configDirName: string): Promise<string> {
  const parent = join(cwd, configDirName);
  const legacy = join(parent, LEGACY_STATE_DIR), dir = join(parent, STATE_DIR_NAME);
  try { await checkStateDirs(legacy); }
  catch (error) { if (isMissing(error)) return dir; throw error; }
  const conflict = "同时存在 lark-bot 和 lark 目录。请先备份并确认保留哪份配置，再执行 /reload。";
  if (await exists(dir)) {
    if (!await exists(legacy)) return dir; // A peer finished the migration.
    throw new StateMigrationError(conflict);
  }
  let lock;
  try { lock = await acquireLock(legacy); }
  catch {
    // Another Pi may have been moving this very directory at startup.
    await sleep(100);
    if (!await exists(legacy) && await exists(dir)) return dir;
    throw new StateMigrationError("旧版 lark-bot 目录正在使用或锁状态无法确认。请先关闭旧版监听会话，再执行 /reload。");
  }
  let location = legacy;
  try {
    // A dead writer's lock moves with the tree and is reaped by withConfigLock.
    const configLock = join(legacy, ".config.lock");
    if (await exists(configLock) && !await lockIsStale(configLock)) {
      throw new StateMigrationError("旧版 Lark 配置正在更新，请稍后执行 /reload。");
    }
    await ensureIgnore(parent);
    if (await exists(dir)) throw new StateMigrationError(conflict);
    await rename(legacy, dir);
    location = dir;
    await privateDir(dir);
  } finally { await releaseLock(location, lock.token); }
  return dir;
}

/** Add ignore before any credential is created; never modify global Git configuration. */
export async function prepareState(cwd: string, configDirName: string): Promise<string> {
  const parent = join(cwd, configDirName);
  await mkdir(parent, { recursive: true });
  if ((await lstat(parent)).isSymbolicLink()) throw new Error("项目配置目录不能是符号链接。");
  await ensureIgnore(parent);
  const dir = await resolveStateDir(cwd, configDirName);
  await privateDir(dir);
  return dir;
}

const stateLocks = new Map<string, Promise<void>>();

async function processAlive(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function readLockOwner(dir: string): Promise<{ pid: number; token: string } | undefined> {
  try {
    const [pid, token] = (await readFile(join(dir, "owner"), "utf8")).split(" ");
    if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0 || !token) return undefined;
    return { pid: Number(pid), token: token.trim() };
  } catch { return undefined; }
}

async function lockIsStale(dir: string): Promise<boolean> {
  try {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
    const owner = await readLockOwner(dir);
    if (owner) return !await processAlive(owner.pid);
    return Date.now() - stat.mtimeMs > 30_000;
  } catch (error) { if (isMissing(error)) return false; throw error; }
}

/** Serialize config read-modify-write in-process and across processes with a small lock directory. */
async function withConfigLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const previous = stateLocks.get(stateDir) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const current = new Promise<void>((resolve) => { releaseInProcess = resolve; });
  const tail = previous.then(() => current);
  stateLocks.set(stateDir, tail);
  await previous;
  const dir = join(stateDir, ".config.lock"), reap = `${dir}.reap`, token = randomUUID();
  const owner = `${process.pid} ${token}`;
  const deadline = Date.now() + 10_000;
  let held = false;
  try {
    while (!held) {
      try {
        await mkdir(dir, { mode: 0o700 });
        await writeFile(join(dir, "owner"), owner, { mode: 0o600 });
        held = true;
        break;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (await lockIsStale(dir)) {
        try {
          await mkdir(reap, { mode: 0o700 });
          try {
            if (await lockIsStale(dir)) await rm(dir, { recursive: true, force: true });
          } finally { await rm(reap, { recursive: true, force: true }); }
          continue;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      if (Date.now() > deadline) throw new Error("配置更新繁忙，请稍后重试。");
      await sleep(5 + Math.floor(Math.random() * 15));
    }
    return await fn();
  } finally {
    if (held) {
      try { if ((await readLockOwner(dir))?.token === token) await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    releaseInProcess();
    if (stateLocks.get(stateDir) === tail) stateLocks.delete(stateDir);
  }
}

async function cleanupStaleTemps(stateDir: string): Promise<void> {
  try {
    for (const name of await readdir(stateDir)) {
      if (/^config\.json\..*\.tmp$/.test(name)) await rm(join(stateDir, name), { force: true }).catch(() => {});
    }
  } catch (error) { if (!isMissing(error)) throw error; }
}

const LEGACY_FILES = ["allowlist.json", "push-target.json"];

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

async function migrateLocked(stateDir: string): Promise<BotConfigV2 | undefined> {
  let config: BotConfig | undefined;
  try { config = validateConfig(await readPrivateJson(join(stateDir, "config.json"))); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  if (config.version === 2) {
    await privateDir(stateDir);
    await ensureIgnore(dirname(stateDir));
    await cleanupStaleTemps(stateDir);
    return config;
  }
  // Validate every legacy sidecar before touching anything, so a corrupt file never yields a partial v2.
  const migrated = validateConfig({
    version: 2, brand: config.brand, ...(config.domain ? { domain: config.domain } : {}),
    appId: config.appId, appSecret: config.appSecret,
    allowlist: await readLegacyAllowlist(stateDir, config.appId),
    pushTarget: await readLegacyPushTarget(stateDir, config.appId), commands: {},
  }) as BotConfigV2;
  await ensureIgnore(dirname(stateDir));
  await writePrivateJson(join(stateDir, "config.json"), migrated);
  for (const file of LEGACY_FILES) await rm(join(stateDir, file), { force: true }).catch(() => {});
  await cleanupStaleTemps(stateDir);
  return migrated;
}

/** Merge a v1 config and its legacy sidecars into config.json v2. Safe to call repeatedly. */
export async function migrateConfig(stateDir: string): Promise<BotConfigV2 | undefined> {
  try { await checkStateDirs(stateDir); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  return withConfigLock(stateDir, () => migrateLocked(stateDir));
}

/** Atomic locked read-modify-write. Invalid mutations leave config.json untouched. */
export async function updateConfig(stateDir: string, mutate: (config: BotConfigV2) => BotConfigV2 | void): Promise<BotConfigV2> {
  return withConfigLock(stateDir, async () => {
    const current = await migrateLocked(stateDir);
    if (!current) throw new Error("机器人配置不存在，请先连接机器人。");
    const draft = JSON.parse(JSON.stringify(current)) as BotConfigV2;
    const next = validateConfig(mutate(draft) ?? draft) as BotConfigV2;
    if (next.version !== 2) throw new Error("机器人配置无效：仅支持 version 2。");
    if (JSON.stringify(next) !== JSON.stringify(current)) await writePrivateJson(join(stateDir, "config.json"), next);
    await cleanupStaleTemps(stateDir);
    return next;
  });
}

async function updateConfigLocked(stateDir: string, current: BotConfigV2, next: BotConfigV2): Promise<BotConfigV2> {
  const valid = validateConfig(next) as BotConfigV2;
  if (JSON.stringify(valid) !== JSON.stringify(current)) await writePrivateJson(join(stateDir, "config.json"), valid);
  await cleanupStaleTemps(stateDir);
  return valid;
}

export async function saveCredentials(stateDir: string, credentials: Pick<BotConfigV2, "brand" | "domain" | "appId" | "appSecret" | "adminId">): Promise<BotConfigV2> {
  const adminId = validateAdminId(credentials.adminId);
  const valid = validateConfig({ version: 1, brand: credentials.brand, appId: credentials.appId, appSecret: credentials.appSecret,
    ...(credentials.domain ? { domain: credentials.domain } : {}) }) as BotConfigV1;
  return withConfigLock(stateDir, async () => {
    const existing = await migrateLocked(stateDir);
    const sameApp = existing?.appId === valid.appId ? existing : undefined;
    // Choose the first verified scanner under the same lock as the credential write.
    const next = validateConfig({
      ...valid, version: 2, domain: valid.domain ?? sameApp?.domain,
      adminId: sameApp?.adminId ?? adminId, groups: sameApp?.groups,
      allowlist: sameApp?.allowlist ?? [],
      pushTarget: sameApp?.pushTarget ?? null, commands: existing?.commands ?? {},
    }) as BotConfigV2;
    await ensureIgnore(dirname(stateDir));
    await writePrivateJson(join(stateDir, "config.json"), next);
    for (const file of LEGACY_FILES) await rm(join(stateDir, file), { force: true }).catch(() => {});
    await cleanupStaleTemps(stateDir);
    return next;
  });
}

export async function loadAllowlist(stateDir: string, appId: string): Promise<Set<string>> {
  const config = await readConfig(stateDir);
  if (config?.version === 2) return new Set(config.appId === appId ? config.allowlist : []);
  return new Set(await readLegacyAllowlist(stateDir, appId));
}

export async function changeAllowlist(stateDir: string, appId: string, mutate: (users: Set<string>) => void): Promise<{ users: string[]; changed: boolean }> {
  return withConfigLock(stateDir, async () => {
    const current = await migrateLocked(stateDir);
    if (current) {
      if (current.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
      const users = new Set(current.allowlist), before = JSON.stringify([...users].sort());
      mutate(users);
      if (current.adminId) users.delete(current.adminId);
      const after = [...users].sort(), changed = JSON.stringify(after) !== before;
      if (changed) await updateConfigLocked(stateDir, current, { ...current, allowlist: after });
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
  const config = await readConfig(stateDir);
  if (config?.version === 2) return config.appId === appId && config.pushTarget?.appId === appId ? config.pushTarget : undefined;
  return await readLegacyPushTarget(stateDir, appId) ?? undefined;
}

export async function setPushTargetFor(stateDir: string, appId: string, target: PushTarget | undefined): Promise<void> {
  await withConfigLock(stateDir, async () => {
    const current = await migrateLocked(stateDir);
    if (current) {
      if (current.appId !== appId) throw new Error("配置的 App ID 已变化，请重新连接机器人。");
      if (target && target.appId !== appId) throw new Error("推送目标不属于当前机器人。");
      await updateConfigLocked(stateDir, current, { ...current, pushTarget: target ?? null });
      return;
    }
    const path = join(stateDir, "push-target.json");
    if (target) await writePrivateJson(path, target);
    else await rm(path, { force: true });
  });
}

type Lock = { pid: number; token: string };
type Peer = Pick<Endpoint, "cwd" | "appId">;

async function probe(stateDir: string, lock: Lock): Promise<Peer | "dead" | "unknown"> {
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
    const finish = (state: Peer | "dead" | "unknown") => {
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
          response.cwd === endpoint.cwd && response.appId === endpoint.appId && response.socket === endpoint.socket
          ? { cwd: endpoint.cwd, appId: endpoint.appId } : "unknown");
      } catch { finish("unknown"); }
    });
  });
}

export async function inspectLock(stateDir: string): Promise<{ state: "none" | "running" | "stale" | "invalid"; pid?: number; peer?: Peer }> {
  try {
    const record = await readPrivateJson(join(stateDir, "controller.lock"), false) as Lock;
    if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.token !== "string") return { state: "invalid" };
    const peer = await probe(stateDir, record);
    if (typeof peer === "object") return { state: "running", pid: record.pid, peer };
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
  return Object.assign(() => releaseLock(stateDir, token), { token });
}

async function releaseLock(stateDir: string, token: string): Promise<void> {
  const path = join(stateDir, "controller.lock");
  try {
    const record = await readPrivateJson(path, false) as Lock;
    if (record.token === token) await unlink(path);
  } catch (error) { if (!isMissing(error)) throw error; }
}
