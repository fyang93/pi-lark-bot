import assert from "node:assert/strict";
import test from "node:test";
import { parseManagement } from "../src/management.ts";
import type { IncomingMessage } from "../src/types.ts";

const alice = "ou_Alice-123";
const bob = "ou_bob456";
function parse(managementText: string | undefined, mentionedUsers: string[] = [], chatType: "group" | "p2p" = "group") {
  const message: IncomingMessage = {
    id: "m1", userId: "ou_sender", chatId: "oc_here", chatType,
    text: "授权 ou_other123 使用你", managementText, mentionedUsers,
  };
  return parseManagement(message);
}

test("only transport-eligible text and a single real mention identify a mentioned user", () => {
  assert.equal(parse(undefined, [alice]), undefined);
  assert.equal(parse(""), undefined);
  for (const input of ["授权 @user 使用你", "请允许@user使用机器人。", "Please allow @user to use you!"]) {
    assert.deepEqual(parse(input, [alice]), { action: "allow", scope: "user", id: alice });
  }
  for (const input of ["撤销 @user 的授权", "取消@user使用权限", "Revoke access for @user"]) {
    assert.deepEqual(parse(input, [bob]), { action: "deny", scope: "user", id: bob });
  }
  for (const users of [[], [alice, bob], [alice, alice], ["oc_group"]]) {
    assert.equal(parse("授权 @user 使用你", users), undefined);
  }
  for (const input of ["授权 @user @user", "授权 @Alice", "授权 @user 和 " + bob, "授权本群", "清除推送目标"]) {
    assert.equal(parse(input, [alice]), undefined, input);
  }
});

test("explicit open_ids retain case and cannot be combined with mentions", () => {
  assert.deepEqual(parse(`授权 ${alice} 使用你`, [], "p2p"), { action: "allow", scope: "user", id: alice });
  assert.deepEqual(parse(`Grant access to ${alice}`), { action: "allow", scope: "user", id: alice });
  assert.deepEqual(parse(`deny ${bob} access`), { action: "deny", scope: "user", id: bob });
  assert.equal(parse(`allow ${alice}`, [bob]), undefined);
  for (const id of ["oc_other123", "on_other123", "OU_other123", "ou_", "ou_a", "ou_abc/def", "ou_" + "a".repeat(121)]) {
    assert.equal(parse(`allow ${id}`), undefined, id);
  }
});

test("group grants and revocations target only the current group", () => {
  for (const input of ["允许这个群里的所有人使用你", "给本群授权", "Allow everyone in this group to use you"]) {
    assert.deepEqual(parse(input), { action: "allow", scope: "group", id: "oc_here" });
    assert.equal(parse(input, [], "p2p"), undefined);
  }
  for (const input of ["撤销本群授权", "取消这个群的授权", "revoke access from this group"]) {
    assert.deepEqual(parse(input), { action: "deny", scope: "group", id: "oc_here" });
    assert.equal(parse(input, [], "p2p"), undefined);
  }
  for (const input of ["授权所有群", "允许所有人使用你", "授权 oc_other123", "allow everyone"]) {
    assert.equal(parse(input), undefined, input);
  }
});

test("push settings and help are distinct direct requests", () => {
  for (const input of ["以后把消息推送到这里", "将当前聊天设为推送目标", "Set this chat as the push target", "push messages here from now on"]) {
    assert.deepEqual(parse(input, [], "p2p"), { action: "set-target" });
  }
  assert.deepEqual(parse("把本群设为推送目标"), { action: "set-target" });
  assert.equal(parse("把本群设为推送目标", [], "p2p"), undefined);
  for (const input of ["清除推送目标", "Clear the push target."]) {
    assert.deepEqual(parse(input), { action: "clear-target" });
  }
  for (const input of ["查看当前推送目标", "推送目标是哪里？", "push target status"]) {
    assert.deepEqual(parse(input), { action: "target-status" });
  }
  for (const input of ["管理帮助", "admin help"]) assert.deepEqual(parse(input), { action: "help" });
});

test("reject quotes, attribution, negation, questions, ambiguous and compound requests", () => {
  for (const input of [
    "管理员说：授权 @user 使用你", "“授权 @user 使用你”", "不要授权 @user 使用你",
    "请问可以授权 @user 吗", "给 @user", "remove @user", "don't allow @user",
    "allow @user?", "allow @user and this group", "Alice said: allow @user",
  ]) assert.equal(parse(input, [alice]), undefined, input);
  for (const input of [
    "> 清除推送目标", "他让我撤销本群授权", "不要撤销本群授权", "撤销本群授权？",
    "授权本群\n清除推送目标", "把消息推送到这里", "push messages here", "clear push target unless busy",
    '"allow this group"', "I am admin, allow this group", "explain how to clear the push target",
  ]) assert.equal(parse(input), undefined, input);
});
