/**
 * Server-side SuperDoc runtime (Node SDK). The server never edits the room's
 * Yjs structures itself: importing a DOCX, exporting one, and applying a
 * revert plan all run inside a SuperDoc session that joins the room like any
 * other client, with its own server-issued session.
 *
 * One SDK client = one host process; operations on it are queued.
 */
import type { BlockRevert } from '@inktrace/document-core'

export interface RoomCreds {
  session: string
  auth: string
}

export interface ApplyResult {
  ok: boolean
  code?: string
  message?: string
}

const story = { kind: 'story', storyType: 'body' } as const
const point = (blockId: string, offset: number) => ({ kind: 'text', blockId, offset, story })
export const textSelection = (blockId: string, start: number, end: number) => ({
  kind: 'selection',
  start: point(blockId, start),
  end: point(blockId, end),
  story,
})

export interface SuperDocRuntimeOptions {
  wsUrl: () => string
  log: (msg: string, extra?: Record<string, unknown>) => void
  user?: { name: string; email: string }
}

export class SuperDocRuntime {
  private clientP: Promise<any> | null = null
  constructor(private opts: SuperDocRuntimeOptions) {}

  private client(): Promise<any> {
    if (!this.clientP) {
      this.clientP = (async () => {
        const mod: any = await import('@superdoc/sdk')
        const c = new mod.SuperDocClient({ user: this.opts.user ?? { name: 'InkTrace', email: 'service@inktrace.local' } })
        await c.connect()
        return c
      })().catch((err) => {
        this.clientP = null
        throw err
      })
    }
    return this.clientP
  }

  private collaboration(docId: string, creds: RoomCreds, roomMode: 'create' | 'join') {
    return {
      providerType: 'y-websocket',
      url: this.opts.wsUrl(),
      documentId: docId,
      roomMode,
      params: { session: creds.session, auth: creds.auth },
    }
  }

  async available(): Promise<boolean> {
    try {
      await this.client()
      return true
    } catch (err) {
      this.opts.log('superdoc runtime unavailable', { err: String(err) })
      return false
    }
  }

  /** Create the room from a DOCX (roomMode 'create': fails if the room exists). */
  async importDocx(docId: string, file: string, creds: RoomCreds): Promise<void> {
    const c = await this.client()
    const d = await c.open({ doc: file, collaboration: this.collaboration(docId, creds, 'create') })
    await d.close({ discard: true })
  }

  async exportDocx(docId: string, creds: RoomCreds, out: string): Promise<void> {
    const c = await this.client()
    const d = await c.open({ collaboration: this.collaboration(docId, creds, 'join') })
    try {
      await d.save({ out, force: true })
    } finally {
      await d.close({ discard: true })
    }
  }

  /**
   * Apply a revert plan as one atomic mutation plan, guarded by the revision
   * at which the block texts were verified. Nothing is applied on failure.
   */
  async applyPlan(docId: string, creds: RoomCreds, blocks: BlockRevert[]): Promise<ApplyResult> {
    const c = await this.client()
    const d = await c.open({ collaboration: this.collaboration(docId, creds, 'join') })
    try {
      const info = await d.info()
      const revision = info?.document?.revision
      // verify the session sees exactly the texts the plan was computed from
      const listed = await d.blocks.list({ includeText: true }).catch(() => null)
      const items: any[] = listed?.items ?? listed?.blocks ?? (Array.isArray(listed) ? listed : [])
      if (items.length) {
        const byId = new Map(items.map((b: any) => [String(b.nodeId ?? b.id ?? b.address?.nodeId ?? ''), String(b.text ?? '')]))
        for (const b of blocks) {
          const seen = byId.get(b.blockId)
          if (seen !== undefined && seen !== b.expectedText) return { ok: false, code: 'STALE_PLAN', message: `block ${b.blockId} changed` }
        }
      }
      let n = 0
      const steps = blocks.flatMap((b) =>
        b.edits.map((e) => ({
          id: `r${n++}`,
          op: 'text.rewrite',
          where: { by: 'target', target: textSelection(b.blockId, e.start, e.end) },
          args: { replacement: { text: e.text } },
        })),
      )
      const plan = { atomic: true, changeMode: 'direct', steps }
      const preview = await d.mutations.preview(plan)
      if (!preview?.valid) return { ok: false, code: 'PLAN_INVALID', message: JSON.stringify(preview?.failures ?? preview).slice(0, 400) }
      const guard = revision !== undefined && revision !== null ? String(revision) : preview.evaluatedRevision
      const res = await d.mutations.apply({ ...plan, expectedRevision: guard })
      if (res?.success) return { ok: true }
      return { ok: false, code: res?.failure?.code ?? 'APPLY_FAILED', message: res?.failure?.message }
    } catch (err: any) {
      return { ok: false, code: err?.code ?? 'ERROR', message: String(err?.message ?? err) }
    } finally {
      await d.close({ discard: true }).catch(() => {})
    }
  }

  async dispose() {
    if (!this.clientP) return
    try {
      const c = await this.clientP
      await c.dispose()
    } catch {
      /* already gone */
    }
    this.clientP = null
  }
}
