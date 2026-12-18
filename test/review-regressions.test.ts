import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { BotController } from "../src/controller.ts";
import { LarkTransport, type LarkSdk } from "../src/lark.ts";
import {
  changeAllowlist, loadConfig, migrateConfig, readConfigSnapshot, readPrivateJson, saveCredentials,
  setEnabledFor, setPushTargetFor, writePrivateJson,
} from "../src/storage.ts";
import type { BotConfigV2, BotTransport, ConversationWorker, IncomingMessage, ModelSpec, PushTarget, WorkerFactory } from "../src/types.ts";

const FIXTURE = resolve("test/fixtures/test-command.mjs");
const SECRET = "SYNTHETIC_REVIEW_SECRET_NOT_REAL";

class FakeTransport implements BotTransport {
  sends: Array<{ chatId: string; text: string; replyTo?: string }> = [];
  started = 0;
  stopped = 0;
  receiver?: (message: IncomingMessage) => Promise<void>;
  onStart?: (receiver: (message: IncomingMessage) => Promise<void>) => Promise<void> | void;
  async start(receiver: (message: IncomingMessage) => Promise<void>) {
    this.started++;
    this.receiver = receiver;
    await this.onStart?.(receiver);
  }
  async stop() { this.stopped++; }
  async send(chatId: string, text: string, replyTo?: string) { this.sends.push({ chatId, text, replyTo }); return `out_${this.sends.length}`; }
  async update() {}
}

class FakeWorkers implements WorkerFactory {
  calls: Array<{ key: string; text: string }> = [];
  onRun?: (key: string, text: string) => Promise<void> | void;
  async open(key: string): Promise<ConversationWorker> {
    return {
      run: async (text, emit) => {
        this.calls.push({ key, text });
        await this.onRun?.(key, text);
        emit({ type: "done", text: "model" });
      },
      close: async () => {},
    };
  }
  async close() {}
}

function commandArgv(log: string, mode: string, ...args: string[]): string[] {
  return [process.execPath, FIXTURE, log, mode, ...args];
}

function makeConfig(overrides: Partial<BotConfigV2> = {}): BotConfigV2 {
  const appId = overrides.appId ?? "cli_review";
  return {
    version: 2, brand: "feishu", domain: "feishu", appId, appSecret: SECRET,
    enabled: true, allowlist: ["ou_alice"], pushTarget: null, commands: {},
    ...overrides,
  };
}

async function setupProject(config: BotConfigV2 = makeConfig()) {
  const root = await mkdtemp(join(tmpdir(), "lark-review-"));
  const project = join(root, "project");
  const stateDir = join(project, ".pi", "lark-bot");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writePrivateJson(join(stateDir, "config.json"), config);
  return { root, project, stateDir, log: join(root, "commands.log"), configPath: join(stateDir, "config.json") };
}

async function invocations(log: string): Promise<Array<Record<string, any>>> {
  try { return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await wait(10);
  }
  assert(check(), "condition was not reached");
}

const msg = (id: string, text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({ id, userId: "ou_alice", chatId: "chat_alice", text, ...extra });

test("P0-1: command failures expose only fixed categories, never stream contents or raw errors", async () => {
  const env = await setupProject();
  const config = await loadConfig(env.stateDir) as BotConfigV2;
  config.commands = {
    fail: { argv: commandArgv(env.log, "leaky-fail", SECRET) },
    slow: { argv: commandArgv(env.log, "leaky-sleep", SECRET) },
    large: { argv: commandArgv(env.log, "leaky-large", SECRET) },
    missing: { argv: ["/nonexistent/" + SECRET, "arg"] },
    ok: { argv: commandArgv(env.log, "stderr-success", "fixed") },
  };
  await writePrivateJson(env.configPath, config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({
    config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir, transport, workers,
    projectDir: env.project, commandTimeoutMs: 120, commandMaxOutputBytes: 128,
  });
  try {
    await bot.start();
    for (const [id, text] of [["fail", "/fail"], ["slow", "/slow"], ["large", "/large"], ["missing", "/missing"], ["ok", "/ok"]]) {
      await bot.receive(msg(id!, text!));
    }
    await bot.drain();
    assert.deepEqual(workers.calls, []);
    const reply = (id: string) => transport.sends.find((send) => send.replyTo === id)?.text ?? "";
    const fail = reply("fail");
    assert(fail.includes("非零退出"));
    assert(!fail.includes("OUTPART-TOKEN") && !fail.includes("ERRPART-TOKEN") && !fail.includes(SECRET));
    const slow = reply("slow");
    assert(slow.includes("超时"));
    assert(!slow.includes("OUTPART-TOKEN") && !slow.includes("ERRPART-TOKEN") && !slow.includes(SECRET));
    const large = reply("large");
    assert(large.includes("上限"));
    assert(!large.includes("ERRPART-TOKEN") && !large.includes(SECRET) && !large.includes("xxxx"));
    const missing = reply("missing");
    assert(missing.includes("启动失败"));
    assert(!missing.includes(SECRET) && !missing.includes("/nonexistent"));
    const ok = reply("ok");
    assert(ok.includes("GOOD-fixed"));
    assert(!ok.includes("STDERR-MUST-NOT-APPEAR"));
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }

  // Short secrets are still redacted from successful stdout.
  const short = await setupProject(makeConfig({ appSecret: "abc" }));
  const shortConfig = await loadConfig(short.stateDir) as BotConfigV2;
  shortConfig.commands = { leak: { argv: commandArgv(short.log, "secret", "abc") } };
  await writePrivateJson(short.configPath, shortConfig);
  const shortBot = new BotController({ config: await loadConfig(short.stateDir) as BotConfigV2, stateDir: short.stateDir,
    transport: new FakeTransport(), workers: new FakeWorkers(), projectDir: short.project });
  const shortTransport = (shortBot as any).options.transport as FakeTransport;
  try {
    await shortBot.start();
    await shortBot.receive(msg("short", "/leak"));
    await shortBot.drain();
    const text = shortTransport.sends.find((send) => send.replyTo === "short")!.text;
    assert(!text.includes("abc"), text);
    assert(text.includes("[REDACTED]"));
  } finally { await shortBot.stop(); await rm(short.root, { recursive: true, force: true }); }
});

test("P0-2: startup handshake re-reads config before admitting messages", async () => {
  // Revoked allowlist during handshake, with a queued message arriving while the handshake is pending.
  const env = await setupProject();
  const initial = await loadConfig(env.stateDir) as BotConfigV2;
  initial.commands = { ping: { argv: commandArgv(env.log, "echo", "fixed") } };
  await writePrivateJson(env.configPath, initial);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let handshakeStarted!: () => void;
  const started = new Promise<void>((resolve) => { handshakeStarted = resolve; });
  const transport = new FakeTransport();
  transport.onStart = async (receiver) => {
    handshakeStarted();
    await gate;
    // Inbound event delivered while start() is still finishing its handshake.
    void receiver(msg("during-handshake", "/ping"));
  };
  const workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir, transport, workers,
    projectDir: env.project, authorizeUser: async () => false });
  try {
    const starting = bot.start();
    await started;
    await writePrivateJson(env.configPath, { ...initial, allowlist: [] });
    release();
    await starting;
    await bot.drain();
    assert.equal(bot.status.allowlisted, 0);
    assert.deepEqual(await invocations(env.log), []);
    assert.deepEqual(workers.calls, []);
    assert(transport.sends.some((send) => send.replyTo === "during-handshake" && send.text.includes("拒绝")));
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }

  // Disabling during handshake fails startup closed instead of keeping old authorization.
  const disabledEnv = await setupProject();
  const disabledInitial = await loadConfig(disabledEnv.stateDir) as BotConfigV2;
  disabledInitial.commands = { ping: { argv: commandArgv(disabledEnv.log, "echo", "MUST-NOT-RUN") } };
  await writePrivateJson(disabledEnv.configPath, disabledInitial);
  let releaseDisabled!: () => void;
  const disabledGate = new Promise<void>((resolve) => { releaseDisabled = resolve; });
  let disabledStarted!: () => void;
  const disabledStart = new Promise<void>((resolve) => { disabledStarted = resolve; });
  const disabledTransport = new FakeTransport();
  disabledTransport.onStart = async () => { disabledStarted(); await disabledGate; };
  const disabledBot = new BotController({ config: await loadConfig(disabledEnv.stateDir) as BotConfigV2, stateDir: disabledEnv.stateDir,
    transport: disabledTransport, workers: new FakeWorkers(), projectDir: disabledEnv.project, authorizeUser: async () => false });
  try {
    const starting = disabledBot.start();
    await disabledStart;
    await writePrivateJson(disabledEnv.configPath, { ...disabledInitial, enabled: false });
    releaseDisabled();
    await assert.rejects(starting, /停用|取消启动/);
    assert.equal(disabledBot.status.active, false);
    await disabledBot.receive(msg("after-disabled", "/ping"));
    await disabledBot.drain();
    assert.deepEqual(await invocations(disabledEnv.log), []);
  } finally { await disabledBot.stop(); await rm(disabledEnv.root, { recursive: true, force: true }); }
});

test("P0-3: deleting config.json at runtime stops admission instead of reusing old authorization", async () => {
  const env = await setupProject();
  const config = await loadConfig(env.stateDir) as BotConfigV2;
  config.commands = { ping: { argv: commandArgv(env.log, "echo", "MUST-NOT-RUN") } };
  await writePrivateJson(env.configPath, config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir, transport, workers,
    projectDir: env.project, authorizeUser: async () => false });
  try {
    await bot.start();
    await rm(env.configPath);
    await bot.receive(msg("after-delete", "/ping"));
    await bot.drain();
    await waitFor(() => bot.status.active === false);
    assert.deepEqual(await invocations(env.log), []);
    assert.deepEqual(workers.calls, []);
    assert.equal(transport.stopped, 1);
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }
});

test("P1-1: post commands carrying image/file resources are rejected for both command and AI paths", async () => {
  const env = await setupProject();
  const config = await loadConfig(env.stateDir) as BotConfigV2;
  config.commands = { ping: { argv: commandArgv(env.log, "echo", "fixed") } };
  await writePrivateJson(env.configPath, config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir, transport, workers,
    projectDir: env.project, authorizeUser: async () => false });
  try {
    await bot.start();
    await bot.receive(msg("img", "/ping[图片]", { resourceReferences: [{ key: "img_k", name: "image.bin", type: "image", apiType: "image" }] }));
    await bot.receive(msg("file", "/ping[文件: report.csv]", { resourceReferences: [{ key: "file_k", name: "report.csv", type: "file", apiType: "file" }] }));
    await bot.drain();
    assert.deepEqual(await invocations(env.log), []);
    assert.deepEqual(workers.calls, []);
    assert(transport.sends.find((send) => send.replyTo === "img")?.text.includes("不接受引用或附件"));
    assert(transport.sends.find((send) => send.replyTo === "file")?.text.includes("不接受引用或附件"));

    await bot.receive(msg("ordinary", "please explain [图片]", { resourceReferences: [{ key: "img_k", name: "image.bin", type: "image", apiType: "image" }] }));
    await bot.drain();
    assert.deepEqual((workers.calls as Array<{ key: string; text: string }>).map((call) => call.text), ["please explain [图片]"]);
    assert(transport.sends.every((send) => send.replyTo !== "ordinary"), "ordinary post still goes to the model");
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }
});

test("P1-2: queued commands re-check authorization and definition; changed/deleted old tasks are rejected without AI", async () => {
  const env = await setupProject();
  const initial = await loadConfig(env.stateDir) as BotConfigV2;
  initial.commands = { ping: { argv: commandArgv(env.log, "echo", "OLD") } };
  await writePrivateJson(env.configPath, initial);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let holdStarted!: () => void;
  const started = new Promise<void>((resolve) => { holdStarted = resolve; });
  const workers = new FakeWorkers();
  workers.onRun = async (_key, text) => { if (text === "hold") { holdStarted(); await gate; } };
  const transport = new FakeTransport();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir, transport, workers,
    projectDir: env.project, authorizeUser: async () => false });
  try {
    await bot.start();
    await bot.receive(msg("hold", "hold"));
    await started;
    await bot.receive(msg("queued-change", "/ping"));
    await wait(50);
    await writePrivateJson(env.configPath, { ...initial, commands: { ping: { argv: commandArgv(env.log, "echo", "NEW") } } });
    await wait(80);
    release();
    await bot.drain();
    assert.deepEqual(await invocations(env.log), [], "neither OLD nor NEW runs for the stale queued task");
    assert(transport.sends.find((send) => send.replyTo === "queued-change")?.text.includes("配置已变化或已删除"));
    assert.deepEqual(workers.calls.map((call) => call.text), ["hold"], "stale command must not fall through to AI");
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }

  // Deleted command.
  const deletedEnv = await setupProject();
  const deletedInitial = await loadConfig(deletedEnv.stateDir) as BotConfigV2;
  deletedInitial.commands = { ping: { argv: commandArgv(deletedEnv.log, "echo", "OLD") } };
  await writePrivateJson(deletedEnv.configPath, deletedInitial);
  let releaseDeleted!: () => void;
  const deletedGate = new Promise<void>((resolve) => { releaseDeleted = resolve; });
  let deletedHoldStarted!: () => void;
  const deletedStarted = new Promise<void>((resolve) => { deletedHoldStarted = resolve; });
  const deletedWorkers = new FakeWorkers();
  deletedWorkers.onRun = async (_key, text) => { if (text === "hold") { deletedHoldStarted(); await deletedGate; } };
  const deletedTransport = new FakeTransport();
  const deletedBot = new BotController({ config: await loadConfig(deletedEnv.stateDir) as BotConfigV2, stateDir: deletedEnv.stateDir,
    transport: deletedTransport, workers: deletedWorkers, projectDir: deletedEnv.project, authorizeUser: async () => false });
  try {
    await deletedBot.start();
    await deletedBot.receive(msg("hold-d", "hold"));
    await deletedStarted;
    await deletedBot.receive(msg("queued-delete", "/ping"));
    await wait(50);
    await writePrivateJson(deletedEnv.configPath, { ...deletedInitial, commands: {} });
    await wait(80);
    releaseDeleted();
    await deletedBot.drain();
    assert.deepEqual(await invocations(deletedEnv.log), []);
    assert(deletedTransport.sends.find((send) => send.replyTo === "queued-delete")?.text.includes("配置已变化或已删除"));
    assert.deepEqual(deletedWorkers.calls.map((call) => call.text), ["hold"]);
  } finally { await deletedBot.stop(); await rm(deletedEnv.root, { recursive: true, force: true }); }

  // Revoked authorization before the queued task runs.
  const revokedEnv = await setupProject();
  const revokedInitial = await loadConfig(revokedEnv.stateDir) as BotConfigV2;
  revokedInitial.commands = { ping: { argv: commandArgv(revokedEnv.log, "echo", "MUST-NOT-RUN") } };
  await writePrivateJson(revokedEnv.configPath, revokedInitial);
  let releaseRevoked!: () => void;
  const revokedGate = new Promise<void>((resolve) => { releaseRevoked = resolve; });
  let revokedHoldStarted!: () => void;
  const revokedStarted = new Promise<void>((resolve) => { revokedHoldStarted = resolve; });
  const revokedWorkers = new FakeWorkers();
  revokedWorkers.onRun = async (_key, text) => { if (text === "hold") { revokedHoldStarted(); await revokedGate; } };
  const revokedTransport = new FakeTransport();
  const revokedBot = new BotController({ config: await loadConfig(revokedEnv.stateDir) as BotConfigV2, stateDir: revokedEnv.stateDir,
    transport: revokedTransport, workers: revokedWorkers, projectDir: revokedEnv.project, authorizeUser: async () => false });
  try {
    await revokedBot.start();
    await revokedBot.receive(msg("hold-r", "hold"));
    await revokedStarted;
    await revokedBot.receive(msg("queued-revoke", "/ping"));
    await wait(50);
    await writePrivateJson(revokedEnv.configPath, { ...revokedInitial, allowlist: [] });
    await wait(80);
    releaseRevoked();
    await revokedBot.drain();
    assert.deepEqual(await invocations(revokedEnv.log), []);
    assert(revokedTransport.sends.find((send) => send.replyTo === "queued-revoke")?.text.includes("拒绝"));
    assert.deepEqual(revokedWorkers.calls.map((call) => call.text), ["hold"]);
  } finally { await revokedBot.stop(); await rm(revokedEnv.root, { recursive: true, force: true }); }
});

test("P1-3: migration and allowlist/enabled/pushTarget updates share one critical section", async () => {
  for (let i = 0; i < 5; i++) {
    const root = await mkdtemp(join(tmpdir(), "lark-migrate-race-"));
    try {
      const stateDir = join(root, ".pi", "lark-bot");
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      await writeFile(join(stateDir, "config.json"), JSON.stringify({ version: 1, brand: "feishu", appId: "cli_review", appSecret: SECRET }) + "\n");
      await writeFile(join(stateDir, "allowlist.json"), JSON.stringify({ appId: "cli_review", users: ["ou_alice"] }) + "\n");
      await writeFile(join(stateDir, "enabled.json"), JSON.stringify({ appId: "cli_review", enabled: false }) + "\n");
      const target: PushTarget = { version: 1, appId: "cli_review", chatId: "oc_target", chatType: "group", setBy: "ou_alice", setAt: "2026-01-01T00:00:00.000Z" };
      const migration = migrateConfig(stateDir);
      const changed = changeAllowlist(stateDir, "cli_review", (users) => { users.add("ou_bob"); });
      const enabled = setEnabledFor(stateDir, "cli_review", true);
      const pushed = setPushTargetFor(stateDir, "cli_review", target);
      const [migrated, result] = await Promise.all([migration, changed, enabled, pushed]);
      assert.equal(migrated?.version, 2);
      assert.equal(result.changed, true);
      const final = await loadConfig(stateDir) as BotConfigV2;
      assert.deepEqual(final.allowlist, ["ou_alice", "ou_bob"]);
      assert.equal(final.enabled, true);
      assert.deepEqual(final.pushTarget, target);
      for (const file of ["allowlist.json", "enabled.json", "push-target.json"]) {
        await assert.rejects(readPrivateJson(join(stateDir, file)), /ENOENT/);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("supplement: hot-loaded pushTarget checks appId, and same-App-ID relink preserves state", async () => {
  const env = await setupProject();
  const initial = await loadConfig(env.stateDir) as BotConfigV2;
  initial.commands = { ping: { argv: commandArgv(env.log, "echo", "fixed") } };
  const foreign: PushTarget = { version: 1, appId: "cli_other", chatId: "oc_foreign", chatType: "group", setBy: "ou_alice", setAt: "" };
  const valid: PushTarget = { version: 1, appId: "cli_review", chatId: "oc_valid", chatType: "group", setBy: "ou_alice", setAt: "" };
  await writePrivateJson(env.configPath, { ...initial, pushTarget: foreign });
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir,
    transport: new FakeTransport(), workers: new FakeWorkers(), projectDir: env.project });
  try {
    await bot.start();
    assert.equal(bot.status.pushTarget, undefined, "foreign target is ignored at startup");
    await writePrivateJson(env.configPath, { ...initial, pushTarget: valid });
    await waitFor(() => bot.status.pushTarget?.chatId === "oc_valid");
    await writePrivateJson(env.configPath, { ...initial, pushTarget: foreign });
    await waitFor(() => bot.status.pushTarget === undefined);
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }

  const relinkEnv = await setupProject();
  const before = await loadConfig(relinkEnv.stateDir) as BotConfigV2;
  const enabledBefore = { ...before, enabled: true, allowlist: ["ou_alice"], pushTarget: valid, commands: { lint: { argv: ["bun", "run", "lint"] } } };
  await writePrivateJson(relinkEnv.configPath, enabledBefore);
  const relinked = await saveCredentials(relinkEnv.stateDir, { brand: "feishu", appId: "cli_review", appSecret: "new-secret-value" });
  assert.equal(relinked.enabled, true);
  assert.deepEqual(relinked.allowlist, ["ou_alice"]);
  assert.deepEqual(relinked.pushTarget, valid);
  assert.deepEqual(relinked.commands, { lint: { argv: ["bun", "run", "lint"] } });
  assert.equal(relinked.appSecret, "new-secret-value");
  await rm(relinkEnv.root, { recursive: true, force: true });
});


test("redaction covers Bearer, Basic, JSON/query token fields and API keys in successful output", async () => {
  const env = await setupProject();
  const config = await loadConfig(env.stateDir) as BotConfigV2;
  config.commands = { creds: { argv: commandArgv(env.log, "credentials") } };
  await writePrivateJson(env.configPath, config);
  const transport = new FakeTransport();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir,
    transport, workers: new FakeWorkers(), projectDir: env.project });
  try {
    await bot.start();
    await bot.receive(msg("creds", "/creds"));
    await bot.drain();
    const reply = transport.sends.find((send) => send.replyTo === "creds")!.text;
    assert(reply.includes("plain-ok"));
    assert(reply.includes("Basic EPS: 1.23"), "ordinary financial text must not be over-redacted");
    assert(reply.includes("Basic Analysis"));
    assert(!reply.includes("eyJhbGciOiJIUzI1NiJ9"));
    assert(!reply.includes("payload.sig"));
    assert(!reply.includes("TOK-SECRET-111"));
    assert(!reply.includes("REFRESH-SECRET-222"));
    assert(!reply.includes("APIKEY-SECRET-333"));
    assert(!reply.includes("HEADER-SECRET-444"));
    assert(!reply.includes("QUERY-SECRET-555"));
    assert(!reply.includes("dXNlcjpwYXNz"));
    assert(reply.includes("[REDACTED]"));
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }
});

test("direct config edits are authoritative; only explicit relink resets app-owned state", async () => {
  const env = await setupProject();
  const edited = {
    version: 2, brand: "feishu", domain: "feishu", appId: "cli_new", appSecret: "NEW-SECRET",
    enabled: true, allowlist: ["ou_alice"],
    pushTarget: { version: 1, appId: "cli_new", chatId: "oc_old", chatType: "group", setBy: "", setAt: "" },
    commands: { ping: { argv: ["echo", "fixed"] } },
  };
  await writePrivateJson(env.configPath, edited);
  const migrated = await migrateConfig(env.stateDir) as BotConfigV2;
  assert.equal(migrated.appId, "cli_new");
  assert.equal(migrated.enabled, true);
  assert.deepEqual(migrated.allowlist, ["ou_alice"]);
  assert.equal(migrated.pushTarget?.chatId, "oc_old");
  assert.deepEqual(migrated.commands, { ping: { argv: ["echo", "fixed"] } });
  assert.equal((await loadConfig(env.stateDir) as BotConfigV2).appId, "cli_new");
  await rm(env.root, { recursive: true, force: true });
});

test("startup snapshot applies the same config version even if the file changes during handshake", async () => {
  const env = await setupProject();
  const initial = await loadConfig(env.stateDir) as BotConfigV2;
  initial.commands = { ping: { argv: commandArgv(env.log, "echo", "V1") } };
  await writePrivateJson(env.configPath, initial);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const handshake = new Promise<void>((resolve) => { started = resolve; });
  const transport = new FakeTransport();
  transport.onStart = async () => { started(); await gate; };
  const workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir,
    transport, workers, projectDir: env.project, authorizeUser: async () => false });
  try {
    const starting = bot.start();
    await handshake;
    // Same App ID, enabled, but allowlist shrinks and command changes mid-handshake.
    await writePrivateJson(env.configPath, { ...initial, allowlist: [], commands: { ping: { argv: commandArgv(env.log, "echo", "V2") } } });
    release();
    await starting;
    await bot.receive(msg("after", "/ping"));
    await bot.drain();
    assert.deepEqual(await invocations(env.log), []);
    assert(transport.sends.some((send) => send.replyTo === "after" && send.text.includes("拒绝")));
    assert.deepEqual(workers.calls, []);
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }
});

test("multi-process stale config lock recovery never loses concurrent updates", { timeout: 60_000 }, async () => {
  const pexec = promisify(execFile);
  const env = await setupProject();
  const cli = resolve("node_modules/tsx/dist/cli.mjs");
  const script = join(env.root, "worker.mts");
  await writeFile(script, `import { updateConfig } from ${JSON.stringify(resolve("src/storage.ts"))};\n` +
    `const [stateDir, id] = process.argv.slice(2);\n` +
    `for (let i = 0; i < 10; i++) await updateConfig(stateDir, (c) => { c.commands[\`cmd_\${id}_\${i}\`] = { argv: ["echo", String(i)] }; });\n`);
  const stale = join(env.stateDir, ".config.lock");
  await mkdir(stale, { recursive: true, mode: 0o700 });
  const old = new Date(Date.now() - 60_000);
  await utimes(stale, old, old);
  const count = 6;
  await Promise.all(Array.from({ length: count }, (_, i) =>
    pexec(process.execPath, [cli, script, env.stateDir, String(i)], { cwd: resolve("."), timeout: 30_000 })));
  const final = await loadConfig(env.stateDir) as BotConfigV2;
  for (let i = 0; i < count; i++) for (let j = 0; j < 10; j++) {
    assert(final.commands[`cmd_${i}_${j}`], `missing cmd_${i}_${j}`);
  }
  await rm(env.root, { recursive: true, force: true });
});


test("real Lark post parsing with special attachment filenames never lets a configured command reach AI", async () => {
  let handler: ((event: unknown) => Promise<void>) | undefined;
  let ready!: () => void;
  const readyEvent = new Promise<void>((resolve) => { ready = resolve; });
  let callbacks: Record<string, (() => void) | undefined> = {};
  const sent: Array<{ text: string; replyTo?: string }> = [];
  const api: any = {
    create: async (payload: any) => { sent.push({ text: JSON.parse(payload.data.content).body.elements[0].content }); return { code: 0, data: { message_id: `m_${sent.length}` } }; },
    reply: async (payload: any) => { sent.push({ text: JSON.parse(payload.data.content).body.elements[0].content, replyTo: payload.path.message_id }); return { code: 0, data: { message_id: `r_${sent.length}` } }; },
    patch: async () => ({ code: 0, data: {} }),
    get: async () => ({ code: 0, data: { items: [] } }),
  };
  class Client {
    im = { v1: { message: api, messageResource: { get: async () => ({}) }, file: { create: async () => ({ file_key: "k" }) } } };
    async request() { return { code: 0, bot: { open_id: "ou_bot" } }; }
  }
  class EventDispatcher { register(handlers: any) { handler = handlers["im.message.receive_v1"]; } }
  class WSClient { constructor(options: any) { callbacks = options; } async start() { ready(); } close() {} }
  const sdk = {
    Client, EventDispatcher, WSClient,
    defaultHttpInstance: { request: async () => ({}), post: async () => ({}) },
    Domain: { Feishu: "feishu", Lark: "lark" },
  } as unknown as LarkSdk;
  const env = await setupProject();
  const config = await loadConfig(env.stateDir) as BotConfigV2;
  config.commands = { ping: { argv: commandArgv(env.log, "echo", "fixed") } };
  await writePrivateJson(env.configPath, config);
  const loaded = await loadConfig(env.stateDir) as BotConfigV2;
  const transport = new LarkTransport(loaded, undefined, sdk, undefined, env.project);
  const workers = new FakeWorkers();
  const bot = new BotController({ config: loaded, stateDir: env.stateDir, transport, workers,
    projectDir: env.project, authorizeUser: async () => false });
  try {
    const starting = bot.start();
    await readyEvent;
    callbacks.onReady?.();
    await starting;
    const postEvent = (id: string, content: any) => ({
      sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
      message: { message_id: id, chat_id: "oc_dm", chat_type: "p2p", message_type: "post", content: JSON.stringify(content) },
    });
    await (handler as any)(postEvent("special-1", { title: "", content: [[{ tag: "text", text: "/ping" }, { tag: "file", file_key: "k1", file_name: "[2026] 报告.pdf" }]] }));
    await (handler as any)(postEvent("special-2", { title: "", content: [[{ tag: "text", text: "/ping" }, { tag: "file", file_key: "k2", file_name: "a]b.csv" }, { tag: "img", image_key: "k3" }]] }));
    await (handler as any)(postEvent("special-3", { title: "/ping", content: [[{ tag: "img", image_key: "k4" }]] }));
    await (handler as any)(postEvent("special-4", { title: "", content: [[{ tag: "text", text: "/ping" }]], files: [{ file_key: "k5", file_name: "[2026]报告.pdf" }] }));
    await (handler as any)(postEvent("ordinary-post", { title: "", content: [[{ tag: "text", text: "please describe /ping in words" }, { tag: "img", image_key: "k6" }]] }));
    await bot.drain();
    assert.deepEqual(await invocations(env.log), [], "attached commands never execute");
    for (const id of ["special-1", "special-2", "special-3", "special-4"]) {
      assert(sent.find((entry) => entry.replyTo === id)?.text.includes("不接受引用或附件"), id);
    }
    assert.equal(workers.calls.length, 1, "ordinary post still reaches the model");
    assert(workers.calls[0]!.text.includes("please describe /ping in words"));
  } finally { await bot.stop(); await rm(env.root, { recursive: true, force: true }); }
});


test("reading a 0600 config never chmods it again, so hot reload cannot self-trigger", async () => {
  const env = await setupProject();
  await chmod(env.configPath, 0o600);
  const old = new Date(Date.now() - 5_000);
  await utimes(env.configPath, old, old);
  const before = await stat(env.configPath);
  const config = await loadConfig(env.stateDir) as BotConfigV2;
  config.commands = { ping: { argv: commandArgv(env.log, "echo", "fixed") } };
  await writePrivateJson(env.configPath, config);
  await chmod(env.configPath, 0o600);
  const writeTime = new Date(Date.now() - 1_000);
  await utimes(env.configPath, writeTime, writeTime);
  const snap = await readConfigSnapshot(env.stateDir);
  assert(snap);
  const afterRead = await stat(env.configPath);
  assert.equal(afterRead.mtimeMs, writeTime.getTime(), "read must not touch mtime when mode is already 0600");
  const transport = new FakeTransport();
  const bot = new BotController({ config: await loadConfig(env.stateDir) as BotConfigV2, stateDir: env.stateDir,
    transport, workers: new FakeWorkers(), projectDir: env.project });
  let writes = 0;
  const events: string[] = [];
  const watcher = watch(env.stateDir, (_event, filename) => { if (!filename || String(filename) === "config.json") { writes++; events.push(String(filename)); } });
  try {
    await bot.start();
    const next = await loadConfig(env.stateDir) as BotConfigV2;
    next.commands = { ping: { argv: commandArgv(env.log, "echo", "V2") } };
    await writePrivateJson(env.configPath, next);
    await wait(400);
    assert(writes <= 4, `expected one config change to produce a bounded event count, got ${writes}: ${events.join(",")}`);
  } finally { watcher.close(); await bot.stop(); await rm(env.root, { recursive: true, force: true }); }
});
