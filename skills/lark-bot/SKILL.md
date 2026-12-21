---
name: lark-bot
description: Pi 飞书 / Lark 机器人的扫码连接、群授权、推送和自定义命令。
---

在目标项目的 herdr 交互式 Pi 中输入“配置 Lark Bot”或 `/lark-bot link`。首次扫码未识别管理员就重扫，不能在聊天中绑定。确认权限并发布后 `/lark-bot on`，用 `/lark-bot` 查看状态。

管理员单独发送普通文本，群里每次先真实 @当前机器人：
「允许本群使用你」「撤销本群授权」「授权 @张三 使用你」（选真实提及）「以后把消息推送到这里」「清除推送目标」。
整群授权仅限本群，成员共享会话和本机权限，只授权可信成员。全项目唯一推送目标不影响普通回复；本机 `/lark-bot push` 只查看。

将 `{"status":{"argv":["git","status","--short"]}}` 合并到 `.pi/lark-bot/config.json` 的 `commands`；`/status` 固定参数，不经模型。勿覆盖内置 `/new`、`/stop`、`/model`。

收不到消息：检查应用发布范围、群邀请和长连接事件 `im.message.receive_v1`；模型按钮需要 `card.action.trigger`。
