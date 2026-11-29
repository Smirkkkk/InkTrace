/** Shared operation and receipt shapes (agent tool layer). */

export type ReceiptStatus = 'applied' | 'no_op' | 'conflict' | 'denied' | 'unsupported' | 'failed'

export interface Receipt {
  op_id: string
  doc_id: string
  task_id: string
  status: ReceiptStatus
  reason?: string
  /** File the operation edited (stable id) and its path at the time. */
  file_id?: string
  path?: string
  /** Text the operation replaced and what it wrote. */
  before?: string
  after?: string
  start?: number
  /** Room revision (update-log sequence) after the operation was received. */
  revision?: number
  /** Session whose updates make up this operation (its revert boundary). */
  session_id?: string
  retry_after_ms?: number
  at: string
}

export interface ActorRef {
  client_id: number
  kind: 'system' | 'human' | 'agent' | 'revert'
  user_name: string | null
  task_title: string | null
  session_id: string | null
}
