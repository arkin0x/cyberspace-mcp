// referenceBatch.ts: fetching the events a bag's reference entries name, in
// batches (spec 7.6 Reading, rule 2; ONOSENDAI lib/references.ts at cb23913c).
//
// A reference is ["a", "<kind>:<pubkey>:<d>", relay, coord], which follows
// its author's edits, or ["e", id, relay, coord], which pins one version.
// Every reference asked for in the same turn of the event loop is fetched
// together: one query per kind and author ({"kinds": [k], "authors": [pk],
// "#d": [d, ...]}) and one per set of ids, in chunks of REFERENCE_BATCH. A bag
// of hidden objects, which share a kind and an author, opens with a handful
// of queries rather than one per entry, so a full bag (some 850 references)
// is not 850 round trips. Each filter carries one tag filter at most, which
// every relay takes (strfry allows three).
//
// No cache: a reference may name a newer version next time, and the agent
// reads seldom. Only the configured relays are asked, never a hinted one
// (spec 7.6 References), as before.

import type { Filter } from 'nostr-tools/filter'
import type { NostrEvent } from '../nostr/event.js'
import type { Reference } from './bags.js'

/** The most `d` values or ids one query carries: small enough that a relay's own result limit never cuts an answer short. */
export const REFERENCE_BATCH = 100

interface Waiting { ref: Reference; done: (ev: NostrEvent | null) => void }

const HEX_64 = /^[0-9a-f]{64}$/

/** The `d` of an `a` reference's address. */
function dOf(ref: Reference): string {
  return ref[1].split(':').slice(2).join(':')
}

/** The newest event for an address among `found`, as a relay keeps it. */
function newestAt(found: NostrEvent[], ref: Reference): NostrEvent | null {
  const [kind, pubkey] = ref[1].split(':')
  const d = dOf(ref)
  return found.filter((e) => String(e.kind) === kind && e.pubkey === pubkey && (e.tags.find((t) => t[0] === 'd')?.[1] ?? '') === d)
    .sort((a, b) => b.created_at - a.created_at)[0] ?? null
}

/** The query a reference joins: for an address, its kind and author; null for one that names nothing fetchable. */
function groupOf(ref: Reference): string | null {
  if (ref[0] === 'e') return HEX_64.test(ref[1]) ? 'e' : null
  const [kind, pubkey] = ref[1].split(':')
  const k = Number(kind)
  if (!Number.isInteger(k) || k < 0 || !HEX_64.test(pubkey ?? '')) return null
  return `a|${k}|${pubkey}`
}

/**
 * A resolver that batches: `resolve` is what unbag takes. `query` asks the
 * configured relays and merges their answers; a query that fails answers
 * every reference in it with null.
 */
export class ReferenceBatcher {
  private pending = new Map<string, Waiting[]>()
  private scheduled = false

  constructor(private readonly query: (filter: Filter) => Promise<NostrEvent[]>, private readonly batch: number = REFERENCE_BATCH) {}

  /** The event a reference names, or null. */
  resolve(ref: Reference): Promise<NostrEvent | null> {
    const group = groupOf(ref)
    if (!group) return Promise.resolve(null)
    return new Promise((done) => {
      const list = this.pending.get(group)
      if (list) list.push({ ref, done })
      else this.pending.set(group, [{ ref, done }])
      if (!this.scheduled) {
        this.scheduled = true
        setTimeout(() => this.flush(), 0)
      }
    })
  }

  private flush(): void {
    this.scheduled = false
    const groups = this.pending
    this.pending = new Map()
    for (const [group, waiting] of groups) void this.fetchGroup(group, waiting).catch(() => { for (const w of waiting) w.done(null) })
  }

  private async fetchGroup(group: string, waiting: Waiting[]): Promise<void> {
    for (let i = 0; i < waiting.length; i += this.batch) {
      const chunk = waiting.slice(i, i + this.batch)
      let found: NostrEvent[] = []
      try {
        if (group === 'e') {
          found = await this.query({ ids: [...new Set(chunk.map((w) => w.ref[1]))] })
        } else {
          const [, kind, pubkey] = group.split('|')
          found = await this.query({ kinds: [Number(kind)], authors: [pubkey], '#d': [...new Set(chunk.map((w) => dOf(w.ref)))] })
        }
      } catch { found = [] }
      for (const w of chunk) w.done(w.ref[0] === 'e' ? found.find((e) => e.id === w.ref[1]) ?? null : newestAt(found, w.ref))
    }
  }
}
