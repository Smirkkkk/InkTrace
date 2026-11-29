/**
 * Update authorship. The room binds every clientID to the authenticated
 * session that first writes with it; afterwards nobody else may write
 * structs under that id.
 *
 * SuperDoc writes some upkeep structs (lazily created shards, shared seeds)
 * under deterministic client ids at or above 2^32 so that concurrent creators
 * converge. Those are shared by design and attributed to "SuperDoc upkeep",
 * never to a person.
 */
import * as Y from 'yjs'

export const MAINTENANCE_CLIENT_MIN = 2 ** 32

export function isMaintenanceClient(client: number): boolean {
  return client >= MAINTENANCE_CLIENT_MIN
}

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
    if (isMaintenanceClient(c)) continue
    if (revoked(c)) dead.push(c)
    const o = owner(c)
    if (o === null) bind.push(c)
    else if (o !== session) foreign.push(c)
  }
  if (dead.length) return { ok: false, reason: 'revoked_client', clients: dead }
  if (foreign.length) return { ok: false, reason: 'foreign_client', clients: foreign }
  return { ok: true, bind }
}
