# SuperDoc 接入验证记录（M0）

日期：2026-11-29。版本：`superdoc` 2.36.0（浏览器）、`@superdoc/sdk` 2.33.0（Node，内含 linux-x64 运行时）。所有结论都在 maxwell 上实测，测试见 `services/agent-worker/test/e2e.test.ts`。

## 结论

1. **可以用 SuperDoc 作为引擎主线。** DOCX 导入、多人协作、程序化修改、原子撤回和 DOCX 导出都已跑通，样式、标题、加粗/斜体 run、表格、首行缩进在导出中保留。
2. **字符级归属可以直接建立在 Yjs item 上。** SuperDoc 把每个段落的可见文字放在一个 `Y.Text` 里，房间把 clientID 绑定到服务端签发的会话，所以“谁写了这个字”是一次遍历，不需要另外维护事件流。
3. **所有正文写入必须经过 SuperDoc 运行时。** 块里还有 SuperDoc 自己维护的数据（`textDeletionClaim`、`typed:text-node-boundaries`、source-edited 标记）；服务端只读这些结构，撤回也由 SDK 以原子计划执行。

## 房间结构（typed v2）

根类型：`meta`、`package`、`operations`、`checkpoints`、`capabilities`、`shards`、`superdoc.v2.lock`、`content`。正文：

```text
content["<docId>::story::main:word_document.xml"]: Y.Map
  blocks: Y.Array<Y.Map>   每段一个；表格单元格里的段落也在其中
    blockId   "00000003"   稳定 ID，等于 Document API 的 nodeId
    blockKind "paragraph"
    styleRef  "Heading1"
    text      Y.Text       可见文字；run 格式是格式属性（bold、sourceRPr 等）
  order: Y.Map<blockId, index>
content["<docId>::styles::word_styles.xml"].records.styles.<styleId>.name
```

原始 DOCX 字节也在房间里（`capabilities["typed:source"]`）。

## 协作与身份

- 浏览器端：SuperDoc 自己创建 `Y.Doc` 和 provider，不能传入外部实例。内置 y-websocket provider：`{ providerType: 'y-websocket', serverUrl, documentId, roomMode, params }`，房间路径为 `<serverUrl>/sd2/v2.1/<documentId>`，`params` 原样作为查询参数。
- `params.token` 是 SDK 保留字，所以 InkTrace 用 `params.auth`。
- 因为客户端自己选 clientID，房间改为**首次写入绑定**：一个 clientID 第一次出现时绑定到发出它的已认证会话，之后别人用它写入就断开（4403）。
- SuperDoc 用 **≥ 2³² 的确定性 clientID** 写分片维护数据，让并发创建者收敛；这些 ID 对所有会话开放，归属显示为“SuperDoc 维护”。
- `roomMode: 'create'` 只能用一次；房间存在时报 `COLLABORATION_ROOM_ALREADY_EXISTS`。服务端在导入期间只放行导入会话（其他连接返回 423）。
- SDK 会在 `~/.superdoc-cli` 保存会话上下文；同一个 documentId 在不同进程里也会被记住。

## Document API 要点

- 查找：`query.match({ select: { type: 'text', pattern }, require: 'all' })`，目标是 `{ kind: 'selection', start: { kind: 'text', blockId, offset }, end: {...} }`。
- 替换：`replace({ target, text }, { changeMode: 'direct', expectedRevision })`。空选区等于插入，空文本等于删除。
- 版本守卫：在协作会话里用 `info().document.revision`（数字）；`query.match` 返回的 `evaluatedRevision` 字符串会被判为 `REVISION_MISMATCH`。
- 原子计划：`mutations.preview` / `mutations.apply`，步骤用 `text.rewrite` + `{ by: 'target', target }` + `{ replacement: { text } }`，可以跨段落一次提交；版本过期时整体拒绝，不会部分生效。撤回就用这个执行。
- 导出：协作会话里 `save({ out })` 得到包含最新修改的 DOCX。
- 一个 SDK client 是一个宿主进程；加入一个 20 页以内的房间约 0.4 秒，单次操作几十毫秒。

## InkTrace 的做法

- **每次 agent 操作一个一次性会话。** 会话的 update 就是这次操作的变更集，因此单项撤回是精确的；提交回执后服务端立即吊销该会话。
- **停止 = 吊销任务的所有会话**，并拒绝签发新会话；之后到达的写入在房间被拒绝。测试覆盖“第 3 次操作前停止，正好只落下 2 处修改”。
- **撤回 = 服务端按 item 计算编辑计划 → 用 SDK 原子执行。** 计划只删除该任务插入且仍可见的字，在原位置恢复它删掉的字；他人写在中间的字保留，并标记“需人工对照”。

## 发现的问题

1. **中英混排断行（保真问题，需反馈上游）。** 段落里如果有两侧带空格的西文词或数字（如“多人与 agent 共同编辑”），SuperDoc 2.36 只在空格处断行，后面一整串中文被当成一个不可拆的词，于是上一行只剩几个字、又被两端对齐拉开。Word 会在汉字之间断行。示例稿暂时改用不加空格的写法（中文学术写作常见，Word 自动加间距）；真实文档的支持集合需要把这一点列为验收项。
2. 浏览器包很大：`docx-engine` 分块约 18 MB（gzip 后约 8 MB）。服务端已对静态资源做 gzip 缓存；正式部署应放到 CDN 并做长缓存。
3. `query.match().evaluatedRevision` 在协作会话里不能当版本守卫用（见上）。
