import test from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { permissionInstructions } from "../src/registration.ts";
import { connectBot, requestBotPermissions } from "../src/setup.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });

function context(onRender: (text: string) => void) {
  return { ui: {
    select() { assert.fail("no menu before the QR code"); },
    custom(factory: any) {
      return new Promise((resolve) => {
        const component = factory({
          requestRender() { onRender(component.render(200).join("\n")); },
        }, {}, {}, resolve);
      });
    },
  } } as unknown as ExtensionCommandContext;
}

test("new and existing bot setup use QR only, forwarding a verified scanner when available", async () => {
  for (const choice of [0, 1]) {
    const adminId = choice === 0 ? "ou_scanner" : undefined;
    let calls = 0, rendered = "";
    globalThis.fetch = async () => Response.json(++calls === 1
      ? { verification_uri_complete: "https://open.feishu.cn/verify", device_code: "device" }
      : { client_id: "cli_test", client_secret: "private-secret", user_info: { open_id: adminId } });
    const result = await connectBot(context((text) => { rendered = text; }), new AbortController().signal);
    assert.deepEqual(result, { version: 1, appId: "cli_test", appSecret: "private-secret", brand: "feishu",
      ...(adminId ? { adminId } : {}) });
    assert.match(rendered, /扫码创建或连接机器人/);
    assert.match(rendered, /管理员/);
    assert(!rendered.includes("createOnly=true"));
    assert.doesNotMatch(rendered, /private-secret/);
  }
});

test("launcher requests only missing tenant scopes and closes after automatic verification", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const config = { brand: "lark" as const, appId: "cli_test", appSecret: "private-secret" };
  const missing = ["im:message:update"];
  const required = new URL(permissionInstructions(config).split("\n")[1]!).searchParams.get("scopes")!.split(",");
  globalThis.fetch = async input => String(input).includes("tenant_access_token")
    ? Response.json({ code: 0, tenant_access_token: "token" })
    : Response.json({ code: 0, data: { scopes: required.map(scope_name =>
      ({ scope_name, grant_status: 1, scope_type: "tenant" })) } });
  const ctx = context(() => {});
  let screen = "";
  ctx.ui.custom = (async (factory: any) => new Promise(resolve => {
    const component = factory({ requestRender() {} }, {}, {}, resolve);
    screen = component.render(400).join("\n");
  })) as typeof ctx.ui.custom;
  const result = requestBotPermissions(ctx, config, missing, new AbortController().signal);
  const url = new URL(screen.match(/https:\/\/\S+/)![0]);
  assert.equal(url.origin + url.pathname, "https://open.larksuite.com/page/launcher");
  assert.equal(url.searchParams.get("clientID"), config.appId);
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(url.searchParams.get("addons")!, "base64url")).toString()),
    { scopes: { tenant: missing, user: [] } });
  assert.doesNotMatch(screen, /private-secret/);
  t.mock.timers.tick(5000);
  assert.deepEqual(await result, []);

  let pending: AbortSignal | undefined;
  globalThis.fetch = async (_input, init) => {
    pending = init!.signal!;
    return new Promise((_resolve, reject) => pending!.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const timeout = requestBotPermissions(ctx, config, missing, new AbortController().signal);
  t.mock.timers.tick(180_000);
  assert.deepEqual(await timeout, missing);
  assert.equal(pending?.aborted, true);
});

test("shutdown aborts QR setup and discards the configuration", async () => {
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ verification_uri_complete: "https://open.feishu.cn/verify", device_code: "device" });
  };
  const ctx = context(() => controller.abort());
  assert.equal(await connectBot(ctx, controller.signal), undefined);
  assert.equal(calls, 1);
});
