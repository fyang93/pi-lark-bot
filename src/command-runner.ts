import { spawn, type ChildProcess } from "node:child_process";
import type { BotCommandConfig } from "./types.ts";

type UserCommandFailure = "spawn" | "timeout" | "limit" | "exit" | "aborted";
type UserCommandResult = { ok: true; output: string } | { ok: false; failure: UserCommandFailure };

interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
  appSecret: () => string;
  signal: AbortSignal;
}

function redactOutput(text: string, ...appSecrets: string[]): string {
  let output = text;
  const secrets = new Set(appSecrets.filter(Boolean));
  for (const [key, value] of Object.entries(process.env)) {
    if (value && value.length >= 4 && /(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)/i.test(key)) secrets.add(value);
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 1) output = output.split(secret).join("[REDACTED]");
  }
  return output
    .replace(/\bBearer\s+[^\s"'`;,<>]+/gi, "Bearer [REDACTED]")
    .replace(/\bBasic\s+([A-Za-z0-9+/=]+)/g, (match, token: string) => {
      let decoded = "";
      try { decoded = Buffer.from(token, "base64").toString("utf8"); } catch { /* ignore */ }
      return token.length >= 8 && /^[^:\s]+:[^\s]+$/.test(decoded) ? "Basic [REDACTED]" : match;
    })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/(["']?(?:[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|bearer|cookie|credential|private[_-]?key|session)[A-Za-z0-9_-]*)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,"'&;]+)/gi, "$1[REDACTED]");
}

/** Run only the configured argv. Limit both output streams but never expose stderr to chat. */
export function runCommand({ argv }: BotCommandConfig, options: RunOptions): Promise<UserCommandResult> {
  const { cwd, signal, timeoutMs = 15_000, maxBytes = 64 * 1024 } = options;
  if (signal.aborted) return Promise.resolve({ ok: false, failure: "aborted" });
  const initialSecret = options.appSecret();
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve({ ok: false, failure: "spawn" });
      return;
    }
    const stdout: Buffer[] = [];
    let bytes = 0, failure: UserCommandFailure | undefined;
    const terminate = (reason: UserCommandFailure) => {
      if (failure) return;
      failure = reason;
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
      catch { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    };
    const abort = () => terminate("aborted");
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => terminate("timeout"), timeoutMs);
    timer.unref();
    const collect = (chunk: Buffer, keep: boolean) => {
      bytes += chunk.length;
      if (bytes > maxBytes) terminate("limit");
      else if (keep) stdout.push(chunk);
    };
    child.stdout?.on("data", chunk => collect(chunk, true));
    child.stderr?.on("data", chunk => collect(chunk, false));
    child.once("error", () => { failure ??= "spawn"; });
    child.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (failure || code !== 0) resolve({ ok: false, failure: failure ?? "exit" });
      else resolve({ ok: true, output: redactOutput(Buffer.concat(stdout).toString("utf8"), initialSecret, options.appSecret()) });
    });
  });
}
