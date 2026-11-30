<h1 align="center">InkTrace</h1>

<p align="center"><strong>人和 agent 一起写 LaTeX，每个字都知道是谁写的。</strong></p>

<p align="center">
  <a href="#试一试">试一试</a> &nbsp;·&nbsp;
  <a href="docs/user-guide.md">使用指南</a> &nbsp;·&nbsp;
  <a href="docs/self-hosting.md">自己部署</a> &nbsp;·&nbsp;
  <a href="docs/architecture.md">工作原理</a> &nbsp;·&nbsp;
  <a href="README.md">English</a>
</p>

<p align="center"><img src="docs/readme/workspace.png" alt="InkTrace 工作台：左边是 LaTeX 源码，右边是编译好的 PDF，每位作者写的文字用各自的颜色标出，编辑器下方是 agent 对话框" width="960"></p>

InkTrace 是一个在线 LaTeX 编辑器，用来多人一起写论文、合同和标书，也可以让 AI agent 参与。大家在浏览器里编辑同一份源稿，PDF 随时更新。每个字都记着是谁写的。agent 写的字记在让它写的那个人名下。

agent 可以随时叫停。它做的某个任务，甚至其中一处修改，都能单独撤回，合作者在这期间写的字不会丢。合同和标书还多一步：签名和盖章前必须本人对着摄像头刷脸。每次签署都留下一条记录，事后有人改动就能发现。

## 能做什么

- **一起写。** LaTeX 源码多人实时编辑，看得到彼此的光标。在浏览器里编译成 PDF。可以上传 `.zip` 或 `.tex`，也能导入 Word、再导出回 Word。
- **把活交给 agent，每一处都由你审。** 用自己的话说（“把摘要压缩到 150 词”），或先选中一段，或把日志里的一条警告交给它。模型是你自己的：你电脑上的 Claude Code、Codex 或 Ollama，或者你自己的 API key（Anthropic、OpenAI、OpenRouter，或任何兼容 OpenAI 的服务）。**审阅**模式下，它的每处改动按词标出来，等人接受、拒绝，或拒绝并写意见让它重改；**直接改**模式下直接写进源稿。两种模式都可以随时停止，或撤回整个任务、其中一处。
- **用数据做图。** 每张图是数据（JSON）加画它的 Python（matplotlib）代码，在服务器上生成 PDF。表格像电子表格一样改，拖数据点、拖图例，双击文字直接改；预览就是真实的输出。agent 能用你给的数字做出整张图，并且确认它生成得出来。
- **和 GitHub 同步。** 把项目连到一个仓库（或其中一个文件夹），拉取提交，把这里的修改推送成一次提交。项目里的每个人都能同步，就像仓库的协作者。
- **看清谁写了什么。** 源码和 PDF 上按作者着色。鼠标移到 PDF 上的文字，就显示是谁、在哪个任务里写的。
- **签合同、标书。** 自动找到签字、盖章、日期的空白处。签名可以手写、输入或上传图片。每次签字、盖章、撤销都要本人刷脸，签署记录逐条哈希相连。
- **分享和管理项目。** 用邀请链接或用户名邀请别人，角色分所有者、编辑、签署人、查看。删除的项目进回收站，可以恢复。
- **用桌面应用。** Windows、macOS、Linux 都有，自带 agent：在后台用你电脑上的 Claude Code、Codex 或 Ollama，不用另外安装、不用敲命令。[下载](https://github.com/XuweiyiChen/InkTrace/releases/latest)。
- **用你的语言。** 界面有 17 种语言。文档可以用任何文字写：中文、日文、韩文、阿拉伯文和希伯来文（从右往左）、印地文、泰文、西里尔字母、希腊字母、拉丁字母。

## 试一试

需要 Linux 或 macOS，装好 **Node 22**、**Docker**（跑 PostgreSQL）、**TeX Live** 和 **pandoc**。Linux 上最好再装 **bubblewrap**，用来把 LaTeX 编译关进沙箱。

```bash
git clone https://github.com/XuweiyiChen/InkTrace.git
cd InkTrace
npm install
scripts/dev-env.sh        # 生成带随机密钥的 .env
npm start                 # 启动数据库、服务端和 agent
```

打开 <http://localhost:8787>，注册一个账户，然后 **新建项目 → 示例项目**。在编辑器下方的对话框里点 **方法 → 分析框架**，看 agent 怎么改；再点 **撤回**。

另外两步可选：

```bash
scripts/setup-tex.sh /path/to/texlive     # 各种语言的语言包和字体
scripts/setup-face.sh /path/to/face       # 签字盖章用的刷脸核验（OpenCV 和两个小模型）
scripts/setup-figures.sh /path/to/figures # 用数据和代码做图（matplotlib）
```

配置、部署到服务器、数据安全，见 [自己部署](docs/self-hosting.md)。

## 工作原理

```text
浏览器（编辑器 + PDF）─┐
agent                 ├── 实时同步 ──▶ 服务端 ──▶ PostgreSQL：每次编辑、是谁、任务、回执
另一个浏览器 ──────────┘                 │
                                         └──▶ 沙箱：LaTeX 编译、Word ↔ LaTeX（不联网）
```

- **只有一份源稿。** 一个项目就是服务端 CRDT（Yjs）里的一组文件。PDF 和 Word 都从它生成，不会反过来写回。
- **服务端知道是谁在写。** 每个连接都绑定一个写入身份：某个人，或者 agent 的某一个任务。作者身份没法冒充。
- **agent 只是另一个写作者。** 每个任务用一个一次性会话，所以停止和撤回都能做到精确。
- **编译在沙箱里跑。** 不联网，TeX Live 只读，时间和内存都有上限。

详见 [工作原理](docs/architecture.md)。

## 现状

还在开发中，目前跑在测试服务器上。还没做：
- 接入语言模型的 agent（现在只会查找替换）
- 批注变任务
- latexdiff 红线稿和 SyncTeX

签名不是带数字证书、有法律效力的电子签名，也还没有活体检测。不要把真实合同或真人照片放在多人共用的机器上。

## 文档

- [使用指南](docs/user-guide.md)：项目、编辑器、agent、作者来源、签字盖章、分享、语言
- [自己部署](docs/self-hosting.md)：安装、配置、安全与隐私
- [工作原理](docs/architecture.md)：数据模型、写入身份、撤回、沙箱
- [翻译](docs/translating.md)：界面语言怎么工作，怎么加一种语言
- [功能清单](docs/features.md)：每项功能的状态和验证方式
- [设计文档](docs/spec/)：产品与技术方案，以及各版本之间的红线对照

## 开发

```bash
npm test               # 单元、协议和端到端测试（配好 TeX Live 时会真的编译）
npm run test:e2e       # 网页端的浏览器测试，需要服务已在运行（使用本机的 Chrome）
npm run typecheck
npm run dev:web        # Vite 开发服务器，/v1 转发到 :8787
node packages/i18n/scripts/extract.mjs --check   # 检查各语言的界面文字是否齐全
```

## 许可证

[AGPL-3.0](LICENSE)。如果你把改过的 InkTrace 作为服务提供给别人，需要向用户提供它的源码。
