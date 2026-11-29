/**
 * The document operation protocol (agent tool layer). An operation names its
 * target by block id plus content preconditions, never by page/line.
 */
import * as Y from 'yjs'
import { blockText, blockTextNode, findBlock, textHash } from './model'

export interface ReplaceTextOp {
  kind: 'replace_text'
  block_id: string
  expected_block_hash: string
  index: number
  length: number
  expected_text: string
  text: string
}

export type DocOp = ReplaceTextOp

export interface OpRequest {
  op_id: string
  task_id: string
  task_epoch: number
  op: DocOp
}

export type ReceiptStatus = 'applied' | 'no_op' | 'conflict' | 'denied' | 'unsupported' | 'failed'

export interface Receipt {
  op_id: string
  doc_id: string
  task_id: string
  status: ReceiptStatus
  reason?: string
  block_id?: string
  /** Server revision (update-log sequence) after the operation. */
  revision?: number
  /** Item ids the operation created: [client, clock, len]. */
  inserted?: Array<[number, number, number]>
  retry_after_ms?: number
  at: string
}

export type PreconditionResult =
  | { ok: true; xt: Y.XmlText | null; el: Y.XmlElement }
  | { ok: false; reason: 'target_missing' | 'stale_block' | 'stale_range' | 'bad_range' }

export function checkReplace(doc: Y.Doc, op: ReplaceTextOp): PreconditionResult {
  const found = findBlock(doc, op.block_id)
  if (!found) return { ok: false, reason: 'target_missing' }
  const text = blockText(found.el)
  if (textHash(text) !== op.expected_block_hash) return { ok: false, reason: 'stale_block' }
  if (op.index < 0 || op.length < 0 || op.index + op.length > text.length) return { ok: false, reason: 'bad_range' }
  if (text.slice(op.index, op.index + op.length) !== op.expected_text) return { ok: false, reason: 'stale_range' }
  return { ok: true, xt: blockTextNode(found.el), el: found.el }
}

/** Apply inside the caller's transaction (the room's serial executor). */
export function applyReplace(el: Y.XmlElement, xt: Y.XmlText | null, op: ReplaceTextOp): void {
  const node = xt ?? blockTextNode(el, true)!
  if (op.length) node.delete(op.index, op.length)
  if (op.text) node.insert(op.index, op.text)
}
