import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_PUSH_BYTES, type WorkerResponse } from "./types.ts";

/**
 * How this session reaches the bot. A worker pane holds no credentials and asks
 * the controller over IPC; the pi that hosts the controller calls it directly.
 * The tools themselves are identical either way.
 */
export interface PushToolHandlers {
  push(text: string, ctx: ExtensionContext): Promise<WorkerResponse>;
  /** Only chat-bound workers supply this; the controller resolves the destination. */
  sendFile?(path: string, name?: string): Promise<WorkerResponse>;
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

  if (handlers.sendFile) pi.registerTool({
    name: "lark_send_file",
    label: "Send File to This Chat",
    description: "Send a user-selected file to this chat (max 30 MB). Use only on request; never for the global push target.",
    promptSnippet: "Send a user-selected local file to the current Feishu/Lark conversation",
    promptGuidelines: ["Use lark_send_file only for a user-selected file; claim delivery only after success."],
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path or workspace-relative path to the file the user selected." }),
      name: Type.Optional(Type.String({ description: "Optional filename shown to the recipient." })),
    }),
    execute: async (_toolCallId, params) => result(await handlers.sendFile!(params.path, params.name)),
  });
}
