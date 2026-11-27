import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("debug preserves complete failure JSON, including nested details, without dumping requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-debug-"));
  await mkdir(join(root, ".pi/lark-bot"), { recursive: true });
  try {
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
      import { LarkTransport } from ${JSON.stringify(new URL("../src/lark.ts", import.meta.url).href)};
      const body = { code: 230429, msg: "server explanation " + "x".repeat(2000),
        error: { log_id: "log-123", arbitrary: { fields: [1, "two", { why: "reason" }] } },
        unknown_field: { token: "response-value-must-remain" } };
      let http;
      const sdk = {
        Client: class { constructor(options) { http = options.httpInstance; } },
        EventDispatcher: class { register() {} }, WSClient: class {},
        defaultHttpInstance: {
          async request(options) {
            if (options.url.endsWith("/throw")) {
              const error = new Error("HTTP failed");
              error.response = { status: 429, headers: { "x-tt-logid": "log-123", "retry-after": "5" }, data: body };
              error.config = { headers: { Authorization: "request-secret" }, data: "request-body-secret" };
              throw error;
            }
            return body;
          },
          async post() { return body; }
        }
      };
      const transport = new LarkTransport({ appId: "app", appSecret: "request-secret" }, undefined, sdk);
      const response = await http.request({ method: "PATCH", url: "https://open.larksuite.com/open-apis/im/v1/messages/om_123" });
      transport.failure(response);
      await http.request({ method: "PATCH", url: "https://open.larksuite.com/throw" }).catch(() => {});
      await http.post("https://open.larksuite.com/auth", { app_secret: "request-secret" });
    `], { cwd: root, env: { ...process.env, PI_LARK_BOT_DEBUG: "1" }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const text = await readFile(join(root, ".pi/lark-bot/debug.log"), "utf8");
    const logs = text.trim().split("\n").map((line) => {
      const match = /\[pi-lark-bot debug\] (\S+) (.*)$/.exec(line)!;
      return { event: match[1], value: JSON.parse(match[2]!) };
    });
    assert.equal(logs.length, 4);
    const expected = { code: 230429, msg: "server explanation " + "x".repeat(2000),
      error: { log_id: "log-123", arbitrary: { fields: [1, "two", { why: "reason" }] } },
      unknown_field: { token: "response-value-must-remain" } };
    for (const entry of logs) assert.deepEqual(entry.value.response, expected);
    assert.equal(logs[0]!.value.method, "PATCH");
    assert.equal(logs[2]!.value.status, 429);
    assert.equal(logs[2]!.value.headers["retry-after"], "5");
    assert.equal(logs[3]!.value.method, "POST");
    assert.ok(!text.includes("request-secret"));
    assert.ok(!text.includes("request-body-secret"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
