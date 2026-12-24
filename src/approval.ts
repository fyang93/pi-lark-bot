import { randomUUID } from "node:crypto";
import { WorkspaceError } from "./oauth.ts";
import type { BotTransport } from "./types.ts";

const lifetime = 120_000;
type Decision = "confirm" | "cancel" | "expired" | "aborted";
interface Approval {
  chat: string;
  sender: string;
  title: string;
  details: string;
  button: string;
}

function card(request: Approval, status: string, id?: string): object {
  const plain = (content: string) => ({ tag: "plain_text", content });
  const button = (text: string, action: "confirm" | "cancel") => ({
    tag: "button", text: plain(text), type: action === "confirm" ? "danger" : "default",
    behaviors: [{ type: "callback", value: { approval: id, action } }],
  });
  return {
    schema: "2.0", config: { update_multi: true, enable_forward: false },
    header: { title: plain(request.title), template: id ? "red" : "grey" },
    body: { elements: [
      { tag: "div", text: plain(request.details) },
      { tag: "div", text: plain(status) },
      ...(id ? [button(request.button, "confirm"), button("取消", "cancel")] : []),
    ] },
  };
}

/** Only the suspended controller call holds the operation. Callbacks carry no command or credentials. */
export class ApprovalCards {
  private readonly pending = new Map<string, {
    chat: string; sender: string; message: string; decide: (decision: Decision) => void;
  }>();

  handle(message: string, chat: string, sender: string | undefined, value: unknown): boolean {
    if (!value || typeof value !== "object" || !("approval" in value)) return false;
    const { approval, action } = value as Record<string, unknown>;
    const item = typeof approval === "string" && this.pending.get(approval);
    if (item && item.message === message && item.chat === chat && item.sender === sender &&
        (action === "confirm" || action === "cancel")) item.decide(action);
    return true;
  }

  async run(transport: BotTransport, request: Approval, signal: AbortSignal,
    execute: () => Promise<{ text: string; status: string }>): Promise<string> {
    if (!transport.sendCard) throw new WorkspaceError("当前聊天无法发送确认卡片，未执行。");
    signal.throwIfAborted();
    const id = randomUUID();
    const message = await transport.sendCard(request.chat, card(request, "仅发起人可确认，2 分钟内有效。", id))
      .catch(() => { throw new WorkspaceError("确认卡片发送失败，未执行。"); });
    if (!message) throw new WorkspaceError("未收到确认卡片 ID，未执行。");
    let status = "已中断，未执行。";
    try {
      const deadline = Date.now() + lifetime;
      const decision = await new Promise<Decision>(resolve => {
        const abort = () => decide("aborted");
        const timer = setTimeout(() => decide("expired"), lifetime);
        const decide = (result: Decision) => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          resolve(Date.now() >= deadline ? "expired" : result);
        };
        this.pending.set(id, { chat: request.chat, sender: request.sender, message, decide });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
      if (decision !== "confirm") {
        if (decision === "cancel") status = "已取消，未执行。";
        if (decision === "expired") status = "确认已超时，未执行。";
        throw new WorkspaceError(status);
      }
      signal.throwIfAborted();
      status = "未能确认操作结果，请核对后再操作。";
      const result = await execute();
      status = result.status;
      return result.text;
    } finally {
      // A failed UI update cannot undo the action or make a consumed approval valid again.
      void transport.updateCard?.(message, card(request, status)).catch(() => {});
    }
  }
}
