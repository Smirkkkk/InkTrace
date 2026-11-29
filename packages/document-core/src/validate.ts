/**
 * Server-side authorship check: a connection may only introduce new structs
 * under the clientID the server assigned to it. Deletions are allowed (normal
 * editing) and are attributed to the authenticated sender of the update.
 */
import * as Y from 'yjs'

export function updateClients(update: Uint8Array): number[] {
  const { structs } = Y.decodeUpdate(update)
  return [...new Set(structs.map((s) => s.id.client))]
}

export type AuthorCheck = { ok: true } | { ok: false; foreign: number[] }

export function checkUpdateAuthor(update: Uint8Array, allowed: ReadonlySet<number>): AuthorCheck {
  let clients: number[]
  try {
    clients = updateClients(update)
  } catch {
    return { ok: false, foreign: [-1] }
  }
  const foreign = clients.filter((c) => !allowed.has(c))
  return foreign.length ? { ok: false, foreign } : { ok: true }
}
