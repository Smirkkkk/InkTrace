# InkTrace

人和 agent 在同一份文档里协作：每处修改都能定位到作者与任务，可以停止、纠正，并有边界地撤回。

产品与技术方案见 [docs/spec](docs/spec/)（当前为 v0.4，[v0.3 → v0.4 红线](docs/tools/redline.py) 可用脚本重新生成）。许可证：[AGPL-3.0](LICENSE)。

## 现状：M0 协议验证

M0 先用确定性的程序化 agent 验证修改协议，再接入模型和 SuperDoc。已经实现：

| 方案里的承诺 | 实现位置 | 验证方式 |
| --- | --- | --- |
| 每个人类会话和 agent 任务有服务端分配的 Yjs clientID，字符级归属由 item ID 派生 | `packages/document-core/src/attribution.ts`，`services/server/src/app.ts`（sessions、actors） | `server.test.ts`：两人同时编辑，各自的字归到各自会话 |
| 服务端拒绝使用未分配 clientID 的 update | `document-core/src/validate.ts`，`server/src/room.ts` | 伪造 clientID 的连接被以 4403 关闭，文档不变 |
| agent 只能经受控入口写入：块 ID + 内容哈希 + 范围文本作为前置条件，检查与写入在同一事务 | `document-core/src/ops.ts`，`Room.applyOp` | 陈旧前置条件返回 `conflict` |
| 同一 `op_id` 只执行一次，重复提交返回原回执 | `Room.applyOp`，`receipts` 表 | 重放返回相同回执，文字不重复 |
| 停止是真实的写入屏障（`task_epoch`） | `Room.stopTask` | 停止后旧 epoch 的操作返回 `denied: stale_epoch` |
| agent 避让正在输入的段落 | `Room.onDeep`、`lastHumanEdit` | 有人刚在该段输入时返回 `conflict: active_editing`，worker 先做其他段 |
| 撤回单项或整个任务，保护他人的后续编辑；“合作者写在 agent 文字中间”会被标出 | `document-core/src/revert.ts` | 单元测试 + 150 组随机交错的确定性模拟：撤回从不删除人写的字，各副本收敛 |
| update log 持久化，房间可从日志与快照重建 | `server/src/store/pg.ts`，`Room.open` | 重启后内容与版本一致 |
| 网页编辑器：实时协作、光标、个人撤销、来源着色、agent 正在修改的段落、逐句来源、任务面板 | `apps/web` | 在 maxwell 上端到端手动验证 |

**还没有做（按 v0.4 的阶段）：**

- DOCX 导入导出与 SuperDoc 接入（M0 剩余部分）。当前编辑器是 ProseMirror + y-prosemirror 的最小 schema；SuperDoc 同样把 ProseMirror 绑定到 Yjs，块与文字的遍历方式可以沿用，但其 schema 映射需要逐项验证。
- 接入模型的 agent、要求清单、批注变任务（M1–M2）。当前 agent 只做“查找替换”这一种确定性任务。
- 删除文字的历史视图、按时间回看、检查点与 GitHub 发布、红线稿导出（M1–M2）。
- 正式登录、权限角色与多租户（`workspace_id`、行级安全）。现在是只填名字的开发版登录。
- 多个 Room 节点的分片路由与租约。现在是单进程，代码边界已按“房间是唯一写入协调者”划分。

## 结构

```text
packages/document-core   文档模型、字符级归属、update 作者校验、操作协议、有边界撤回（服务端与网页共用）
services/server          Room 节点（y-websocket 协议）、操作入口、任务 API、托管网页
services/agent-worker    无状态 worker：领取任务，只通过操作入口写入
apps/web                 浏览器端（Vite + ProseMirror + y-prosemirror）
scripts/                 dev-env.sh、run.sh、simulate-collaborator.ts
docs/                    产品与技术方案、红线脚本
```

## 在 maxwell 上运行

代码在 `/bigtemp/$USER/InkTrace`。Node 22 装在 `/bigtemp/$USER/tools/node`（不改系统环境）。PostgreSQL 跑在 Docker 里，只绑定 `127.0.0.1:55432`，数据在 Docker 命名卷（本地盘，不在 NFS 上）。

```bash
cd /bigtemp/$USER/InkTrace
export PATH=/bigtemp/$USER/tools/node/bin:$PATH
npm install                         # 首次
npm test                            # 单元、模拟与集成测试
INKTRACE_NODE_HOME=/bigtemp/$USER/tools/node scripts/run.sh up      # 数据库 + 服务端 + agent worker
scripts/run.sh status
scripts/run.sh logs
scripts/run.sh down                 # 加 --db 同时停数据库
```

`scripts/run.sh up` 第一次会生成带随机密钥的 `.env`（权限 600，不进仓库）。服务只监听 127.0.0.1，从自己电脑访问需要 SSH 隧道：

```bash
ssh -N -L 8787:127.0.0.1:8787 maxwell
```

然后打开 <http://localhost:8787>，输入名字进入，新建示例文档，在右侧把“方法”交给 agent 替换。

模拟第二位作者在某句话后面插入文字（用于演示“撤回保护合作者的文字”）：

```bash
node --import tsx scripts/simulate-collaborator.ts <docId> 作者B <某段原文> <要插入的文字> 20
```

## 开发

```bash
npm run typecheck
npm run dev:web        # Vite 开发服务器，代理 /v1 到 8787
```

改了网页之后运行 `npm run build:web`，服务端直接托管 `apps/web/dist`。
