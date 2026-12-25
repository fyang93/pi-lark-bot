import { execFileSync } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { privateDir, STATE_DIR_NAME, writePrivateJson } from "./storage.ts";
import { checkReply, MAX_PUSH_BYTES } from "./types.ts";
import type { BotConfig, ConversationWorker, ModelSpec, Sender, WorkerEvent, WorkerFactory, WorkerRequest, WorkerResponse } from "./types.ts";

import { closeSurface, createSurface, nameAgent } from "./herdr.ts";

const MAX_FRAME = 8 * 1024 * 1024;
export interface HerdrWorkersOptions {
  cwd: string;
  stateDir?: string;
  appId: string;
  brand?: BotConfig["brand"];
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  startupTimeoutMs?: number;
  workerExtensionPath?: string;
  adminId?: string;
  /** Explicit child environment overrides, useful for isolated tests. Not written to argv. */
  env?: NodeJS.ProcessEnv;
  /** Serve a worker-initiated request. The key is the worker's own conversation key. */
  onRequest?: (key: string, request: WorkerRequest, signal: AbortSignal) => Promise<WorkerResponse>;
}

/** A worker may only ask for these; it never supplies a chat ID of its own. */
function parseRequest(message: any, sender?: Sender): WorkerRequest | undefined {
  const senderId = sender?.userId;
  if (message.action === "admin-dm") {
    const { preview } = message;
    if (!senderId || sender?.chatType !== "p2p" ||
        (preview !== undefined && (typeof preview !== "string" || !preview.trim() || preview.length > 5000))) return;
    return { action: "admin-dm", senderId, chatId: sender.chatId, preview };
  }
  if (message.action === "workspace") {
    const { args, userScopes } = message;
    if (typeof senderId !== "string" || !senderId || !Array.isArray(args) || !args.length ||
        !args.every(arg => typeof arg === "string") || Buffer.byteLength(JSON.stringify(args)) > 64_000 ||
        (userScopes !== undefined && (!Array.isArray(userScopes) || !userScopes.every(s => typeof s === "string")))) return;
    return { action: "workspace", senderId, args, userScopes };
  }
  if (message.action === "push") {
    return typeof message.text === "string" && message.text && Buffer.byteLength(message.text) <= MAX_PUSH_BYTES
      ? { action: "push", text: message.text } : undefined;
  }
  if (message.action === "reply") {
    if (message.deliveryId !== undefined && (!sender || message.text !== undefined)) return;
    if (checkReply(message)) return;
    const { text, path, name } = message;
    return { action: "reply", text, path, name, senderId };
  }
  return undefined;
}
export interface PaneSnapshot { userId: string; paneId?: string; sessionFile: string; connected: boolean }
function sessionKey(appId: string, userId: string): string {
  return createHash("sha256").update(`${appId}\0${userId}`).digest("hex");
}
function sessionPath(options: HerdrWorkersOptions, userId: string): string {
  return resolve(options.stateDir ?? join(options.cwd, ".pi", STATE_DIR_NAME), "sessions", `${sessionKey(options.appId, userId)}.jsonl`);
}
function savedModel(path: string): ModelSpec | undefined {
  if (!existsSync(path)) return;
  const entry = SessionManager.open(path).getBranch().reverse().find((entry) => entry.type === "model_change");
  return entry ? { provider: entry.provider, id: entry.modelId } : undefined;
}
function piCliPath(): string {
  const candidates = new Set<string>();
  // Pi extensions can be loaded through jiti, where import.meta.resolve is not
  // available. They can also live outside Pi's own node_modules tree, so retain
  // several ways of locating the exact CLI that launched this process.
  if (process.argv[1] && basename(process.argv[1]) === "cli.js") candidates.add(process.argv[1]);
  try {
    const resolver = (import.meta as ImportMeta & { resolve?: (specifier: string) => string }).resolve;
    if (resolver) {
      const dist = dirname(fileURLToPath(resolver("@earendil-works/pi-coding-agent")));
      candidates.add(join(dist, "bundle", "cli.js"));
      candidates.add(join(dist, "cli.js"));
    }
  } catch { /* pi's jiti host may not implement import.meta.resolve */ }
  const require = createRequire(import.meta.url);
  for (const directory of require.resolve.paths("@earendil-works/pi-coding-agent") ?? []) {
    const dist = join(directory, "@earendil-works", "pi-coding-agent", "dist");
    candidates.add(join(dist, "bundle", "cli.js"));
    candidates.add(join(dist, "cli.js"));
  }
  // A package-installed extension's resolver may see only its own dependencies.
  // PATH is inherited from the active Pi session, so its `pi` command is a final
  // reliable fallback without recording it in shell input or a remote prompt.
  try { candidates.add(execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()); }
  catch { /* a descriptive error is emitted below */ }
  for (const candidate of candidates) {
    try {
      const path = realpathSync(candidate);
      if (existsSync(path)) return path;
    } catch { /* try the next candidate */ }
  }
  throw new Error("Unable to locate the pi CLI bundle");
}

class PaneWorker implements ConversationWorker {
  readonly sessionFile: string;
  private socket?: Socket;
  private server?: Server;
  private tempDir?: string;
  private paneId?: string;
  private readonly peers = new Set<Socket>();
  private readonly abort = new AbortController();
  private closed = false;
  private ready = false;
  /** This worker's agent holds `name`, so closing may look its pane up by name. */
  private named = false;
  private startTask?: Promise<void>;
  private resources?: Promise<void>;
  private closing?: Promise<void>;
  private rejectReady?: (error: Error) => void;
  private onEvent?: (event: WorkerEvent) => void;
  // Only a controller-issued delivery can identify a sender in a shared chat.
  private readonly senders = new Map<string, Sender & { repliesStopped?: boolean }>();
  // A reply grant survives release of the initiating turn, not the pane.
  private readonly replies = new Map<string, { sender: Sender; until: number }>();
  private readonly requests = new Map<string, { controller: AbortController; deliveryId?: string }>();
  private readonly deliveries = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  constructor(private options: HerdrWorkersOptions, private userId: string) {
    this.sessionFile = sessionPath(options, userId);
  }
  /** Pane and herdr agent name; reveals no user identifier. */
  get name(): string { return `lark-${sessionKey(this.options.appId, this.userId).slice(0, 10)}`; }
  snapshot(): PaneSnapshot { return { userId: this.userId, paneId: this.paneId, sessionFile: this.sessionFile, connected: this.isConnected() }; }
  isConnected(): boolean { return !this.closed && this.ready && !!this.socket && !this.socket.destroyed; }

  start(): Promise<void> {
    if (this.startTask) return this.startTask;
    if (this.closed) return Promise.reject(new Error("Pi worker is closed"));
    const runId = randomBytes(16).toString("hex"), token = randomBytes(32).toString("hex");
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; this.rejectReady = reject; });
    // Start the deadline before any filesystem, herdr, or pi startup operation.
    const timer = setTimeout(() => {
      this.rejectReady?.(new Error("Timed out waiting for pi worker startup"));
      void this.close();
    }, this.options.startupTimeoutMs ?? 30_000);
    this.resources = this.prepareAndLaunch(runId, token, resolveReady);
    this.startTask = Promise.all([this.resources, ready]).then(() => {
      if (this.closed) throw new Error("Pi worker closed during startup");
      // The worker can report ready before herdr acknowledges the launch.
      if (this.paneId) void nameAgent(this.paneId, this.name).then((held) => { this.named = held; });
    }).catch(async (error) => { await this.close(); throw error; }).finally(() => {
      clearTimeout(timer); this.rejectReady = undefined;
    });
    return this.startTask;
  }

  private checkOpen(): void { if (this.closed) throw new Error("Pi worker is closed"); }
  private async prepareAndLaunch(runId: string, token: string, resolveReady: () => void): Promise<void> {
    try { if (!(await stat(this.options.cwd)).isDirectory()) throw new Error(); }
    catch { throw new Error("Pi worker project directory is unavailable"); }
    await privateDir(dirname(this.sessionFile)); this.checkOpen();
    this.tempDir = await mkdtemp(join(tmpdir(), "pi-lark-")); this.checkOpen();
    const socketPath = join(this.tempDir, "controller.sock");
    this.server = createServer((socket) => this.accept(socket, runId, token, resolveReady));
    // Keep an error listener after listen too: server errors must not crash the controller.
    this.server.on("error", () => {
      this.rejectReady?.(new Error("Pi worker IPC server failed"));
      this.failActive(new Error("Pi worker IPC server failed"));
      void this.close();
    });
    await new Promise<void>((accept, reject) => {
      const abort = () => { cleanup(); reject(new Error("Pi worker startup cancelled")); };
      const error = () => { cleanup(); reject(new Error("Pi worker IPC listen failed")); };
      const cleanup = () => { this.abort.signal.removeEventListener("abort", abort); this.server?.removeListener("error", error); };
      this.abort.signal.addEventListener("abort", abort, { once: true });
      this.server!.once("error", error);
      this.server!.listen(socketPath, () => { cleanup(); accept(); });
      if (this.abort.signal.aborted) abort();
    });
    this.checkOpen();
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...this.options.env };
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith("PI_SUBAGENT_") || key.startsWith("PI_LARK_") || ["PI_SESSION_ID", "PI_SESSION_FILE"].includes(key)) delete childEnv[key];
    }
    Object.assign(childEnv, { PI_SESSION_ENTRY: "managed", PI_LARK_WORKER: "1", PI_LARK_BRAND: this.options.brand ?? "lark", PI_LARK_SOCKET: socketPath, PI_LARK_RUN_ID: runId, PI_LARK_TOKEN: token });
    if (this.options.adminId === this.userId) childEnv.PI_LARK_ADMIN_DM = "1";
    const extension = this.options.workerExtensionPath ?? fileURLToPath(new URL("./worker-extension.ts", import.meta.url));
    const args = ["--session", this.sessionFile, "-e", extension];
    const model = savedModel(this.sessionFile) ?? this.options.model;
    if (model) args.push("--model", `${model.provider}/${model.id}`);
    if (this.options.thinkingLevel) args.push("--thinking", this.options.thinkingLevel);
    const launchFile = join(this.tempDir, "launch.json");
    await writePrivateJson(launchFile, { cli: piCliPath(), args, cwd: this.options.cwd, env: childEnv });
    this.checkOpen();
    // Pass the actual parent environment privately, preserving the new pane's
    // own herdr identity in the launcher. Remote messages only use IPC.
    const launcher = fileURLToPath(new URL("./launch-worker.cjs", import.meta.url));
    this.paneId = await createSurface(this.name, [process.execPath, launcher, launchFile], this.abort.signal);
    this.checkOpen();
  }

  private accept(socket: Socket, runId: string, token: string, resolveReady: () => void): void {
    this.peers.add(socket);
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.once("close", () => { clearTimeout(timer); this.peers.delete(socket); });
    socket.on("error", () => {});
    if (this.closed || this.socket) { socket.destroy(); return; }
    socket.setEncoding("utf8");
    let authenticated = false, buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_FRAME) { socket.destroy(); return; }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let message: any;
        try { message = JSON.parse(line); } catch { socket.destroy(); return; }
        if (!message || typeof message !== "object") { socket.destroy(); return; }
        if (!authenticated) {
          if (this.socket || message.type !== "hello" || message.runId !== runId || message.token !== token) { socket.destroy(); return; }
          authenticated = true; clearTimeout(timer); this.socket = socket;
          socket.once("close", () => {
            this.socket = undefined; this.ready = false;
            this.rejectReady?.(new Error("Pi worker disconnected before startup completed"));
            this.failActive(new Error("Pi worker exited or lost its controller connection"));
            void this.close();
          });
          continue;
        }
        if (message.type === "ready") {
          this.ready = true; resolveReady();
        }
        else this.handle(message);
      }
    });
  }

  async run(text: string, onEvent: (event: WorkerEvent) => void, signal?: AbortSignal, sender?: Sender, userText?: string): Promise<void> {
    signal?.throwIfAborted();
    this.onEvent = onEvent;
    await this.deliver({ type: "prompt", text, sender, userText }, sender);
  }
  revokeReplies(userId?: string): void {
    for (const [token, grant] of this.replies)
      if (!userId || grant.sender.userId === userId) this.replies.delete(token);
    // Revoke late defers without breaking workspace identity on queued inputs.
    for (const sender of this.senders.values())
      if (!userId || sender.userId === userId) sender.repliesStopped = true;
  }
  interrupt(): Promise<void> {
    this.revokeReplies();
    return this.deliver({ type: "abort" });
  }
  private async deliver(payload: object, sender?: Sender): Promise<void> {
    if (!this.isConnected()) throw new Error("Pi worker is not connected");
    const id = randomBytes(12).toString("hex");
    if (sender) {
      if (this.senders.size >= 256) this.senders.delete(this.senders.keys().next().value!);
      this.senders.set(id, { ...sender });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.deliveries.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error("Pi worker handoff timed out; delivery is uncertain, not retried")), 10_000);
        this.socket!.write(`${JSON.stringify({ ...payload, id })}\n`, (error) => {
          if (error) reject(new Error("Pi worker handoff failed; delivery is uncertain, not retried"));
        });
      });
    } catch (error) {
      this.senders.delete(id);
      throw error;
    } finally { clearTimeout(timer); this.deliveries.delete(id); }
  }
  private handle(message: any): void {
    if (message.type === "defer") {
      const sender = this.senders.get(message.deliveryId);
      if (sender?.chatType !== "p2p" || sender.repliesStopped || sender.userId !== this.options.adminId ||
          typeof message.id !== "string" || !/^[a-f0-9]{32}$/.test(message.id)) return;
      if (this.replies.size >= 256) this.replies.delete(this.replies.keys().next().value!);
      this.replies.set(message.id, { sender, until: Date.now() + 30 * 60_000 });
      return;
    }
    if (message.type === "release") {
      if (this.senders.delete(message.id)) {
        for (const request of this.requests.values())
          if (request.deliveryId === message.id) request.controller.abort();
      }
      return;
    }
    if (message.type === "cancel") { this.requests.get(message.id)?.controller.abort(); return; }
    if (message.type === "request") { void this.respond(message); return; }
    if (message.type === "accepted" || message.type === "rejected") {
      const pending = this.deliveries.get(message.id);
      if (message.type === "accepted") pending?.resolve();
      else pending?.reject(new Error("Pi worker could not hand off the message; not retried"));
      return;
    }
    // Output belongs to this authenticated conversation, never an input ID.
    if (message.id !== undefined || typeof message.text !== "string" || !["progress", "text", "done"].includes(message.type)) return;
    const event: WorkerEvent = message.type === "done"
      ? { type: "done", text: message.text, error: message.error === true }
      : { type: message.type, text: message.text };
    try { this.onEvent?.(event); } catch { /* output failure cannot block input delivery */ }
  }
  /** Requests run outside the prompt lifecycle: a worker may push long after its turn ended. */
  private async respond(message: any): Promise<void> {
    if (typeof message.id !== "string" || !message.id || this.requests.has(message.id)) return;
    const controller = new AbortController();
    this.requests.set(message.id, { controller, deliveryId: message.deliveryId });
    let response: WorkerResponse = { ok: false, text: "控制端不支持该请求。" };
    try {
      let request: WorkerRequest | undefined;
      if (message.action === "resume") {
        const grant = this.replies.get(message.token);
        // Consume before awaiting the controller's live identity/permission check.
        this.replies.delete(message.token);
        if (grant && Date.now() < grant.until && typeof message.text === "string" && !checkReply({ text: message.text })) {
          request = { action: "admin-dm", senderId: grant.sender.userId, chatId: grant.sender.chatId, replyText: message.text };
        }
      } else {
        const sender = this.senders.get(message.deliveryId);
        if (!(message.action === "reply" && sender?.repliesStopped)) request = parseRequest(message, sender);
      }
      if (request && this.options.onRequest) response = await this.options.onRequest(this.userId, request,
        AbortSignal.any([controller.signal, this.abort.signal]));
    } catch { response = { ok: false, text: "控制端处理请求失败。" }; }
    finally { this.requests.delete(message.id); }
    const socket = this.socket;
    if (socket && !socket.destroyed && !socket.writableEnded) {
      socket.write(`${JSON.stringify({ type: "response", id: message.id, ...response })}\n`, () => {});
    }
  }

  private failActive(error: Error): void {
    for (const pending of this.deliveries.values()) pending.reject(error);
    this.deliveries.clear();
    // A lost connection can occur long after handoff. Clear the event handler;
    // the next user message will reopen the session automatically.
    this.onEvent = undefined;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.ready = false; this.onEvent = undefined;
    this.rejectReady?.(new Error("Pi worker closed")); this.abort.abort();
    this.failActive(new Error("Pi worker closed"));
    for (const peer of this.peers) peer.destroy();
    this.closing = (async () => {
      // resources never waits for the hello/ready promise, so this cannot deadlock
      // with start()'s failure cleanup. It also captures a late spawn's pane ID.
      await this.resources?.catch(() => {});
      for (const peer of this.peers) peer.destroy();
      if (this.server) await new Promise<void>((done) => { this.server!.close(() => done()); });
      if (this.paneId) closeSurface(this.paneId, this.named ? this.name : undefined); // IPC loss also stops pi

      if (this.tempDir) await rm(this.tempDir, { recursive: true, force: true });
    })();
    return this.closing;
  }
}

export class HerdrWorkers implements WorkerFactory {
  private entries = new Map<string, { worker: PaneWorker; promise: Promise<PaneWorker>; started: boolean }>();
  private closed = false;
  private closing?: Promise<void>;
  constructor(private options: HerdrWorkersOptions) {
    if (!options.cwd || !options.appId) throw new Error("HerdrWorkers requires cwd and appId");
  }
  list(): PaneSnapshot[] { return [...this.entries.values()].filter((entry) => !entry.started || entry.worker.isConnected()).map((entry) => entry.worker.snapshot()); }
  open(userId: string): Promise<ConversationWorker> {
    if (this.closed) return Promise.reject(new Error("HerdrWorkers is closed"));
    const old = this.entries.get(userId);
    if (old && (old.worker.isConnected() || !old.started)) return old.promise;
    const worker = new PaneWorker(this.options, userId);
    const entry = { worker, promise: undefined as unknown as Promise<PaneWorker>, started: false };
    entry.promise = Promise.resolve().then(async () => {
      await old?.worker.close();
      if (this.closed) throw new Error("HerdrWorkers is closed");
      await worker.start();
      entry.started = true;
      if (this.closed) { await worker.close(); throw new Error("HerdrWorkers is closed"); }
      return worker;
    }).catch(async (error) => {
      await worker.close();
      if (this.entries.get(userId) === entry) this.entries.delete(userId);
      throw error;
    });
    this.entries.set(userId, entry);
    return entry.promise;
  }
  private async closeEntry(userId: string): Promise<void> {
    const entry = this.entries.get(userId);
    if (!entry) return;
    await entry.worker.close();
    await entry.promise.catch(() => {});
    if (this.entries.get(userId) === entry) this.entries.delete(userId);
  }
  async reset(userId: string): Promise<void> {
    await this.closeEntry(userId);
    await rm(sessionPath(this.options, userId), { force: true });
  }
  async getModel(userId: string): Promise<ModelSpec | undefined> { return savedModel(sessionPath(this.options, userId)); }
  async setModel(userId: string, model: ModelSpec): Promise<void> {
    if (this.closed) throw new Error("HerdrWorkers is closed");
    await this.closeEntry(userId);
    const path = sessionPath(this.options, userId);
    await privateDir(dirname(path));
    // Pi defers new files until a conversation starts; a model choice must survive even before the first prompt.
    if (!existsSync(path)) await writeFile(path,
      `${JSON.stringify(SessionManager.inMemory(this.options.cwd).getHeader())}\n`, { flag: "wx", mode: 0o600 });
    SessionManager.open(path).appendModelChange(model.provider, model.id);
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const entries = [...this.entries.values()];
    this.closing = (async () => {
      await Promise.allSettled(entries.map((entry) => entry.worker.close()));
      await Promise.allSettled(entries.map((entry) => entry.promise));
      this.entries.clear();
    })();
    return this.closing;
  }
}
export const __panesTest__ = { sessionKey, piCliPath };
