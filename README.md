# InkTrace

人和 agent 在同一份 LaTeX 源稿里协作：多人实时编辑、在线编译成 PDF；Word 文件可以导入成 LaTeX，也能随时导出回 Word。agent 直接修改源稿，每个字都能查到是谁、在哪个任务里写的，可以随时停止 agent，并有边界地撤回整个任务或其中一项。

- 产品与技术方案：[docs/spec](docs/spec/)（当前 v0.5，云端正文改为 LaTeX；`redline-v0.4-v0.5.html` 是与上一版的红线对照，`docs/tools/redline.py` 生成）
- 功能清单（每项的用法、状态和验证方式）：[docs/features.md](docs/features.md)
- 之前的 SuperDoc（DOCX 引擎）验证记录：[docs/notes/superdoc-m0.md](docs/notes/superdoc-m0.md)
- 许可证：[AGPL-3.0](LICENSE)

## 现在能做什么

| 能力 | 说明 |
| --- | --- |
| 项目 | 项目列表（搜索、筛选）；新建示例论文、合同、标书或空白项目；上传 Word（.docx）、LaTeX 项目（.zip）或单个 .tex |
| Word → LaTeX | pandoc 转换，一段一行，图片放进 `figures/`，标题、摘要、表格、脚注、公式保留；手打的章节编号交给 LaTeX；原件原样保留 |
| 编辑 | CodeMirror 源码编辑器：LaTeX 高亮与补全、多人光标、各自的撤销；文件树（新建、上传、重命名、删除、设为主文件）；大纲跨 `\input` 文件 |
| 编译 | latexmk（XeLaTeX / pdfLaTeX / LuaLaTeX），停止输入两秒后自动编译；PDF 预览；错误和警告带文件与行号，点击跳到源码 |
| 实时协作 | 服务端为每个会话绑定写入身份，冒用他人身份的写入会被断开 |
| Agent | 源码编辑器下方的对话框，整个项目共用；目前能做查找替换，逐处直接修改源稿；有人正在输入的段落先跳过；命令、注释、`\label` `\cite` `\ref` `\input` 等参数不会被改 |
| 停止 | 立即吊销任务的所有写入会话，之后的写入在服务端被拒绝 |
| 撤回 | 撤回整个任务或单项修改；只移除 agent 写的字、恢复它删掉的原文，合作者写在中间的字保留并提示人工对照 |
| 来源 | 源码和 PDF 上按作者着色，PDF 上悬停显示是谁、哪个任务写的，点击跳到源码；全文作者占比、按作者筛选的段落视图 |
| 签字与盖章 | 自动找到合同、标书里“签字、盖章、Signature”等后面的空白并在 PDF 上高亮；手写、输入姓名或上传图片签名，印章盖成章；每次签字、盖章、撤销都要本人刷脸，和登记的人脸比对；签名和印章下方印着姓名与精确到秒的时间；签署证据链逐条哈希相连，改动可被发现 |
| 账户与权限 | 注册登录（密码加盐哈希、会话可吊销、防暴力破解）；项目成员与角色（所有者、编辑、签署人、查看）；每个接口和实时连接都按角色检查 |
| 责任落到人 | agent 的每处修改都记在指派它的人名下，处处显示“责任人”；agent 不能签字盖章 |
| 历史 | 按会话列出创建/导入、编辑、agent 每次操作、撤回 |
| 导出 | PDF；Word（pandoc 转换，从 Word 导入的项目沿用原件样式）；源码 ZIP；导入原件 |

**还没有做：** 接入模型的 agent、要求清单、批注变任务、latexdiff 红线稿、SyncTeX 双向定位、检查点与 GitHub 发布、活体检测、具有法律效力的电子签名与签署流程、邮箱验证与找回密码、桌面端、多租户、多节点分片。

## 架构

```text
浏览器（CodeMirror + pdf.js）─┐
agent worker（Yjs 客户端）   ├─ y-websocket ─▶ 房间节点（服务端）──▶ PostgreSQL：update 日志、会话、身份、任务、回执
                             │                 │
                             │                 ├─▶ data/blobs：图片等二进制文件（按 sha256）
                             │                 └─▶ TeX 工具链（bubblewrap 沙箱）：latexmk 编译、pandoc 导入导出
```

- **房间是唯一的正文事实来源：** `files` 里每个文件一个条目（路径 + `Y.Text`，或二进制引用），`meta` 记主文件和编译器。PDF、DOCX、大纲都是派生数据。
- **房间节点是唯一写入协调者：** 首次写入绑定 clientID，吊销会话即断开，导入期间只放行导入会话，每条 update 记下所属会话。服务端自己的写入（导入、上传、撤回）也以会话身份落在房间里。
- **document-core 只读：** 归属、撤回计划、变更集都直接从 Yjs item 计算。
- **编译与转换在沙箱里跑：** 没有网络，只读挂载 TeX Live 与 pandoc，只有本次任务目录可写，并限制 CPU、内存和文件大小。

```text
packages/document-core   工作区房间模型、LaTeX 大纲与段落、字符级归属、身份绑定、撤回计划
services/server          房间节点、REST API、TeX 工具链（编译、DOCX↔LaTeX）、素材存储、托管网页
services/agent-worker    无状态 agent：领任务 → 一次性会话 → 修改源稿 → 提交回执
apps/web                 项目列表与工作台（Vite + CodeMirror + pdf.js）
scripts/                 dev-env.sh、run.sh、make-sample-docx.py、simulate-collaborator.ts
```

## 在 maxwell 上运行

Node 22 装在 `/bigtemp/$USER/tools/node`。PostgreSQL 在 Docker 里，只绑定 `127.0.0.1:55432`。

TeX Live 与 pandoc 装在 `/bigtemp`，不需要 root。TeX Live 用 `install-tl` 的自定义方案（basic、latex、latexextra、xetex、luatex、langchinese、langcjk、mathscience、bibtexextra、binextra、pictures，不装文档与源码，约 1.6 GB）。pandoc 用官方静态包。然后在 `.env` 里写：

```bash
INKTRACE_TEXLIVE_BIN=/bigtemp/$USER/tools/texlive/bin/x86_64-linux
INKTRACE_PANDOC=/bigtemp/$USER/tools/pandoc/bin/pandoc
```

签字盖章需要人脸核验：`scripts/setup-face.sh /bigtemp/$USER/tools/face` 会装好 OpenCV，并下载 YuNet 和 SFace 模型（校验 sha256）。然后在 `.env` 里写上 `INKTRACE_FACE_PYTHON`、`INKTRACE_FACE_MODELS`、`INKTRACE_TZ`。没有配置时，任何人都不能签字盖章。

人脸照片属于敏感个人信息：登记前需要本人明确同意，照片只用于核验签署人，只有本人和项目所有者能看。正式使用要部署在独立的服务器上，并配好 HTTPS 和访问控制；不要放在多人共用的机器上。

```bash
cd /bigtemp/$USER/InkTrace
export PATH=/bigtemp/$USER/tools/node/bin:$PATH
npm install
npm test                      # 单元、模拟、房间协议、端到端（含真实编译与转换）
npm run build:web
INKTRACE_NODE_HOME=/bigtemp/$USER/tools/node scripts/run.sh up
scripts/run.sh status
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

SuperDoc 版本（v0.4）的数据库与 LaTeX 版本不兼容：服务端检测到旧库会拒绝启动。新建一个库（例如 `inktrace_latex`）并改 `DATABASE_URL`，或重置开发库。

## 开发

```bash
npm run typecheck
npm run dev:web        # Vite 开发服务器，/v1 代理到 8787
python3 scripts/make-sample-docx.py services/server/assets/sample.docx   # DOCX 导入测试用的样稿
```
