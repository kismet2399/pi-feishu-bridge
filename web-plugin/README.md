# feishu-bind —— pi-web-ui 界面插件：把会话绑定到飞书群

对话页顶部「🔗 群聊」按钮 → 浮层里选群 → 绑定。绑定后该群所有 `@机器人` 都续到这条会话的上下文；
解绑后回落到该群原来的默认会话。**全程不往群里发任何提示消息。**

本目录是 `@kismet2496/pi-feishu-bridge` 仓库附带的 **pi-web-ui 插件**，与飞书桥（Pi 扩展）是两套东西：

| | 飞书桥（本仓库 `src/`） | 本插件（`web-plugin/`） |
| --- | --- | --- |
| 宿主 | Pi agent（daemon 进程） | pi-web-ui（web 进程） |
| 职责 | 飞书长连接、消息路由、**读**绑定表 | 「🔗 群聊」按钮、拉群列表、**写**绑定表 |
| 安装 | `pi install npm:@kismet2496/pi-feishu-bridge` | `pi-web-ui install kismet2399/pi-feishu-bridge/web-plugin` |

两者通过 `~/.pi/agent/feishu/binds.pi.json` 互通，**必须都装**：只装插件能绑定但群消息不会续到会话；只装飞书桥则没有按钮。

## 安装

```bash
pi-web-ui install kismet2399/pi-feishu-bridge/web-plugin
```

装完刷新浏览器。首装不需要 `--force`；升级已有的装用：

```bash
pi-web-ui install kismet2399/pi-feishu-bridge/web-plugin --force
```

`--force` 会先备份旧版本、按上次随包清单清理旧文件，保留 `storage.json` / `secrets.bin` 等状态文件。

## 前提

1. 已装 pi-web-ui（`~/.pi-web/plugins/` 存在）
2. 本机有飞书应用凭证 `~/.pi/agent/feishu/config.pi.json`（`/feishu setup` 生成）—— 缺它按钮能点但群列表拉不出来
3. 已装 `@kismet2496/pi-feishu-bridge` >= 1.0.0（绑定才会真正生效）

## 数据流

```
pi-web-ui  [🔗 群聊] 按钮 (manifest ui.chat.header)
      │  onUiAction("feishu-bind:open") → 自建浮层（client/entry.mjs）
      ▼
插件服务端 index.mjs（host.route → /plugins-api/feishu-bind/*）
      │  GET  /state   ← host.getActiveConversation（本标签页正在看的对话）
      │  GET  /chats   ← 飞书 im/v1/chats（tenant_access_token，5 分钟缓存）
      │  POST /bind    ← 前端回传 /state 里的 sessionFile（所见即所绑）
      │                → 写 ~/.pi/agent/feishu/binds.pi.json
      ▼
pi-feishu-bridge（只读 binds.pi.json，按 mtime 热加载）
      └─ 命中 binds["group:<chatId>"] → 用绑定的 sessionFile + workspace
```

## 规则

| 项 | 口径 |
| --- | --- |
| 粒度 | 群级 `group:<chatId>`（不做话题级） |
| 关系 | 默认 1 群 : 1 会话，双向冲突均 409 拒绝 |
| 切换绑定 | 群已被**别的会话**占用时，浮层可点「切换绑定」（二次确认）覆盖：原会话失去该群，本会话原有的群绑定一并解除。带 `takeover: true` 才放行，默认仍 409 |
| 生效 | 写盘即生效（桥按 mtime 热加载），无需重启 daemon |
| 群内命令 | 无（解绑只能在 pi-web-ui 里点；紧急情况直接编辑 binds.pi.json） |
| 群消息提示 | 不发 |

## 路由

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/plugins-api/feishu-bind/state` | 当前会话 + 是否已绑定 + 全部绑定 |
| GET | `/plugins-api/feishu-bind/chats` | 机器人所在群（`?refresh=1` 强制刷新） |
| POST | `/plugins-api/feishu-bind/bind` | `{chatId, chatName, sessionFile}` |
| POST | `/plugins-api/feishu-bind/unbind` | `{sessionFile}` → 删除该会话的绑定 |

## 卸载

```bash
pi-web-ui uninstall feishu-bind
```

## 说明

本目录的文件从早期本地独立插件原样迁入，保持零外部依赖（只 `import node:` 内置模块，
以及宿主注入的 `@pi-web-ui/plugin-sdk/client`）。不参与 `tsc` 构建，也不被打进 Pi 扩展入口。
