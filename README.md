# pi-lark

[简体中文](README.zh.md)

Message the bot directly in Feishu / Lark, or `@mention` it in a group chat, to have [Pi](https://pi.dev) work inside your local project. Replies go back to the originating chat without hijacking your main local Pi session.

> **Only authorize people you trust with your local OS account.** Each chat gets its own conversation history, but there is **no sandbox**. Any authorized user can ask Pi to run shell commands, edit files, and read files or credentials accessible to the same OS user. Verify every member before authorizing an entire group.

## Quick start

Requires Node.js 22+, Pi with a configured model, and [herdr](https://herdr.dev). Install inside a trusted target project:

```sh
pi install --local git:github.com/norepfy/pi-lark
```

Or install from a local checkout (choose one), replacing the path with the real absolute path:

```sh
cd /absolute/path/to/pi-lark
npm ci --omit=dev --omit=peer
cd /absolute/path/to/target-project
pi install -l /absolute/path/to/pi-lark
```

Start an interactive Pi session in `herdr` from the target project and trust the project (if Pi is already running, run `/reload` first). In the local terminal, enter **配置 Lark Bot** or `/lark link` and scan the QR code to bind the admin. Once permissions, event subscriptions, and app publishing are complete, trusted projects with a bound admin listen automatically. See [initial setup](SETUP.md).

## Daily use

- **Direct messages & groups:** Each DM user and each group gets its own Pi session and `herdr` tab. Authorized members in the same group share context while Pi distinguishes who spoke. Always `@mention` the current bot in groups—even for admins and after group-wide authorization.
- **Workspace:** Ask the bot to summarize a shared document, or DM “What meetings do I have tomorrow?” Primary agenda lookups use your personal identity, not the bot’s calendar. The official `lark-cli` downloads via npm on first use without touching local CLI logins. Bot identity is the default and the only option in groups. For personal access the bot sends an official link to your DM. Approve on your phone with the same account; the task resumes while Pi remains online. Use `/stop` to cancel or ask again after expiry or denial. App permissions may need admin approval and publication; share resources with the acting identity.
- **Files and operations:** Relative downloads remain under `.pi/lark/downloads/` in the project. Ask Pi to send them back and remove them when no longer needed. Drive deletion verifies the name, type and ID of one file or folder (including its contents). Other CLI confirmation challenges and calendar event deletions show the complete arguments and acting identity. Group cards are visible to the group; use DMs for sensitive tasks. Only the requester can confirm or cancel on the original card within two minutes. Neither text nor OAuth is confirmation. Operations that cannot be verified or displayed in full, or require indirect input, are refused.
- **Personal authorization:** Only approve your own requests. Never forward the link. Matching requests reuse valid in-memory tokens. Restart, access removal or `/new` clears these tokens without revoking consent on Lark. Results may enter local chat history; sessions under the same OS account are not sandboxed.
- **Permissions:** Only the admin can grant or revoke individual or group-wide access. Send plain text such as `@bot 授权 @Alice 使用你` in a group (pick both `@mentions` from the client). Group-wide authorization applies only to that group.
- **Conversations & files:** Use `/new` to reset, `/stop` to interrupt, and `/model` to view or switch models. Send images or files directly, or reply to an attachment with instructions; you can also ask Pi to send a specific file back to the chat.
- **Incoming media:** Rich links, videos, readable card text and merged forwards (up to 100 messages and 10 attachments) are supported. Groups still require a bot mention; reply to a message with your request.
- **Voice:** Automatic transcription is off by default. Before starting the controller Pi, an admin can set `PI_LARK_TRANSCRIBE` to the absolute path of the trusted `skills/transcribe/scripts/transcribe` executable. It requires Python 3, ffmpeg and libopus and **sends audio to Doubao cloud**. Get participants’ consent first. Only authorized direct voice notes are automatically transcribed. Transcripts are ordinary conversation, never management or slash commands. Quoted and forwarded audio remain attachments.
- **Progress:** Each public update explicitly marked `commentary` stays in the original chat as a separate message. Later progress and the final answer do not overwrite it. Tool status and streaming text update in place. Model thinking and raw tool outputs are not forwarded. Only Lark input enables automatic forwarding. Local input, separate collaboration turns and background continuations do not inherit it. Extension context injected at Lark startup before the first assistant message, including simultaneous custom steering, is part of that request and may influence the reply. After upgrading, run `/lark link` with the same bot to grant `cardkit:card:write`. Without it, replies fall back to ordinary cards with a local notice on first denial.
- **Notifications:** The admin can send `以后把消息推送到这里` in the target chat (`@mention` the bot first in groups). Each project has one proactive push target; changing it does not reroute normal replies.

Run `/lark` locally to check connection status and `/lark push` to inspect the push target. To disable, turn off the extension in `pi config` and run `/reload` (or exit) in every open Pi session for that project. Do not listen with the same app from multiple machines or projects at the same time. Credentials and chat transcripts are stored in plaintext under `.pi/lark/` in the project—do not share or commit them.

See [authorization examples, custom commands, and troubleshooting](SETUP.md#授权与推送). Custom commands must not reuse built-in command names (case-insensitive). `/new` resets history only when sent alone, with no arguments, quotes, or attachments.

Proactive pushes are capped at 64,000 UTF-8 bytes per send. The bot splits by size and Markdown table count into at most four cards and warns if content is truncated.
