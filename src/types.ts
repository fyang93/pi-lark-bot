export const MAX_PROMPT_BYTES = 64_000;
export const MAX_PUSH_BYTES = 64_000;

export class CardUpdateRateLimit extends Error {
  constructor() { super("Lark 接口限制了卡片更新频率。"); }
}

export interface BotCommandConfig {
  /** Fixed argv executed directly without a shell; user chat content is never appended. */
  argv: string[];
}

/** Legacy v1 config shape, still accepted by in-memory APIs and read-only loaders for compatibility. */
export interface BotConfigV1 {
  version: 1;
  brand: "feishu" | "lark";
  /** Region used for long-connection discovery; defaults to brand for old configs. */
  domain?: "feishu" | "lark";
  appId: string;
  appSecret: string;
}

/** Current persisted config shape: .pi/lark/config.json is the sole source of truth. */
export interface BotConfigV2 {
  version: 2;
  brand: "feishu" | "lark";
  /** Region used for long-connection discovery; defaults to brand when omitted. */
  domain?: "feishu" | "lark";
  appId: string;
  appSecret: string;
  adminId?: string;
  groups?: string[];
  allowlist: string[];
  pushTarget: PushTarget | null;
  commands: Record<string, BotCommandConfig>;
}

export type BotConfig = BotConfigV1 | BotConfigV2;

/** The tenant brand, not the server region, determines the footer label. */
export function botBadge(icon: "🐥" | "🐤" | "🥚" | "🐣", brand: string | undefined): string {
  return `${icon} ${brand === "feishu" ? "Feishu" : "Lark"}`;
}

export type IncomingAttachment =
  | { status: "ready"; type: "file" | "image" | "audio" | "video"; path: string; name: string; size: number; sourceMessageId: string }
  | { status: "failed"; type: "file" | "image" | "audio" | "video"; name: string; sourceMessageId: string; error: "download_failed" };

export interface IncomingMessage {
  id: string;
  userId: string;
  chatId: string;
  text: string;
  /** Plain post text without rendered attachment markers, for configured-command matching only. */
  commandText?: string;
  chatType?: "p2p" | "group";
  mentionedBot?: boolean;
  /** Only trusted plain-text events may supply normalized management input. */
  managementText?: string;
  mentionedUsers?: string[];
  /** The directly quoted/replied-to message, if any. */
  parentMessageId?: string;
  /** Resolve a merged forward by its own event ID only after authorization. */
  mergedForward?: boolean;
  resourceReferences?: Array<{ key: string; name: string; type: IncomingAttachment["type"]; apiType: "file" | "image" }>;
  /** Text of the directly quoted/replied-to message, resolved after authorization. */
  quotedText?: string;
  attachments?: IncomingAttachment[];
  preparationWarning?: "referenced_message_unavailable";
  /**
   * Set when a message was addressed to the bot but carries nothing it can run.
   * It still travels the normal path so the allowlist decides who gets an answer:
   * an addressed message must never vanish without one.
   */
  unsupported?: "message_type" | "content" | "empty_text";
}

/** Keep existing private-session keys; group IDs occupy a distinct namespace. */
export function conversationKey(message: IncomingMessage): string {
  return message.chatType === "group" ? `group:${message.chatId}` : message.userId;
}

/** Global, single, optional push destination. Absent means pushing is disabled. */
export interface PushTarget {
  version: 1;
  appId: string;
  chatId: string;
  chatType: "p2p" | "group";
  /** Conversation key that set it, for local diagnostics only. */
  setBy: string;
  setAt: string;
}

export type Endpoint = { cwd: string; appId: string; token: string; socket: string; ownerToken: string };

/** Worker-initiated request over the controller IPC socket. */
export interface WorkspaceCommand {
  args: string[];
  userScopes?: string[];
}

export interface ChatReply { text?: string; path?: string; name?: string }

// One text card, optionally preceded by one file. Never truncate a reply.
export function checkReply({ text, path, name }: ChatReply): string | undefined {
  if (text === undefined && path === undefined) return "请提供文字或文件路径。";
  if (text !== undefined && (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 12_000))
    return "文字不能为空或超过 12,000 字节。";
  if (path !== undefined && (typeof path !== "string" || !path.trim() || path.length > 4096))
    return "请提供有效的文件路径。";
  if (name !== undefined && (!path || typeof name !== "string" || !name.trim() || name.length > 240))
    return "文件名必须和文件路径一起提供，最多 240 个字符。";
}

export type WorkerRequest<Origin = { senderId: string; chatId?: string }> =
  | ({ action: "admin-dm"; preview?: string; replyText?: string } & Origin)
  | ({ action: "workspace" } & WorkspaceCommand & Origin)
  | { action: "push"; text: string }
  | ({ action: "reply" } & ChatReply & Partial<Origin>);
export interface WorkerResponse { ok: boolean; text: string }

/** Chat output only. `done` ends a reply bubble, not an input delivery or background task. */
export type WorkerEvent =
  | { type: "progress"; text: string }
  | { type: "text"; text: string }
  | { type: "done"; text: string; error?: boolean };

export type Sender = Pick<IncomingMessage, "userId" | "chatId" | "chatType">;

export interface ConversationWorker {
  isConnected?(): boolean;
  /** Resolves on Pi handoff, not completion. The sink receives chat-wide output until replaced/closed. */
  run(text: string, onEvent: (event: WorkerEvent) => void, signal?: AbortSignal, sender?: Sender, userText?: string): Promise<void>;
  /** Abort the current Pi operation without opening a new pane. */
  interrupt?(): Promise<void>;
  revokeReplies?(userId?: string): void;
  close(): Promise<void>;
}

export interface ModelSpec { provider: string; id: string }

export interface WorkerFactory {
  list?(): Array<{ userId: string; paneId?: string; sessionFile: string; connected: boolean }>;
  open(userId: string): Promise<ConversationWorker>;
  /** Delete only this conversation's saved Pi history and close its pane. */
  reset?(userId: string): Promise<void>;
  /** Read or change this conversation's saved Pi model selection. */
  getModel?(userId: string): Promise<ModelSpec | undefined>;
  setModel?(userId: string, model: ModelSpec): Promise<void>;
  close(): Promise<void>;
}

export interface ReplyStream {
  update(text: string): Promise<void>;
  close(): Promise<void>;
}

/** Recheck access before each attempt, including after a slow file upload. */
export type BeforeSend = () => Promise<void>;

export interface BotTransport {
  readonly state?: string;
  tenantToken?(): Promise<string>;
  /** onDisconnect signals terminal connection loss after startup, not SDK reconnect attempts. */
  start(onMessage: (message: IncomingMessage) => Promise<void>, onDisconnect?: () => void): Promise<void>;
  stop(): Promise<void>;
  send(chatId: string, text: string, replyTo?: string, beforeSend?: BeforeSend): Promise<string>;
  startStream(chatId: string, text: string): Promise<ReplyStream>;
  /** Upload and deliver a local project file as a Feishu/Lark file message. */
  sendFile?(chatId: string, path: string, name?: string, beforeSend?: BeforeSend): Promise<string>;
  /** Resolve quoted resources only after sender authorization succeeds. */
  prepareMessage?(message: IncomingMessage, signal?: AbortSignal): Promise<IncomingMessage>;
  sendCard?(chatId: string, card: object, replyTo?: string): Promise<string>;
  updateCard?(messageId: string, card: object): Promise<void>;
}
