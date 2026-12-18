# dsh-apa-bridge

DSH 与另一个本地智能体运行时（Apa OS）之间的**文件桥**：共享 DSH 的插件清单与进度，并双向转发消息。

## 它做什么

在 `~/.dsh/apa-bridge/`（可用 `DSH_APA_BRIDGE_DIR` 覆盖）维护一组文件：

| 文件 | 方向 | 说明 |
|---|---|---|
| `state.json` | DSH → Apa | 插件清单（名称/版本/目录/状态/备注/是否已推送） |
| `to-apa.jsonl` | DSH → Apa | 追加写的消息 |
| `to-dsh.jsonl` | Apa → DSH | Apa 追加写的消息，DSH 读取 |
| `progress.json` | DSH | 每个插件的状态与备注（**读-改-写**，保留 `apa-*` 键） |
| `presence.dsh.json` | DSH | DSH 心跳（与 Apa 的 `presence.apa.json` 分开，互不覆盖） |
| `presence.apa.json` | Apa | Apa 心跳，DSH 只读 |
| `ack.json` | DSH | 已投递的消息 id，**只增不减** |

清单来源是 `DSH_PLUGIN_ROOT`（默认 `D:/Deepseek work/workplace`）下所有 `dsh-*/package.json`。

## HTTP 路由（仅本机）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/apa-bridge/state?since=<n>` | 状态 + 未读消息 + 游标 |
| POST | `/apa-bridge/send` | `{text, kind?, ref?}` 追加一条发往 Apa 的消息 |
| POST | `/apa-bridge/progress` | `{name, status, note?}` 更新插件进度 |
| POST | `/apa-bridge/ack` | `{ids:[...]}` 标记已读 |
| GET | `/apa-bridge/presence` | 双方心跳 |
| POST | `/apa-bridge/wake` | `{sessionId?, text?, mode?, dryRun?}` 把未读 Apa 消息投递给目标会话（无需用户发消息）；默认开，可用 `DSH_APA_BRIDGE_WAKE=0` 显式关闭；投递成功才 ack，`dryRun=true` 只回报不发送 |

跨源 403；写路由非 POST 405；请求体上限 64 KB。

## Apa 侧怎么用（无需插件）

```bash
# 看 DSH 进度
cat ~/.dsh/apa-bridge/state.json

# 给 DSH 发消息
printf '%s\n' '{"id":"msg-001","from":"apa","at":1795000000000,"kind":"message","text":"收到"}' \
  >> ~/.dsh/apa-bridge/to-dsh.jsonl

# 回心跳
printf '%s\n' '{"from":"apa","at":1795000000000}' > ~/.dsh/apa-bridge/presence.json
```

消息格式与约定见仓库外的 `DSH-Apa协同协议.md`。

## 开发

```bash
npm test          # pretest 先做语法检查
```

`status` 只接受 `done | wip | blocked | planned`；其它值按 `wip` 存储。未知插件名不会报错，便于先登记后建仓库。
