import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import extension from "../src/index.ts";
import { pushViaOwner } from "../src/push-ipc.ts";
import { LarkTransport } from "../src/lark.ts";
import { BotController } from "../src/controller.ts";
import { permissionInstructions } from "../src/registration.ts";
import { acquireLock, inspectLock, prepareState, readPrivateJson, writePrivateJson } from "../src/storage.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const linked = { version: 2, brand: "feishu", domain: "feishu", appId: "cli_test", appSecret: "secret",
  adminId: "ou_admin", enabled: true, allowlist: [], pushTarget: null, commands: {} };
const target = { version: 1, appId: linked.appId, chatId: "oc_team", chatType: "group", setBy: linked.adminId, setAt: "" };

const env = { HERDR_ENV: process.env.HERDR_ENV, HERDR_PANE_ID: process.env.HERDR_PANE_ID, HERDR_BIN_PATH: process.env.HERDR_BIN_PATH };
test.beforeEach(() => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "w1:p0";
  process.env.HERDR_BIN_PATH = process.execPath; // Only the --version probe runs in these tests.
});
test.afterEach(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

function harness(cwd: string) {
  const commands = new Map<string, any>(); const handlers = new Map<string, any>(); const messages: string[] = [];
  const statuses: Array<string | undefined> = [];
  const tools = new Map<string, any>(); let activeTools: string[] = ["read", "bash"];
  extension({ registerCommand(name: string, value: unknown) { commands.set(name, value); },
    registerTool(tool: any) { tools.set(tool.name, tool); activeTools.push(tool.name); },
    getThinkingLevel: () => "off",
    getActiveTools: () => activeTools,
    setActiveTools(names: string[]) { activeTools = names; },
    on(name: string, handler: unknown) { handlers.set(name, handler); } } as unknown as ExtensionAPI);
  const selections: string[] = [];
  const ctx = { cwd, mode: "tui", isProjectTrusted: () => true,
    modelRegistry: { getAvailable: () => [] },
    ui: { notify: (text: string) => messages.push(text), setStatus(_key: string, text?: string) { statuses.push(text); }, theme: { fg: (_color: string, text: string) => text },
      select: async (_title: string, options: string[]) => { selections.push(...options); return undefined; } } } as unknown as ExtensionCommandContext;
  return { commands, handlers, messages, statuses, tools, selections, ctx, activeTools: () => activeTools };
}

test("loading extension is inert; unconfigured projects never poll or write credentials", async (t) => {
  const timers = t.mock.method(globalThis, "setInterval");
  const cwd = await mkdtemp(join(tmpdir(), "lark-extension-"));
  try {
    const h = harness(cwd);
    await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
    assert.equal(timers.mock.callCount(), 0);
    assert.deepEqual([...h.commands.keys()], ["lark-bot"]);
    assert.deepEqual([...h.tools.keys()], ["lark_push"], "every local Pi has the outbound tool");
    assert.deepEqual([...h.handlers.keys()], ["session_before_switch", "session_before_fork", "session_shutdown", "session_start", "input"]);
    // No listener means no interruption: /new must stay silent when the bot is off.
    let asked = 0;
    const probe = { ui: { confirm: async () => { asked++; return true; } } };
    assert.equal(await h.handlers.get("session_before_switch")({ reason: "new" }, probe), undefined);
    assert.equal(await h.handlers.get("session_before_fork")({ position: "at" }, probe), undefined);
    assert.equal(asked, 0);
    assert.deepEqual(await readdir(cwd), []);
    await assert.rejects(h.tools.get("lark_push").execute("call", { text: "hello" }, undefined, undefined, h.ctx), /未在监听/);
    await h.commands.get("lark-bot").handler("", h.ctx);
    assert(h.messages.at(-1)?.includes("not connected"));
    assert(h.messages.at(-1)?.includes("stopped"));
    await h.commands.get("lark-bot").handler("on", h.ctx);
    assert.match(h.messages.at(-1)!, /lark-bot link/);
    await h.commands.get("lark-bot").handler("off", h.ctx);
    assert.deepEqual(await readdir(cwd), []);
    await h.handlers.get("session_shutdown")();
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("outside herdr no setup, listener, push or polling is possible", async (t) => {
  delete process.env.HERDR_PANE_ID;
  const cwd = await mkdtemp(join(tmpdir(), "lark-outside-"));
  const h = harness(cwd);
  const timers = t.mock.method(globalThis, "setInterval");
  const start = t.mock.method(LarkTransport.prototype, "start", async () => {});
  try {
    const run = (args: string) => h.commands.get("lark-bot").handler(args, h.ctx);
    await run("link");
    assert.match(h.messages.at(-1)!, /herdr/);
    assert.deepEqual(h.selections, []);
    assert.deepEqual(await readdir(cwd), []);
    const dir = await prepareState(cwd, ".pi");
    await writePrivateJson(join(dir, "config.json"), linked);
    await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
    await run("on");
    await run("off");
    await assert.rejects(h.tools.get("lark_push").execute("call", { text: "test" }, undefined, undefined, h.ctx), /herdr/);
    assert.deepEqual(await readPrivateJson(join(dir, "config.json")), linked);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(timers.mock.callCount(), 0);
    assert.deepEqual(h.statuses, []);
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("disabled and unbound configs do not poll; on requires a verified admin even after confirmation", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-unbound-"));
  const h = harness(cwd);
  const timers = t.mock.method(globalThis, "setInterval");
  const start = t.mock.method(LarkTransport.prototype, "start", async () => {});
  try {
    const dir = await prepareState(cwd, ".pi");
    const path = join(dir, "config.json");
    const unbound = { ...linked, adminId: undefined, allowlist: ["ou_alice"] };
    for (const config of [{ ...linked, enabled: false }, unbound]) {
      await writePrivateJson(path, config);
      await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
    }
    assert.equal(timers.mock.callCount(), 0);
    const run = () => h.commands.get("lark-bot").handler("on", h.ctx);
    await run();
    assert.match(h.messages.at(-1)!, /管理员.*lark-bot link.*扫码/);
    await writePrivateJson(path, { ...linked, enabled: false });
    h.ctx.ui.confirm = async () => { await writePrivateJson(path, { ...unbound, enabled: false }); return true; };
    await run();
    assert.match(h.messages.at(-1)!, /管理员.*lark-bot link/);
    assert.equal(start.mock.callCount(), 0);
    assert.equal((await readPrivateJson(path) as any).enabled, false);
    assert.equal((await inspectLock(dir)).state, "none");
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 40 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert(check(), "condition did not update");
}
async function waitForAsync(check: () => Promise<boolean>) {
  for (let i = 0; i < 40; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
  assert(await check(), "condition did not update");
}

test("linked on persists across launches; two sessions elect one listener; off stays off", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-new-"));
  let starts = 0, stops = 0, confirmations = 0;
  const originalFetch = globalThis.fetch;
  const sent: Array<{ chat: string; text: string }> = [];
  t.mock.method(LarkTransport.prototype, "start", async () => { starts++; });
  t.mock.method(LarkTransport.prototype, "stop", async () => { stops++; });
  t.mock.method(LarkTransport.prototype, "send", async (chat: string, text: string) => {
    sent.push({ chat, text }); return `m_${sent.length}`;
  });
  const sessions: ReturnType<typeof harness>[] = [];
  const next = () => { const h = harness(cwd); h.ctx.ui.confirm = async () => { confirmations++; return true; }; sessions.push(h); return h; };
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 0, data: { URL: "wss://redacted.invalid" } }))) as typeof fetch;
    const stateDir = await prepareState(cwd, ".pi");
    const first = next();
    await first.handlers.get("session_start")({ reason: "startup" }, first.ctx);
    assert.equal(starts, 0, "unlinked projects stay off");
    assert.equal(first.statuses.at(-1), undefined, "unlinked project has no Lark status");
    await writePrivateJson(join(stateDir, "config.json"), { ...linked, domain: undefined, enabled: false, pushTarget: target });
    const second = next();
    await second.handlers.get("session_start")({ reason: "startup" }, second.ctx);
    assert.equal(starts, 0, "link alone stays off");
    assert.equal(second.statuses.length, 0, "link alone has no Lark status");
    await first.commands.get("lark-bot").handler("on", first.ctx);
    assert.equal(starts, 1, first.messages.join("\n"));
    const onConfig = await readPrivateJson(join(stateDir, "config.json")) as any;
    assert.equal(onConfig.domain, "feishu", "on probes and persists the working region when domain is missing");
    assert.equal(onConfig.enabled, true, "v2 config records enabled without a sidecar file");
    assert.equal(onConfig.pushTarget?.chatId, "oc_team", "on preserves the push target inside config.json");
    assert.equal(first.statuses.at(-1), "🐤 Feishu");
    assert.equal(second.statuses.length, 0, "previously disabled projects don't poll");
    await second.handlers.get("session_start")({ reason: "startup" }, second.ctx);
    assert.equal(starts, 1, "the existing owner keeps the sole listener");
    assert.equal(second.statuses.at(-1), "🐤 Feishu");
    await first.handlers.get("session_start")({ reason: "resume" }, first.ctx);
    assert.equal(first.statuses.at(-1), "🐤 Feishu", "owner remains listed");
    const untrusted = next(); untrusted.ctx.isProjectTrusted = () => false;
    await untrusted.handlers.get("session_start")({ reason: "startup" }, untrusted.ctx);
    assert.equal(untrusted.statuses.length, 0, "untrusted session has no Lark status");
    assert(second.activeTools().includes("lark_push"), "non-owner has a real push tool");
    assert(first.activeTools().includes("lark_push"));
    const push = (h: ReturnType<typeof harness>, text: string) =>
      h.tools.get("lark_push").execute("call", { text }, undefined, undefined, h.ctx);
    for (const session of [first, second]) {
      await assert.rejects(push(session, "界".repeat(21_334)), /过长/);
    }
    await push(second, "from non-owner");
    assert.deepEqual(sent, [{ chat: "oc_team", text: "from non-owner" }]);
    const endpoint = await readPrivateJson(join(stateDir, "push-endpoint.json")) as { socket: string; cwd: string; appId: string };
    assert.deepEqual((await inspectLock(stateDir)).peer, { cwd, appId: endpoint.appId });
    const forged = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(endpoint.socket); let data = "";
      socket.on("error", reject);
      socket.on("connect", () => socket.write(JSON.stringify({ token: "wrong", cwd: endpoint.cwd, appId: endpoint.appId, text: "forged" }) + "\n"));
      socket.on("data", (chunk) => { data += chunk; if (data.includes("\n")) { socket.destroy(); resolve(data); } });
    });
    assert.match(forged, /推送请求未获授权/);
    assert.equal((await pushViaOwner(stateDir, cwd, "cli_wrong", "wrong app")).ok, false);
    assert.equal(sent.length, 1, "forged and mismatched requests never send");
    // The limit is on UTF-8 text, not the larger JSON envelope.
    const escaped = JSON.stringify(Array(11_200).fill("a"));
    for (const session of [first, second]) {
      const start: number = sent.length;
      await push(session, escaped);
      assert.equal(sent.slice(start).map(s => s.text).join(""), escaped);
    }
    for (let i = sent.length; i < 20; i++) await push(i % 2 ? first : second, `shared ${i}`);
    await assert.rejects(push(second, "over limit"), /每分钟最多 20/);
    assert.equal(sent.length, 20, "all local sessions share the controller's push limit");
    await second.commands.get("lark-bot").handler("off", second.ctx);
    assert(second.messages.at(-1)?.includes("另一个 Pi 持有项目锁"));
    assert.equal(stops, 0, "a non-owner cannot stop the owner");
    assert.equal((await readPrivateJson(join(stateDir, "config.json")) as any).enabled, true);
    await first.handlers.get("session_shutdown")({ reason: "quit" }, first.ctx);
    assert.equal(stops, 1);
    await assert.rejects(readPrivateJson(join(stateDir, "push-endpoint.json")), /ENOENT/);
    const third = next();
    const status = Object.getOwnPropertyDescriptor(BotController.prototype, "status")!;
    Object.defineProperty(BotController.prototype, "status", {
      ...status, get() { return { ...status.get!.call(this), queued: 2 }; },
    });
    try {
      await third.handlers.get("session_start")({ reason: "startup" }, third.ctx);
      assert.equal(third.statuses.at(-1), "🐤 Feishu");
    } finally { Object.defineProperty(BotController.prototype, "status", status); }
    assert.equal(starts, 2, "new Pi launch restores listening");
    assert.equal(confirmations, 1, "automatic startup does not re-prompt");
    await third.commands.get("lark-bot").handler("off", third.ctx);
    assert.equal(third.statuses.at(-1), undefined, "owner off clears status");
    await waitFor(() => second.statuses.at(-1) === undefined);
    await assert.rejects(push(second, "after off"), /未在监听/);
    await assert.rejects(readPrivateJson(join(stateDir, "push-endpoint.json")), /ENOENT/);
    assert.equal((await readPrivateJson(join(stateDir, "config.json")) as any).enabled, false);
    const fourth = next();
    await fourth.handlers.get("session_start")({ reason: "startup" }, fourth.ctx);
    assert.equal(starts, 2, "off disables future startup");
    assert.equal(fourth.statuses.length, 0, "off project has no status on new session");
    await fourth.commands.get("lark-bot").handler("on", fourth.ctx);
    await second.handlers.get("session_start")({ reason: "resume" }, second.ctx);
    assert.equal(second.statuses.at(-1), "🐤 Feishu");
    await fourth.handlers.get("session_shutdown")({ reason: "new" }, fourth.ctx);
    const fifth = next();
    await fifth.handlers.get("session_start")({ reason: "new" }, fifth.ctx);
    assert.equal(starts, 4, "/new also resumes after shutdown");
    await fifth.handlers.get("session_shutdown")({ reason: "quit" }, fifth.ctx);
    await writePrivateJson(join(stateDir, "config.json"),
      { ...linked, appId: "cli_changed", enabled: false });
    const sixth = next();
    await sixth.handlers.get("session_start")({ reason: "startup" }, sixth.ctx);
    assert.equal(starts, 4, "another app cannot inherit prior on preference");
  } finally {
    globalThis.fetch = originalFetch;
    for (const h of sessions) await h.handlers.get("session_shutdown")({ reason: "quit" }, h.ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("simultaneous automatic starts publish just one listener and push endpoint", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-simultaneous-"));
  const a = harness(cwd), b = harness(cwd);
  let starts = 0;
  t.mock.method(LarkTransport.prototype, "start", async () => { starts++; });
  t.mock.method(LarkTransport.prototype, "stop", async () => {});
  try {
    const dir = await prepareState(cwd, ".pi");
    await writePrivateJson(join(dir, "config.json"), linked);
    await Promise.all([a, b].map((h) => h.handlers.get("session_start")({ reason: "startup" }, h.ctx)));
    assert.equal(starts, 1);
    const endpoint = await readPrivateJson(join(dir, "push-endpoint.json")) as { ownerToken: string };
    const lock = await readPrivateJson(join(dir, "controller.lock")) as { token: string };
    assert.equal(endpoint.ownerToken, lock.token);
    assert.equal((await inspectLock(dir)).state, "running", "live owner answers the identity probe");
  } finally {
    await Promise.all([a, b].map((h) => h.handlers.get("session_shutdown")({ reason: "quit" }, h.ctx)));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("already-open peers discover later enablement and take over without session_start", { timeout: 12000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-late-enable-"));
  const owner = harness(cwd), peer = harness(cwd), early = harness(cwd);
  owner.ctx.ui.confirm = async () => true;
  const starts = t.mock.method(LarkTransport.prototype, "start", async () => {});
  t.mock.method(LarkTransport.prototype, "stop", async () => {});
  const startup = (h: ReturnType<typeof harness>) => h.handlers.get("session_start")({}, h.ctx);
  try {
    await startup(early);
    const dir = await prepareState(cwd, ".pi");
    await writePrivateJson(join(dir, "config.json"), { ...linked, enabled: false });
    await startup(owner); await startup(peer);
    await owner.commands.get("lark-bot").handler("on", owner.ctx);
    assert.equal(starts.mock.callCount(), 1);
    await waitFor(() => [early, peer].every(h => h.statuses.at(-1) === "🐤 Feishu"));
    await owner.handlers.get("session_shutdown")({}, owner.ctx);
    await waitFor(() => starts.mock.callCount() === 2);
    await waitForAsync(async () => (await inspectLock(dir)).state === "running");
    await Promise.all([early, peer].map(h => h.handlers.get("session_shutdown")({}, h.ctx)));
    assert.equal(starts.mock.callCount(), 2);
  } finally {
    await Promise.all([owner, early, peer].map(h => h.handlers.get("session_shutdown")({}, h.ctx)));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("running Pis take over listening when the owner exits", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-takeover-"));
  const owner = harness(cwd), b = harness(cwd), c = harness(cwd);
  let starts = 0;
  const sent: string[] = [];
  t.mock.method(LarkTransport.prototype, "start", async () => { starts++; });
  t.mock.method(LarkTransport.prototype, "stop", async () => {});
  t.mock.method(LarkTransport.prototype, "send", async (_chat: string, text: string) => { sent.push(text); return `m_${sent.length}`; });
  try {
    const dir = await prepareState(cwd, ".pi");
    await writePrivateJson(join(dir, "config.json"), { ...linked, pushTarget: target });
    for (const h of [owner, b, c]) await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
    assert.equal(starts, 1);
    await owner.handlers.get("session_shutdown")({ reason: "quit" }, owner.ctx);
    await waitFor(() => starts === 2);
    assert.equal(starts, 2, "exactly one running Pi takes over");
    await waitForAsync(async () => (await inspectLock(dir)).state === "running" &&
      !!await readPrivateJson(join(dir, "push-endpoint.json")).catch(() => undefined));
    await b.tools.get("lark_push").execute("call", { text: "after takeover" }, undefined, undefined, b.ctx);
    assert.deepEqual(sent, ["after takeover"]);
    assert(![b, c].some((h) => h.messages.some((m) => /已有正在运行或身份未确认|正在恢复控制端/.test(m))), "losing the race is silent");
    for (const h of [b, c]) await h.commands.get("lark-bot").handler("off", h.ctx);
    await waitFor(() => [b, c].every((h) => h.statuses.at(-1) === undefined));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(starts, 2, "off is not undone by a takeover");
  } finally {
    await Promise.all([owner, b, c].map((h) => h.handlers.get("session_shutdown")({ reason: "quit" }, h.ctx)));
    await rm(cwd, { recursive: true, force: true });
  }
});

test("status reports a project lock held by another controller instance", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-extension-lock-"));
  const stateDir = await prepareState(cwd, ".pi"); const unlock = await acquireLock(stateDir);
  try {
    await writePrivateJson(join(stateDir, "config.json"), linked);
    const h = harness(cwd); await h.commands.get("lark-bot").handler("", h.ctx);
    assert(h.messages.at(-1)?.includes("another pi holds the project lock"));
    await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
    assert.equal(h.statuses.length, 0, "a live PID without a verified owner socket is not push_only");
    await h.handlers.get("session_shutdown")({}, h.ctx);
  } finally { await unlock(); await rm(cwd, { recursive: true, force: true }); }
});

test("local configuration goes straight to a QR after one request, with no model, menu or preflight", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-quick-"));
  const h = harness(cwd);
  const input = h.handlers.get("input");
  const event = { source: "interactive", text: "配置lark bot" };
  const requests = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new URLSearchParams(String(init.body)).get("action"), "begin");
    return Response.json({ device_code: "device", verification_uri_complete: "https://open.feishu.cn/connect" });
  });
  let qr = "";
  h.ctx.ui.custom = (async (factory: any) => new Promise<unknown>((resolve) => {
    const view = factory({ requestRender() {
      qr = view.render(240).join("\n");
      view.handleInput("\x1b");
    } }, {}, {}, resolve);
  })) as typeof h.ctx.ui.custom;
  try {
    for (const ignored of [{ source: "rpc" }, { source: "extension" }, { images: [{}] },
      { text: "如何配置 Lark bot？" }, { text: "不要配置飞书机器人" }, { text: "配置lark bot 的代码放在哪里" }]) {
      assert.equal(await input({ ...event, ...ignored }, h.ctx), undefined);
    }
    assert.equal(await input(event, { ...h.ctx, isProjectTrusted: () => false }), undefined);
    assert.equal(requests.mock.callCount(), 0);
    for (const text of ["配置lark bot", "请帮我配置一下飞书机器人", "Set up Lark Bot"]) {
      qr = "";
      const before = requests.mock.callCount();
      assert.deepEqual(await input({ ...event, text }, h.ctx), { action: "handled" });
      assert.equal(requests.mock.callCount() - before, 1);
      assert.match(qr, /[▀▄█]/);
      assert.match(qr, /open\.feishu\.cn/);
      assert.deepEqual(h.selections, []);
      assert.equal((await inspectLock(join(cwd, ".pi/lark-bot"))).state, "none");
    }
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("QR link binds only a verified scanner, preserves the admin on relink, and checks permissions", { timeout: 10_000 }, async (t) => {
  const required = new URL(permissionInstructions({ brand: "feishu", appId: "cli_test" }).split("\n")[1]!)
    .searchParams.get("scopes")!.split(",");
  const cwd = await mkdtemp(join(tmpdir(), "lark-link-"));
  const h = harness(cwd);
  const dialogs: string[] = [];
  h.ctx.ui.select = async () => assert.fail("QR setup must not prompt for the app type");
  h.ctx.ui.confirm = async (title, body) => { if (!title.startsWith("Reconnect")) dialogs.push(body); return true; };
  h.ctx.ui.custom = (async (factory: any) => new Promise<unknown>((resolve) => {
    const component = factory({ requestRender() {} }, {}, {}, (value: unknown) => { component.dispose(); resolve(value); });
    const screen = component.render(400).join("\n");
    if (screen.includes("/page/launcher?")) {
      dialogs.push(screen);
      component.handleInput("\x1b");
    }
  })) as typeof h.ctx.ui.custom;
  let scanner: string | undefined;
  let state = "granted";
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const action = new URLSearchParams(String(init.body)).get("action");
    if (action === "begin") return Response.json({ device_code: "device", verification_uri_complete: "https://open.feishu.cn/connect" });
    if (action === "poll") return Response.json({ client_id: "cli_test", client_secret: "private-secret", user_info: { open_id: scanner } });
    if (state === "unknown") throw new Error("private-secret");
    if (String(input).includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "token" });
    return Response.json({ code: 0, data: { scopes: required.slice(state === "missing" ? 1 : 0)
      .map((scope_name) => ({ scope_name, scope_type: "tenant", grant_status: 1 })) } });
  });
  try {
    for (const phase of ["unbound", "granted", "missing", "unknown"]) {
      state = phase;
      scanner = phase === "unbound" ? undefined : phase === "granted" ? "ou_admin" : "ou_other";
      dialogs.length = 0;
      await h.commands.get("lark-bot").handler("link", h.ctx);
      assert.equal(dialogs.length, state === "missing" ? 1 : 0);
      if (state === "missing") {
        assert.match(dialogs[0]!, /https:\/\/open.feishu.cn\/page\/launcher\?/);
        assert.match(h.messages.at(-1)!, /scope-apply/);
      }
      if (state === "unknown") assert.match(h.messages.at(-1)!, /无法确认机器人权限/);
      assert(![...h.messages, ...dialogs].join("\n").includes("private-secret"));
      const stored = await readPrivateJson(join(cwd, ".pi/lark-bot/config.json")) as any;
      assert.equal(stored.appId, "cli_test");
      assert.equal(stored.adminId, phase === "unbound" ? undefined : "ou_admin");
      assert.equal(stored.enabled, false);
      assert.deepEqual(stored.allowlist, []);
      if (phase === "unbound") assert.match(h.messages.at(-1)!, /管理员.*lark-bot link.*扫码/);
      if (phase === "granted") assert.match(h.messages.at(-1)!, /lark-bot on/);
    }
  } finally {
    await h.handlers.get("session_shutdown")({}, h.ctx);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("worker process never registers a second bot listener command", () => {
  const old = process.env.PI_LARK_BOT_WORKER;
  process.env.PI_LARK_BOT_WORKER = "1";
  try { const h = harness("/tmp"); assert.equal(h.commands.size, 0); assert.equal(h.handlers.size, 0); }
  finally { if (old === undefined) delete process.env.PI_LARK_BOT_WORKER; else process.env.PI_LARK_BOT_WORKER = old; }
});

test("untrusted project commands are rejected and unknown commands show help", async () => {
  const h = harness("/does-not-exist");
  h.ctx.isProjectTrusted = () => false;
  await h.commands.get("lark-bot").handler("on", h.ctx);
  assert(h.messages.at(-1)?.includes("请先信任当前项目"));
  await h.commands.get("lark-bot").handler("unknown", h.ctx);
  assert(h.messages.at(-1)?.includes("/lark-bot link"));
});

test("local commands only inspect access and push target; no approval or target changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-local-"));
  try {
    const h = harness(cwd);
    const command = h.commands.get("lark-bot");
    const run = (args: string) => command.handler(args, h.ctx);
    assert.deepEqual(command.getArgumentCompletions("").map((item: any) => item.value), ["link", "on", "off", "push", "help"]);
    const dir = await prepareState(cwd, ".pi");
    const config = { ...linked, enabled: false, allowlist: ["ou_alice"], groups: ["oc_team"], pushTarget: target };
    await writePrivateJson(join(dir, "config.json"), config);
    await run("");
    assert.match(h.messages.at(-1)!, /Admin: ou_admin\nAuthorized users: 1 · Groups: 1/);
    for (const args of ["allow", "allow ou_bob", "deny ou_alice", "push off"]) {
      await run(args);
      assert.doesNotMatch(h.messages.at(-1)!, /lark-bot (allow|deny)|push \[off\]/);
      assert.deepEqual(await readPrivateJson(join(dir, "config.json")), config);
    }
    await run("push");
    assert.match(h.messages.at(-1)!, /group oc_team/);
    assert.deepEqual(h.selections, []);
    assert.deepEqual(h.activeTools(), ["read", "bash", "lark_push"]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("self-stopped listener releases lock and push endpoint; repair allows restart and takeover", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-self-stop-"));
  let starts = 0;
  t.mock.method(LarkTransport.prototype, "start", async () => { starts++; });
  t.mock.method(LarkTransport.prototype, "stop", async () => {});
  t.mock.method(LarkTransport.prototype, "send", async () => "m_1");
  try {
    const stateDir = await prepareState(cwd, ".pi");
    const configPath = join(stateDir, "config.json");
    const valid = linked;
    await writePrivateJson(configPath, valid);
    const h = harness(cwd); h.ctx.ui.confirm = async () => true;
    await h.commands.get("lark-bot").handler("on", h.ctx);
    assert.equal(starts, 1, h.messages.join("\n"));
    assert.equal((await inspectLock(stateDir)).state, "running");
    assert(await readPrivateJson(join(stateDir, "push-endpoint.json")).then(() => true));

    // Invalid config (missing pushTarget) self-stops and must release lock + endpoint without persistence.
    await writePrivateJson(configPath, {
      version: 2, brand: "feishu", domain: "feishu", appId: "cli_test", appSecret: "secret",
      adminId: "ou_admin", enabled: true, allowlist: [], commands: {},
    });
    await waitForAsync(async () => (await inspectLock(stateDir)).state === "none" &&
      !await readPrivateJson(join(stateDir, "push-endpoint.json")).then(() => true).catch(() => false));
    // Off on the broken config still stops cleanly and reports the persistence failure without hanging.
    await h.commands.get("lark-bot").handler("off", h.ctx);
    assert(h.messages.at(-1)?.includes("stopped locally"), h.messages.at(-1));
    assert.equal((await inspectLock(stateDir)).state, "none");
    assert(await readPrivateJson(join(stateDir, "push-endpoint.json")).then(() => false).catch(() => true));

    // Repair and restart from this Pi.
    await writePrivateJson(configPath, valid);
    await h.commands.get("lark-bot").handler("on", h.ctx);
    assert.equal(starts, 2, h.messages.join("\n"));
    assert.equal((await inspectLock(stateDir)).state, "running");

    // Hot disable also releases everything so another Pi can take over.
    const current = await readPrivateJson(configPath) as any;
    await writePrivateJson(configPath, { ...current, enabled: false });
    await waitForAsync(async () => (await inspectLock(stateDir)).state === "none" &&
      !await readPrivateJson(join(stateDir, "push-endpoint.json")).then(() => true).catch(() => false));
    const other = harness(cwd);
    await writePrivateJson(configPath, { ...current, enabled: true });
    await other.handlers.get("session_start")({ reason: "startup" }, other.ctx);
    await waitForAsync(async () => starts === 3 && (await inspectLock(stateDir)).state === "running");
    await other.handlers.get("session_shutdown")({ reason: "quit" }, other.ctx);
    await waitForAsync(async () => (await inspectLock(stateDir)).state === "none");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("App ID switch releases the old owner; off works even if disabling cannot be persisted, then on restarts", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lark-appid-stop-"));
  let starts = 0;
  t.mock.method(LarkTransport.prototype, "start", async () => { starts++; });
  t.mock.method(LarkTransport.prototype, "stop", async () => {});
  t.mock.method(LarkTransport.prototype, "send", async () => "m_1");
  try {
    const stateDir = await prepareState(cwd, ".pi");
    const configPath = join(stateDir, "config.json");
    const alpha = { version: 2, brand: "feishu", domain: "feishu", appId: "cli_alpha", appSecret: "secret",
      adminId: "ou_admin", enabled: true, allowlist: ["ou_alpha"], pushTarget: null, commands: { ping: { argv: ["echo", "fixed"] } } };
    const beta = { ...alpha, appId: "cli_beta", adminId: "ou_beta", allowlist: [] };
    await writePrivateJson(configPath, alpha);
    const h = harness(cwd); h.ctx.ui.confirm = async () => true;
    await h.commands.get("lark-bot").handler("on", h.ctx);
    assert.equal(starts, 1, h.messages.join("\n"));
    assert.equal((await inspectLock(stateDir)).state, "running");

    // Switch App ID and invoke off immediately; persistence may fail, but off must still release.
    await writePrivateJson(configPath, beta);
    await h.commands.get("lark-bot").handler("off", h.ctx);
    assert((await inspectLock(stateDir)).state === "none", "off releases the lock even when config App ID changed");
    assert(!await readPrivateJson(join(stateDir, "push-endpoint.json")).then(() => true).catch(() => false));
    assert(h.messages.some((message) => message.includes("stopped")), h.messages.join("\n"));

    // After the App ID switch, a manual on starts cleanly with the new app and no inherited auth.
    await h.commands.get("lark-bot").handler("on", h.ctx);
    assert.equal(starts, 2, h.messages.join("\n"));
    assert.equal((await inspectLock(stateDir)).state, "running");
    const stored = await readPrivateJson(configPath) as any;
    assert.equal(stored.appId, "cli_beta");
    assert.equal(stored.enabled, true);
    assert.deepEqual(stored.allowlist, []);
    assert.deepEqual(stored.commands, { ping: { argv: ["echo", "fixed"] } });

    // Another Pi cannot take over while this owner is alive, but can after shutdown.
    const other = harness(cwd);
    await other.handlers.get("session_start")({ reason: "startup" }, other.ctx);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(starts, 2);
    await h.handlers.get("session_shutdown")({ reason: "quit" }, h.ctx);
    await waitForAsync(async () => (await inspectLock(stateDir)).state === "none");
    await other.handlers.get("session_start")({ reason: "startup" }, other.ctx);
    await waitForAsync(async () => starts === 3 && (await inspectLock(stateDir)).state === "running");
    await other.handlers.get("session_shutdown")({ reason: "quit" }, other.ctx);
    await waitForAsync(async () => (await inspectLock(stateDir)).state === "none");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
