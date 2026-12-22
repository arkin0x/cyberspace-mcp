// objectReads.ts: what one read of bags shares between the references in them.
//
// A reference costs a bag a few bytes and its reader a whole object, and any
// number of references, in any number of bags, may name one object. So a read
// fetches, checks and unpacks each referenced object once and every entry that
// names it shares the result, and all the objects a read takes in on other
// authors' word are bounded together, by their size as the relays send them.
// What went past the bound is counted, so the reader can say it was left out.
//
// One of these lives for one read (a look, a find) and is then let go, so an
// object edited since is seen at the next read, as before.

import type { NostrEvent } from '../nostr/event.js'
import type { ShardModel } from 'sno-core/shards'
import type { Reference } from './bags.js'

/**
 * The most referenced objects one read takes in from other authors' bags, in
 * bytes as the relays send them. Unpacked, an object can take twenty times its
 * size in memory. A full bag of 850 objects of 9 KB each fits.
 */
export const READ_OBJECT_BYTES = 8_000_000

/** What a reader is told of the references left out of a read. */
export function leftOutWords(n: number): string {
  return `${n} object(s) placed by reference in other authors' bags were left out: one read opens at most ${READ_OBJECT_BYTES / 1_000_000} MB of them`
}

/** What a referenced event opened to: the event, and the object or message it holds. */
export interface OpenedObject { target: NostrEvent; sealed: boolean; shard?: ShardModel; text?: string }

export class ObjectReads {
  private readonly events = new Map<string, Promise<NostrEvent | null>>()
  private readonly opened = new Map<string, Promise<OpenedObject | null>>()
  private readonly refused = new Set<string>()
  private bytes = 0
  private spent = false
  /** The references left out because the read had taken in all it may. */
  readonly leftOut: Reference[] = []

  /** `own`: the reader's own public key, whose bags are read whole: nobody else can fill them. */
  constructor(private readonly own?: string, private readonly limit: number = READ_OBJECT_BYTES) {}

  /** Whether a bag by this author counts toward the bound. */
  bounded(author: string): boolean {
    return author !== this.own
  }

  /** Whether the bound was reached: nothing more is fetched for other authors' bags. */
  get full(): boolean {
    return this.spent
  }

  /** The event at `name` (an id or an address), asked for once, and counted when it arrives for a bag that counts. */
  event(name: string, bounded: boolean, fetch: () => Promise<NostrEvent | null>): Promise<NostrEvent | null> {
    const had = this.events.get(name)
    if (had && !(this.refused.has(name) && !bounded)) return had
    this.refused.delete(name)
    const asked = fetch().catch(() => null).then((ev) => {
      if (!ev || !bounded) return ev
      const size = JSON.stringify(ev).length
      if (this.spent || this.bytes + size > this.limit) { this.spent = true; this.refused.add(name); return null }
      this.bytes += size
      return ev
    })
    this.events.set(name, asked)
    return asked
  }

  /** Whether the event at `name` came but was over the bound. */
  wasRefused(name: string): boolean {
    return this.refused.has(name)
  }

  /** What opening the event kept under `key` gives, worked out once. */
  open(key: string, how: () => Promise<OpenedObject | null>): Promise<OpenedObject | null> {
    let had = this.opened.get(key)
    if (!had) this.opened.set(key, had = how())
    return had
  }
}
