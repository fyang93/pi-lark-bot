import { execFile } from "node:child_process";
import type { ApprovalCards } from "./approval.ts";
import { deletionTarget, deleteScopes, fileTitle, deleteConfirmed } from "./drive-delete.ts";
import { access, mkdtemp, readdir, rename, rm } from "node:fs/promises";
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
      // Three possible sources (GitHub, registry mirror, npmmirror), 120 s each.
      { cwd, env: { ...env, HOME: cwd, LARKSUITE_CLI_CONFIG_DIR: join(cwd, ".lark-cli") }, timeout: 390_000 });
    try { await rename(cwd, target); } catch { await access(join(target, binary)); }
    return join(target, binary);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

class InvalidGrant extends WorkspaceError {}

const highRisk = "无法安全确认此高风险操作，未执行。请移除 --yes，使用明确目标与内联参数重新发起。";
class ConfirmationRequired extends WorkspaceError {}

/** Display the exact operation, not a model-authored summary. Never approve mutable file inputs. */
function operationDetails(args: string[], token: string, secret: string): string {
  for (const arg of args) {
    if (/(?:^|=)(?:@|-{1,2}$)|^--(?:file|input|body-file|data-file)(?:=|$)/.test(arg))
      throw new WorkspaceError("高风险操作不支持文件或外部输入，请改用内联参数。");
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(arg.replace(/[\t\r\n\u200d]/g, "")))
      throw new WorkspaceError("高风险操作参数含不可见控制字符，无法安全展示。");
    if (arg.includes(token) || arg.includes(secret) || /(?:password|authorization|(?:access|refresh)[_-]?token|app[_-]?secret|api[_-]?key|bearer\s)/i.test(arg))
      throw new WorkspaceError("高风险操作参数可能含凭据，不会发送到卡片。请移除敏感信息。");
  }
  const details = JSON.stringify(args);
  if (Buffer.byteLength(details) > 2400) throw new WorkspaceError("高风险操作参数过长，无法完整展示，请拆分请求。");
  return details;
}

// The raw endpoint is a plain write in the CLI, unlike calendar +delete.
// Only allow canonical positions and a real boolean preview, never an option value.
function calendarDeletion(args: string[]): "preview" | "confirm" | undefined {
  if (args[0] !== "calendar" || !args.includes("events") || !args.includes("delete")) return;
  if (args[1] !== "events" || args[2] !== "delete") throw new WorkspaceError(highRisk);
  let preview = false;
  for (let i = 3; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--dry-run" && !preview) { preview = true; continue; }
    if (flag === "--json") continue;
    if (!/^--(?:calendar-id|event-id|need-notification|params|data|format)(?:=.+)?$/.test(flag))
      throw new WorkspaceError(highRisk);
    if (!flag.includes("=") && (!args[++i] || args[i].startsWith("-"))) throw new WorkspaceError(highRisk);
  }
  return preview ? "preview" : "confirm";
}

function cliFailure(stderr: string, config: BotConfig, user: boolean, partial?: string, code?: string | number): WorkspaceError {
  // Progress and timezone warnings can precede the final (possibly multiline) JSON envelope.
  let error;
  try { error = JSON.parse(stderr.slice(stderr.lastIndexOf("\n{") + 1)).error; } catch { /* never forward raw stderr */ }
  if (code === 10) {
    if (!partial?.trim() && error?.type === "confirmation" && error.subtype === "confirmation_required" &&
        error.risk === "high-risk-write" && typeof error.action === "string" && error.action)
      return new ConfirmationRequired(highRisk);
    return new WorkspaceError(highRisk);
  }
  // Partial batch results live on stdout. A progress line on stderr is not an error envelope.
  if (!error && partial) return new WorkspaceError("可能部分成功，请核对结果，勿自动重试：\n" + partial);
  if (error?.type === "confirmation_required" || error?.subtype === "confirmation_required")
    return new WorkspaceError(highRisk);
  // The CLI reports alternatives, not a list of cumulative requirements.
  const choices: string[] = Array.isArray(error?.missing_scopes) ? error.missing_scopes.filter(validScope) : [];
  const need = choices.find(s => /[:.]read$/.test(s)) ?? choices.find(s => /[:.]readonly$/.test(s)) ?? choices[0];
  if (user && ["missing_scope", "token_scope_insufficient"].includes(error?.subtype))
    return new InvalidGrant("个人权限不足，请核实后使用包含 " + (need ?? "所需权限") + " 的 userScopes 重新授权。");
  if (need) {
    return new WorkspaceError("请应用管理员确认开通权限并发布后重试：" + scopeApplyUrl(config, [need]) +
      (user ? "；个人授权需包含 " + need : ""));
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

// Bot primary calendars can return a misleading successful empty agenda.
function primaryAgenda(args: string[]): boolean {
  if (args[0] !== "calendar" || args[1] !== "+agenda") return false;
  let calendar = "";
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--calendar-id") calendar = args[++i] ?? "";
    else if (args[i].startsWith("--calendar-id=")) calendar = args[i].slice("--calendar-id=".length);
  }
  return !calendar.trim() || calendar.trim() === "primary";
}

async function execute(file: string, args: string[], config: BotConfig, token: string | undefined, user: boolean,
  signal: AbortSignal, downloads: string, confirmed = false) {
  const home = await mkdtemp(join(tmpdir(), "pi-lark-cli-"));
  let output: string | undefined;
  try {
    if (token) {
      await privateDir(downloads);
      output = await mkdtemp(join(downloads, "files-"));
    }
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
      // Drive and Wiki poll async tasks with up to 58 seconds of sleep alone.
      const timeout = confirmed ? 180_000 : 60_000;
      const { stdout } = await exec(file, args, { env, cwd: output ?? home, signal, timeout, maxBuffer: 64_000 });
      if (output && (await readdir(output)).length) {
        const text = clean(stdout.trimEnd()) + "\n下载目录：" + output;
        output = undefined; // Retain only completed downloads; never retain the CLI home.
        return text;
      }
      return clean(stdout);
    } catch (error) {
      const { stdout, stderr, code, killed } = error as { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
      if (killed && confirmed)
        throw new WorkspaceError("操作可能已提交，等待结果超时。请先核对状态，勿重复执行。");
      if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        throw new WorkspaceError("输出过大，请缩小查询范围（如指定 schema 的具体方法或用 --jq 过滤）；写操作请先核对结果，勿重复执行。");
      throw cliFailure(stderr ?? "", config, user, stdout && !signal.aborted ? clean(stdout) : undefined, code);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    if (output) await rm(output, { recursive: true, force: true });
  }
}

/** One per controller. No refresh token, personal CLI profile or worker-supplied destination. */
export class Workspace {
  private readonly downloads: string;
  private readonly grants = new Map<string, Map<string, UserGrant & { expiry: NodeJS.Timeout }>>();
  private readonly authorizing = new Set<string>();

  constructor(stateDir: string, private readonly approvals: ApprovalCards) { this.downloads = join(stateDir, "downloads"); }

  forget(key: string) {
    for (const grant of this.grants.get(key)?.values() ?? []) clearTimeout(grant.expiry);
    this.grants.delete(key);
  }

  clear() { for (const key of this.grants.keys()) this.forget(key); }

  async run(
    config: BotConfig, transport: BotTransport, key: string, chat: string,
    { args: input, userScopes: explicitScopes, senderId }: WorkspaceCommand & { senderId: string },
    check: () => Promise<void>, signal: AbortSignal,
  ): Promise<WorkerResponse> {
    let submitted = false;
    try {
      const args = [...input];
      const discovery = ["skills", "schema", "--help"].includes(args[0]) || args.includes("--help") || args.includes("-h");
      if (args.some(arg => /^--as(=|$)/.test(arg)))
        throw new WorkspaceError("请移除 --as。私聊个人数据请用 userScopes 指定最小权限，使用 schema 查询（如 calendar.events.instance_view）。");
      const calendarDelete = !discovery && calendarDeletion(args);
      const target = !discovery && args[0] === "drive" && args[1] === "+delete" && !args.includes("--dry-run")
        ? deletionTarget(args) : undefined;
      if (!target && args.some(arg => /^--yes(=|$)/.test(arg))) throw new WorkspaceError(highRisk);
      if (!domains.has(args[0]) || args.some(arg => /^--profile(=|$)/.test(arg) || arg.includes("\0")))
        throw new WorkspaceError("仅支持工作区命令、--help、schema 和 skills，不传 --profile。");
      const userScopes = target && explicitScopes ? deleteScopes :
        explicitScopes ?? (!discovery && primaryAgenda(args) ? ["calendar:calendar.event:read"] : undefined);
      const user = userScopes !== undefined;
      if (user && key.startsWith("group:")) throw new WorkspaceError("个人身份仅限已授权的私聊，请私聊机器人。");
      if (explicitScopes && (!explicitScopes.length || explicitScopes.length > 12 || !explicitScopes.every(validScope)))
        throw new WorkspaceError("请通过 schema 查询并指定当前任务所需的最小 userScopes。");
      await check();
      const file = await (installing ??= installCli().finally(() => { installing = undefined; }))
        .catch(() => { throw new WorkspaceError("自动准备官方 lark-cli 失败，请检查 npm 和下载网络后重试。"); });
      await check();
      if (discovery) return { ok: true, text: await execute(file, args, config, undefined, false, signal, this.downloads) };
      let token;
      if (user) {
        // Match the requested set, not incidental scopes the server adds to the token.
        const requested = [...new Set(userScopes)].sort().join(" ");
        let grant: UserGrant | undefined = this.grants.get(key)?.get(requested);
        if (!grant || grant.expiresAt <= Date.now()) {
          if (this.authorizing.has(key)) throw new WorkspaceError("此私聊已有授权进行中，请稍后重试。");
          this.authorizing.add(key);
          try {
            grant = await authorizeUser(config, key, userScopes, async message => {
              await check();
              await transport.send(chat, message);
            }, signal);
            await check();
            const ttl = grant.expiresAt - Date.now();
            if (ttl > 0) {
              const cache = this.grants.get(key) ?? new Map();
              this.grants.set(key, cache);
              clearTimeout(cache.get(requested)?.expiry);
              const expiry = setTimeout(() => {
                cache.delete(requested);
                if (!cache.size) this.grants.delete(key);
              }, ttl).unref();
              cache.set(requested, { ...grant, expiry });
            }
          } finally { this.authorizing.delete(key); }
        }
        token = grant.token;
      } else token = await transport.tenantToken?.();
      if (!token) throw new WorkspaceError("无法获得机器人凭证，请检查应用状态后重试。");
      const run = async (argv: string[], confirmed = false) => {
        await check();
        submitted = confirmed || argv.includes("--yes");
        const text = await execute(file, argv, config, token, user, signal, this.downloads, submitted);
        await check();
        return text;
      };
      const identity = user ? "你的个人账号" : "机器人";
      if (!target) {
        if (calendarDelete !== "confirm") {
          try { return { ok: true, text: await run(args) }; }
          catch (error) {
            if (!(error instanceof ConfirmationRequired) || args.includes("--dry-run") || (args.includes("+delete") && args[0] === "drive"))
              throw error;
          }
        }
        await check();
        const details = operationDetails(args, token, config.appSecret);
        const text = await this.approvals.run(transport, {
          chat, sender: senderId, title: "确认执行飞书高风险操作？", button: "确认执行",
          details: `执行身份：${identity}\n完整命令参数：${details}\n可能影响多人或不可撤销，请核对所有目标。`,
        }, signal, async () => ({
          text: await run(calendarDelete ? args : [...args, "--yes"], true),
          status: "命令已返回，请核对结果，勿重复提交。",
        }));
        return { ok: true, text };
      }
      const title = await fileTitle(run, target);
      const label = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 200);
      const text = await this.approvals.run(transport, {
        chat, sender: senderId, title: target.type === "folder" ? "确认删除整个文件夹及其内容？" : "确认删除飞书文件？", button: "确认删除",
        details: `文件：${label}\n类型：${target.type}\nID：${target.token}\n执行身份：${identity}`,
      }, signal, () => deleteConfirmed(run, target, title));
      return { ok: true, text };
    } catch (error) {
      if (error instanceof InvalidGrant) this.forget(key);
      if (submitted) return { ok: false, text: "操作可能已执行，请先核对结果，勿重复提交。" };
      return { ok: false, text: signal.aborted ? "已中断，未自动重试。" :
        error instanceof WorkspaceError ? error.message : "工作区请求失败，请检查连接、授权及账号后重试。" };
    }
  }
}
