// objectReads.ts: what one read of bags shares between the references in them.
//
// Each referenced object is fetched, checked and unpacked once in a read, and
// every entry that names it shares the result. There is a limit on the total a
// read takes in. Two allowances of that size are kept apart: one for the bags
// of the agent and its operator, one for everybody else's, divided between
// their authors while more than one has bags to read (`share`). An object
// already in the read is always there for the entries that name it, whatever
// is left. What did not fit is counted, so the reader can say so.
//
// One of these lives for one read (a look, a find) and is then let go, so an
// object edited since is seen at the next read.

import type { NostrEvent } from '../nostr/event.js'
import type { ShardModel } from 'sno-core/shards'
import type { Reference } from './bags.js'

/** The limit on the total of referenced objects one read takes in for each allowance, in bytes as the relays send them. A full bag of 850 objects of 9 KB each fits. */
export const READ_OBJECT_BYTES = 8_000_000
/** The most shares the other authors' allowance is divided into. */
export const AUTHOR_SHARES = 4
/** How many objects are asked for first, and the most asked for at once. */
export const FIRST_ASKED = 20
export const MOST_ASKED = 200

/** What a reader is told of the references left out of a read, and what to do about them. */
export function leftOutWords(n: number, next = 'to see more, call find with a smaller max_height, which reads only the smaller cubes around you, or stand closer to what you want first'): string {
  return `${n} object(s) placed by reference were left out: one read opens at most ${READ_OBJECT_BYTES / 1_000_000} MB of them; ${next}`
}

/** What a referenced event opened to: the event, and the object or message it holds. */
export interface OpenedObject { target: NostrEvent; sealed: boolean; shard?: ShardModel; text?: string }

export interface ObjectReadsOptions {
  /** The reader's own public key: what it wrote itself and placed in its own bags is not counted. */
  own?: string
  operator?: string | null
  /** How many authors this read hands one bag at a time, when the caller knows: none takes more than its share. */
  among?: number
  limit?: number
}

interface Allowance { bytes: number; full: boolean }

export class ObjectReads {
  /** The events taken in, by name (an id or an address); null for one no relay returned. */
  private readonly events = new Map<string, NostrEvent | null>()
  private readonly asking = new Map<string, Promise<void>>()
  private readonly opened = new Map<string, Promise<OpenedObject | null>>()
  private readonly trusted: Allowance = { bytes: 0, full: false }
  private readonly others: Allowance = { bytes: 0, full: false }
  private readonly byAuthor = new Map<string, Allowance>()
  private readonly own?: string
  private readonly operator: string | null
  private readonly limit: number
  private readonly among: number
  private shares: number
  private seen = 0
  private seenBytes = 0
  /** The references left out because the read had taken in all it may. */
  readonly leftOut: Reference[] = []

  constructor(options: ObjectReadsOptions = {}) {
    this.own = options.own
    this.operator = options.operator ?? null
    this.limit = options.limit ?? READ_OBJECT_BYTES
    this.among = options.among ?? 1
    this.shares = 1
    this.share(1)
  }

  /** The order an author's bags are read in: the agent's own, its operator's, anyone else's. */
  rank(author: string): number {
    return author === this.own ? 0 : author === this.operator ? 1 : 2
  }

  /** Divide the others' allowance between so many authors, or give all of it to whoever still has something to read (1). */
  share(authors: number): void {
    this.shares = Math.max(1, Math.min(AUTHOR_SHARES, Math.max(this.among, authors)))
  }

  /** How many bytes a bag by this author may still take in: 0 once something did not fit. */
  room(author: string): number {
    if (this.rank(author) < 2) return this.trusted.full ? 0 : Math.max(0, this.limit - this.trusted.bytes)
    if (this.others.full) return 0
    const left = this.limit - this.others.bytes
    if (this.shares === 1) return Math.max(0, left)
    const mine = this.byAuthor.get(author)
    return mine?.full ? 0 : Math.max(0, Math.min(left, this.limit / this.shares - (mine?.bytes ?? 0)))
  }

  /** Whether a bag by this author was held to its author's share and could still take in more without it. */
  waits(author: string): boolean {
    return this.shares > 1 && this.rank(author) === 2 && !this.others.full && this.room(author) === 0
  }

  /** Whether the event at `name` was asked for and is known: taken in, or on no relay. */
  has(name: string): boolean {
    return this.events.has(name)
  }

  get(name: string): NostrEvent | null {
    return this.events.get(name) ?? null
  }

  /** How many objects to ask for next, for a bag by this author: few until their size is known, then what should fit. */
  step(author: string): number {
    if (this.seen === 0) return FIRST_ASKED
    return Math.max(1, Math.min(MOST_ASKED, Math.ceil(this.room(author) / (this.seenBytes / this.seen))))
  }

  /** Whether this object is the agent's own writing in its own bag, by its address. */
  isFree(author: string, ref: Reference): boolean {
    return author === this.own && ref[0] === 'a' && ref[1].split(':')[1] === author
  }

  /** Ask for the event at `name` for a bag by `author`, once, and take it in when it fits. */
  async take(name: string, author: string, fetch: () => Promise<NostrEvent | null>): Promise<void> {
    if (this.events.has(name)) return
    const under = this.asking.get(name)
    if (under) return under
    const run = fetch().catch(() => null).then((ev) => {
      if (!ev) { this.events.set(name, null); return }
      const size = JSON.stringify(ev).length
      this.seen++
      this.seenBytes += size
      if (!(author === this.own && ev.pubkey === author)) {
        const trusted = this.rank(author) < 2
        const mine = trusted ? this.trusted : this.byAuthor.get(author) ?? { bytes: 0, full: false }
        if (!trusted) this.byAuthor.set(author, mine)
        const pool = trusted ? this.trusted : this.others
        if (pool.full || pool.bytes + size > this.limit) { pool.full = true; return }
        if (!trusted && this.shares > 1 && (mine.full || mine.bytes + size > this.limit / this.shares)) { mine.full = true; return }
        if (!trusted) mine.bytes += size
        pool.bytes += size
      }
      this.events.set(name, ev)
    }).finally(() => this.asking.delete(name))
    this.asking.set(name, run)
    return run
  }

  /** What opening the event kept under `key` gives, worked out once. */
  open(key: string, how: () => Promise<OpenedObject | null>): Promise<OpenedObject | null> {
    let had = this.opened.get(key)
    if (!had) this.opened.set(key, had = how())
    return had
  }
}

/** Something a read opens: a bag's author, and the height of its cube. */
export interface Readable { author: string; height: number }

/**
 * Opens the bags of one read in order: the agent's own, its operator's, then
 * everybody else's, the smallest cube first. While several other authors may
 * have bags here, each is held to a share of the limit; a bag that reached
 * its author's share with room left overall is opened again at the end, with
 * whatever nobody else used. `open` reads one bag, taking its references
 * through `reads`; `done` is handed the result, once a bag.
 */
export class InOrder<T extends Readable, R> {
  private readonly later: T[] = []

  constructor(private readonly reads: ObjectReads, private readonly open: (bag: T) => Promise<R>, private readonly done: (bag: T, result: R, leftOut: Reference[]) => void) {}

  /** Open these. `more`: others follow in the same read; without it, those that waited are finished too. */
  async add(bags: readonly T[], more = false): Promise<void> {
    const others = new Set(bags.filter((b) => this.reads.rank(b.author) === 2).map((b) => b.author))
    this.reads.share(more || this.later.length ? AUTHOR_SHARES : others.size)
    for (const bag of [...bags].sort((a, b) => this.reads.rank(a.author) - this.reads.rank(b.author) || a.height - b.height)) await this.one(bag)
    if (more) return
    this.reads.share(1)
    for (const bag of this.later.splice(0)) await this.one(bag)
  }

  private async one(bag: T): Promise<void> {
    const before = this.reads.leftOut.length
    const result = await this.open(bag)
    if (this.reads.leftOut.length > before && this.reads.waits(bag.author)) {
      this.reads.leftOut.length = before
      this.later.push(bag)
      return
    }
    this.done(bag, result, this.reads.leftOut.slice(before))
  }
}
