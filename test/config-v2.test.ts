import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  changeAllowlist, loadAllowlist, loadConfig, loadPushTarget, migrateConfig, prepareState,
  readPrivateJson, saveCredentials, setEnabledFor, setPushTargetFor, updateConfig, writePrivateJson,
} from "../src/storage.ts";

const SECRET = "SYNTHETIC_SECRET_ALPHA_NOT_REAL";
const BETA_SECRET = "SYNTHETIC_SECRET_BETA_NOT_REAL";

function v1(overrides: Record<string, unknown> = {}) {
  return { version: 1, brand: "feishu", appId: "cli_synthetic_alpha", appSecret: SECRET, ...overrides };
}

function v2(overrides: Record<string, unknown> = {}) {
  const appId = overrides.appId ?? "cli_synthetic_alpha";
  return {
    version: 2, brand: "feishu", domain: "feishu", appId, appSecret: SECRET,
    enabled: true, allowlist: ["ou_alpha000001"],
    pushTarget: { version: 1, appId, chatId: "oc_alpha_group", chatType: "group", setBy: "ou_alpha000001", setAt: "2026-01-02T03:04:05.000Z" },
    commands: { lint: { argv: ["bun", "run", "lint"] } },
    ...overrides,
  };
}

async function tree(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix = "") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(rel);
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
    }
  }
  await walk(root);
  return out.sort();
}

test("v1 migration merges sidecars into config.json, preserves runtime files and tightens permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-v2-migrate-"));
  try {
    const pi = join(root, ".pi");
    const stateDir = join(pi, "lark-bot");
    await mkdir(join(stateDir, "sessions"), { recursive: true, mode: 0o755 });
    await mkdir(join(stateDir, "attachments", "aa"), { recursive: true, mode: 0o755 });
    await writeFile(join(pi, ".gitignore"), "node_modules/\n");
    await writeFile(join(stateDir, "config.json"), JSON.stringify(v1({ brand: "lark", domain: "feishu" })) + "\n");
    await writeFile(join(stateDir, "enabled.json"), JSON.stringify({ appId: "cli_synthetic_alpha", enabled: true }) + "\n");
    await writeFile(join(stateDir, "allowlist.json"), JSON.stringify({ appId: "cli_synthetic_alpha", users: ["ou_alpha000002", "ou_alpha000001", "ou_alpha000001"] }) + "\n");
    await writeFile(join(stateDir, "push-target.json"), JSON.stringify({
      version: 1, appId: "cli_synthetic_alpha", chatId: "oc_alpha_group", chatType: "group",
      setBy: "ou_alpha000001", setAt: "2026-01-02T03:04:05.000Z",
    }) + "\n");
    const runtime = {
      "push-endpoint.json": JSON.stringify({ cwd: "/synthetic", appId: "cli_synthetic_alpha", token: "tok", ownerToken: "own", socket: "/tmp/x/push.sock" }) + "\n",
      "controller.lock": JSON.stringify({ pid: 2147483647, token: "lock" }) + "\n",
      "debug.log": "synthetic runtime log\n",
      "sessions/ou_alpha000001.jsonl": "{\"type\":\"synthetic-session\"}\n",
      "attachments/aa/blob.bin": "SYNTHETIC_ATTACHMENT_BYTES",
    };
    for (const [rel, content] of Object.entries(runtime)) await writeFile(join(stateDir, rel), content);
    await chmod(stateDir, 0o755);
    for (const rel of ["config.json", "enabled.json", "allowlist.json", "push-target.json"]) await chmod(join(stateDir, rel), 0o644);

    const migrated = await migrateConfig(stateDir);
    assert.deepEqual(migrated, {
      version: 2, brand: "lark", domain: "feishu", appId: "cli_synthetic_alpha", appSecret: SECRET,
      enabled: true, allowlist: ["ou_alpha000001", "ou_alpha000002"],
      pushTarget: { version: 1, appId: "cli_synthetic_alpha", chatId: "oc_alpha_group", chatType: "group", setBy: "ou_alpha000001", setAt: "2026-01-02T03:04:05.000Z" },
      commands: {},
    });
    assert.deepEqual(await loadConfig(stateDir), migrated);
    for (const file of ["enabled.json", "allowlist.json", "push-target.json"]) await assert.rejects(readPrivateJson(join(stateDir, file)), /ENOENT/);
    for (const [rel, content] of Object.entries(runtime)) assert.equal(await readFile(join(stateDir, rel), "utf8"), content);
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(stateDir, "config.json"))).mode & 0o777, 0o600);
    assert(!(await tree(stateDir)).some((name) => name.endsWith(".tmp")));
    assert.deepEqual((await readFile(join(pi, ".gitignore"), "utf8")).trim().split("\n"), ["node_modules/", "/lark-bot/"]);
    assert.deepEqual(await migrateConfig(stateDir), migrated, "migration is idempotent");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("v1 migration rejects corrupt or invalid inputs atomically without leaking secrets", async () => {
  const cases: Array<{ name: string; files: Record<string, string>; secret?: string; expected?: RegExp }> = [
    { name: "corrupt-v1", files: { "config.json": `{"version":1,"appId":"cli_synthetic_alpha","appSecret":"${SECRET}",bad\n` }, secret: SECRET, expected: /JSON 格式无效/ },
    { name: "corrupt-allowlist", files: { "config.json": JSON.stringify(v1()), "allowlist.json": "{\"users\":[\"ou_a\"," }, secret: SECRET, expected: /JSON 格式无效/ },
    { name: "invalid-allowlist-entries", files: { "config.json": JSON.stringify(v1()), "allowlist.json": JSON.stringify({ appId: "cli_synthetic_alpha", users: ["ou_a", "", 7] }) }, secret: SECRET, expected: /allowlist\.json 格式无效/ },
    { name: "invalid-push-target", files: { "config.json": JSON.stringify(v1()), "allowlist.json": JSON.stringify({ appId: "cli_synthetic_alpha", users: ["ou_a"] }), "push-target.json": JSON.stringify({ version: 1, appId: "cli_synthetic_alpha", chatId: "", chatType: "group" }) }, secret: SECRET, expected: /push-target\.json 格式无效/ },
    { name: "blank-secret", files: { "config.json": JSON.stringify(v1({ appSecret: "   " })) }, secret: SECRET, expected: /机器人配置无效/ },
    { name: "blank-appid", files: { "config.json": JSON.stringify(v1({ brand: "", appId: "" })) }, secret: SECRET, expected: /机器人配置无效/ },
    { name: "corrupt-v2", files: { "config.json": `{"version":2,"appId":"cli_synthetic_alpha","appSecret":"${SECRET}",bad\n`, "allowlist.json": JSON.stringify({ appId: "cli_synthetic_alpha", users: ["ou_legacy"] }) }, secret: SECRET, expected: /JSON 格式无效/ },
    { name: "invalid-v2-shape", files: { "config.json": JSON.stringify(v2({ appSecret: "   " })), "allowlist.json": JSON.stringify({ appId: "cli_synthetic_alpha", users: ["ou_legacy"] }) }, secret: SECRET, expected: /机器人配置无效/ },
  ];
  for (const fixture of cases) {
    const root = await mkdtemp(join(tmpdir(), `lark-v2-reject-${fixture.name}-`));
    try {
      const stateDir = join(root, ".pi", "lark-bot");
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      for (const [name, content] of Object.entries(fixture.files)) await writeFile(join(stateDir, name), content);
      const before = new Map<string, string>();
      for (const name of Object.keys(fixture.files)) before.set(name, await readFile(join(stateDir, name), "utf8"));
      await assert.rejects(() => migrateConfig(stateDir), (error: Error) => {
        if (fixture.secret && error.message.includes(fixture.secret)) return false;
        return fixture.expected ? fixture.expected.test(error.message) : true;
      });
      for (const [name, content] of before) assert.equal(await readFile(join(stateDir, name), "utf8"), content, `${fixture.name} preserved ${name}`);
      assert(!(await readdir(stateDir)).some((name) => name.endsWith(".tmp")));
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("symlinked and oversized configs are rejected without following or truncating", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-v2-unsafe-"));
  try {
    const pi = join(root, ".pi");
    const stateDir = join(pi, "lark-bot");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const outside = JSON.stringify(v1({ appSecret: "SYNTHETIC_SECRET_SYMLINK_TARGET" }));
    await writeFile(join(pi, "outside.json"), outside);
    await symlink("../outside.json", join(stateDir, "config.json"));
    await assert.rejects(() => migrateConfig(stateDir), (error: Error) => !error.message.includes("SYNTHETIC_SECRET_SYMLINK_TARGET"));
    assert.equal(await readFile(join(pi, "outside.json"), "utf8"), outside);
    await rm(join(stateDir, "config.json"));

    const oversized = `{"version":1,"appSecret":"SYNTHETIC_SECRET_OVERSIZED_DO_NOT_LEAK","padding":"${"x".repeat(4_194_305)}"}`;
    await writeFile(join(stateDir, "config.json"), oversized);
    await assert.rejects(() => migrateConfig(stateDir), (error: Error) => /私有文件无效或过大/.test(error.message) && !error.message.includes("SYNTHETIC_SECRET_OVERSIZED_DO_NOT_LEAK"));
    assert.equal(await readFile(join(stateDir, "config.json"), "utf8"), oversized);
    assert(!(await lstat(join(stateDir, "config.json"))).isSymbolicLink());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("v2 is authoritative: stale sidecars never resurrect authorization and no config never creates v2", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-v2-authority-"));
  try {
    const config = v2({ enabled: false, allowlist: [], pushTarget: null, commands: { deploy: { argv: ["bun", "run", "deploy"] } } });
    const stateDir = join(root, ".pi", "lark-bot");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writePrivateJson(join(stateDir, "config.json"), config);
    await writePrivateJson(join(stateDir, "enabled.json"), { appId: "cli_synthetic_alpha", enabled: true });
    await writePrivateJson(join(stateDir, "allowlist.json"), { appId: "cli_synthetic_alpha", users: ["ou_legacy000001"] });
    await writePrivateJson(join(stateDir, "push-target.json"), { version: 1, appId: "cli_synthetic_alpha", chatId: "oc_legacy_group", chatType: "group", setBy: "", setAt: "" });
    await writeFile(join(stateDir, "config.json.deadbeef.tmp"), '{"version":2,"partial":');
    const migrated = await migrateConfig(stateDir);
    assert.equal(migrated?.enabled, false);
    assert.deepEqual(migrated?.allowlist, []);
    assert.equal(migrated?.pushTarget, null);
    assert.deepEqual(migrated?.commands, { deploy: { argv: ["bun", "run", "deploy"] } });
    assert.deepEqual([...(await loadAllowlist(stateDir, "cli_synthetic_alpha"))], []);
    assert.equal(await loadPushTarget(stateDir, "cli_synthetic_alpha"), undefined);
    assert(!(await readdir(stateDir)).some((name) => name.endsWith(".tmp")));

    const onlySidecars = join(root, "only-sidecars", ".pi", "lark-bot");
    await mkdir(onlySidecars, { recursive: true, mode: 0o700 });
    await writePrivateJson(join(onlySidecars, "enabled.json"), { appId: "cli_synthetic_alpha", enabled: true });
    await writePrivateJson(join(onlySidecars, "allowlist.json"), { appId: "cli_synthetic_alpha", users: ["ou_legacy000001"] });
    assert.equal(await migrateConfig(onlySidecars), undefined);
    assert.equal(await loadConfig(onlySidecars), undefined);
    await assert.rejects(readPrivateJson(join(onlySidecars, "config.json")), /ENOENT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("migration ignores foreign App ID sidecars and relinking resets auth while preserving commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-v2-appid-"));
  try {
    const stateDir = join(root, ".pi", "lark-bot");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writePrivateJson(join(stateDir, "config.json"), v1());
    await writePrivateJson(join(stateDir, "enabled.json"), { appId: "cli_synthetic_beta", enabled: true });
    await writePrivateJson(join(stateDir, "allowlist.json"), { appId: "cli_synthetic_beta", users: ["ou_beta"] });
    await writePrivateJson(join(stateDir, "push-target.json"), { version: 1, appId: "cli_synthetic_beta", chatId: "oc_beta_group", chatType: "group", setBy: "ou_beta", setAt: "" });
    const migrated = await migrateConfig(stateDir);
    assert.equal(migrated?.enabled, false);
    assert.deepEqual(migrated?.allowlist, []);
    assert.equal(migrated?.pushTarget, null);

    const linked = await saveCredentials(stateDir, { brand: "lark", appId: "cli_synthetic_alpha", appSecret: SECRET });
    assert.equal(linked.domain, undefined);
    const updated = await updateConfig(stateDir, (config) => { config.commands.lint = { argv: ["bun", "run", "lint"] }; });
    assert.deepEqual(updated.commands, { lint: { argv: ["bun", "run", "lint"] } });
    const relinked = await saveCredentials(stateDir, { brand: "lark", appId: "cli_synthetic_beta", appSecret: BETA_SECRET });
    assert.deepEqual(relinked, {
      version: 2, brand: "lark", appId: "cli_synthetic_beta", appSecret: BETA_SECRET,
      enabled: false, allowlist: [], pushTarget: null, commands: { lint: { argv: ["bun", "run", "lint"] } },
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("QR binding is first-writer-only per app and does not grant the admin twice", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-v2-bind-"));
  try {
    const stateDir = await prepareState(root, ".pi");
    const credentials = { brand: "feishu" as const, appId: "cli_alpha", appSecret: SECRET };
    const unbound = await saveCredentials(stateDir, credentials);
    assert.equal(unbound.adminId, undefined);
    await updateConfig(stateDir, (draft) => {
      draft.groups = ["oc_team"];
      draft.allowlist = ["ou_first", "ou_member"];
    });
    const [first, second] = await Promise.all([
      saveCredentials(stateDir, { ...credentials, adminId: "ou_first" }),
      saveCredentials(stateDir, { ...credentials, adminId: "ou_second" }),
    ]);
    assert.equal(first.adminId, "ou_first");
    assert.deepEqual(second, first);
    await assert.rejects(saveCredentials(stateDir, { ...credentials, adminId: "oc_team" }), /adminId/);
    const rotated = await saveCredentials(stateDir, { ...credentials, appSecret: BETA_SECRET });
    assert.deepEqual(rotated, { ...unbound, appSecret: BETA_SECRET, adminId: "ou_first", groups: ["oc_team"], allowlist: ["ou_member"] });
    assert.deepEqual(await changeAllowlist(stateDir, credentials.appId, (users) => users.add("ou_first")),
      { users: ["ou_member"], changed: false });
    assert.deepEqual(await loadConfig(stateDir), rotated);

    const other = await saveCredentials(stateDir, { ...credentials, appId: "cli_other" });
    assert.equal(other.adminId, undefined);
    assert.deepEqual(other.groups ?? [], []);
    assert.deepEqual(other.allowlist, []);
    await assert.rejects(changeAllowlist(stateDir, credentials.appId, (users) => users.add("ou_stale")), /App ID/);
    await assert.rejects(saveCredentials(stateDir, { ...credentials, adminId: "oc_team" }), /adminId/);
    assert.deepEqual(await loadConfig(stateDir), other);
    const rebound = await saveCredentials(stateDir, { ...credentials, adminId: "ou_new" });
    assert.equal(rebound.adminId, "ou_new");
    assert.deepEqual(await loadConfig(stateDir), rebound);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent v2 writers preserve disjoint fields and invalid command updates are atomic", async () => {
  const root = await mkdtemp(join(tmpdir(), "lark-v2-writers-"));
  try {
    const stateDir = await prepareState(join(root, "project"), ".pi");
    await writePrivateJson(join(stateDir, "config.json"), v2({
      adminId: "ou_admin", groups: ["oc_granted"],
      commands: { lint: { argv: ["bun", "run", "lint"] }, test: { argv: ["bun", "test"] } },
    }));
    const results = await Promise.allSettled([
      changeAllowlist(stateDir, "cli_synthetic_alpha", (users) => { users.add("ou_beta000002"); }),
      setPushTargetFor(stateDir, "cli_synthetic_alpha", { version: 1, appId: "cli_synthetic_alpha", chatId: "oc_team_group", chatType: "group", setBy: "ou_beta000002", setAt: "2026-01-03T00:00:00.000Z" }),
      setEnabledFor(stateDir, "cli_synthetic_alpha", false),
      updateConfig(stateDir, (config) => { config.commands.build = { argv: ["bun", "run", "build"] }; }),
    ]);
    assert(results.every((result) => result.status === "fulfilled"), results.map((result) => result.status === "rejected" ? String(result.reason) : "ok").join(","));
    const final = await loadConfig(stateDir) as any;
    assert.equal(final.enabled, false);
    assert.equal(final.adminId, "ou_admin");
    assert.deepEqual(final.groups, ["oc_granted"]);
    assert.deepEqual(final.allowlist, ["ou_alpha000001", "ou_beta000002"]);
    assert.equal(final.pushTarget.chatId, "oc_team_group");
    assert.deepEqual(final.commands, {
      lint: { argv: ["bun", "run", "lint"] },
      test: { argv: ["bun", "test"] },
      build: { argv: ["bun", "run", "build"] },
    });
    const bytesBefore = await readFile(join(stateDir, "config.json"), "utf8");
    await assert.rejects(() => updateConfig(stateDir, (config) => { config.commands.bad = { argv: [] }; }), (error: Error) => /argv/.test(error.message) && !error.message.includes(SECRET));
    assert.equal(await readFile(join(stateDir, "config.json"), "utf8"), bytesBefore);
    await assert.rejects(() => updateConfig(stateDir, (config) => { config.commands["bad name"] = { argv: ["echo"] }; }), /命令名称无效/);
    assert(!(await readdir(stateDir)).some((name) => name.endsWith(".tmp") || name === ".config.lock"));
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(stateDir, "config.json"))).mode & 0o777, 0o600);

    const concurrency = await Promise.all(Array.from({ length: 4 }, () => migrateConfig(stateDir)));
    assert(concurrency.every((value) => value?.version === 2));
    assert.equal((await loadConfig(stateDir))?.version, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});
