import type { SeedBlock } from '@inktrace/document-core'

/** Sample content for a demo document (written for this project; not real research). */
export function sampleBlocks(newId: () => string): SeedBlock[] {
  return [
    { id: newId(), type: 'heading', level: 2, text: '摘要' },
    {
      id: newId(),
      text: '本文研究多人与 agent 共同编辑正式文档时的修改追踪问题。我们提出一种基于操作回执的方法，使每一处修改都能定位到作者与任务。',
    },
    {
      id: newId(),
      text: '现有工具通常在保存后比较整份文件，无法说明修改发生的过程。我们的方法在共享文档引擎内部记录每个操作，并为 agent 设置写入屏障。',
    },
    { id: newId(), type: 'heading', level: 2, text: '方法' },
    {
      id: newId(),
      text: '当 agent 修改一句话时，系统先检查目标段落的版本；如果作者正在输入，agent 会先处理其他段落。撤回 agent 的修改时，合作者随后补充的文字保持不变。',
    },
    {
      id: newId(),
      text: '我们在 30 份文稿上验证了该方法：在不改变版式的前提下，方法支持逐句查看来源和有边界的撤回。',
    },
  ]
}
