import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { BotController } from "../src/controller.ts";
import { loadConfig, validateConfig, writePrivateJson } from "../src/storage.ts";
import type { BotTransport, BotConfigV2, IncomingMessage, ModelSpec, WorkerFactory } from "../src/types.ts";

const FIXTURE = resolve("test/fixtures/test-command.mjs");
const SECRET = "SYNTHETIC_SECRET_COMMAND_NOT_REAL";

class FakeTransport implements BotTransport {
  sends: Array<{ chatId: string; text: string; replyTo?: string }> = [];
  prepared: string[] = [];
  stopped = false;
  async start() {}
  async stop() { this.stopped = true; }
  async send(chatId: string, text: string, replyTo?: string) { this.sends.push({ chatId, text, replyTo }); return `out_${this.sends.length}`; }
  async update() {}
  async prepareMessage(message: IncomingMessage) {
    this.prepared.push(message.id);
    return { ...message, quotedText: "quoted", attachments: [{ status: "ready" as const, type: "file" as const, path: "/tmp/none", name: "x.csv", size: 1, sourceMessageId: "p" }] };
  }
}

class FakeWorkers implements WorkerFactory {
  calls: Array<{ key: string; text: string }> = [];
  resets: string[] = [];
  modelChanges: Array<{ key: string; model: string }> = [];
  async open(key: string) {
    return { run: async (text: string, emit: (event: any) => void) => { this.calls.push({ key, text }); emit({ type: "done", text: "model" }); }, close: async () => {} };
  }
  async reset(key: string) { this.resets.push(key); }
  async getModel() { return undefined as ModelSpec | undefined; }
  async setModel(key: string, model: ModelSpec) { this.modelChanges.push({ key, model: `${model.provider}/${model.id}` }); }
  async close() {}
}

function commandArgv(log: string, mode: string, ...args: string[]): string[] {
  return [process.execPath, FIXTURE, log, mode, ...args];
}

function makeConfig(overrides: Partial<BotConfigV2> = {}): BotConfigV2 {
  const appId = overrides.appId ?? "cli_test";
  return {
    version: 2, brand: "feishu", domain: "feishu", appId, appSecret: SECRET,
    adminId: "ou_admin", allowlist: ["ou_alice"],
    pushTarget: null, commands: {},
    ...overrides,
  };
}

async function projectWith(config: unknown) {
  const root = await mkdtemp(join(tmpdir(), "lark-cmd-"));
  const project = join(root, "project");
  const stateDir = join(project, ".pi", "lark-bot");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writePrivateJson(join(stateDir, "config.json"), config);
  return { root, project, stateDir, log: join(root, "commands.log") };
}

async function invocations(log: string): Promise<Array<Record<string, any>>> {
  try {
    return (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const msg = (id: string, text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({ id, userId: "ou_alice", chatId: "chat_alice", text, ...extra });

test("built-in names cannot be shadowed by configured commands", () => {
  for (const name of ["new", "STOP", "Model"]) {
    assert.throws(() => validateConfig(makeConfig({ commands: { [name]: { argv: ["git", "status"] } } })), /内置/);
  }
});

test("only a standalone /new resets history", async () => {
  const config = makeConfig();
  const { root, stateDir } = await projectWith(config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({ config, stateDir, transport, workers });
  try {
    await bot.start();
    await bot.receive(msg("args", "/new 帮我解释一下"));
    await bot.receive(msg("lines", "/NEW\nhello\nworld"));
    await bot.receive(msg("quote", "/new", { parentMessageId: "previous" }));
    await bot.receive(msg("post", "/new [文件: a]", { commandText: "/new", resourceReferences: [
      { type: "file", key: "f", name: "a", apiType: "file" },
    ] }));
    await bot.drain();
    assert.deepEqual(workers.resets, []);
    assert.deepEqual(workers.calls, []);
    assert.equal(transport.sends.filter(s => s.text.includes("用法：/new")).length, 4);
    await bot.receive(msg("only", " /NEW "));
    await bot.drain();
    assert.deepEqual(workers.resets, ["ou_alice"]);
  } finally { await bot.stop(); await rm(root, { recursive: true, force: true }); }
});

test("configured commands require authorization, run fixed argv exactly and reply to the source message", async () => {
  const { root, project, stateDir, log } = await projectWith(makeConfig());
  const config = await loadConfig(stateDir) as BotConfigV2;
  config.commands = { ping: { argv: commandArgv(log, "echo", "fixed-ok") } };
  await writePrivateJson(join(stateDir, "config.json"), config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport, workers,
    projectDir: project });
  try {
    await bot.start();
    await bot.receive(msg("unauth", "/ping", { userId: "ou_bob", chatId: "chat_bob" }));
    await bot.drain();
    assert.deepEqual(await invocations(log), []);
    assert.deepEqual(workers.calls, []);
    assert.equal(transport.sends.length, 0);

    await bot.receive(msg("auth", "/ping"));
    await bot.drain();
    assert.deepEqual(workers.calls, []);
    const calls = await invocations(log);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.mode, "echo");
    assert.deepEqual(calls[0]!.args, ["fixed-ok"]);
    assert.equal(calls[0]!.cwd, project);
    const reply = transport.sends.find((send) => send.replyTo === "auth");
    assert(reply?.text.includes("command-ok:fixed-ok"));
  } finally { await bot.stop(); await rm(root, { recursive: true, force: true }); }
});

test("command failures, empty output, extra args, quotes and attachments never reach the model", async () => {
  const { root, project, stateDir, log } = await projectWith(makeConfig());
  const config = await loadConfig(stateDir) as BotConfigV2;
  config.commands = {
    fail: { argv: commandArgv(log, "fail") },
    empty: { argv: commandArgv(log, "empty") },
    ping: { argv: commandArgv(log, "echo", "fixed-ping") },
  };
  await writePrivateJson(join(stateDir, "config.json"), config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport, workers, projectDir: project });
  try {
    await bot.start();
    await bot.receive(msg("fail", "/fail"));
    await bot.receive(msg("empty", "/empty"));
    await bot.receive(msg("extra", "/ping extra-argument"));
    await bot.receive(msg("quote", "/ping", { parentMessageId: "om_parent" }));
    await bot.receive(msg("attachment", "/ping", { resourceReferences: [{ key: "k", name: "a.csv", type: "file", apiType: "file" }] }));
    await bot.drain();
    assert.deepEqual(workers.calls, []);
    assert.deepEqual(transport.prepared, [], "configured commands never prepare quoted resources");
    const calls = await invocations(log);
    assert.deepEqual(calls.map((line) => line.mode).sort(), ["empty", "fail"], "only exact argument-free commands execute");
    const failReply = transport.sends.find((send) => send.replyTo === "fail")!.text;
    assert(failReply.includes("非零退出"));
    assert(!failReply.includes("synthetic-error"));
    assert(transport.sends.find((send) => send.replyTo === "empty")?.text.includes("无输出"));
    assert(transport.sends.find((send) => send.replyTo === "extra")?.text.includes("不接受额外参数"));
    assert(transport.sends.find((send) => send.replyTo === "quote")?.text.includes("不接受引用或附件"));
  } finally { await bot.stop(); await rm(root, { recursive: true, force: true }); }
});

test("built-ins and ordinary messages keep their behavior; configured commands stay isolated per project", async () => {
  const a = await projectWith(makeConfig());
  const b = await projectWith(makeConfig({ appId: "cli_test_b", allowlist: ["ou_bob"] }));
  for (const [entry, tag] of [[a, "PROJECT-A"], [b, "PROJECT-B"]] as const) {
    const config = await loadConfig(entry.stateDir) as BotConfigV2;
    config.commands = { ping: { argv: commandArgv(entry.log, "echo", tag) } };
    await writePrivateJson(join(entry.stateDir, "config.json"), config);
  }
  const transportA = new FakeTransport(), workersA = new FakeWorkers();
  const transportB = new FakeTransport(), workersB = new FakeWorkers();
  const botA = new BotController({ config: await loadConfig(a.stateDir) as BotConfigV2, stateDir: a.stateDir, transport: transportA, workers: workersA,
    projectDir: a.project,
    defaultModel: { provider: "openai", id: "default" }, availableModels: [{ provider: "openai", id: "default" }, { provider: "openai", id: "fast" }] });
  const botB = new BotController({ config: await loadConfig(b.stateDir) as BotConfigV2, stateDir: b.stateDir, transport: transportB, workers: workersB,
    projectDir: b.project });
  try {
    await botA.start(); await botB.start();
    await botA.receive(msg("new", "/new"));
    await botA.receive(msg("stop", "/stop"));
    await botA.receive(msg("model", "/model openai/fast"));
    await botA.receive(msg("ordinary", "please discuss /ping inline"));
    await botA.receive(msg("ping", "/ping"));
    await botB.receive(msg("a-on-b", "/ping", { userId: "ou_alice", chatId: "chat_a" }));
    await botB.receive(msg("b-on-b", "/ping", { userId: "ou_bob", chatId: "chat_b" }));
    await botA.drain(); await botB.drain();
    assert.deepEqual(workersA.resets, ["ou_alice"]);
    assert.deepEqual(workersA.modelChanges, [{ key: "ou_alice", model: "openai/fast" }]);
    assert.deepEqual(workersA.calls.map((call) => call.text), ["please discuss /ping inline"]);
    assert.deepEqual((await invocations(a.log)).map((line) => line.args), [["PROJECT-A"]]);
    assert.deepEqual((await invocations(b.log)).map((line) => line.args), [["PROJECT-B"]]);
  } finally { await botA.stop(); await botB.stop(); await rm(a.root, { recursive: true, force: true }); await rm(b.root, { recursive: true, force: true }); }
});

test("configured command message IDs are deduplicated in-process and across restarts", async () => {
  const { root, project, stateDir, log } = await projectWith(makeConfig());
  const config = await loadConfig(stateDir) as BotConfigV2;
  config.commands = { ping: { argv: commandArgv(log, "echo", "once") } };
  await writePrivateJson(join(stateDir, "config.json"), config);
  const workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport: new FakeTransport(), workers, projectDir: project });
  try {
    await bot.start();
    await bot.receive(msg("dup", "/ping"));
    await bot.receive(msg("dup", "/ping"));
    await bot.drain();
    assert.equal((await invocations(log)).length, 1);
    assert.deepEqual(workers.calls, []);
  } finally { await bot.stop(); }
  try {
    const again = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport: new FakeTransport(), workers, projectDir: project });
    await again.start();
    await again.receive(msg("dup", "/ping"));
    await again.drain();
    assert.equal((await invocations(log)).length, 1);
    assert.deepEqual(workers.calls, []);
    await again.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("hot reload updates commands and admin removal stops the listener", async () => {
  const { root, project, stateDir, log } = await projectWith(makeConfig());
  const initial = await loadConfig(stateDir) as BotConfigV2;
  initial.commands = { ping: { argv: commandArgv(log, "echo", "V1") } };
  await writePrivateJson(join(stateDir, "config.json"), initial);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport, workers, projectDir: project });
  try {
    await bot.start();
    const base = await loadConfig(stateDir) as BotConfigV2;
    await bot.receive(msg("one", "/ping"));
    await bot.drain();
    const firstReply = transport.sends.find((send) => send.replyTo === "one");
    assert(firstReply?.text.includes("command-ok:V1"));

    await writePrivateJson(join(stateDir, "config.json"), { ...base, commands: { ping: { argv: commandArgv(log, "echo", "V2") } } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await bot.receive(msg("two", "/ping"));
    await bot.drain();
    assert.deepEqual((await invocations(log)).map((line) => line.args), [["V1"], ["V2"]]);

    await writePrivateJson(join(stateDir, "config.json"), { ...base, adminId: undefined, commands: { ping: { argv: commandArgv(log, "echo", "MUST-NOT-RUN") } } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await bot.receive(msg("three", "/ping"));
    await bot.drain();
    const deadline = Date.now() + 1000;
    while (bot.status.active && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(bot.status.active, false);
    assert(transport.stopped);
    assert.deepEqual((await invocations(log)).map((line) => line.args), [["V1"], ["V2"]]);
    assert.deepEqual(workers.calls, []);
  } finally { await bot.stop(); await rm(root, { recursive: true, force: true }); }
});

test("unbound v2 config does not start a listener; commands redact secrets and enforce timeout/output limits", async () => {
  const { root, project, stateDir, log } = await projectWith(makeConfig({ adminId: undefined }));
  const idleTransport = new FakeTransport();
  const idle = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport: idleTransport, workers: new FakeWorkers(), projectDir: project });
  await assert.rejects(idle.start(), /管理员/);
  assert.equal(idle.status.active, false);
  assert.equal(idleTransport.stopped, false);
  await idle.stop();

  const config = await loadConfig(stateDir) as BotConfigV2;
  config.adminId = "ou_admin";
  config.commands = {
    secret: { argv: commandArgv(log, "secret", SECRET) },
    slow: { argv: commandArgv(log, "sleep", "10000") },
    large: { argv: commandArgv(log, "large", "4096") },
  };
  await writePrivateJson(join(stateDir, "config.json"), config);
  const transport = new FakeTransport(), workers = new FakeWorkers();
  const bot = new BotController({
    config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport, workers, projectDir: project,
    commandTimeoutMs: 120, commandMaxOutputBytes: 256,
  });
  try {
    await bot.start();
    await bot.receive(msg("secret", "/secret"));
    await bot.receive(msg("slow", "/slow"));
    await bot.receive(msg("large", "/large"),);
    await bot.drain();
    assert.deepEqual(workers.calls, []);
    const secretReply = transport.sends.find((send) => send.replyTo === "secret")!.text;
    assert(!secretReply.includes(SECRET));
    assert(secretReply.includes("[REDACTED]"));
    assert(transport.sends.find((send) => send.replyTo === "slow")!.text.includes("超时"));
    const largeReply = transport.sends.find((send) => send.replyTo === "large")!.text;
    assert(largeReply.includes("输出超过上限"));
    assert(largeReply.length < 1000);
  } finally { await bot.stop(); await rm(root, { recursive: true, force: true }); }
});

test("stopping the controller kills running configured commands", async () => {
  const { root, project, stateDir, log } = await projectWith(makeConfig());
  const config = await loadConfig(stateDir) as BotConfigV2;
  config.commands = { sleeper: { argv: commandArgv(log, "pid-sleep") } };
  await writePrivateJson(join(stateDir, "config.json"), config);
  const transport = new FakeTransport();
  const bot = new BotController({ config: await loadConfig(stateDir) as BotConfigV2, stateDir, transport, workers: new FakeWorkers(), projectDir: project });
  try {
    await bot.start();
    await bot.receive(msg("sleeper", "/sleeper"));
    const deadline = Date.now() + 1000;
    let pid: number | undefined;
    while (Date.now() < deadline) {
      const calls = await invocations(log);
      if (calls.length) { pid = calls[0]!.pid; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(pid, "fixture process started");
    await bot.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.throws(() => process.kill(pid!, 0), /ESRCH/);
    assert.equal(transport.sends.some((send) => send.replyTo === "sleeper"), false, "an aborted command sends no stale reply");
  } finally { await bot.stop(); await rm(root, { recursive: true, force: true }); }
});
