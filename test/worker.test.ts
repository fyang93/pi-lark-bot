import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workerExtension from "../src/worker-extension.ts";

async function harness(t: TestContext, options: { fail?: boolean; brand?: string } = {}) {
  const keys = ["PI_LARK_BOT_SOCKET", "PI_LARK_BOT_RUN_ID", "PI_LARK_BOT_TOKEN", "PI_LARK_BOT_WORKER", "PI_LARK_BOT_BRAND"];
  const old = keys.map((key) => process.env[key]);
  const root = await mkdtemp(join(tmpdir(), "pi-lark-worker-test-"));
  let peer: Socket | undefined;
  const messages: any[] = [], inbox: any[] = [], readers: ((value: any) => void)[] = [];
  let connected!: () => void;
  const connection = new Promise<void>((resolve) => { connected = resolve; });
  const server = createServer((socket) => {
    peer = socket; socket.setEncoding("utf8"); let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk; let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const value = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        messages.push(value); const reader = readers.shift(); if (reader) reader(value); else inbox.push(value);
      }
    });
    connected();
  });
  const handlers = new Map<string, Function>();
  t.after(async () => {
    handlers.get("session_shutdown")?.(); peer?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
    keys.forEach((key, index) => { if (old[index] === undefined) delete process.env[key]; else process.env[key] = old[index]; });
  });
  const path = join(root, "worker.sock");
  await new Promise<void>((resolve) => server.listen(path, resolve));
  keys.forEach((key) => delete process.env[key]);
  Object.assign(process.env, { PI_LARK_BOT_SOCKET: path, PI_LARK_BOT_RUN_ID: "run", PI_LARK_BOT_TOKEN: "token" });
  if (options.brand) process.env.PI_LARK_BOT_BRAND = options.brand;
  const prompts: { message: any; options: any }[] = [];
  const statuses = new Map<string, string | undefined>();
  let aborts = 0, shutdowns = 0;
  const context = { isIdle: () => false, hasPendingMessages: () => true,
    abort() { aborts++; }, shutdown() { shutdowns++; },
    ui: { notify() {}, setStatus(key: string, text?: string) { statuses.set(key, text); }, theme: { fg: (_color: string, text: string) => text } } };
  const emit = (name: string, event: unknown = {}) => handlers.get(name)?.(event, context);
  const tools = new Map<string, any>();
  workerExtension({ on(name: string, handler: Function) { handlers.set(name, handler); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    sendMessage(message: any, opts: any) {
      prompts.push({ message, options: opts });
      if (options.fail) throw new Error("private error");
    },
  } as never);
  emit("session_start"); await connection;
  const next = (): Promise<any> => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve) => readers.push(resolve));
  const until = async (type: string) => { for (;;) { const value = await next(); if (value.type === type) return value; } };
  assert.deepEqual(await next(), { type: "hello", runId: "run", token: "token" });
  assert.deepEqual(await next(), { type: "ready" });
  return { messages, prompts, tools, statuses, next, until, emit,
    start(index = prompts.length - 1) { emit("message_start", { message: { role: "custom", ...prompts[index]!.message } }); },
    get aborts() { return aborts; }, get shutdowns() { return shutdowns; },
    send(message: object) { peer!.write(`${JSON.stringify(message)}\n`); },
    disconnect() { peer!.destroy(); },
    finish(text: string, stopReason = "stop") {
      const message = { role: "assistant", content: [{ type: "text", text }], stopReason };
      emit("message_start", { message }); emit("message_update", { message }); emit("message_end", { message });
      emit("agent_end", { messages: [message] }); emit("agent_settled");
    },
  };
}

test("busy Pi accepts successive follow-ups without waiting for any answer, even with a dialog open", { timeout: 3000 }, async (t) => {
  const h = await harness(t); h.emit("ui_prompt_start");
  for (const id of ["first", "second", "/not-a-command"]) {
    h.send({ type: "prompt", id, text: id });
    assert.deepEqual(await h.until("accepted"), { type: "accepted", id });
  }
  assert.deepEqual(h.prompts, ["first", "second", "/not-a-command"].map((text) => ({
    message: { customType: "lark_input", content: text, display: true },
    options: { triggerTurn: true, deliverAs: "followUp" } })));
  assert.equal(h.messages.some((m) => m.type === "done"), false);
});

test("output is chat-wide: subagent results inside a turn or later both finish without special lifecycle guesses", { timeout: 3000 }, async (t) => {
  const h = await harness(t);
  h.send({ type: "prompt", id: "first", text: "question" }); await h.until("accepted"); h.start();
  h.emit("tool_execution_start", { toolName: "subagent" }); await h.until("progress");
  h.emit("message_end", { message: { role: "custom", customType: "subagent_result", content: "private payload" } });
  h.finish("final answer");
  assert.deepEqual(await h.until("done"), { type: "done", text: "final answer", error: false });
  h.emit("before_agent_start", { prompt: "background continuation" }); h.finish("later answer");
  assert.equal((await h.until("done")).text, "later answer");
  h.send({ type: "prompt", id: "next", text: "next question" }); await h.until("accepted"); h.start();
  h.finish("next answer"); assert.equal((await h.until("done")).text, "next answer");
  assert(!h.messages.some((m) => m.text?.includes("private payload")));
});

test("a queued Lark input cannot forward the active local reply", { timeout: 3000 }, async (t) => {
  const h = await harness(t);
  h.emit("message_start", { message: { role: "user", content: "local question" } });
  h.send({ type: "prompt", id: "remote", text: "from Lark" }); await h.until("accepted");
  h.finish("private local reply");
  h.start(); h.finish("Lark reply");
  assert.equal((await h.until("done")).text, "Lark reply");
  assert(!JSON.stringify(h.messages).includes("private local reply"));
});

test("a queued local input cannot suppress the active Lark reply", { timeout: 3000 }, async (t) => {
  const h = await harness(t);
  h.send({ type: "prompt", id: "remote", text: "from Lark" }); await h.until("accepted"); h.start();
  h.emit("input", { source: "interactive", text: "queued local question", streamingBehavior: "followUp" });
  h.finish("Lark reply");
  assert.equal((await h.until("done")).text, "Lark reply");
  h.emit("message_start", { message: { role: "user", content: "queued local question" } });
  h.finish("private local reply");
  h.send({ type: "abort", id: "barrier" }); await h.until("accepted");
  assert(!JSON.stringify(h.messages).includes("private local reply"));
  assert.equal(h.messages.filter((m) => m.type === "done").length, 1);
});

test("local steering closes remote progress without forwarding local output or tool bodies", { timeout: 3000 }, async (t) => {
  const h = await harness(t);
  h.send({ type: "prompt", id: "remote", text: "from Lark" }); await h.until("accepted"); h.start();
  h.emit("tool_execution_start", { toolName: "read" }); await h.until("progress");
  h.emit("message_start", { message: { role: "user", content: "local steering" } });
  assert.equal(h.messages.some((m) => m.type === "done"), false);
  h.emit("message_end", { message: { role: "toolResult", content: "secret tool body" } });
  h.emit("message_update", { message: { role: "assistant", content: [{ type: "thinking", thinking: "secret thought" }] } });
  h.finish("private local reply");
  h.send({ type: "abort", id: "barrier" }); await h.until("accepted");
  assert(!JSON.stringify(h.messages).match(/private|secret/));
});

for (const brand of [undefined, "feishu", "lark"]) {
  test(`worker status shows ${brand ?? "default"} brand and is cleared on shutdown`, async (t) => {
    const h = await harness(t, { brand });
    assert.equal(h.statuses.get("lark-bot"), brand === "feishu" ? "🐣 Feishu" : "🐣 Lark");
    h.emit("session_shutdown");
    assert.equal(h.statuses.get("lark-bot"), undefined);
  });
}

test("abort is chat-scoped and acknowledged separately from assistant output", { timeout: 3000 }, async (t) => {
  const h = await harness(t); h.send({ type: "prompt", id: "p", text: "hi" }); await h.until("accepted"); h.start();
  h.send({ type: "abort", id: "stop" });
  assert.deepEqual(await h.until("accepted"), { type: "accepted", id: "stop" });
  assert.equal(h.aborts, 1);
  h.finish("partial", "aborted"); assert.match((await h.until("done")).text, /已停止/);
  h.send({ type: "prompt", id: "next", text: "next" }); await h.until("accepted");
  assert.equal(h.prompts.length, 2); assert.equal(h.shutdowns, 0);
});

test("handoff failures are rejected once without exposing errors or auto-retrying", { timeout: 3000 }, async (t) => {
  const h = await harness(t, { fail: true }); h.send({ type: "prompt", id: "p", text: "hi" });
  assert.deepEqual(await h.next(), { type: "rejected", id: "p" });
  assert.equal(h.prompts.length, 1);
});

test("long idle periods do not close the bridge", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const h = await harness(t); h.send({ type: "prompt", id: "p", text: "hi" }); await h.until("accepted"); h.start();
  h.finish("answer"); await h.until("done");
  t.mock.timers.tick(24 * 60 * 60_000);
  h.send({ type: "prompt", id: "next", text: "tomorrow" }); await h.until("accepted");
  assert.equal(h.shutdowns, 0); assert.equal(h.aborts, 0);
});

test("group follow-ups retain their individual senders and expose no management tool", async (t) => {
  const h = await harness(t);
  assert(!h.tools.has("lark_push_target"));
  for (const userId of ["ou_one", "ou_two"]) {
    h.send({ type: "prompt", id: userId, text: "hello", sender: { userId, chatType: "group", chatId: "oc_shared" } });
    await h.until("accepted");
  }
  assert.deepEqual(h.prompts.map(({ message }) => message.content), ["ou_one", "ou_two"].map(userId =>
    `[Lark sender: ${JSON.stringify({ userId, chatType: "group", chatId: "oc_shared" })}]\nhello`));
});

test("workers do not inject chat identity system prompts", async (t) => {
  const old = process.env.PI_LARK_BOT_GROUP_CHAT_ID;
  process.env.PI_LARK_BOT_GROUP_CHAT_ID = "oc_group";
  try {
    const h = await harness(t);
    assert.equal(h.emit("before_agent_start", { systemPrompt: "base" }), undefined);
  } finally {
    if (old === undefined) delete process.env.PI_LARK_BOT_GROUP_CHAT_ID;
    else process.env.PI_LARK_BOT_GROUP_CHAT_ID = old;
  }
});

test("single file-send tool routes the path through controller IPC", { timeout: 3000 }, async (t) => {
  const h = await harness(t);
  const tool = h.tools.get("lark_send_file");
  assert.ok(tool);
  const result = tool.execute("call", { path: "/project/out.xlsx" });
  const request = await h.until("request");
  assert.deepEqual({ action: request.action, path: request.path }, { action: "send-file", path: "/project/out.xlsx" });
  h.send({ type: "response", id: request.id, ok: true, text: "文件已发送" });
  assert.match(JSON.stringify(await result), /文件已发送/);
});

test("push tools use controller IPC and do not carry chat credentials", { timeout: 3000 }, async (t) => {
  const h = await harness(t);
  await assert.rejects(h.tools.get("lark_push").execute("call", { text: "x".repeat(64_001) }), /过长/);
  const result = h.tools.get("lark_push").execute("call", { text: "notice" });
  const request = await h.until("request");
  assert.equal(request.action, "push"); assert.equal(request.text, "notice");
  h.send({ type: "response", id: request.id, ok: true, text: "sent" });
  assert.match(JSON.stringify(await result), /sent/);
});
