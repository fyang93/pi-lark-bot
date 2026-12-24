import { execFile } from "node:child_process";
import { access, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { authorizeUser, type UserGrant, WorkspaceError } from "./oauth.ts";
import { scopeApplyUrl } from "./registration.ts";
import { privateDir } from "./storage.ts";
import type { BotConfig, BotTransport, WorkerResponse, WorkspaceCommand } from "./types.ts";

const exec = promisify(execFile);
const version = "1.0.101";
const domains = new Set("approval attendance base calendar contact docs drive mail markdown mindnote minutes note okr sheets slides task vc whiteboard wiki schema skills --help".split(" "));
let installing: Promise<string> | undefined;

// Use a known CLI with strict identity support, never a PATH shim from a project.
// Publish atomically so separate Pi processes cannot see a half-installed CLI.
async function installCli(): Promise<string> {
  const root = join(homedir(), ".cache", "pi-lark");
  const target = join(root, version + "-" + process.platform + "-" + process.arch);
  const binary = join("node_modules", "@larksuite", "cli", "bin", "lark-cli");
  await privateDir(root);
  try { await access(join(target, binary)); return join(target, binary); } catch { /* first use */ }
  const cwd = await mkdtemp(join(root, "install-"));
  try {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(?:PI_LARK|LARK|LARKSUITE|FEISHU)_/.test(key)) delete env[key];
    await exec("npm", ["install", "--prefix", cwd, "--no-fund", "--no-audit", "--ignore-scripts", "@larksuite/cli@" + version],
      { cwd, env, timeout: 90_000 });
    // The official launcher downloads its platform binary when install scripts were skipped.
    await exec(process.execPath, [join(cwd, "node_modules/@larksuite/cli/scripts/run.js"), "--version"],
      { cwd, env: { ...env, HOME: cwd, LARKSUITE_CLI_CONFIG_DIR: join(cwd, ".lark-cli") }, timeout: 90_000 });
    try { await rename(cwd, target); } catch { await access(join(target, binary)); }
    return join(target, binary);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

class InvalidGrant extends WorkspaceError {}

function cliFailure(stderr: string, config: BotConfig, user: boolean): WorkspaceError {
  let error;
  try { error = JSON.parse(stderr).error; } catch { /* never forward raw stderr */ }
  const missing = error?.missing_scopes;
  if (user && ["missing_scope", "token_scope_insufficient"].includes(error?.subtype)) {
    const need = Array.isArray(missing) && missing.every(validScope) ? missing.join(", ") : "所需权限";
    return new InvalidGrant("个人权限不足，请核实后使用包含 " + need + " 的 userScopes 重新授权。");
  }
  if (Array.isArray(missing) && missing.length && missing.every(validScope)) {
    return new WorkspaceError("请应用管理员确认开通权限并发布后重试：" + scopeApplyUrl(config, missing) +
      (user ? "；个人授权需包含 " + missing.join(", ") : ""));
  }
  if (error?.type === "authorization" || error?.type === "permission")
    return new WorkspaceError("请检查应用权限，并将资源分享给" + (user ? "当前用户" : "机器人") + "后重试。");
  if (error?.type === "authentication" && user)
    return new InvalidGrant("个人授权已失效，请重新发起任务授权。");
  if (error?.type === "validation") return new WorkspaceError("参数无效，请通过 --help 或 schema 核对命令。");
  return new WorkspaceError("工作区命令失败或输出过大，未自动重试。请检查资源权限、缩小查询范围，并确认写入结果。");
}

function validScope(s: unknown): s is string {
  return typeof s === "string" && /^[a-z0-9_]+:[a-z0-9_.:-]+$/.test(s) && s.length <= 128;
}

async function execute(file: string, args: string[], config: BotConfig, token: string | undefined, user: boolean, signal: AbortSignal) {
  const home = await mkdtemp(join(tmpdir(), "pi-lark-cli-"));
  try {
    const identity = user ? "user" : "bot";
    const env = {
      HOME: home, LARKSUITE_CLI_CONFIG_DIR: join(home, ".lark-cli"),
      ...(token ? {
        LARKSUITE_CLI_APP_ID: config.appId, LARKSUITE_CLI_BRAND: config.brand,
        LARKSUITE_CLI_STRICT_MODE: identity, LARKSUITE_CLI_DEFAULT_AS: identity,
        [user ? "LARKSUITE_CLI_USER_ACCESS_TOKEN" : "LARKSUITE_CLI_TENANT_ACCESS_TOKEN"]: token,
      } : {}),
    };
    const clean = (text: string) => token ? text.replaceAll(token, "[REDACTED]").replaceAll(config.appSecret, "[REDACTED]") : text;
    try {
      const { stdout } = await exec(file, args, { env, cwd: home, signal, timeout: 60_000, maxBuffer: 64_000 });
      return clean(stdout);
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: string; stderr?: string };
      // Batch writes may fail only in part. Never replay the successful items.
      if (stdout && !stderr?.trim() && !signal.aborted)
        throw new WorkspaceError("可能部分成功，请核对结果，勿自动重试：\n" + clean(stdout));
      throw cliFailure(stderr ?? "", config, user);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
}

/** One per controller. No refresh token, personal CLI profile or worker-supplied destination. */
export class Workspace {
  private grants = new Map<string, UserGrant & { expiry: NodeJS.Timeout }>();
  private authorizing = new Set<string>();

  forget(key: string) {
    clearTimeout(this.grants.get(key)?.expiry);
    this.grants.delete(key);
  }

  clear() { for (const key of this.grants.keys()) this.forget(key); }

  async run(
    config: BotConfig, transport: BotTransport, key: string, chat: string, { args, userScopes }: WorkspaceCommand,
    check: () => Promise<void>, signal: AbortSignal,
  ): Promise<WorkerResponse> {
    try {
      const user = userScopes !== undefined;
      if (!domains.has(args[0]) || args.some(arg => /^--(?:profile|as|yes)(=|$)/.test(arg) || arg.includes("\0")))
        throw new WorkspaceError("仅支持工作区命令、--help、schema 和 skills。身份由工具控制，不传 --as、--profile 或 --yes。");
      if (user && key.startsWith("group:")) throw new WorkspaceError("个人身份仅限已授权的私聊，请私聊机器人。");
      if (user && (!userScopes.length || userScopes.length > 12 || !userScopes.every(validScope)))
        throw new WorkspaceError("请通过 schema 查询并指定当前任务所需的最小 userScopes。");
      await check();
      const file = await (installing ??= installCli().finally(() => { installing = undefined; }))
        .catch(() => { throw new WorkspaceError("自动准备官方 lark-cli 失败，请检查 npm 和下载网络后重试。"); });
      await check();
      if (["skills", "schema", "--help"].includes(args[0]) || args.includes("--help") || args.includes("-h"))
        return { ok: true, text: await execute(file, args, config, undefined, false, signal) };
      let token;
      if (user) {
        let grant: UserGrant | undefined = this.grants.get(key);
        if (!grant || grant.expiresAt <= Date.now() || grant.scopes.length !== userScopes.length || !grant.scopes.every(s => userScopes.includes(s))) {
          if (this.authorizing.has(key)) throw new WorkspaceError("此私聊已有授权进行中，请稍后重试。");
          this.authorizing.add(key);
          try {
            grant = await authorizeUser(config, key, userScopes, async message => {
              await check();
              await transport.send(chat, message);
            }, signal);
            await check();
            this.forget(key);
            const ttl = grant.expiresAt - Date.now();
            if (ttl > 0) this.grants.set(key, { ...grant, expiry: setTimeout(() => this.forget(key), ttl).unref() });
          } finally { this.authorizing.delete(key); }
        }
        token = grant.token;
      } else token = await transport.tenantToken?.();
      if (!token) throw new WorkspaceError("无法获得机器人凭证，请检查应用状态后重试。");
      await check();
      const text = await execute(file, args, config, token, user, signal);
      await check();
      return { ok: true, text };
    } catch (error) {
      if (error instanceof InvalidGrant) this.forget(key);
      return { ok: false, text: signal.aborted ? "已中断，未自动重试。" :
        error instanceof WorkspaceError ? error.message : "工作区请求失败，请检查连接、授权及账号后重试。" };
    }
  }
}
