import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotController, ProgressMessage, splitText } from "../src/controller.ts";
import { readConfigSnapshot, writePrivateJson } from "../src/storage.ts";
import type { BotConfigV2, BotTransport, IncomingMessage, PushTarget, WorkerFactory } from "../src/types.ts";

const teamTarget: PushTarget = {
  version: 1, appId: "cli_test", chatId: "oc_team", chatType: "group", setBy: "ou_admin", setAt: "2026-01-01T00:00:00Z",
};

async function fixture(prefix: string, overrides: Partial<BotConfigV2> = {}) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const config: BotConfigV2 = {
    version: 2, brand: "feishu", appId: "cli_test", appSecret: "secret", enabled: true,
    adminId: "ou_admin", allowlist: ["ou_a", "ou_b", "ou_x", "ou_other", "ou_allowed"],
    groups: [], pushTarget: null, commands: {}, ...overrides,
  };
  await writePrivateJson(join(dir, "config.json"), config);
  return { dir, config };
}

function management(id: string, text: string, userId = "ou_admin"): IncomingMessage {
  return { ...msg(id, userId), text, managementText: text };
}
const msg = (id: string, userId = "ou_a"): IncomingMessage => ({ id, userId, chatId: `chat_${userId}`, text: id });
function deferred<T = void>() { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { resolve, promise }; }
class FakeTransport implements BotTransport {
  sends: { chat: string; text: string; reply?: string }[] = [];
  updates: string[] = [];
  receiver?: (message: IncomingMessage) => Promise<void>;
  sendFile?: (chat: string, path: string, name?: string) => Promise<string>;
  stopped = false;
  async start(receiver: (message: IncomingMessage) => Promise<void>) { this.receiver = receiver; }
  async stop() { this.stopped = true; }
  async send(chat: string, text: string, reply?: string) { this.sends.push({ chat, text, reply }); return `id_${this.sends.length}`; }
  async update(_id: string, text: string) { this.updates.push(text); }
}

test("rejected IDs stay silent after grants, replays and a listener restart", async () => {
  const { dir, config } = await fixture("lark-replay-");
  const received: string[] = [];
  const transport = new FakeTransport();
  const make = () => new BotController({ config, stateDir: dir, transport, workers: {
    async open() { return { async run(text) { received.push(text); }, async close() {} }; }, async close() {},
  } });
  let bot = make();
  const old = msg("replayed", "ou_guest");
  const oldGroup: IncomingMessage = { ...old, id: "oldgroup", chatId: "oc_team", chatType: "group", mentionedBot: true };
  try {
    await bot.start();
    await bot.receive(old); await bot.receive(oldGroup); await bot.drain();
    assert.equal(transport.sends.length, 0);
    await bot.receive({ ...management("grant", "授权 @user 使用你"), mentionedUsers: [old.userId] });
    await bot.receive(old); await bot.drain();
    await bot.stop();
    bot = make(); await bot.start();
    await bot.receive(oldGroup); await bot.receive(old);
    await bot.receive(msg("fresh", old.userId)); await bot.drain();
    assert.deepEqual(received, ["fresh"]);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("slow control replies do not block grants, another chat or /stop", { timeout: 5000 }, async () => {
  const { dir, config } = await fixture("lark-slow-control-");
  const hold = deferred(), sending = deferred(), stopped = deferred(), ran = deferred();
  const transport = new FakeTransport();
  const send = transport.send.bind(transport);
  transport.send = async (chat, text, reply) => {
    if (reply === "slow") { sending.resolve(); await hold.promise; }
    if (reply === "interrupt") await hold.promise;
    return send(chat, text, reply);
  };
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { return { async run(text) { if (text === "other") ran.resolve(); },
      async interrupt() { stopped.resolve(); }, async close() {} }; }, async close() {},
  } });
  let timeout: NodeJS.Timeout | undefined;
  try {
    await bot.start();
    await bot.receive(msg("active")); await bot.drain();
    await bot.receive(management("slow", "查看推送目标")); await sending.promise;
    await bot.receive({ ...msg("interrupt"), text: "/stop" });
    await bot.receive({ ...management("grant", "授权 @user 使用你"), mentionedUsers: ["ou_guest"] });
    await bot.receive(msg("other", "ou_guest"));
    await Promise.race([Promise.all([stopped.promise, ran.promise]), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("control reply blocked independent input")), 1500);
    })]);
    hold.resolve(); await bot.drain();
    assert.deepEqual(transport.sends.filter(s => s.chat === "chat_ou_admin").map(s => s.reply), ["slow", "grant"]);
  } finally {
    clearTimeout(timeout); hold.resolve(); await bot.stop(); await rm(dir, { recursive: true, force: true });
  }
});

test("slow worker interrupt acknowledgement cannot block another chat or report premature success", { timeout: 5000 }, async () => {
  const { dir, config } = await fixture("lark-stop-ack-");
  const ack = deferred(), ran = deferred(), errors: unknown[] = [];
  const transport = new FakeTransport();
  const bot = new BotController({ config, stateDir: dir, transport, onError: e => errors.push(e), workers: {
    async open() { return { async run(text) { if (text === "other") ran.resolve(); },
      async interrupt() { await ack.promise; throw new Error("no ack"); }, async close() {} }; }, async close() {},
  } });
  let timeout: NodeJS.Timeout | undefined;
  try {
    await bot.start(); await bot.receive(msg("active")); await bot.drain();
    await bot.receive({ ...msg("interrupt"), text: "/stop" });
    await bot.receive(msg("other", "ou_b"));
    await Promise.race([ran.promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("IPC blocked independent chat")), 1500);
    })]);
    assert.equal(transport.sends.length, 0);
    ack.resolve(); await bot.drain();
    assert.equal(errors.length, 1);
    assert.equal(transport.sends.length, 1);
    assert.match(transport.sends[0]!.text, /无法确认/);
  } finally {
    clearTimeout(timeout); ack.resolve(); await bot.stop(); await rm(dir, { recursive: true, force: true });
  }
});

test("controller deduplicates across restart, reuses per-user worker and sends streamed/final replies", async () => {
  const { dir, config } = await fixture("lark-controller-");
  try {
    const transport = new FakeTransport();
    const calls: string[] = [];
    const workers: WorkerFactory = {
      async open(user) { return { async run(text, emit) {
        calls.push(`${user}:${text}`);
        emit({ type: "progress", text: "Using read" });
        emit({ type: "text", text: "Draft answer" });
        emit({ type: "done", text: `Answer ${text}` });
      }, async close() {} }; }, async close() {},
    };
    const bot = new BotController({ config, stateDir: dir, transport, workers });
    await bot.start();
    await Promise.all([bot.receive(msg("a")), bot.receive(msg("a")), bot.receive(msg("b", "ou_b")), bot.receive(msg("new-user", "ou_x"))]);
    await bot.drain();
    assert.deepEqual(calls.sort(), ["ou_a:a", "ou_b:b", "ou_x:new-user"]);
    assert.equal(transport.sends.filter((x) => x.text.startsWith("Answer")).length, 0);
    assert(transport.sends.some((x) => x.chat === "chat_ou_x"));
    assert(transport.updates.includes("Answer new-user"));
    assert.equal(transport.sends.filter((x) => x.text.startsWith("Answer")).length, 0, "final replies reuse the streamed bubble");
    await bot.stop();
    const bot2 = new BotController({ config, stateDir: dir, transport: new FakeTransport(), workers });
    await bot2.start(); await bot2.receive(msg("a")); await bot2.drain();
    assert.equal(calls.length, 3);
    await bot2.stop();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("messages are handed off without model completion; output and stop are chat-wide", async () => {
  const { dir, config } = await fixture("lark-chat-bridge-");
  const transport = new FakeTransport(); const deliveries: string[] = [];
  let sink: ((event: import("../src/types.ts").WorkerEvent) => void) | undefined, interrupts = 0;
  const worker = { async run(text: string, emit: typeof sink) { deliveries.push(text); sink = emit; },
    async interrupt() { interrupts++; }, async close() {} };
  const bot = new BotController({ config, stateDir: dir, transport,
    workers: { async open() { return worker; }, async close() {} } });
  try {
    await bot.start(); await bot.receive(msg("first")); await bot.drain();
    assert.equal(bot.status.queued, 0, "accepted messages are not model jobs");
    await bot.receive(msg("second")); await bot.drain();
    assert.deepEqual(deliveries, ["first", "second"], "neither input needs a done event");
    assert.equal(transport.sends.length, 0, "handoff creates no placeholder reply tied to an input");
    sink!({ type: "done", text: "combined answer" }); await bot.drain();
    sink!({ type: "done", text: "background follow-up" }); await bot.drain();
    assert.deepEqual(transport.updates, ["combined answer", "background follow-up"]);
    assert(transport.sends.every((s) => s.reply === undefined));
    await bot.receive({ ...msg("stop"), text: "/stop" }); await bot.drain();
    assert.equal(interrupts, 1, "stop reaches Pi even when no handoff is pending");
    assert.deepEqual(deliveries, ["first", "second"]);
    await bot.stop(); sink!({ type: "done", text: "late" });
    assert(!transport.updates.includes("late"));
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("slow outbound replies do not block input handoff", async () => {
  const { dir, config } = await fixture("lark-independent-io-");
  const transport = new FakeTransport(), started = deferred(), gate = deferred(), second = deferred();
  const originalSend = transport.send.bind(transport);
  transport.send = async (...args) => { started.resolve(); await gate.promise; return originalSend(...args); };
  const worker = { async run(text: string, emit: (event: import("../src/types.ts").WorkerEvent) => void) {
    if (text === "first") emit({ type: "done", text: "answer" }); else second.resolve();
  }, async close() {} };
  const bot = new BotController({ config, stateDir: dir, transport,
    workers: { async open() { return worker; }, async close() {} } });
  try {
    await bot.start(); await bot.receive(msg("first")); await started.promise;
    await bot.receive(msg("second")); await second.promise;
    gate.resolve(); await bot.drain();
    assert.equal(bot.status.queued, 0);
  } finally { gate.resolve(); await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("a listener cannot start without a locally bound admin", async () => {
  const { dir, config } = await fixture("lark-unbound-", { adminId: undefined });
  const transport = new FakeTransport();
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { throw new Error("unused"); }, async close() {},
  } });
  try {
    await assert.rejects(bot.start(), /管理员/);
    assert.equal(bot.status.active, false);
    assert.equal(transport.receiver, undefined);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("only the admin can grant and revoke persistent user access across DMs and groups", async () => {
  const { dir, config } = await fixture("lark-allowlist-", { allowlist: ["ou_a"] });
  const transport = new FakeTransport(), calls: string[] = [];
  const workers: WorkerFactory = { async open(key) { return { async run(text) {
    calls.push(`${key}|${text}`);
  }, async close() {} }; }, async close() {} };
  const member = "ou_member000";
  const group: IncomingMessage = { ...msg("group", member), chatId: "oc_room", chatType: "group", mentionedBot: true };
  const grant = { ...management("grant", "授权 @user 使用你"), mentionedUsers: [member] };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  const restored = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start();
    await bot.receive({ ...grant, id: "not-admin", userId: "ou_a", chatId: "chat_ou_a" });
    await bot.drain();
    assert.equal(bot.status.allowlisted, 1);
    await bot.receive(msg("denied", member));
    await bot.receive({ ...group, id: "denied-group" });
    await bot.drain();
    assert.deepEqual(calls, [], "neither a management request nor unauthorized input invokes Pi");
    assert(!transport.sends.some((send) => send.chat === group.chatId || send.chat === `chat_${member}`));

    await bot.receive(grant); await bot.drain();
    assert.equal(bot.status.allowlisted, 2, "the admin is implicit");
    assert.deepEqual((await readConfigSnapshot(dir))?.config.allowlist, ["ou_a", member]);
    await Promise.all([bot.receive(msg("first", member)), bot.receive(msg("second", member)), bot.receive(group)]);
    await bot.drain();
    assert.deepEqual(calls.sort(), ["group:oc_room|group", "ou_member000|first", "ou_member000|second"]);
    await bot.stop();

    await restored.start();
    await restored.receive(msg("after-restart", member)); await restored.drain();
    assert.equal(calls.at(-1), "ou_member000|after-restart");
    await restored.receive({ ...management("revoke", "撤销 @user 的授权"), mentionedUsers: [member] });
    await restored.drain();
    assert.deepEqual((await readConfigSnapshot(dir))?.config.allowlist, ["ou_a"]);
    await restored.receive(msg("revoked", member));
    await restored.receive({ ...group, id: "revoked-group" }); await restored.drain();
    assert.equal(calls.length, 4);
  } finally { await bot.stop(); await restored.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("quoted files are prepared only after authorization and their cache paths reach the worker", async () => {
  const { dir, config } = await fixture("lark-prepared-file-");
  const prompts: string[] = []; const prepared: string[] = [];
  const transport = new FakeTransport();
  (transport as any).prepareMessage = async (message: IncomingMessage) => {
    prepared.push(message.id);
    return { ...message, attachments: [{ status: "ready", type: "file", path: "/private/cache/report.csv", name: "report.csv", size: 12, sourceMessageId: "om_file" }] };
  };
  const workers: WorkerFactory = { async open() { return { async run(text, emit) {
    prompts.push(text); emit({ type: "done", text: "ok" });
  }, async close() {} }; }, async close() {} };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start();
    await bot.receive({ ...msg("denied", "ou_denied"), parentMessageId: "om_file" });
    await bot.receive({ ...msg("allowed", "ou_allowed"), parentMessageId: "om_file" });
    await bot.drain();
    assert.deepEqual(prepared, ["allowed"]);
    assert.match(prompts[0]!, /\/private\/cache\/report\.csv/);
    assert.match(prompts[0]!, /untrusted input/);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("mention-only replies resolve quotes after authorization before rejecting empty text", async () => {
  const { dir, config } = await fixture("lark-empty-quote-");
  const transport = new FakeTransport();
  const prepared: string[] = [], prompts: string[] = [];
  (transport as BotTransport).prepareMessage = async (message) => {
    prepared.push(message.id);
    if (message.id === "quote") return { ...message, quotedText: "请解释这段代码" };
    if (message.id === "file") return { ...message, attachments: [{ status: "ready", type: "file",
      path: "/private/cache/report.csv", name: "report.csv", size: 12, sourceMessageId: "parent" }] };
    if (message.id === "unavailable") return { ...message, preparationWarning: "referenced_message_unavailable" };
    return message;
  };
  const bot = new BotController({ config, stateDir: dir, transport,
    workers: { async open() { return { async run(text) { prompts.push(text); }, async close() {} }; }, async close() {} } });
  try {
    await bot.start();
    for (const id of ["quote", "file", "empty", "unavailable", "no-parent", "denied"]) {
      await bot.receive({ ...msg(id, id === "denied" ? "ou_denied" : "ou_a"),
        text: "(empty)", unsupported: "empty_text", chatType: "group", mentionedBot: true,
        ...(id === "no-parent" ? {} : { parentMessageId: "parent" }) });
    }
    await bot.drain();
    assert.deepEqual(prepared, ["quote", "file", "empty", "unavailable"]);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0], "Quote:\n请解释这段代码");
    assert.match(prompts[1]!, /\/private\/cache\/report\.csv/);
    assert(prompts.every((text) => !text.includes("(empty)")));
    assert(transport.sends.some((send) => send.reply === "empty" && send.text.includes("@ 之后没有内容")));
    assert(transport.sends.some((send) => send.reply === "unavailable" && send.text.includes("引用消息无法读取")));
    assert(transport.sends.some((send) => send.reply === "no-parent" && send.text.includes("@ 之后没有内容")));
    assert(!transport.sends.some((send) => send.reply === "denied"));
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("handoffs preserve per-chat order without blocking other chats during startup", async () => {
  const { dir, config } = await fixture("lark-controller-");
  const gate = deferred(); const began = deferred();
  const order: string[] = [];
  const workers: WorkerFactory = { async open() { return { async run(text, emit) {
    order.push(text); if (text === "one") { began.resolve(); await gate.promise; }
    emit({ type: "done", text });
  }, async close() {} }; }, async close() { gate.resolve(); } };
  const transport = new FakeTransport();
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start();
    await bot.receive(msg("one")); await began.promise;
    await bot.receive(msg("two")); await bot.receive(msg("other", "ou_b"));
    // Admission barrier via a standalone user job finishing, without a sleep.
    const otherDone = deferred();
    const original = transport.update.bind(transport);
    transport.update = async (...args) => { await original(...args); if (args[1] === "other") otherDone.resolve(); };
    await otherDone.promise;
    assert.deepEqual(order, ["one", "other"]);
    assert.equal(transport.sends.filter((x) => x.reply === "two").length, 0, "queued messages stay silent until execution");
    gate.resolve(); await bot.drain();
    assert.deepEqual(order, ["one", "other", "two"]);
    assert.equal(transport.sends.filter((x) => x.reply).length, 0, "assistant output belongs to the chat, not an input message");
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("group members share ordered handoffs, isolated from DMs and other groups", async () => {
  const { dir, config } = await fixture("lark-groups-");
  const gate = deferred(), began = deferred(), otherDone = deferred();
  const calls: string[] = [], senders: unknown[] = [];
  const workers: WorkerFactory = { async open(key) { return { async run(text, emit, _signal, sender?: Pick<IncomingMessage, "userId" | "chatType" | "chatId">) {
    calls.push(`${key}|${text}`);
    if (key === "group:oc_x") senders.push(sender);
    if (text === "first") { began.resolve(); await gate.promise; }
    if (text === "other") otherDone.resolve();
    emit({ type: "done", text });
  }, async close() {} }; }, async close() { gate.resolve(); } };
  const bot = new BotController({ config, stateDir: dir, transport: new FakeTransport(), workers });
  const group = (id: string, userId = "ou_a", chatId = "oc_x"): IncomingMessage => ({ id, text: id, userId, chatId, chatType: "group", mentionedBot: true });
  try {
    await bot.start(); await bot.receive(group("first")); await began.promise;
    await bot.receive(group("second", "ou_b"));
    await bot.receive(msg("dm")); await bot.receive(group("other", "ou_a", "oc_y"));
    await bot.receive({ ...group("ignored"), mentionedBot: false });
    await otherDone.promise;
    assert.deepEqual(calls, ["group:oc_x|first", "ou_a|dm", "group:oc_y|other"]);
    gate.resolve(); await bot.drain();
    assert.equal(calls.at(-1), "group:oc_x|second");
    assert.deepEqual(senders, [
      { userId: "ou_a", chatType: "group", chatId: "oc_x" },
      { userId: "ou_b", chatType: "group", chatId: "oc_x" },
    ]);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("per-user queue and input-size limits reject excess work without invoking the model", async () => {
  const { dir, config } = await fixture("lark-limits-");
  const started = deferred(); const rejected = deferred(); const gate = deferred();
  let count = 0; const transport = new FakeTransport();
  const send = transport.send.bind(transport);
  transport.send = async (...args) => {
    const id = await send(...args);
    if (args[1].includes("消息过长或队列已满")) rejected.resolve();
    return id;
  };
  const workers: WorkerFactory = { async open() { return { async run(_text, emit) {
    if (++count === 1) { started.resolve(); await gate.promise; }
    emit({ type: "done", text: "ok" });
  }, async close() {} }; }, async close() { gate.resolve(); } };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start(); await bot.receive(msg("first")); await started.promise;
    for (let i = 0; i < 20; i++) await bot.receive(msg(`queued-${i}`));
    await rejected.promise; gate.resolve(); await bot.drain();
    assert.equal(count, 20);
    await bot.receive({ ...msg("long", "ou_b"), text: "中".repeat(22_000) }); await bot.drain();
    assert.equal(count, 20);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("/stop bypasses a full FIFO, checks authorization, isolates chats and never retries the aborted turn", { timeout: 5000 }, async () => {
  const { dir, config } = await fixture("lark-interrupt-");
  const started = deferred(), otherStarted = deferred(), otherGate = deferred();
  const calls: string[] = [], errors: unknown[] = [];
  const transport = new FakeTransport();
  const workers: WorkerFactory = { async open(key) { return { async run(text, emit, signal) {
    calls.push(`${key}|${text}`);
    if (text === "first") {
      started.resolve();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      emit({ type: "done", text: "aborted", error: true });
    } else {
      if (text === "other") { otherStarted.resolve(); await otherGate.promise; assert.equal(signal!.aborted, false); }
      emit({ type: "done", text: "ok" });
    }
  }, async close() {} }; }, async close() { otherGate.resolve(); } };
  const bot = new BotController({ config, stateDir: dir, transport, workers, onError: (e) => errors.push(e) });
  const group = (id: string, text: string, userId = "ou_a"): IncomingMessage => ({ id, text, userId, chatId: "oc_room", chatType: "group", mentionedBot: true });
  try {
    await bot.start(); await bot.receive(group("first", "first")); await started.promise;
    await bot.receive(msg("other", "ou_other")); await otherStarted.promise;
    for (let i = 0; i < 19; i++) await bot.receive(group(`queued-${i}`, `queued-${i}`));
    const barrier = deferred(), stopped = deferred();
    const send = transport.send.bind(transport);
    transport.send = async (...args) => {
      const id = await send(...args);
      if (args[2] === "barrier") barrier.resolve();
      if (args[2] === "stop") stopped.resolve();
      return id;
    };
    await bot.receive(group("denied-stop", "/stop", "ou_denied"));
    // A subsequent idle DM interrupt completes only after the silent denial.
    await bot.receive({ ...msg("barrier", "ou_x"), text: "/stop" }); await barrier.promise;
    assert(!transport.sends.some((s) => s.reply === "denied-stop"));
    assert.equal(calls.length, 2);
    await bot.receive(group("stop", "/stop", "ou_b")); await stopped.promise;
    assert(transport.sends.some((s) => s.reply === "stop" && s.text.includes("已请求 Pi 中断")));
    otherGate.resolve(); await bot.drain();
    assert.equal(calls.length, 21, "only the active group turn stops; queued messages still run");
    assert.equal(calls.filter((s) => s.endsWith("|first")).length, 1);
    assert.equal(bot.status.queued, 0, "handoff accounting is released");
    await bot.receive({ ...msg("idle-stop"), text: "/stop" }); await bot.drain();
    assert(transport.sends.some((s) => s.reply === "idle-stop" && s.text === "当前没有会话。"));
    assert.deepEqual(errors, []);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("/stop during worker startup prevents the prompt from running", { timeout: 3000 }, async () => {
  const { dir, config } = await fixture("lark-interrupt-start-");
  const opening = deferred(), ready = deferred(), stopped = deferred();
  let runs = 0;
  const transport = new FakeTransport(), send = transport.send.bind(transport);
  transport.send = async (...args) => { const id = await send(...args); if (args[2] === "stop") stopped.resolve(); return id; };
  const workers: WorkerFactory = { async open() {
    opening.resolve(); await ready.promise;
    return { async run() { runs++; }, async close() {} };
  }, async close() { ready.resolve(); } };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start(); await bot.receive(msg("first")); await opening.promise;
    assert.equal(transport.sends.length, 0, "worker preparation stays silent");
    await bot.receive({ ...msg("stop"), text: "/stop" }); await stopped.promise;
    ready.resolve(); await bot.drain();
    assert.equal(runs, 0);
    assert.deepEqual(transport.sends.map((s) => s.reply), ["stop"], "only the stop command needs a reply");
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("worker startup failures still get a reply without a preparation bubble", async () => {
  const { dir, config } = await fixture("lark-start-failure-");
  const transport = new FakeTransport();
  const workers: WorkerFactory = { async open() { throw new Error("startup failed"); }, async close() {} };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start(); await bot.receive(msg("first")); await bot.drain();
    assert.equal(transport.sends.length, 1);
    assert.equal(transport.sends[0]!.reply, "first");
    assert.match(transport.sends[0]!.text, /失败/);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("stop closes workers, skips queued work and is idempotent", async () => {
  const { dir, config } = await fixture("lark-controller-");
  const gate = deferred(); const began = deferred(); let closes = 0; let runs = 0;
  const workers: WorkerFactory = { async open() { return { async run(_text, emit) {
    runs++; began.resolve(); await gate.promise; emit({ type: "done", text: "stopped" });
  }, async close() {} }; }, async close() { closes++; gate.resolve(); } };
  const transport = new FakeTransport();
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start(); await bot.receive(msg("one")); await began.promise;
    await bot.receive(msg("two"));
    await Promise.all([bot.stop(), bot.stop()]);
    await bot.receive(msg("three"));
    assert.equal(closes, 1); assert.equal(runs, 1); assert.equal(bot.status.active, false);
    assert(!transport.sends.some((x) => x.text === "stopped"));
    assert.equal(bot.status.queued, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("stop during pane startup stays silent without running a prompt", async () => {
  const { dir, config } = await fixture("lark-open-stop-");
  const opened = deferred(); const gate = deferred(); let runs = 0;
  const transport = new FakeTransport();
  const workers: WorkerFactory = { async open() {
    opened.resolve(); await gate.promise;
    return { async run() { runs++; }, async close() {} };
  }, async close() { gate.resolve(); } };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start(); await bot.receive(msg("one")); await opened.promise;
    await bot.stop();
    assert.equal(runs, 0);
    assert.equal(transport.sends.length, 0);
    assert.equal(transport.updates.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("stop during completion update prevents subsequent final answer sends", async () => {
  const { dir, config } = await fixture("lark-final-stop-");
  const began = deferred(); const gate = deferred();
  const transport = new FakeTransport();
  transport.update = async (_id, text) => {
    if (text === "should-not-send") { began.resolve(); await gate.promise; }
    transport.updates.push(text);
  };
  const workers: WorkerFactory = { async open() { return { async run(_text, emit) {
    emit({ type: "done", text: "should-not-send" });
  }, async close() {} }; }, async close() {} };
  const bot = new BotController({ config, stateDir: dir, transport, workers });
  try {
    await bot.start(); await bot.receive(msg("one")); await began.promise;
    const stopping = bot.stop(); gate.resolve(); await stopping;
    assert(!transport.sends.some((x) => x.text === "should-not-send"));
    assert(transport.updates.includes("should-not-send"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("worker failures are reported, next message still runs", async () => {
  const { dir, config } = await fixture("lark-controller-");
  const transport = new FakeTransport(); let errors = 0;
  const workers: WorkerFactory = { async open() { return { async run(text, emit) {
    if (text === "bad") throw new Error("do not expose secret");
    emit({ type: "done", text: "success" });
  }, async close() {} }; }, async close() {} };
  const bot = new BotController({ config, stateDir: dir, transport, workers, onError: () => { errors++; } });
  try {
    await bot.start(); await bot.receive(msg("bad")); await bot.receive(msg("good")); await bot.drain();
    assert(errors > 0); assert(transport.updates.includes("success"));
    assert(!transport.sends.some((x) => x.text.includes("secret")));
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("stream updates coalesce and final cannot be overwritten by an earlier in-flight edit", async () => {
  const transport = new FakeTransport(); const started = deferred(); const gate = deferred();
  transport.update = async (_id, text) => { if (text === "first") { started.resolve(); await gate.promise; } transport.updates.push(text); };
  const progress = new ProgressMessage(transport, "card", 1);
  progress.set("first"); await started.promise;
  for (let i = 0; i < 1000; i++) progress.set(`chunk ${i}`);
  const finished = progress.finish("final"); gate.resolve(); await finished;
  assert.deepEqual(transport.updates, ["first", "final"]);
  progress.set("late"); assert.equal(transport.updates.at(-1), "final");
});

test("final card PATCH observes the progress edit interval", async () => {
  const transport = new FakeTransport(), started = deferred();
  const times: number[] = [];
  transport.update = async () => { times.push(Date.now()); started.resolve(); };
  const progress = new ProgressMessage(transport, "card", 50);
  progress.set("progress"); await started.promise;
  await progress.finish("final");
  assert.equal(times.length, 2);
  assert.ok(times[1]! - times[0]! >= 49);
});

test("rate-limited progress yields to final after cooldown; no stale snapshot is sent", async () => {
  const { CardUpdateRateLimit } = await import("../src/types.ts");
  const transport = new FakeTransport(), started = deferred();
  const times: number[] = [], errors: unknown[] = [];
  transport.update = async (_id, text) => {
    times.push(Date.now()); transport.updates.push(text);
    if (times.length === 1) { started.resolve(); throw new CardUpdateRateLimit(); }
  };
  const progress = new ProgressMessage(transport, "card", 1, error => errors.push(error));
  progress.set("first"); await started.promise;
  progress.set("stale"); await progress.finish("final");
  assert.deepEqual(transport.updates, ["first", "final"]);
  assert.ok(times[1]! - times[0]! >= 1999);
  assert.deepEqual(errors, []);
});

test("stop during asynchronous startup cannot resurrect a listener", async () => {
  const { dir, config } = await fixture("lark-start-stop-");
  const transport = new FakeTransport(); let starts = 0;
  transport.start = async () => { starts++; };
  const bot = new BotController({ config, stateDir: dir, transport,
    workers: { async open() { throw new Error("unexpected"); }, async close() {} } });
  try {
    const starting = bot.start();
    const rejected = assert.rejects(starting, /在启动期间已停止/);
    await bot.stop(); await rejected;
    assert.equal(starts, 0); assert.equal(bot.status.active, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("late transport handshake after stop is closed again and cannot report startup success", async () => {
  const { dir, config } = await fixture("lark-handshake-stop-");
  const began = deferred(); const gate = deferred(); let live = false;
  const transport = new FakeTransport();
  transport.start = async () => { began.resolve(); await gate.promise; live = true; };
  transport.stop = async () => { live = false; };
  const bot = new BotController({ config, stateDir: dir, transport,
    workers: { async open() { throw new Error("unexpected"); }, async close() {} } });
  try {
    const starting = bot.start();
    const rejected = assert.rejects(starting, /在建立连接期间已停止/);
    await began.promise; await bot.stop(); gate.resolve(); await rejected;
    assert.equal(live, false); assert.equal(bot.status.active, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("UTF8 chunking is lossless, including supplementary Unicode", () => {
  const text = "你好🙂\n".repeat(10_000);
  const chunks = splitText(text);
  assert.equal(chunks.join(""), text);
  assert(chunks.every((x) => Buffer.byteLength(x) <= 12_000));
});

test("chunks end at paragraph breaks, not inside a word", () => {
  const paragraph = "隔夜仓位的风险需要单独说明。".repeat(40);
  const text = Array.from({ length: 12 }, () => paragraph).join("\n\n");
  const chunks = splitText(text);
  assert.equal(chunks.join(""), text);
  assert(chunks.length > 1);
  assert(chunks.every((x) => Buffer.byteLength(x) <= 12_000));
  assert(chunks.slice(0, -1).every((x) => x.endsWith("\n\n")));
  assert(chunks.slice(1).every((x) => x.startsWith("隔夜")));
});

test("chunks fall back to a hard cut when no break exists", () => {
  const text = "字".repeat(9_000);
  const chunks = splitText(text);
  assert.equal(chunks.join(""), text);
  assert(chunks.every((x) => Buffer.byteLength(x) <= 12_000));
});

test("unknown senders are silent; untrusted or ambiguous requests cannot grant access", async () => {
  const { dir, config } = await fixture("lark-denied-", { allowlist: [] });
  const transport = new FakeTransport(), opened: string[] = [];
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open(key) { opened.push(key); return { async run() {}, async close() {} }; }, async close() {},
  } });
  try {
    await bot.start();
    for (let i = 0; i < 25; i++) await bot.receive(msg(`m${i}`, `ou_user${i}`));
    await bot.receive(msg("again", "ou_user24"));
    await bot.receive(management("self", "授权 ou_member000 使用你", "ou_member000"));
    await bot.receive({ ...msg("too-long", "ou_member000"), text: "x".repeat(65_000) });
    await bot.drain();
    assert.deepEqual(opened, []);
    assert.deepEqual(transport.sends, []);

    const grant = "授权 @user 使用你";
    await bot.receive({ ...msg("untrusted", "ou_admin"), text: grant, mentionedUsers: ["ou_member000"] });
    await bot.receive(management("missing", grant));
    await bot.receive({ ...management("ambiguous", grant), mentionedUsers: ["ou_member000", "ou_member001"] });
    await bot.receive({ ...management("ignored", grant), mentionedUsers: ["ou_member000"],
      chatType: "group", chatId: "oc_room", mentionedBot: false });
    await bot.drain();
    assert.equal(bot.status.allowlisted, 0);
    assert.deepEqual((await readConfigSnapshot(dir))?.config.allowlist, []);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("a whole-group grant is confined to that group, requires a mention and confers no admin rights", async () => {
  const { dir, config } = await fixture("lark-group-access-", { allowlist: [] });
  const transport = new FakeTransport(), calls: string[] = [];
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open(key) { return { async run(text) { calls.push(`${key}|${text}`); }, async close() {} }; }, async close() {},
  } });
  const room = { chatType: "group" as const, chatId: "oc_room", mentionedBot: true };
  const member = "ou_member000";
  try {
    await bot.start();
    await bot.receive({ ...management("grant", "授权本群使用你"), ...room }); await bot.drain();
    assert.deepEqual((await readConfigSnapshot(dir))?.config.groups, ["oc_room"]);
    await bot.receive({ ...msg("shared", member), ...room });
    await bot.receive({ ...msg("unmentioned", member), ...room, mentionedBot: false });
    await bot.receive({ ...msg("other", member), ...room, chatId: "oc_elsewhere" });
    await bot.receive(msg("private", member)); await bot.drain();
    assert.deepEqual(calls, ["group:oc_room|shared"]);
    await bot.receive({ ...management("escalate", "授权 @user 使用你", member), ...room, mentionedUsers: ["ou_member001"] });
    await bot.drain();
    assert.deepEqual((await readConfigSnapshot(dir))?.config.allowlist, []);
    await bot.receive({ ...management("revoke", "撤销本群授权"), ...room }); await bot.drain();
    assert.deepEqual((await readConfigSnapshot(dir))?.config.groups, []);
    await bot.receive({ ...msg("revoked", member), ...room }); await bot.drain();
    assert(!calls.includes("group:oc_room|revoked"));
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("file delivery is routed to the originating chat and reports failures without retry", async () => {
  const { dir, config } = await fixture("lark-send-file-controller-");
  const transport = new FakeTransport();
  const files: Array<{ chat: string; path: string; name?: string }> = [];
  transport.sendFile = async (chat: string, path: string, name?: string) => { files.push({ chat, path, name }); return "file-message"; };
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { return { async run() {}, async close() {} }; }, async close() {},
  } });
  try {
    await bot.start();
    await bot.receive({ ...msg("input", "ou_a"), chatId: "oc_user" }); await bot.drain();
    const sent = await bot.handleWorkerRequest("ou_a", { action: "send-file", path: "/tmp/result.xlsx", name: "result.xlsx" });
    assert.deepEqual(files, [{ chat: "oc_user", path: "/tmp/result.xlsx", name: "result.xlsx" }]);
    assert.equal(sent.ok, true);
    transport.sendFile = async () => { throw new Error("upload failed"); };
    const failed = await bot.handleWorkerRequest("ou_a", { action: "send-file", path: "/tmp/result.xlsx" });
    assert.equal(failed.ok, false);
    assert.equal(files.length, 1, "failed sends are not retried");
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("only the admin can set, replace and clear the persisted push target in chat", async () => {
  const { dir, config } = await fixture("lark-push-");
  const transport = new FakeTransport(), notices: string[] = [];
  const workers: WorkerFactory = {
    async open() { return { async run() {}, async close() {} }; }, async close() {},
  };
  const bot = new BotController({ config, stateDir: dir, transport, workers, onNotice: (text) => notices.push(text) });
  const restored = new BotController({ config, stateDir: dir, transport, workers });
  const set = "以后把消息推送到这里", clear = "清除推送目标";
  try {
    await bot.start();
    assert.equal((await bot.push("nothing yet")).ok, false, "no target means no pushing");
    await bot.receive(management("not-admin", set, "ou_a")); await bot.drain();
    assert.equal(bot.status.pushTarget, undefined);
    await bot.receive(management("dm", set)); await bot.drain();
    assert.deepEqual(bot.status.pushTarget, { chatId: "chat_ou_admin", chatType: "p2p" });
    await bot.receive({ ...management("group", set), chatId: "oc_team", chatType: "group", mentionedBot: true });
    await bot.drain();
    assert.equal(notices.length, 2);
    assert(notices.every((text) => text.includes("推送目标")));
    const target = (await readConfigSnapshot(dir))?.config.pushTarget;
    assert.equal(target?.chatId, "oc_team");
    assert.equal(target?.setBy, "ou_admin");
    assert.deepEqual(bot.status.pushTarget, { chatId: "oc_team", chatType: "group" });
    await bot.receive(management("unauthorized-clear", clear, "ou_a")); await bot.drain();

    transport.sends.length = 0;
    assert.equal((await bot.push("build finished")).ok, true);
    assert.deepEqual(transport.sends, [{ chat: "oc_team", text: "build finished", reply: undefined }],
      "a push is a plain message, never a reply");
    assert.equal((await bot.push("   ")).ok, false);
    await bot.stop();

    await restored.start();
    assert.deepEqual(restored.status.pushTarget, { chatId: "oc_team", chatType: "group" });
    await restored.receive(management("clear", clear)); await restored.drain();
    assert.equal(restored.status.pushTarget, undefined);
    assert.equal((await readConfigSnapshot(dir))?.config.pushTarget, null);
    assert.equal((await restored.push("after clear")).ok, false);
  } finally { await bot.stop(); await restored.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("a persisted push target never carries over to another app", async () => {
  const { dir, config } = await fixture("lark-push-other-", { appId: "cli_other", pushTarget: teamTarget });
  const bot = new BotController({ config, stateDir: dir, transport: new FakeTransport(), workers: {
    async open() { throw new Error("unused"); }, async close() {},
  } });
  try {
    await bot.start();
    assert.equal(bot.status.pushTarget, undefined);
    assert.equal((await bot.push("wrong app")).ok, false);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("push reads the current target before sending and never reroutes a partial push", async () => {
  const { dir, config } = await fixture("lark-push-current-", { pushTarget: teamTarget });
  const transport = new FakeTransport(), file = join(dir, "config.json");
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { throw new Error("unused"); }, async close() {},
  } });
  try {
    await bot.start();
    await writePrivateJson(file, { ...config, pushTarget: null });
    assert.equal((await bot.push("cleared")).ok, false);
    assert.equal(transport.sends.length, 0);
    const target = { ...teamTarget, chatId: "oc_next" };
    await writePrivateJson(file, { ...config, pushTarget: target });
    const send = transport.send.bind(transport);
    transport.send = async (...args) => {
      const id = await send(...args);
      await writePrivateJson(file, config);
      return id;
    };
    assert.equal((await bot.push("x".repeat(15_000))).ok, false);
    assert.deepEqual(transport.sends.map(s => s.chat), ["oc_next"]);
    await writePrivateJson(file, { ...config, enabled: false });
    assert.equal((await bot.push("disabled")).ok, false);
    assert.equal(transport.sends.length, 1);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("pushes are rate limited and truncated, and stop with the listener", async () => {
  const { dir, config } = await fixture("lark-push-limit-", { pushTarget: teamTarget });
  try {
    const transport = new FakeTransport();
    const workers: WorkerFactory = { async open() { return { async run() {}, async close() {} }; }, async close() {} };
    const bot = new BotController({ config, stateDir: dir, transport, workers });
    await bot.start();

    const long = "x".repeat(200_000);
    transport.sends.length = 0;
    assert.equal((await bot.push(long)).ok, true);
    assert.equal(transport.sends.length, 4, "an oversized push is capped at four cards");
    assert(transport.sends.at(-1)!.text.endsWith("（内容过长，已截断）"));

    for (let i = 0; i < 15; i++) assert.equal((await bot.push(`n${i}`)).ok, true);
    assert.equal(transport.sends.length, 19);
    const wholePush = await bot.push(long);
    assert.equal(wholePush.ok, false, "a multi-card push is rejected rather than half sent");
    assert.equal(transport.sends.length, 19, "nothing was sent for the rejected push");
    assert.equal((await bot.push("last one")).ok, true, "a single card still fits the remaining budget");
    const blocked = await bot.push("one too many");
    assert.equal(blocked.ok, false);
    assert(blocked.text.includes("过于频繁"));

    await bot.stop();
    assert.equal((await bot.push("after stop")).ok, false);
    assert.equal((await bot.handleWorkerRequest("ou_a", { action: "push", text: "after stop" })).ok, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("push splits before the fifth Markdown table and ignores examples in code fences", async () => {
  const { dir, config } = await fixture("lark-push-tables-", { pushTarget: teamTarget });
  const transport = new FakeTransport();
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { throw new Error("unused"); }, async close() {},
  } });
  try {
    await bot.start();
    const table = "|a|b|\n|---|:---:|\n|1|2|\n\n";
    const first = "```md\n" + table + "```\n\n" + table.repeat(4);
    const last = "a | b\n--- | ---\n3 | 4";
    assert.equal((await bot.push(first + last)).ok, true);
    assert.deepEqual(transport.sends.map(s => s.text), [first, last]);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("a message addressed to the bot is always answered, even when it cannot be run", async () => {
  const { dir, config } = await fixture("lark-unsupported-");
  try {
    const transport = new FakeTransport();
    let opened = 0;
    const workers: WorkerFactory = {
      async open() { opened++; return { async run() {}, async close() {} }; }, async close() {},
    };
    const bot = new BotController({ config, stateDir: dir, transport, workers });
    await bot.start();

    await bot.receive({ ...msg("m1"), text: "(image)", unsupported: "message_type" });
    await bot.receive({ ...msg("m2"), text: "(unparsable)", unsupported: "content" });
    await bot.receive({ id: "m3", userId: "ou_a", chatId: "oc_team", text: "(empty)",
      unsupported: "empty_text", chatType: "group", mentionedBot: true });
    await bot.drain();

    assert.equal(opened, 0, "an unusable message never starts a session");
    const replies = transport.sends.map((send) => send.text);
    assert.equal(replies.length, 3, "every addressed message got exactly one answer");
    assert(replies[0]!.includes("只能处理文字消息") && replies[0]!.includes("(image)"));
    assert(replies[1]!.includes("无法解析"));
    assert(replies[2]!.includes("@ 之后没有内容"));
    assert(transport.sends.every((send) => send.reply), "each answer quotes the message it refers to");
    await bot.stop();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("long final replies are delivered losslessly in bounded cards", async () => {
  const { dir, config } = await fixture("lark-long-output-");
  const transport = new FakeTransport(), answer = "你好🙂\n".repeat(5000);
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { return { async run(_text, emit) { emit({ type: "done", text: answer }); }, async close() {} }; }, async close() {},
  } });
  try {
    await bot.start(); await bot.receive(msg("question")); await bot.drain();
    const parts = [...transport.updates, ...transport.sends.slice(1).map((send) => send.text)];
    assert.equal(parts.join(""), answer);
    assert(parts.length > 1 && parts.every((part) => Buffer.byteLength(part) <= 12_000));
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("failed final delivery is reported in Chinese without resending the answer", async () => {
  const { dir, config } = await fixture("lark-output-failure-");
  const transport = new FakeTransport(); let errors = 0, attempts = 0;
  transport.update = async () => { attempts++; throw new Error("private SDK error"); };
  const bot = new BotController({ config, stateDir: dir, transport, onError: () => { errors++; }, workers: {
    async open() { return { async run(_text, emit) { emit({ type: "done", text: "answer" }); }, async close() {} }; }, async close() {},
  } });
  try {
    await bot.start(); await bot.receive(msg("question")); await bot.drain();
    assert.equal(errors, 1); assert.equal(attempts, 1);
    assert.match(transport.sends.at(-1)!.text, /回复发送失败/);
    assert(!JSON.stringify(transport.sends).includes("private SDK error"));
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("stopping during final delivery prevents continuation cards", async () => {
  const { dir, config } = await fixture("lark-long-output-stop-");
  const transport = new FakeTransport(), began = deferred(), gate = deferred();
  transport.update = async () => { began.resolve(); await gate.promise; };
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { return { async run(_text, emit) { emit({ type: "done", text: "x".repeat(30_000) }); }, async close() {} }; }, async close() {},
  } });
  try {
    await bot.start(); await bot.receive(msg("question")); await began.promise;
    const stopping = bot.stop(); gate.resolve(); await stopping;
    assert.equal(transport.sends.length, 1, "only the initial placeholder was sent");
  } finally { gate.resolve(); await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("expanded quotes and attachment metadata are checked before opening a worker", async () => {
  const { dir, config } = await fixture("lark-expanded-input-");
  const transport = new FakeTransport(); let opens = 0;
  const prompts: string[] = [];
  (transport as BotTransport).prepareMessage = async (message) => message.id === "quote"
    ? { ...message, quotedText: "中".repeat(22_000) }
    : { ...message, attachments: [{ status: "failed", type: "file", name: "x".repeat(64_000), sourceMessageId: "parent", error: "download_failed" }] };
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { opens++; return { async run(text) { prompts.push(text); }, async close() {} }; }, async close() {},
  } });
  try {
    await bot.start();
    for (const id of ["quote", "metadata"]) await bot.receive({ ...msg(id), parentMessageId: "parent" });
    await bot.drain();
    assert.equal(opens, 0); assert.deepEqual(prompts, []);
    assert.equal(transport.sends.length, 2);
    assert(transport.sends.every((send) => send.text.includes("消息及引用内容过长")));
    await bot.receive({ ...msg("valid"), text: "x".repeat(64_000) }); await bot.drain();
    assert.equal(opens, 1); assert.equal(Buffer.byteLength(prompts[0]!), 64_000);
  } finally { await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("concurrent pushes reserve their whole card budget before sending", async () => {
  const { dir, config } = await fixture("lark-push-concurrent-", { pushTarget: teamTarget });
  const transport = new FakeTransport(), gate = deferred();
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { throw new Error("unused"); }, async close() {},
  } });
  try {
    await bot.start();
    for (let i = 0; i < 15; i++) await bot.push("one card");
    const send = transport.send.bind(transport);
    transport.send = async (...args) => { await gate.promise; return send(...args); };
    const first = bot.push("a".repeat(36_000));
    assert.equal((await bot.push("b".repeat(36_000))).ok, false);
    gate.resolve(); assert.equal((await first).ok, true);
    assert.equal(transport.sends.length, 18);
    assert.equal((await bot.push("remaining one")).ok, true);
    assert.equal((await bot.push("remaining two")).ok, true);
    assert.equal((await bot.push("over budget")).ok, false);
  } finally { gate.resolve(); await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("push reservations survive slow sends and are released after failed attempts age out", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { dir, config } = await fixture("lark-push-slow-", { pushTarget: teamTarget }), transport = new FakeTransport(), gate = deferred();
  const bot = new BotController({ config, stateDir: dir, transport, workers: {
    async open() { throw new Error("unused"); }, async close() {},
  } });
  try {
    await bot.start();
    const send = transport.send.bind(transport), text = "a".repeat(36_000);
    transport.send = async (...args) => { if (args[1].length === 12_000) await gate.promise; return send(...args); };
    const slow = bot.push(text);
    t.mock.timers.tick(61_000);
    for (let i = 0; i < 17; i++) assert.equal((await bot.push("one card")).ok, true);
    assert.equal((await bot.push("over budget")).ok, false, "the slow push still owns its three reservations");
    gate.resolve(); assert.equal((await slow).ok, true);
    t.mock.timers.tick(61_000);
    transport.send = async () => { throw new Error("network failed"); };
    assert.equal((await bot.push(text)).ok, false);
    t.mock.timers.tick(61_000);
    transport.send = send;
    for (let i = 0; i < 20; i++) assert.equal((await bot.push("one card")).ok, true);
    assert.equal((await bot.push("over budget")).ok, false, "no failed reservation remains pending forever");
  } finally { gate.resolve(); await bot.stop(); await rm(dir, { recursive: true, force: true }); }
});

test("model failures never cause automatic re-delivery, even in a cold session", async () => {
  const { dir, config } = await fixture("lark-coldstart-");
  try {
    const transport = new FakeTransport();
    const runs: string[] = [];
    let failNext = true;
    const workers: WorkerFactory = {
      async open() {
        return {
          async run(text, emit) {
            runs.push(text);
            if (failNext) { failNext = false; emit({ type: "done", text: "处理失败：请稍后重试。", error: true }); return; }
            emit({ type: "done", text: `Answer ${text}` });
          },
          async close() {},
        };
      },
      async close() {},
    };
    const bot = new BotController({ config, stateDir: dir, transport, workers });
    await bot.start();

    await bot.receive(msg("cold"));
    await bot.drain();
    assert.deepEqual(runs, ["cold"], "delivery cannot be retried based on model results");
    assert.equal(transport.updates.at(-1), "处理失败：请稍后重试。");

    // The same rule applies to every later message.
    failNext = true;
    runs.length = 0;
    await bot.receive(msg("warm"));
    await bot.drain();
    assert.deepEqual(runs, ["warm"], "a warmed session never re-runs a request");
    assert.equal(transport.updates.at(-1), "处理失败：请稍后重试。");
    await bot.stop();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
