import { createConnection, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerPushTools } from "./push-tools.ts";
import { botBadge, MAX_PROMPT_BYTES, type WorkerEvent, type WorkerRequest, type WorkerResponse } from "./types.ts";

const inputType = "lark";
const MAX_FRAME_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
type ResumeRequest = { action: "resume"; token: string; text: string };

function isCommentary(signature: unknown): boolean {
  if (typeof signature !== "string" || !signature.startsWith("{")) return false;
  try {
    const meta = JSON.parse(signature);
    return meta.v === 1 && typeof meta.id === "string" && meta.phase === "commentary";
  } catch { return false; }
}

function textFrom(message: { content: unknown }, commentary?: string[]): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  let body = "";
  for (const part of message.content) {
    if (part?.type !== "text" || typeof part.text !== "string") continue;
    if (commentary && isCommentary(part.textSignature)) {
      if (part.text.trim()) commentary.push(part.text);
    } else body += part.text;
  }
  return body;
}

/** A chat-bound bridge, not a task scheduler. Pi owns execution and follow-up queuing. */
export default function larkWorkerExtension(pi: ExtensionAPI): void {
  const socketPath = process.env.PI_LARK_SOCKET;
  const runId = process.env.PI_LARK_RUN_ID;
  const token = process.env.PI_LARK_TOKEN;
  let socket: Socket | undefined, ctx: ExtensionContext | undefined, buffer = "";
  let stopping = false, forwardReply = false, outputOpen = false, text = "";
  let textTimer: NodeJS.Timeout | undefined, queuedText: string | undefined;
  const requests = new Map<string, (response: WorkerResponse) => void>();
  const send = (message: object): void => {
    if (socket && !socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify(message)}\n`);
  };
  let deliveryId: string | undefined;
  let activeInput: string | undefined;
  let localInput = false;
  let continuations = new AbortController();
  let inputRevision = 0;
  const release = () => {
    inputRevision++;
    activeInput = undefined;
    if (deliveryId) send({ type: "release", id: deliveryId });
    deliveryId = undefined;
  };
  const request = (payload: WorkerRequest<{ deliveryId: string }> | ResumeRequest, signal?: AbortSignal): Promise<WorkerResponse> => new Promise((resolve) => {
    if (stopping || !socket || socket.destroyed || socket.writableEnded) {
      resolve({ ok: false, text: "与 Lark 控制端的连接不可用。" }); return;
    }
    const id = randomBytes(12).toString("hex");
    const cancel = () => {
      send({ type: "cancel", id });
      const reason = signal?.aborted ? "已中断。" : "Lark 控制端超时未响应。";
      requests.get(id)?.({ ok: false, text: payload.action === "reply" ? reason + "发送结果不明，请核实，勿自动重发。" : reason });
      requests.delete(id);
    };
    const timeout = payload.action === "workspace" ? 24 * 60_000
      : payload.action === "reply" && payload.path ? 300_000
      : payload.action === "reply" || payload.action === "resume" || (payload.action === "admin-dm" && payload.preview) ? 150_000 : REQUEST_TIMEOUT_MS;
    const timer = setTimeout(cancel, timeout);
    requests.set(id, (response) => {
      clearTimeout(timer); signal?.removeEventListener("abort", cancel); resolve(response);
    });
    signal?.addEventListener("abort", cancel, { once: true });
    send({ type: "request", id, ...payload });
  });
  const cleanup = (): void => {
    stopping = true; continuations.abort(); clearTimeout(textTimer); queuedText = undefined;
    for (const resolve of requests.values()) resolve({ ok: false, text: "Lark 会话正在关闭。" });
    requests.clear();
  };
  const shutdown = (): void => {
    if (stopping) return;
    cleanup();
    if (process.env.PI_LARK_WORKER === "1") setTimeout(() => process.exit(0), 5000).unref();
    void Promise.resolve(ctx?.abort()).catch(() => {}).finally(() => ctx?.shutdown());
  };
  const discardText = () => { clearTimeout(textTimer); textTimer = undefined; queuedText = undefined; };
  const flushText = (): void => {
    clearTimeout(textTimer); textTimer = undefined;
    if (queuedText === undefined || stopping) return;
    if (socket && socket.writableLength > 256 * 1024) {
      textTimer = setTimeout(flushText, 150); return;
    }
    outputOpen = true;
    send({ type: "text", text: queuedText }); queuedText = undefined;
  };
  const emit = (event: WorkerEvent): void => {
    if (!forwardReply || stopping) return;
    if (event.type === "text") {
      queuedText = event.text;
      if (!textTimer) textTimer = setTimeout(flushText, 150);
    } else {
      outputOpen = event.type !== "done";
      if (event.type === "done") discardText();
      send(event);
    }
  };
  const receive = (chunk: string): void => {
    if (stopping) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) { socket?.destroy(); return; }
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let message: any;
      try { message = JSON.parse(line); } catch { socket?.destroy(); return; }
      if (message?.type === "response" && typeof message.id === "string") {
        const resolve = requests.get(message.id);
        if (resolve) {
          requests.delete(message.id);
          resolve({ ok: message.ok === true, text: typeof message.text === "string" ? message.text : "" });
        }
        continue;
      }
      if (!ctx || typeof message?.id !== "string" || !message.id) { socket?.destroy(); return; }
      if (message.type === "abort") {
        // This is Pi's abort, not cancellation of a Lark-owned job/queue.
        continuations.abort();
        continuations = new AbortController();
        release();
        try { ctx.abort(); send({ type: "accepted", id: message.id }); }
        catch { send({ type: "rejected", id: message.id }); }
        continue;
      }
      if (message.type !== "prompt" || typeof message.text !== "string" || !message.text.trim() || Buffer.byteLength(message.text) > MAX_PROMPT_BYTES) {
        socket?.destroy(); return;
      }
      try {
        // Carry the sender with each queued input, never as mutable chat-wide state.
        const { sender } = message;
        const content = sender
          ? `From \`${sender.userId}\` · ${sender.chatType === "group" ? "Group" : "DM"} \`${sender.chatId}\`\n\n${message.text}`
          : message.text;
        pi.sendMessage({ customType: inputType, content, display: true,
          ...(sender ? { details: { deliveryId: message.id, userText: message.userText } } : {}) }, { triggerTurn: true, deliverAs: "followUp" });
        // Only confirms handoff to Pi, never model completion. Do not retry an
        // uncertain delivery: Pi may have already queued or executed it.
        send({ type: "accepted", id: message.id });
      } catch { send({ type: "rejected", id: message.id }); }
    }
  };

  if (socketPath) pi.registerTool({
    name: "lark",
    label: "Lark Workspace",
    description: "Lark CLI argv; discover via --help, schema or skills read. Default bot. For personal data use minimal userScopes in DM, not --as. Primary +agenda uses personal OAuth. Omit --yes; high-risk writes await the sender’s card confirmation.",
    parameters: Type.Object({
      args: Type.Array(Type.String(), { minItems: 1 }),
      userScopes: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 12 })),
    }),
    execute: async (_id, { args, userScopes }, signal) => {
      signal?.throwIfAborted();
      if (!forwardReply || !deliveryId) throw new Error("工作区工具仅可用于当前飞书消息。");
      const response = await request({ action: "workspace", deliveryId, args, userScopes }, signal);
      if (!response.ok) throw new Error(response.text);
      return { content: [{ type: "text", text: response.text }], details: {} };
    },
  });
  if (socketPath) registerPushTools(pi, {
    push: (value) => request({ action: "push", text: value }),
    async reply(message, signal) {
      if (forwardReply && message.text !== undefined)
        throw new Error("本回合文字会自动回复，请直接回答。若需附件，请仅发送文件。此次未发送任何内容。");
      const revision = inputRevision;
      if (localInput) {
        const preview = [message.text, message.path && "文件：" + message.path].filter(Boolean).join("\n");
        if (!await ctx?.ui.confirm("发送到此标签页绑定的飞书聊天？", preview, { signal }))
          throw new Error("未确认，不发送本机内容。");
      }
      signal?.throwIfAborted();
      if (revision !== inputRevision) throw new Error("当前输入已切换，未发送。");
      return request({ action: "reply", ...message, deliveryId }, signal);
    },
  });
  pi.on("session_start", (_event, eventCtx) => {
    ctx = eventCtx;
    ctx.ui.setStatus("lark", botBadge("🐣", process.env.PI_LARK_BRAND));
    if (!socketPath || !runId || !token) {
      ctx.ui.notify("Lark 会话未配置本机通信连接，请重新打开会话。", "error"); ctx.shutdown(); return;
    }
    if (process.env.PI_LARK_ADMIN_DM === "1") {
      // Generic session entrance. Bind the request before any asynchronous
      // authorization. A deferred sink never inherits tool or sender rights.
      pi.events.emit("pi:session-entry", {
        ctx: eventCtx,
        current() {
          const id = deliveryId;
          const input = activeInput;
          if (input === undefined || !forwardReply || !id) throw Error("仅可在当前管理员私聊中使用。");
          function check() {
            if (id !== deliveryId || stopping || !forwardReply)
              throw Error("当前私聊回合已结束。");
          }
          return {
            input, signal: continuations.signal,
            async authorize(preview?: string, signal?: AbortSignal) {
              check();
              signal?.throwIfAborted();
              const result = await request({ action: "admin-dm", deliveryId: id, preview }, signal);
              signal?.throwIfAborted();
              check();
              if (!result.ok) throw Error(result.text);
            },
            defer() {
              check();
              const token = randomBytes(16).toString("hex");
              send({ type: "defer", id: token, deliveryId: id });
              return async (text: string, signal: AbortSignal) => {
                signal.throwIfAborted();
                const result = await request({ action: "resume", token, text }, signal);
                if (!result.ok) throw Error(result.text);
              };
            },
          };
        },
      });
    }
    socket = createConnection(socketPath); socket.setEncoding("utf8");
    socket.on("connect", () => { send({ type: "hello", runId, token }); send({ type: "ready" }); });
    socket.on("data", receive);
    socket.on("error", () => socket?.destroy()); socket.on("close", shutdown);
  });
  // Pi appends nextTurn and before_agent_start context to the initial
  // prompt batch. Only that batch, not later steering, inherits the trigger.
  let initialLarkBatch = false;
  // Pi may continue a failed or truncated attempt without another input.
  // A new input, unlike another assistant attempt, ends the previous reply.
  let pendingEnd: Extract<WorkerEvent, { type: "done" }> | undefined;
  const finishPending = () => {
    if (pendingEnd) emit(pendingEnd);
    pendingEnd = undefined;
  };
  pi.on("before_agent_start", event => {
    initialLarkBatch = event.messageType === "custom" && event.message.customType === inputType;
  });
  pi.on("message_start", (event) => {
    // Pi emits inputs here when consumed, not when queued.
    if (event.message.role === "user" || event.message.role === "custom") {
      const direct = event.message.role === "custom" && event.message.customType === inputType;
      if (!direct && event.message.role === "custom" && initialLarkBatch && forwardReply) return;
      if (event.message.role === "user") localInput = true;
      if (direct) localInput = false;
      finishPending();
      if (!direct) {
        initialLarkBatch = false;
        discardText();
        if (outputOpen) emit({ type: "done", text: "本次回复已结束。" });
      }
      release();
      if (direct && event.message.role === "custom") {
        deliveryId = (event.message.details as { deliveryId?: string } | undefined)?.deliveryId;
        // Never reconstruct authorization from rendered text, quoted posts or file names.
        const userText = (event.message.details as { userText?: unknown } | undefined)?.userText;
        activeInput = typeof userText === "string" ? userText : "";
      }
      forwardReply = direct;
      text = "";
    }
    if (event.message.role === "assistant") {
      initialLarkBatch = false;
      pendingEnd = undefined;
      text = "";
      emit({ type: "text", text });
    }
  });
  pi.on("message_update", (event) => {
    if (event.message.role === "assistant") { text = textFrom(event.message); emit({ type: "text", text }); }
  });
  pi.on("message_end", (event) => {
    if (!forwardReply || event.message.role !== "assistant") return;
    const reason = event.message.stopReason;
    if (reason === "error") {
      discardText();
      pendingEnd = { type: "done", text: "Pi 回合执行失败。", error: true };
      return;
    }
    // Pi may only attach the phase at the end of a streamed block. Close its
    // bubble exactly once, not the turn: later progress opens the next card.
    const commentary: string[] = [];
    text = textFrom(event.message, reason === "aborted" ? undefined : commentary);
    for (const note of commentary) emit({ type: "done", text: note });
    if (reason === "length") {
      pendingEnd = { type: "done", text: (text ? text + "\n\n" : "") + "⚠️ 回复达到长度限制，已截断。" };
      return;
    }
    if (commentary.length && !text.trim()) return;
    if (reason === "toolUse" || (reason !== "aborted" && event.message.content.some(part => part.type === "toolCall"))) {
      emit({ type: "text", text });
      return;
    }
    emit({ type: "done", text: reason === "aborted" ? "⏹ 已停止当前回合。" : text || "（没有文本回复）", error: false });
    forwardReply = false;
  });
  pi.on("tool_execution_start", (event) => emit({ type: "progress", text: `正在调用工具：${event.toolName}` }));
  pi.on("tool_execution_end", (event) => emit({ type: "progress", text: `${event.isError ? "工具执行失败" : "工具执行完成"}：${event.toolName}` }));
  pi.on("agent_settled", () => {
    release();
    if (pendingEnd) finishPending();
    else if (outputOpen || queuedText !== undefined) emit({ type: "done", text: text || "当前回合已结束。" });
    initialLarkBatch = false;
    localInput = false;
    forwardReply = false;
  });
  pi.on("ui_prompt_start", () => { if (outputOpen) emit({ type: "progress", text: "正在等待本地确认…" }); });
  const blockSwitch = () => {
    ctx?.ui.notify("此标签页已绑定一个 Lark 聊天。请先停止机器人，再单独管理会话历史。", "warning");
    return { cancel: true as const };
  };
  pi.on("session_before_switch", blockSwitch); pi.on("session_before_fork", blockSwitch);
  pi.on("session_shutdown", () => { ctx?.ui.setStatus("lark", undefined); cleanup(); socket?.end(); });
}
