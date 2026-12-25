import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkReply, MAX_PUSH_BYTES, type ChatReply, type WorkerResponse } from "./types.ts";

/**
 * How this session reaches the bot. A worker pane holds no credentials and asks
 * the controller over IPC; the pi that hosts the controller calls it directly.
 * The tools themselves are identical either way.
 */
export interface PushToolHandlers {
  push(text: string, ctx: ExtensionContext): Promise<WorkerResponse>;
  /** Only chat-bound workers supply this; the controller resolves the destination. */
  reply?(message: ChatReply, signal?: AbortSignal): Promise<WorkerResponse>;
}

function result(response: WorkerResponse): { content: [{ type: "text"; text: string }]; details: object } {
  // Pi marks a tool result as failed only when execute throws.
  if (!response.ok) throw new Error(response.text);
  return { content: [{ type: "text", text: response.text }], details: {} };
}

export function registerPushTools(pi: ExtensionAPI, handlers: PushToolHandlers): void {
  pi.registerTool({
    name: "lark_push",
    label: "Lark Push",
    description: `Push to the project-wide Lark target (may differ from this chat). Maximum ${MAX_PUSH_BYTES} UTF-8 bytes.`,
    promptSnippet: "Post a message to the configured Lark push target chat",
    promptGuidelines: ["Use lark_push only for an explicit request to notify the project-wide target."],
    parameters: Type.Object({
      text: Type.String({ description: "Plain text to post. Write it so it makes sense to readers who cannot see this conversation." }),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      if (Buffer.byteLength(params.text) > MAX_PUSH_BYTES) throw new Error("推送内容过长，请缩短后重试。");
      return result(await handlers.push(params.text, ctx));
    },
  });

  if (handlers.reply) pi.registerTool({
    name: "lark_reply",
    label: "Reply to This Chat",
    description: "Send a requested file (30 MB max) or a later update to this bound chat. Normal chat answers are automatic: send only the file in that turn. Never relay local or unrelated content without explicit consent.",
    parameters: Type.Object({
      text: Type.Optional(Type.String({ description: "Later update, up to 12,000 UTF-8 bytes." })),
      path: Type.Optional(Type.String({ description: "Absolute or workspace-relative file path." })),
      name: Type.Optional(Type.String({ description: "Display name for the file." })),
    }, { additionalProperties: false }),
    execute: async (_id, { text, path, name }, signal) => {
      signal?.throwIfAborted();
      const message = { text, path, name };
      const error = checkReply(message);
      if (error) throw new Error(error);
      return result(await handlers.reply!(message, signal));
    },
  });
}
