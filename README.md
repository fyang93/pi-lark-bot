<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-lark.svg" width="96" height="96" alt="pi-lark"></a>
</p>

<h1 align="center">pi-lark</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Turn Feishu / Lark DMs and group `@mentions` into isolated local [Pi](https://pi.dev) sessions inside [herdr](https://herdr.dev). Replies return to the originating chat without touching your main local Pi session.

> **No sandbox.** Only authorize people you trust with your local OS account. Each chat gets its own history, but any authorized user can ask Pi to run shell commands, edit files, and read files or credentials accessible to the same OS user. Verify every member before authorizing an entire group.

## Quick start

Requires Node.js 22+, Pi with a configured model, and [herdr](https://herdr.dev). Install inside a trusted target project:

```sh
pi install --local npm:pi-buff-lark
```

Choose one source (Git alternative, also used by `pibuff`: `pi install --local git:github.com/norepfy/pi-lark`). Before switching sources, remove the old one first in its original scope (`pi remove --local npm:pi-buff-lark` or `pi remove --local git:github.com/norepfy/pi-lark`).

<details>
<summary>Install from a local checkout instead</summary>

Replace the paths with real absolute paths:

```sh
cd /absolute/path/to/pi-lark
npm ci --omit=dev --omit=peer
cd /absolute/path/to/target-project
pi install -l /absolute/path/to/pi-lark
```

</details>

Start an interactive Pi session in `herdr` from the target project and trust it (run `/reload` first if Pi is already open). In the local terminal, enter **配置 Lark Bot** or `/lark link` and scan the QR code to bind the admin. Once permissions, event subscriptions, and app publishing are complete, trusted projects with a bound admin listen automatically. See [initial setup](SETUP.md).

## Try it

- **DM:** “What meetings do I have tomorrow?” — primary calendar lookups use your personal identity, not the bot’s calendar.
- **DM or group:** Ask the bot to summarize a shared document, send images or files, or reply to an attachment with instructions.
- **Later replies:** “When the tests finish, send the results and report here.” Pi can use `lark_reply` after the turn ends to send text, a file, or both to this DM or group. No project push target is needed. Background events are not automatically forwarded.
- **Group access (admin only):** `@bot 授权 @Alice 使用你` — pick both `@mentions` from the client. Group-wide authorization applies only to that group.
- **Proactive notifications (admin only):** Send `以后把消息推送到这里` in the target chat (`@mention` the bot first in groups).

Always `@mention` the current bot in groups—even for admins and after group-wide authorization.

## Commands & status

| Where | Command | What it does |
| --- | --- | --- |
| Chat | `/new` | Reset conversation history (only when sent alone, with no arguments, quotes, or attachments) |
| Chat | `/stop` | Interrupt the current task or cancel a pending OAuth wait |
| Chat | `/model` | View or switch models |
| Local | `/lark` | Check connection status |
| Local | `/lark push` | Inspect the project's single proactive push target |

Custom commands must not reuse built-in command names (case-insensitive). See [authorization examples, custom commands, and troubleshooting](SETUP.md#授权与推送).

## Workspace, files & safety details

<details>
<summary>Workspace auth, confirmations, media, and progress forwarding</summary>

- **Sessions & tabs:** Each DM user and each group gets its own Pi session and `herdr` tab. Authorized members in the same group share context while Pi distinguishes who spoke.
- **Workspace CLI & identity:** The official `lark-cli` downloads via npm on first use without touching local CLI logins. Bot identity is the default and the only option in groups. For personal access, the bot sends an official link to your DM—approve on your phone with the same account while Pi stays online. Use `/stop` to cancel, or ask again after expiry or denial. App permissions may need admin approval and publication; share resources with the acting identity.
- **Personal token lifetime:** Only approve your own requests and never forward the link. Matching requests reuse valid in-memory tokens. Restart, access removal, or `/new` clears them without revoking consent on Lark. Results may enter local chat history.
- **Downloads & high-risk confirmations:** Relative downloads stay under `.pi/lark/downloads/` in the project; ask Pi to send them back and remove them when no longer needed. Drive deletion verifies the name, type, and ID of one file or folder (including its contents). Other CLI confirmation challenges and calendar event deletions show the complete arguments and acting identity. Group cards are visible to the group—use DMs for sensitive tasks. Only the requester can confirm or cancel on the original card within two minutes. Neither text nor OAuth is confirmation. Operations that cannot be verified, displayed in full, or require indirect input are refused.
- **Incoming media & voice:** Rich links, videos, readable card text, and merged forwards (up to 100 messages and 10 attachments) are supported; reply to a message with your request (still `@mention` in groups). Voice notes arrive as audio attachments without automatic transcription.
- **Progress & streaming:** Updates explicitly marked `commentary` stay as separate messages without being overwritten. Tool status and streaming text update in place; model thinking and raw tool outputs are not forwarded. Normal text answers are automatic; during those turns `lark_reply` accepts only a file. Extension context injected at Lark startup before the first assistant message (including simultaneous custom steering) belongs to that request and may influence the reply. After upgrading, run `/lark link` with the same bot to grant `cardkit:card:write`; without it, replies fall back to ordinary cards with a local notice on first denial.
- **Reply limits:** `lark_reply` replaces `lark_send_file`. Files (up to 30 MB) go first, then text (up to 12,000 UTF-8 bytes). Local conversations are not mirrored; using the tool from a local prompt requires confirmation. After a stop, session change, or revocation, proactive replies require a new authorized chat prompt. If delivery is uncertain, verify it instead of resending or falling back to `lark_push`.
- **Push limits:** Each project has one proactive push target; changing it does not reroute normal replies. Proactive pushes are capped at 64,000 UTF-8 bytes per send, split by size and Markdown table count into at most four cards, with a warning if truncated.

</details>

## Limits & disabling

- Do not listen with the same app from multiple machines or projects at the same time.
- Only version 2 of `.pi/lark/config.json` is supported. If the version is rejected, move the file to a private backup, run `/lark link`, then configure access and the push target again. No grants are imported from other files.
- Credentials and chat transcripts are stored in plaintext under `.pi/lark/` in the project—do not share or commit them.
- To disable, turn off the extension in `pi config` and run `/reload` (or exit) in every open Pi session for that project.
