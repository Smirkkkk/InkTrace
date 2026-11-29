# InkTrace

人和 agent 在同一份 Word 文档里协作：导入 DOCX 并保留版式，多人实时编辑，agent 直接修改；每个字都能查到是谁、在哪个任务里写的，可以随时停止 agent，并有边界地撤回整个任务或其中一项。

- 产品与技术方案：[docs/spec](docs/spec/)（当前 v0.4；`docs/tools/redline.py` 生成版本间红线）
- SuperDoc 接入验证记录：[docs/notes/superdoc-m0.md](docs/notes/superdoc-m0.md)
- 许可证：[AGPL-3.0](LICENSE)

## 现在能做什么

| 能力 | 说明 |
| --- | --- |
| 项目与文档 | 项目列表（搜索、筛选）；新建示例项目、空白文档，或上传 DOCX；原始上传原样保留，可下载 |
| Word 排版 | SuperDoc 分页画布与 Word 风格工具栏；编辑 / 建议（修订）/ 只读三种模式；页面适应宽度 |
| 实时协作 | 多人同时编辑、在线成员与光标；服务端为每个会话绑定写入身份，冒用他人身份的写入会被断开 |
| Agent | 交给 agent 的任务（目前是查找替换）逐处直接修改共同文稿；有人正在输入的段落先跳过；画布上方显示进度，可“跟随 agent” |
| 停止 | 立即吊销任务的所有写入会话，之后的写入在服务端被拒绝 |
| 撤回 | 撤回整个任务或单项修改；只移除 agent 写的字、恢复它删掉的原文，合作者写在中间的字保留并提示人工对照；以原子计划执行 |
| 来源 | 全文作者占比、按作者筛选的段落视图，每个字的来源来自服务端绑定的身份 |
| 历史 | 按会话列出导入、编辑、agent 每次操作、撤回的时间线和版本范围 |
| 导出 | 服务端用 SuperDoc 导出当前稿 DOCX（含所有已生效修改） |

**还没有做：** 接入模型的 agent、要求清单、批注变任务、红线稿导出、检查点与 GitHub 发布、正式登录与权限、多租户、多节点分片。中英混排断行问题见验证记录。

## 架构

```text
浏览器（SuperDoc 编辑器） ─┐
agent worker（SuperDoc SDK）├─ y-websocket ─▶ 房间节点（服务端） ──▶ PostgreSQL：update 日志、会话、身份、任务、回执
服务端自身（SuperDoc SDK）─┘                 │
                                           └─▶ data/：原始上传、导出临时文件
```

- **房间节点是唯一写入协调者：** 首次写入绑定 clientID，吊销会话即断开，导入期间只放行导入会话，每条 update 记下所属会话。
- **所有正文写入都经过 SuperDoc 运行时：**
  - 浏览器编辑；
  - agent 的每次操作用一个一次性 SDK 会话；
  - 服务端导入、导出、撤回也用自己的 SDK 会话。
- **document-core 是只读层：** 归属、撤回计划和变更集都直接从 Yjs item 计算。

```text
packages/document-core   SuperDoc 房间模型（只读）、字符级归属、身份绑定、撤回计划
services/server          房间节点、REST API、SuperDoc 运行时（导入/导出/撤回）、托管网页
services/agent-worker    无状态 agent：领任务 → 一次性会话 → Document API 修改 → 提交回执
apps/web                 项目列表与三栏工作台（Vite + SuperDoc）
scripts/                 dev-env.sh、run.sh、make-sample-docx.py、simulate-collaborator.ts
```

## 在 maxwell 上运行

Node 22 装在 `/bigtemp/$USER/tools/node`。PostgreSQL 在 Docker 里，只绑定 `127.0.0.1:55432`，数据放在 Docker 命名卷里。

```bash
cd /bigtemp/$USER/InkTrace
export PATH=/bigtemp/$USER/tools/node/bin:$PATH
npm install
npm test                      # 单元、模拟、房间协议与真实 SuperDoc 端到端测试
npm run build:web
INKTRACE_NODE_HOME=/bigtemp/$USER/tools/node scripts/run.sh up
scripts/run.sh status
scripts/run.sh logs
```

服务只监听 127.0.0.1。从自己电脑访问：

```bash
ssh -N -L 8787:127.0.0.1:8787 maxwell
```

打开 <http://localhost:8787>，输入名字，新建示例项目，在右侧把“方法”交给 agent 替换为“分析框架”。

模拟第二位作者在 agent 写的文字中间插字，然后去撤回，看合作者的文字是否保留：

```bash
node --import tsx scripts/simulate-collaborator.ts <docId> 作者B 分析框架 统一 2
```

从 M0 升级时数据库表结构变了，需要重置开发库：

```bash
scripts/run.sh down --db && docker volume rm inktrace_inktrace-pg
```

## 开发

```bash
npm run typecheck
npm run dev:web        # Vite 开发服务器，/v1 代理到 8787
python3 scripts/make-sample-docx.py services/server/assets/sample.docx
```
