import type { IncomingMessage } from "./types.ts";

export type ManagementIntent =
  | { action: "allow" | "deny"; scope: "user" | "group"; id: string }
  | { action: "set-target" | "clear-target" | "target-status" }
  | { action: "help" };

// Match one complete imperative, never a substring of a quote, explanation or compound request.
const group = "(?:本群|这个群聊?|当前群聊?|此群|全群)(?:里?的?(?:所有人|全体成员|所有成员|每个人))?";
const englishGroup = "(?:(?:everyone|all members) in )?this group";
// Only the individual alternative captures a value.
const subject = `(?:(@user|ou_[A-Za-z0-9_-]{6,120})|${group}|${englishGroup})`;
const useBot = "使用(?:你|(?:这个)?机器人)";
const accessRules = [
  ["allow", `(?:授权给?|允许) *${subject}(?: *${useBot})?`],
  ["allow", `让 *${subject} *${useBot}`],
  ["allow", `给 *${subject} *(?:授权|开通权限)`],
  ["deny", `(?:撤销|取消|收回) *对? *${subject} *的? *(?:使用权限|权限|授权)`],
  ["deny", `禁止 *${subject} *${useBot}`],
  ["allow", `(?:allow|authorize) ${subject}(?: access| to use (?:you|the bot))?`],
  ["allow", `let ${subject} use (?:you|the bot)`],
  ["allow", `grant access to ${subject}`],
  ["allow", `grant ${subject} access`],
  ["deny", `(?:deny|revoke) ${subject}(?: access)?`],
  ["deny", `(?:deny|revoke|remove) access (?:for|from|to) ${subject}`],
] as const;
const accessPatterns = accessRules.map(([action, rule]) => ({ action, pattern: new RegExp(`^${rule}$`, "i") }));

function parseAccess(message: IncomingMessage, input: string): ManagementIntent | undefined {
  const users = message.mentionedUsers ?? [];
  for (const { action, pattern } of accessPatterns) {
    const match = pattern.exec(input);
    if (!match) continue;
    const target = match[1];
    if (target === "@user") {
      if (users.length !== 1 || !/^ou_[A-Za-z0-9_-]+$/.test(users[0])) return;
      return { action, scope: "user", id: users[0] };
    }
    if (users.length) return;
    if (target) {
      if (!target.startsWith("ou_")) return;
      return { action, scope: "user", id: target };
    }
    if (message.chatType === "group" && message.chatId) {
      return { action, scope: "group", id: message.chatId };
    }
  }
}

/** The transport supplies eligible plain text; the controller checks sender authority. */
export function parseManagement(message: IncomingMessage): ManagementIntent | undefined {
  if (!message.managementText) return;
  const input = message.managementText.trim().replace(/[ \t\u3000]+/g, " ")
    .replace(/^(?:请(?:帮我)? *|帮我 *|please )/i, "").replace(/ *[。！!.]$/, "");
  const access = parseAccess(message, input);
  if (access || message.mentionedUsers?.length) return access;

  if (/^(?:管理帮助|管理命令|授权帮助|admin help|management help)[?？]?$/i.test(input)) {
    return { action: "help" };
  }
  if (/^(?:查看|查询|显示)?(?:当前的?)?推送目标(?:是哪里|在哪里|在哪儿?|是什么|状态)?[?？]?$/.test(input)
    || /^(?:show |check |what is )?(?:the )?(?:current )?push target(?: status)?[?？]?$/i.test(input)) {
    return { action: "target-status" };
  }
  if (/^(?:(?:清除|清空|取消|移除|删除)(?:当前的?)?(?:全局)?推送目标|(?:clear|remove|unset) (?:the )?push target)$/i.test(input)) {
    return { action: "clear-target" };
  }
  if (/^(?:以后|今后)(?:把|将)?(?:消息|通知)?都?推送到这里$/.test(input)
    || /^(?:(?:把|将)?(?:这里|当前聊天|这个聊天|当前会话)(?:设置|设|改)为(?:全局)?推送目标|(?:设置|设|改)推送目标为这里)$/.test(input)
    || (message.chatType === "group" && /^(?:把|将)?(?:本群|当前群聊?|这个群聊?)(?:设置|设|改)为(?:全局)?推送目标$/.test(input))
    || /^set (?:this chat as (?:the )?push target|(?:the )?push target (?:to this chat|here))$/i.test(input)
    || /^push(?: messages| notifications)? here from now on$/i.test(input)) {
    return { action: "set-target" };
  }
}
