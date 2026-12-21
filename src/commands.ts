import type { BotCommandConfig, IncomingMessage } from "./types.ts";

const builtins = ["new", "stop", "model"] as const;
type BuiltinName = typeof builtins[number];
export interface BotCommand { name: BuiltinName; arg: string }
export interface ConfiguredCommandMatch { name: string; exact: boolean; def: BotCommandConfig }

function isBuiltin(name: string): name is BuiltinName {
  return builtins.some(builtin => builtin === name);
}

const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validateCommands(value: unknown): Record<string, BotCommandConfig> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("机器人配置无效：commands 必须是以命令名为键的对象。");
  const commands: Record<string, BotCommandConfig> = {};
  for (const [name, raw] of Object.entries(value)) {
    const spec = raw as { argv?: unknown } | null;
    if (!COMMAND_NAME.test(name)) throw new Error("机器人配置无效：命令名称无效，只能包含字母、数字、下划线和连字符。");
    if (isBuiltin(name.toLowerCase())) throw new Error(`机器人配置无效：/${name} 是内置命令，请更换名称。`);
    if (!spec || typeof spec !== "object" || !Array.isArray(spec.argv) ||
      spec.argv.length === 0 || spec.argv.length > 64 ||
      spec.argv.some((arg) => typeof arg !== "string" || !arg || arg.length > 4096 || arg.includes("\0"))) {
      throw new Error(`机器人配置无效：命令 ${name} 的 argv 必须是非空字符串数组。`);
    }
    commands[name] = { argv: [...spec.argv as string[]] };
  }
  return commands;
}

export function parseBuiltin(text: string): BotCommand | undefined {
  const match = text.trim().match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  const name = match?.[1].toLowerCase();
  if (name && isBuiltin(name)) return { name, arg: match?.[2] ?? "" };
}

export function hasContext(message: IncomingMessage): boolean {
  return !!(message.parentMessageId || message.quotedText || message.resourceReferences?.length || message.attachments?.length);
}

export function matchConfiguredCommand(message: IncomingMessage,
  commands: Record<string, BotCommandConfig>): ConfiguredCommandMatch | undefined {
  const text = (message.commandText ?? message.text).trim();
  // Posts can carry rendered attachment markers next to the command name.
  const token = text.match(/^\/([^\s]+)/)?.[1];
  if (!token) return;
  const name = message.commandText === undefined && message.resourceReferences?.length
    ? token.split(/[^A-Za-z0-9_-]/, 1)[0] : token;
  if (!COMMAND_NAME.test(name) || !Object.hasOwn(commands, name)) return;
  return { name, exact: text === `/${name}`, def: commands[name] };
}
