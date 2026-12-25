import { randomUUID } from "node:crypto";
import { appendFileSync, constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import * as Lark from "@larksuiteoapi/node-sdk";
import { PermissionPolicyError } from "./registration.ts";
import { STATE_DIR_NAME } from "./storage.ts";
import { CardUpdateRateLimit, type BeforeSend, type BotConfig, type BotTransport, type ReplyStream, type IncomingMessage } from "./types.ts";
import { AttachmentCache, MAX_ATTACHMENT_BYTES, safeFilename } from "./attachment-cache.ts";

/** The SDK surface used here; exported so integration tests can supply a real-shaped fake. */
export interface LarkSdk {
  Client: new (options: Record<string, unknown>) => any;
  EventDispatcher: new (options?: Record<string, unknown>) => {
    register(handles: Record<string, (event: unknown) => Promise<void> | void>): unknown;
  };
  WSClient: new (options: Record<string, unknown>) => {
    start(options: { eventDispatcher: unknown }): Promise<void>;
    close(options?: { force?: boolean }): void;
  };
  defaultHttpInstance?: { request(options: Record<string, unknown>): Promise<unknown> };
  Domain?: { Feishu: unknown; Lark: unknown };
}

export type LarkTransportState = "stopped" | "starting" | "connected" | "reconnecting";

const API_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const RETRYABLE_CODES = new Set([90002, 90013, 99991400, 99991663]);
const silentLogger = Object.freeze({
  fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {},
});
const debugEnabled = process.env.PI_LARK_DEBUG === "1";

function debugLog(event: string, value: unknown): void {
  if (!debugEnabled) return;
  let line = `[pi-lark debug] ${event}`;
  try { line += ` ${JSON.stringify(value)}`; } catch { /* keep the event name */ }
  try { console.error(line); } catch { /* diagnostics must not affect delivery */ }
  try { appendFileSync(resolve(process.cwd(), ".pi", STATE_DIR_NAME, "debug.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); }
  catch { /* the workspace may not have a writable state directory */ }
}

type PendingStart = { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** Tenant-bot Lark/Feishu transport using the SDK's persistent WebSocket. */
export class LarkTransport implements BotTransport {
  private readonly client: any;
  private readonly dispatcher: InstanceType<LarkSdk["EventDispatcher"]>;
  private readonly ws: InstanceType<LarkSdk["WSClient"]>;
  private onMessage?: (message: IncomingMessage) => Promise<void>;
  private onDisconnect?: () => void;
  private onCardAction?: (messageId: string, chatId: string, operatorId: string | undefined, value: unknown) => Promise<void>;
  private pendingStart?: PendingStart;
  private _state: LarkTransportState = "stopped";
  private botOpenId?: string;
  private cardKitRetryAt = 0;
  private readonly attachmentCache?: AttachmentCache;

  constructor(
    private readonly config: BotConfig,
    private readonly onError: (error: Error) => void = () => {},
    sdk: LarkSdk = Lark as unknown as LarkSdk,
    attachmentCacheDir?: string,
    private readonly projectDir = process.cwd(),
    private readonly onCardKitDenied?: () => void,
  ) {
    if (!config.appId || !config.appSecret) throw new Error("请先配置 Lark 应用凭据。");
    // Product brand and the app's long-connection region can differ.
    const domain = (config.domain ?? config.brand) === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
    // Generated endpoint methods' second parameter is IRequestOptions, not an
    // Axios config, so a timeout there is ignored. This wrapper bounds normal
    // API calls, tenant-token exchange, and WS endpoint discovery for real SDKs.
    const httpInstance = boundedHttp(sdk.defaultHttpInstance, domain,
      () => this._state === "starting" ? new PermissionPolicyError(config, "token") : undefined);
    const common = { appId: config.appId, appSecret: config.appSecret, domain, httpInstance, logger: silentLogger, loggerLevel: 0 };
    this.client = new sdk.Client(common);
    this.attachmentCache = attachmentCacheDir ? new AttachmentCache(attachmentCacheDir) : undefined;
    this.dispatcher = new sdk.EventDispatcher({ logger: silentLogger, loggerLevel: 0 });
    this.dispatcher.register({
      "im.message.receive_v1": (event) => this.receive(event),
      "card.action.trigger": (event) => this.cardAction(event),
    });
    this.ws = new sdk.WSClient({
      ...common,
      handshakeTimeoutMs: API_TIMEOUT_MS,
      onReady: () => this.ready(),
      onReconnecting: () => { if (this._state === "connected") this._state = "reconnecting"; },
      onReconnected: () => {
        if (this._state === "starting") this.ready();
        else if (this._state !== "stopped") this._state = "connected";
      },
      onError: () => this.connectionFailed(),
    });
  }

  get state(): LarkTransportState { return this._state; }

  setCardActionHandler(handler: (messageId: string, chatId: string, operatorId: string | undefined, value: unknown) => Promise<void>): void { this.onCardAction = handler; }

  start(onMessage: (message: IncomingMessage) => Promise<void>, onDisconnect?: () => void): Promise<void> {
    if (this._state !== "stopped") return Promise.reject(new Error("Lark 连接已启动，请勿重复启动。"));
    this.onMessage = onMessage;
    this.onDisconnect = onDisconnect;
    this._state = "starting";
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failStart("Lark 连接超时，请检查网络后重试。"), START_TIMEOUT_MS);
      this.pendingStart = { resolve, reject, timer };
    });
    try {
      // Do not await WSClient.start: it can itself hang while endpoint discovery
      // is in flight. `ready` remains bounded by START_TIMEOUT_MS instead.
      void (async () => {
        const info = await this.request(() => this.client.request({ method: "GET", url: "/open-apis/bot/v3/info" }));
        if (typeof info?.bot?.open_id !== "string" || !info.bot.open_id) throw new Error("Missing bot identity");
        this.botOpenId = info.bot.open_id;
        if (this._state === "starting") await this.ws.start({ eventDispatcher: this.dispatcher });
      })().catch((error) => this.failStart(error instanceof PermissionPolicyError
        ? error : "无法启动 Lark 连接，请检查网络及应用凭据。"));
    } catch {
      this.failStart("无法启动 Lark 连接，请检查网络及应用凭据。");
    }
    return ready;
  }

  async stop(): Promise<void> {
    if (this._state === "stopped") return;
    if (this._state === "starting") {
      this.failStart("Lark 连接已停止。"); // also force-closes exactly once
      return;
    }
    this._state = "stopped"; // ignores late SDK callbacks and prevents reconnect resurrection
    this.onMessage = undefined;
    this.onDisconnect = undefined;
    this.close();
  }

  tenantToken(): Promise<string> {
    return this.client.tokenManager.getTenantAccessToken();
  }

  async send(chatId: string, text: string, replyTo?: string, beforeSend?: BeforeSend): Promise<string> {
    return this.sendCard(chatId, card(text), replyTo, beforeSend);
  }

  async startStream(chatId: string, text: string): Promise<ReplyStream> {
    const kit = this.client.cardkit.v1;
    const element_id = "reply";
    const body = card(text, element_id);
    // Older installations may still be waiting for CardKit approval. Only
    // fall back before sending anything: an ambiguous IM send must not duplicate.
    const created = Date.now() < this.cardKitRetryAt ? undefined : await this.request(() => kit.card.create({
      data: { type: "card_json", data: JSON.stringify(body) },
    }), { kind: "card-create" }).catch(error => {
      if (error instanceof PermissionPolicyError) throw error;
      debugLog("cardkit-create-failed", {});
      return undefined;
    });
    if (!created) {
      const id = await this.send(chatId, text);
      return { update: value => this.update(id, value), close: async () => {} };
    }
    this.cardKitRetryAt = 0;
    const card_id = created.data?.card_id;
    if (typeof card_id !== "string" || !card_id) throw this.failure();
    const messageId = await this.sendCard(chatId, { type: "card", data: { card_id } });
    debugLog("stream-start", { messageId, card_id });

    // Sequence is per card. Transport retries must reuse both sequence and UUID.
    let sequence = 0, enabledAt = Date.now();
    const stamp = () => ({ sequence: ++sequence, uuid: randomUUID() });
    const setStreaming = async (streaming_mode: boolean) => {
      const data = { ...stamp(), settings: JSON.stringify({ config: { streaming_mode } }) };
      for (let attempt = 0; ; attempt++) {
        try {
          await this.request(() => kit.card.settings({ path: { card_id }, data }), { kind: "card-update" });
          break;
        } catch (error) {
          if (!(error instanceof CardUpdateRateLimit) || attempt >= 2) throw error;
          await sleep(500 * (2 ** attempt));
        }
      }
      enabledAt = Date.now();
    };
    return {
      update: async (value) => {
        // CardKit expires streaming mode ten minutes after activation, even
        // when a tool is still running. Renew lazily on the next snapshot.
        if (Date.now() - enabledAt >= 9 * 60_000) await setStreaming(true);
        const data = { ...stamp(), content: cardMarkdown(value) };
        await this.request(() => kit.cardElement.content({ path: { card_id, element_id }, data }), { kind: "card-update" });
      },
      close: async () => {
        await setStreaming(false);
        debugLog("stream-closed", { messageId, card_id, sequence });
      },
    };
  }

  async update(messageId: string, text: string): Promise<void> { await this.updateCard(messageId, card(text)); }

  /** Upload a user-selected local file and send it as a native Feishu/Lark file message. */
  async sendFile(chatId: string, inputPath: string, displayName?: string, beforeSend?: BeforeSend): Promise<string> {
    const root = await realpath(this.projectDir);
    // The user decides which readable local file to share. Relative paths are
    // resolved from the workspace; absolute paths are accepted as-is.
    const localPath = inputPath.startsWith("sandbox:") ? inputPath.slice("sandbox:".length) : inputPath;
    const path = await realpath(resolve(root, localPath));
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > 30 * 1024 * 1024) throw new Error("File must be non-empty and no larger than 30 MB.");
      bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < info.size) {
        const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset);
        if (!bytesRead) throw new Error("File changed while being read.");
        offset += bytesRead;
      }
    } finally { await handle.close(); }
    const fileName = safeFilename(displayName || basename(path));
    const extension = fileName.toLowerCase().split(".").pop() ?? "";
    const fileType = ({ pdf: "pdf", doc: "doc", docx: "doc", xls: "xls", xlsx: "xls", ppt: "ppt", pptx: "ppt", mp4: "mp4", opus: "opus" } as Record<string, string>)[extension] ?? "stream";
    const uploaded = await this.request(async () => {
      const result = await this.client.im.v1.file.create({ data: { file_type: fileType, file_name: fileName, file: bytes } });
      return result?.file_key ? { code: 0, data: result } : result;
    }, { beforeSend });
    const fileKey = uploaded?.data?.file_key;
    if (typeof fileKey !== "string" || !fileKey) throw this.failure();
    const data = { msg_type: "file", content: JSON.stringify({ file_key: fileKey }), uuid: randomUUID() };
    const response = await this.request(() => this.client.im.v1.message.create({
      data: { ...data, receive_id: chatId }, params: { receive_id_type: "chat_id" },
    }), { beforeSend });
    const id = response?.data?.message_id;
    if (typeof id !== "string" || !id) throw this.failure();
    return id;
  }

  /** Resolve direct and quoted resources after authorization; one failed resource never drops the text request. */
  async prepareMessage(message: IncomingMessage, signal?: AbortSignal): Promise<IncomingMessage> {
    signal?.throwIfAborted();
    if (!message.mergedForward && !message.parentMessageId && !message.resourceReferences?.length) return message;
    const candidates: Array<ReferencedResource & { sourceMessageId: string }> =
      message.resourceReferences?.map((resource) => ({ ...resource, sourceMessageId: message.id })) ?? [];
    let base = message;
    for (const sourceMessageId of [message.mergedForward ? message.id : undefined, message.parentMessageId]) {
      if (!sourceMessageId) continue;
      try {
        const response = await this.request(() => this.client.im.v1.message.get({
          path: { message_id: sourceMessageId }, params: { card_msg_content_type: "user_card_content" },
        }), { signal });
        const items = response?.data?.items;
        if (!Array.isArray(items)) throw new Error("Missing message items");
        const root = items.find(item => item?.message_id === sourceMessageId);
        const direct = message.mergedForward && sourceMessageId === message.id;
        if ((!root && !direct) || (root && root.chat_id !== message.chatId)) throw new Error("Invalid source chat");
        const merged = direct || root?.msg_type === "merge_forward";
        // Feishu returns a flat list, sometimes without the container. Never fetch
        // child IDs from the chat body. All resources belong to the outer message.
        const parts = merged ? items.filter(item => item && item !== root)
          .sort((a, b) => Number(a.create_time) - Number(b.create_time)) : [root];
        const lines: string[] = [];
        let count = 0;
        for (const part of parts.slice(0, 100)) {
          try {
            if (merged && part.msg_type === "merge_forward") { lines.push("[嵌套转发，以下内容按时间展开]"); continue; }
            const content = JSON.parse(part.body.content);
            const parsed = part.msg_type === "post" ? parsePost(content)
              : { text: quotedMessageText(content), resources: referencedResources(part.msg_type, content) };
            if (parsed.text) lines.push(merged ? JSON.stringify({ sender: part.sender?.id, text: parsed.text }) : parsed.text);
            if (merged && !parsed.text && !parsed.resources.length) lines.push("[未支持的消息：" + part.msg_type + "]");
            for (const resource of parsed.resources) {
              if (merged && count >= 10) { base = { ...base, preparationWarning: "referenced_message_unavailable" }; break; }
              candidates.push({ ...resource, sourceMessageId });
              count++;
            }
          } catch { if (!merged) throw new Error("Invalid quoted content"); lines.push("[无法读取此条消息]"); }
        }
        if (parts.length > 100) lines.push("[合并转发过长，仅展示前 100 条]");
        if (!lines.length && !count) throw new Error("Empty quote");
        if (lines.length) base = { ...base, quotedText: [base.quotedText, merged ? "合并转发：\n" + lines.join("\n") : lines[0]].filter(Boolean).join("\n") };
      } catch {
        signal?.throwIfAborted();
        base = { ...base, preparationWarning: "referenced_message_unavailable" };
      }
    }
    if (!this.attachmentCache || !candidates.length) return base;
    const attachments: NonNullable<IncomingMessage["attachments"]> = [];
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const { sourceMessageId } = candidate;
      try {
        const cached = await this.attachmentCache.get(`${this.config.appId}\0${sourceMessageId}\0${candidate.key}`, candidate.name, async (stop) => {
          const resource = await this.downloadResource(sourceMessageId, candidate.key, candidate.apiType, stop);
          const length = Number(resource.headers?.["content-length"] ?? resource.headers?.["Content-Length"]);
          const stream: Readable = resource.getReadableStream();
          if (length > MAX_ATTACHMENT_BYTES) {
            stream.destroy();
            throw new Error("Referenced resource is larger than 100 MB");
          }
          return stream;
        }, signal);
        attachments.push({ status: "ready", type: candidate.type, ...cached, sourceMessageId });
      } catch {
        signal?.throwIfAborted();
        attachments.push({ status: "failed", type: candidate.type, name: candidate.name, sourceMessageId, error: "download_failed" });
      }
    }
    return { ...base, attachments };
  }

  async sendCard(chatId: string, value: object, replyTo?: string, beforeSend?: BeforeSend): Promise<string> {
    // Lark uses uuid for idempotency. Keep it stable across retries of this one send.
    const data = { msg_type: "interactive", content: JSON.stringify(value), uuid: randomUUID() };
    const response = replyTo
      ? await this.request(() => this.client.im.v1.message.reply({ data, path: { message_id: replyTo } }), { beforeSend })
      : await this.request(() => this.client.im.v1.message.create({ data: { ...data, receive_id: chatId }, params: { receive_id_type: "chat_id" } }), { beforeSend });
    const messageId = response?.data?.message_id;
    if (typeof messageId !== "string" || !messageId) throw this.failure();
    return messageId;
  }

  async updateCard(messageId: string, value: object): Promise<void> {
    await this.request(() => this.client.im.v1.message.patch({
      path: { message_id: messageId }, data: { content: JSON.stringify(value) },
    }), { kind: "card-update" });
  }

  private ready(): void {
    if (this._state !== "starting") return;
    this._state = "connected";
    this.settleStart();
  }

  private connectionFailed(): void {
    if (this._state === "stopped") return;
    const message = "Lark 连接失败，请检查网络与应用配置。";
    if (this._state === "starting") this.failStart(message);
    else {
      const notify = this.onDisconnect;
      void this.stop();
      this.report(message);
      notify?.();
    }
  }

  private failStart(reason: string | PermissionPolicyError): void {
    if (this._state !== "starting") return;
    const error = typeof reason === "string" ? new Error(reason) : reason;
    this._state = "stopped";
    this.onMessage = undefined;
    this.onDisconnect = undefined;
    const pending = this.pendingStart;
    this.pendingStart = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.close();
    this.report(error.message);
  }

  private settleStart(): void {
    const pending = this.pendingStart;
    this.pendingStart = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve();
    }
  }

  private close(): void {
    try { this.ws.close({ force: true }); }
    catch (_error) { this.report("无法关闭 Lark 连接，请检查监听会话。"); }
  }

  private async cardAction(value: unknown): Promise<void> {
    const event = value as any;
    const messageId = event?.context?.open_message_id ?? event?.open_message_id ?? event?.message_id;
    const chatId = event?.context?.open_chat_id ?? event?.open_chat_id ?? event?.chat_id;
    const operatorId = event?.operator?.open_id;
    if (typeof messageId !== "string" || typeof chatId !== "string" || !this.onCardAction) return;
    try { await this.onCardAction(messageId, chatId, typeof operatorId === "string" ? operatorId : undefined, event?.action?.value); }
    catch { this.report("Lark card action handler failed"); }
  }

  private async receive(value: unknown): Promise<void> {
    const event = value as any;
    const message = event?.message;
    if (event?.sender?.sender_type !== "user") return undefined;
    if (!["p2p", "group"].includes(message?.chat_type)) return undefined;
    if (typeof message?.message_id !== "string" || typeof message?.chat_id !== "string") return undefined;
    const userId = event.sender.sender_id?.open_id;
    if (typeof userId !== "string" || !userId) return undefined;
    debugLog("incoming", {
      messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type,
      messageType: message.message_type, parentId: message.parent_id, content: message.content,
    });
    const group = message.chat_type === "group";

    // Decide whether the message is addressed to this bot before judging its
    // content: an unsupported message in a group we merely sit in stays silent,
    // but one aimed at us must never disappear without an answer.
    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    const botMentions = this.botOpenId ? mentions.filter((mention: any) => mention?.id?.open_id === this.botOpenId) : [];
    if (group && !botMentions.length) {
      if (!this.botOpenId) this.report("Lark bot identity is unknown, so group mentions cannot be matched");
      return;
    }
    // Strip whole bot tokens in both DMs and groups without eating the prefix
    // of another mention (e.g. @_user_1 vs @_user_10) or changing human tokens.
    const botKeys = new Set(botMentions.map((mention: any) => mention.key));
    const stripBot = (text: string) => text.replace(/@_user_\d+/g, key => botKeys.has(key) ? "" : key).trim();

    // Addressed but unusable: hand it on anyway, carrying the reason. The
    // controller answers it only after authorization, ignoring unknown senders.
    const deliver = (text: string, unsupported: NonNullable<IncomingMessage["unsupported"]>) =>
      this.dispatch(message, userId, text, { unsupported });
    if (message.message_type === "merge_forward") return this.dispatch(message, userId, "", { mergedForward: true });
    if (!["file", "image", "audio", "media", "video", "text", "post", "interactive"].includes(message.message_type)) return deliver(`(${message.message_type})`, "message_type");
    let content: unknown;
    try { content = JSON.parse(message.content); } catch { return deliver("(unparsable)", "content"); }
    let parsed: { text: string; resources: ReferencedResource[]; commandText?: string };
    try {
      if (message.message_type === "interactive") {
        const quotedText = quotedMessageText(content);
        return quotedText ? this.dispatch(message, userId, "", { quotedText }) : deliver("(interactive)", "content");
      }
      if (message.message_type !== "text" && message.message_type !== "post") {
        const resources = referencedResources(message.message_type, content);
        if (!resources.length) return deliver(`(${message.message_type})`, "message_type");
        // The controller resolves these only after authorization. Never use a filename as a prompt.
        return this.dispatch(message, userId, "", { resources });
      }
      parsed = message.message_type === "post" ? parsePost(content) : parseText(content);
    } catch (error) {
      // Parsing must never turn a received event into a silent drop.
      debugLog("parse-error", { messageId: message.message_id, messageType: message.message_type,
        error: error instanceof Error ? error.message : String(error) });
      return deliver("(message content could not be parsed)", "content");
    }
    debugLog("parsed", { messageId: message.message_id, text: parsed.text, resources: parsed.resources });
    const text = stripBot(parsed.text);
    if (!text && !parsed.resources.length) {
      // An addressed post was received, but its payload shape is unsupported.
      // Report that explicitly instead of misleading the user with the empty-mention hint.
      return message.message_type === "post"
        ? deliver("(post content unavailable)", "content")
        : deliver("(empty)", "empty_text");
    }
    return this.dispatch(message, userId, text, {
      resources: parsed.resources,
      ...(parsed.commandText !== undefined ? { commandText: stripBot(parsed.commandText) } : {}),
      ...managementFields(message, content, this.botOpenId),
    });
  }

  private async dispatch(message: any, userId: string, text: string,
    { resources = [], ...fields }: Pick<IncomingMessage, "unsupported" | "mergedForward" | "quotedText" | "commandText" | "managementText" | "mentionedUsers"> &
      { resources?: ReferencedResource[] }): Promise<void> {
    // The SDK only hands over an event across a live connection, so what
    // matters is whether this transport was stopped, not which phase of the
    // connection lifecycle a status flag happens to hold.
    if (this._state === "stopped" || !this.onMessage) return;
    try {
      await this.onMessage({ id: message.message_id, userId, chatId: message.chat_id, text,
        ...fields,
        ...(resources.length ? { resourceReferences: resources } : {}),
        ...(typeof message.parent_id === "string" && message.parent_id ? { parentMessageId: message.parent_id } : {}),
        ...(message.chat_type === "group" ? { chatType: "group" as const, mentionedBot: true } : {}) });
    } catch (_error) { this.report("Lark message handler failed"); }
  }

  private async downloadResource(messageId: string, fileKey: string, type: "file" | "image", signal?: AbortSignal): Promise<any> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      signal?.throwIfAborted();
      try {
        const response = await this.client.im.v1.messageResource.get({
          path: { message_id: messageId, file_key: fileKey }, params: { type },
        });
        if (response && typeof response.getReadableStream === "function") return response;
      } catch { /* bounded retry below */ }
      if (attempt < MAX_ATTEMPTS - 1) await delay(attempt);
    }
    throw this.failure();
  }

  private async request(operation: () => Promise<any>, { kind, signal, beforeSend }: { kind?: "card-update" | "card-create"; signal?: AbortSignal; beforeSend?: BeforeSend } = {}): Promise<any> {
    const denied = (code: unknown) => {
      if (kind !== "card-create" || Number(code) !== 99991672) return false;
      const notify = !this.cardKitRetryAt;
      this.cardKitRetryAt = Date.now() + 60_000;
      if (notify) this.onCardKitDenied?.();
      return true;
    };
    const limited = (code: unknown) => kind === "card-update" && [230429, 230020, 99991400].includes(Number(code));
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let response: any;
      if (beforeSend) await beforeSend();
      signal?.throwIfAborted();
      try { response = signal ? await waitForSdk(operation(), signal) : await operation(); }
      catch (error) {
        signal?.throwIfAborted();
        if (error instanceof PermissionPolicyError) throw error;
        const http = (error as any)?.response;
        if (denied(http?.data?.code)) return undefined;
        if (limited(http?.data?.code) || (kind === "card-update" && http?.status === 429)) throw new CardUpdateRateLimit();
        if (attempt === MAX_ATTEMPTS - 1) throw this.failure(undefined, error);
        await delay(attempt, signal);
        continue;
      }
      if (response?.code === 0) return response;
      if (denied(response?.code)) return undefined;
      if (limited(response?.code)) throw new CardUpdateRateLimit(); // scheduler backs off; HTTP layer logged the response
      // Generated SDK methods may swallow an HTTP exception and return undefined.
      // Treat that as a transport failure rather than a non-retryable business code.
      if ((response != null && !RETRYABLE_CODES.has(response.code)) || attempt === MAX_ATTEMPTS - 1) throw this.failure(response);
      await delay(attempt, signal);
    }
    throw this.failure();
  }

  private failure(response?: any, cause?: unknown): Error {
    const diagnostic = {
      response,
      status: (cause as any)?.response?.status,
      headers: (cause as any)?.response?.headers,
      responseData: (cause as any)?.response?.data,
      errorName: cause instanceof Error ? cause.name : undefined,
      errorMessage: cause instanceof Error ? cause.message : undefined,
      errorCode: (cause as any)?.code,
    };
    debugLog("api-failure", diagnostic);
    const message = "Lark 接口请求失败，请检查网络与应用权限。";
    this.report(message);
    return new Error(message);
  }

  private report(message: string): void {
    // Never expose SDK errors: they may include request details or credentials.
    try { this.onError(new Error(message)); } catch { /* reporting must not break transport */ }
  }
}

function boundedHttp(http: LarkSdk["defaultHttpInstance"], domain: string,
  startupPolicyError: () => PermissionPolicyError | undefined): LarkSdk["defaultHttpInstance"] | undefined {
  if (!http) return undefined; // enables minimal SDK test doubles
  const primaryEndpoint = `${domain}/callback/ws/endpoint`;
  const fallbackEndpoint = `${domain === "https://open.larksuite.com" ? "https://open.feishu.cn" : "https://open.larksuite.com"}/callback/ws/endpoint`;
  let wsEndpoint = primaryEndpoint;
  const options = (value: Record<string, unknown> = {}) => {
    const maximum = typeof value.url === "string" && value.url.endsWith("/im/v1/files") && value.method === "POST" ? 60_000 : API_TIMEOUT_MS;
    return { ...value, timeout: Math.min(Number(value.timeout) || maximum, maximum) };
  };
  const invoke = async (method: (...args: any[]) => any, args: unknown[], request: Record<string, unknown>) => {
    // The SDK resolves business errors on 2xx but rejects HTTP errors with an Axios response.
    const checkTokenPolicy = (code: unknown) => {
      if (code !== 21001 || request.method !== "POST" || request.url !== `${domain}/open-apis/auth/v3/tenant_access_token/internal`) return;
      const policyError = startupPolicyError();
      if (policyError) throw policyError;
    };
    let response;
    try {
      response = await method.apply(http, args);
    } catch (error) {
      const failure = error as any;
      checkTokenPolicy(failure?.response?.data?.code);
      // Preserve the full response JSON, not the Axios request/config object.
      debugLog("api-http-failure", { ...request, status: failure?.response?.status,
        headers: failure?.response?.headers, response: failure?.response?.data,
        errorMessage: error instanceof Error ? error.message : String(error), errorCode: failure?.code });
      throw error;
    }
    checkTokenPolicy(response?.code);
    if (response?.code != null && response.code !== 0) debugLog("api-http-failure", { ...request, response });
    return response;
  };
  // Tenant token exchange calls HttpInstance.post(), whereas generated OpenAPI
  // methods call request(). Proxy both forms without changing SDK internals.
  return new Proxy(http, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (typeof method !== "function") return method;
      if (key === "request") return async (value: Record<string, unknown>) => {
        const request = (url: unknown) => invoke(method, [options({ ...value, url })], { method: value.method, url });
        if (value.url !== primaryEndpoint) return request(value.url);
        const result = await request(wsEndpoint);
        // Retry only an explicit region mismatch, never auth/network errors or ordinary API calls.
        if (result?.code !== 1000040351 || wsEndpoint !== primaryEndpoint) return result;
        const fallback = await request(fallbackEndpoint);
        if (fallback?.code === 0) wsEndpoint = fallbackEndpoint;
        return fallback;
      };
      if (key === "get" || key === "delete" || key === "head" || key === "options") {
        return (url: string, value?: Record<string, unknown>) => invoke(method, [url, options(value)], { method: key.toUpperCase(), url });
      }
      if (key === "post" || key === "put" || key === "patch") {
        return (url: string, data?: unknown, value?: Record<string, unknown>) => invoke(method, [url, data, options(value)], { method: key.toUpperCase(), url });
      }
      return method.bind(target);
    },
  }) as LarkSdk["defaultHttpInstance"];
}

// Generated SDK endpoints cannot cancel an in-flight request. Ignore late results.
async function waitForSdk<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([pending, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

function delay(attempt: number, signal?: AbortSignal): Promise<void> {
  return sleep(100 * (attempt + 1), undefined, { signal });
}

type ReferencedResource = NonNullable<IncomingMessage["resourceReferences"]>[number];

/**
 * Only direct text can carry management input. Match the original, unstripped
 * body one-to-one with event mentions; a literal @user or a pasted @_user_N
 * must never stand in for a real mention. IDs follow text order, not SDK order.
 */
function managementFields(message: any, content: unknown, botId?: string): Pick<IncomingMessage, "managementText" | "mentionedUsers"> {
  if (!botId || message.message_type !== "text" || message.parent_id || message.root_id || message.thread_id ||
      !content || typeof content !== "object" || !("text" in content) || typeof content.text !== "string" ||
      Object.keys(content).length !== 1) return {};
  const { mentions = [] } = message;
  if (!Array.isArray(mentions)) return {};
  const pending = new Map<string, string>();
  const ids = new Set<string>();
  for (const mention of mentions) {
    const key = mention?.key, id = mention?.id?.open_id;
    if (typeof key !== "string" || !/^@_user_\d+$/.test(key) || pending.has(key) ||
        typeof id !== "string" || !/^ou_[A-Za-z0-9_-]+$/.test(id) || ids.has(id)) return {};
    if (id !== botId && mention.mentioned_type !== undefined && mention.mentioned_type !== "user") return {};
    pending.set(key, id);
    ids.add(id);
  }

  const mentionedUsers: string[] = [];
  let valid = true;
  const managementText = content.text.replace(/@_user_\d+(?!\w)|@/g, key => {
    const id = pending.get(key);
    if (!id) { valid = false; return key; }
    pending.delete(key);
    if (id === botId) return " ";
    mentionedUsers.push(id);
    return "@user";
  }).trim();
  if (!valid || pending.size || !managementText) return {};
  return { managementText, ...(mentionedUsers.length ? { mentionedUsers } : {}) };
}

function parseText(value: unknown): { text: string; resources: ReferencedResource[] } {
  const text = value && typeof value === "object" && typeof (value as any).text === "string" ? (value as any).text : "";
  return { text, resources: [] };
}

function parsePost(value: unknown): { text: string; resources: ReferencedResource[]; commandText: string } {
  const root = value && typeof value === "object" && !Array.isArray(value) ? value as any : {};
  // Feishu sends either a locale wrapper (zh_cn/en_us) or a flat post object.
  const locale = root.zh_cn ?? root.en_us ?? root.ja_jp ?? (Array.isArray(root.content) ? root :
    Object.values(root).find((item: any) => item && typeof item === "object" && Array.isArray(item.content)));
  const blocks = locale && Array.isArray(locale.content) ? locale.content : [];
  const lines: string[] = [], plainLines: string[] = [], resources: ReferencedResource[] = [];
  if (typeof locale?.title === "string" && locale.title) { lines.push(locale.title); plainLines.push(locale.title); }
  for (const block of blocks) {
    if (!Array.isArray(block)) continue;
    const parts: string[] = [], plainParts: string[] = [];
    for (const item of block) {
      if (!item || typeof item !== "object") continue;
      if (item.tag === "a" || typeof item.text === "string") {
        const label = linkedText(typeof item.text === "string" ? item.text : "", item.href);
        parts.push(label); plainParts.push(label);
      }
      else if (item.tag === "img" && typeof item.image_key === "string") {
        resources.push({ key: item.image_key, name: "image.bin", type: "image", apiType: "image" }); parts.push("[图片]");
      } else if ((item.tag === "media" || item.tag === "file") && typeof item.file_key === "string") {
        const name = typeof item.file_name === "string" && item.file_name ? item.file_name : "attachment.bin";
        resources.push({ key: item.file_key, name, type: "file", apiType: "file" }); parts.push(`[文件: ${name}]`);
      }
    }
    if (parts.join("")) lines.push(parts.join(""));
    if (plainParts.join("")) plainLines.push(plainParts.join(""));
  }
  // Newer Feishu clients put uploaded files beside content rather than inside a
  // rich-text block. They are still part of this one post request.
  const files = Array.isArray(root.files) ? root.files : [];
  for (const file of files) {
    if (typeof file?.file_key !== "string" || !file.file_key) continue;
    const name = typeof file.file_name === "string" && file.file_name ? file.file_name : "attachment.bin";
    resources.push({ key: file.file_key, name, type: "file", apiType: "file" });
  }
  return { text: lines.join("\n"), resources, commandText: plainLines.join("\n") };
}

function referencedResources(messageType: unknown, value: unknown): ReferencedResource[] {
  const content = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const validKey = (key: unknown): key is string => typeof key === "string" && key.length <= 4096 && /^\S+$/.test(key);
  const suppliedName = typeof content.file_name === "string" && content.file_name ? content.file_name : undefined;
  switch (messageType) {
    case "file":
      return validKey(content.file_key) ? [{ key: content.file_key, name: suppliedName ?? "attachment.bin", type: "file", apiType: "file" }] : [];
    case "image":
      return validKey(content.image_key) ? [{ key: content.image_key, name: "image.bin", type: "image", apiType: "image" }] : [];
    case "audio":
      return validKey(content.file_key) ? [{ key: content.file_key, name: suppliedName ?? "audio.opus", type: "audio", apiType: "file" }] : [];
    case "media":
    case "video":
      return validKey(content.file_key) ? [{ key: content.file_key, name: suppliedName ?? "video.mp4", type: "video", apiType: "file" }] : [];
    default:
      return [];
  }
}

function linkedText(label: string, url: unknown): string {
  if (typeof url !== "string" || !/^https?:\/\/\S+$/i.test(url)) return label;
  return label && label !== url ? label + " (" + url + ")" : url;
}

function quotedMessageText(value: unknown): string | undefined {
  const text = (node: any): string[] => {
    if (Array.isArray(node)) return node.flatMap(text);
    if (!node || typeof node !== "object") return [];
    // Traverse visible fields only: never include callback values or hidden metadata.
    const label = typeof node.text === "string" ? node.text : typeof node.content === "string" ? node.content : "";
    const visible = Object.entries(node)
      .filter(([key]) => ["elements", "body", "header", "title", "text", "columns", "fields", "actions"].includes(key))
      .flatMap(([key, child]) => key === "title" && typeof child === "string" ? [child] : text(child));
    const url = node.href ?? (node.tag === "button" ? node.url ?? node.multi_url?.url : undefined);
    const line = linkedText(label || (url ? visible.join(" ") : ""), url);
    return line ? [line] : visible;
  };
  const result = text(value).join("\n").trim();
  return result || undefined;
}

function card(text: string, element_id?: string): object {
  return {
    schema: "2.0", config: { width_mode: "fill", streaming_mode: element_id ? true : undefined },
    body: { elements: [{ tag: "markdown", element_id, content: cardMarkdown(text) }] },
  };
}

/**
 * Card markdown reads ![alt](target) as an uploaded image key; any other target
 * (a local path or URL) rejects the whole card with 200570. Degrade those to text
 * or a link, leaving fenced code untouched.
 */
export function cardMarkdown(text: string): string {
  return text.split(/(```[\s\S]*?(?:```|$))/).map((part, index) => index % 2 ? part : part.replace(
    /!\[([^\]\n]*)\]\(([^)\n]*)\)/g, (match, alt: string, inner: string) => {
      const target = inner.trim().replace(/\s+"[^"]*"$/, "");
      if (/^img_[\w-]+$/.test(target)) return match;
      const label = alt.trim() || "图片";
      return /^https?:\/\//i.test(target) ? `[${label}](${target})` : `🖼️ ${label}（${target}）`;
    })).join("");
}
