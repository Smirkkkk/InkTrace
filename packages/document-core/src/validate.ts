/**
 * Update authorship. The room binds every clientID to the authenticated
 * session that first writes with it; afterwards nobody else may write
 * structs under that id, and a revoked session's ids are dead.
 */
import * as Y from 'yjs'

export function updateClients(update: Uint8Array): number[] {
  const { structs } = Y.decodeUpdate(update)
  return [...new Set(structs.map((s) => s.id.client))]
}

export type BindingDecision =
  | { ok: true; bind: number[] }
  | { ok: false; reason: 'malformed' | 'foreign_client' | 'revoked_client'; clients: number[] }

/**
 * Decide whether `session` may apply `update`.
 * `owner(client)` returns the session that owns a client id, or null if unbound.
 */
export function checkUpdateBinding(
  update: Uint8Array,
  session: string,
  owner: (client: number) => string | null,
  revoked: (client: number) => boolean,
): BindingDecision {
  let clients: number[]
  try {
    clients = updateClients(update)
  } catch {
    return { ok: false, reason: 'malformed', clients: [] }
  }
  const bind: number[] = []
  const foreign: number[] = []
  const dead: number[] = []
  for (const c of clients) {
    if (revoked(c)) dead.push(c)
    const o = owner(c)
    if (o === null) bind.push(c)
    else if (o !== session) foreign.push(c)
  }
  if (dead.length) return { ok: false, reason: 'revoked_client', clients: dead }
  if (foreign.length) return { ok: false, reason: 'foreign_client', clients: foreign }
  return { ok: true, bind }
}
