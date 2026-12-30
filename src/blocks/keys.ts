// keys.ts: whose block layers count, as ONOSENDAI counts them (DECK-0009
// §4.4, §7.1; ONOSENDAI lib/terrain/builderStatus.ts keyStatusOn and
// blockLayer.ts builderKeyValid, countedLayers). A layer counts only when its
// builder key is named on one of its author's own moves and not retired, its
// author is not muted, it is dated no more than 600 s ahead, and its author is
// among the 64 a chunk counts. Asked of the canonical relay, as the app asks:
// the author's retirements by the R index (one filter for the keys, one for
// `all`), then their namings by the b index. A key named nowhere the b index
// finds (a naming written before the index tag, which the app finds by
// paging the author's moves) is left unknown: its layer does not count, and
// its cells are never the agent's to touch.

import type { Relays } from '../nostr/relays.js'
import { normalizeURL } from 'nostr-tools/utils'
import { isAuthentic, type NostrEvent } from '../nostr/event.js'

const ACTION = 3333
/** A layer dated more than this many seconds past the reader's clock is not counted yet (§7.1). */
export const FUTURE_SLACK_SECONDS = 600
/** The most authors a reader counts in one chunk (§7.1). */
export const AUTHORS_MAX = 64
/** How many of a key's namings the b question asks for (builderStatus.ts NAMING_INDEX_PER_KEY). */
const NAMING_INDEX_PER_KEY = 4
const NAMING_PAGE = 500
/** Keys asked alone when a full answer may have crowded them out (builderStatus.ts NEAR_KEYS_MAX). */
const ALONE_MAX = 8
/** How long a decided key and a mute list are kept (the app checks every ten minutes). */
const KEEP_S = 600
/** How long a key left unknown is kept before it is asked again. */
const KEEP_UNKNOWN_S = 60
/** The most authors checked in one read; the rest are left unknown. */
export const CHECK_AUTHORS_MAX = 128

/**
 * - valid: named on the author's own move, not retired (§4.4);
 * - void: retired by name, or named before the author's newest `all` (ONOSENDAI ignores its layers), or
 *   named nowhere by an author with no move at all (a throwaway key: nothing can ever have named it);
 * - unknown: the relay answered, and no naming carrying the b index was found;
 * - unanswered: the canonical relay did not answer a question (a timeout, a rate limit), so nothing is known.
 */
export type KeyStatus = 'valid' | 'void' | 'unknown' | 'unanswered'

/** §4.4: a key is valid when named, never retired by name, and named after its author's newest `all` (builderKeyValid). */
export function builderKeyValid(k: string, events: ReadonlyArray<{ created_at: number; tags: string[][] }>): boolean {
  let named: number | null = null
  let retired = false
  let lastAll: number | null = null
  for (const e of events) for (const t of e.tags) {
    if (t[0] === 'builder' && t[1] === k) named = named === null ? e.created_at : Math.max(named, e.created_at)
    if (t[0] === 'builder-retire' && t[1] === k) retired = true
    if (t[0] === 'builder-retire' && t[1] === 'all') lastAll = lastAll === null ? e.created_at : Math.max(lastAll, e.created_at)
  }
  if (named === null || retired) return false
  return lastAll === null || named > lastAll
}

/**
 * What the canonical relay says of one author's key: its status, whether it
 * was retired by name, and the newest `all` retirement of the author (null
 * when none), which voids every key named before it and must never be named
 * again (§4.2).
 */
export interface KeyFacts { status: KeyStatus; retiredByName: boolean; lastAll: number | null }

export class BuilderChecks {
  private readonly keys = new Map<string, { facts: KeyFacts; at: number }>()
  private mutesKept: { set: Set<string>; at: number; who: string } | null = null

  constructor(private readonly relays: Relays, private readonly now: () => number) {}

  /** One question to the canonical relay: its events, or null when it did not answer. */
  private async ask(filter: Record<string, unknown>): Promise<NostrEvent[] | null> {
    const canon = normalizeURL(this.relays.canonical)
    const [a] = await this.relays.queryEach(filter as never, undefined, [canon])
    return a && a.outcome === 'answered' ? a.events : null
  }

  /** The status of each of an author's keys (keyStatusOn, its R and b questions). */
  async status(author: string, keys: readonly string[]): Promise<Map<string, KeyFacts>> {
    const now = this.now()
    const out = new Map<string, KeyFacts>()
    const want: string[] = []
    for (const k of new Set(keys)) {
      const kept = this.keys.get(`${author}|${k}`)
      if (kept && now - kept.at < (kept.facts.status === 'unknown' ? KEEP_UNKNOWN_S : KEEP_S)) out.set(k, kept.facts)
      else want.push(k)
    }
    if (want.length === 0) return out
    const done = (facts: Map<string, KeyFacts>, lastAll: number | null): Map<string, KeyFacts> => {
      for (const k of want) {
        const f = facts.get(k) ?? { status: 'unanswered', retiredByName: false, lastAll }
        // An unanswered question is never kept: the next check asks again.
        if (f.status !== 'unanswered') this.keys.set(`${author}|${k}`, { facts: f, at: now })
        out.set(k, f)
      }
      return out
    }
    // The author's own moves that name or retire a key, signatures checked.
    const own = (es: NostrEvent[]): NostrEvent[] => es.filter((e) => e.pubkey === author && e.kind === ACTION && e.tags.some((t) => t[0] === 'builder' || t[0] === 'builder-retire') && isAuthentic(e))
    // Two R filters, never one holding both (a 64-hex value and a word in one filter is refused by the canonical relay).
    const retirements: NostrEvent[] = []
    for (const values of [want, ['all']]) {
      const got = await this.ask({ kinds: [ACTION], authors: [author], '#R': values })
      if (!got) return done(new Map(), null)
      retirements.push(...own(got))
    }
    let lastAll: number | null = null
    for (const e of retirements) if (e.tags.some((t) => t[0] === 'builder-retire' && t[1] === 'all')) lastAll = Math.max(lastAll ?? e.created_at, e.created_at)
    const facts = new Map<string, KeyFacts>()
    const byName = (k: string): boolean => retirements.some((e) => e.tags.some((t) => t[0] === 'builder-retire' && t[1] === k))
    for (const k of want) if (byName(k)) facts.set(k, { status: 'void', retiredByName: true, lastAll })
    const ask = want.filter((k) => !facts.has(k))
    if (ask.length) {
      const limit = Math.min(NAMING_PAGE, NAMING_INDEX_PER_KEY * ask.length)
      const got = await this.ask({ kinds: [ACTION], authors: [author], '#b': ask, limit })
      if (!got) return done(facts, lastAll)
      const indexed = own(got)
      const namesOf = (k: string): NostrEvent[] => indexed.filter((e) => e.tags.some((t) => t[0] === 'builder' && t[1] === k))
      const unanswered = new Set<string>()
      if (ask.length > 1 && got.length >= limit) {
        for (const k of ask.filter((x) => namesOf(x).length === 0).slice(0, ALONE_MAX)) {
          const one = await this.ask({ kinds: [ACTION], authors: [author], '#b': [k], limit: NAMING_INDEX_PER_KEY })
          if (one) indexed.push(...own(one))
          else unanswered.add(k)
        }
      }
      // A key named nowhere, by an author with no move at all: a throwaway, which no move of theirs can ever have
      // named (§4.2): void. One question, asked only then; no answer leaves those keys unanswered.
      let moves: boolean | null = null
      if (ask.some((k) => !unanswered.has(k) && namesOf(k).length === 0)) {
        const any = await this.ask({ kinds: [ACTION], authors: [author], limit: 1 })
        moves = any === null ? null : any.some((e) => e.pubkey === author && e.kind === ACTION)
      }
      for (const k of ask) {
        if (unanswered.has(k)) continue
        const namings = namesOf(k)
        if (namings.length === 0 && moves === null) unanswered.add(k)
        else if (namings.length === 0 && !moves) facts.set(k, { status: 'void', retiredByName: false, lastAll })
        else if (namings.length === 0) facts.set(k, { status: 'unknown', retiredByName: false, lastAll })
        else if (builderKeyValid(k, [...retirements, ...namings])) facts.set(k, { status: 'valid', retiredByName: false, lastAll })
        // Named, but every naming before the newest `all`: void, as ONOSENDAI reads it.
        else facts.set(k, { status: 'void', retiredByName: false, lastAll })
      }
    }
    return done(facts, lastAll)
  }

  /** Forget what is kept of a key, so the next check asks again (after the agent names its own). */
  forget(author: string, key: string): void { this.keys.delete(`${author}|${key}`) }

  /**
   * The authors muted for the agent: the public `p` entries of its own mute
   * list (NIP-51, kind 10000) and of its operator's, since it reads for them.
   * Kept ten minutes; an unanswered question keeps the last list.
   */
  async mutes(who: readonly string[]): Promise<Set<string>> {
    const now = this.now()
    const key = [...who].sort().join(',')
    if (this.mutesKept && this.mutesKept.who === key && now - this.mutesKept.at < KEEP_S) return this.mutesKept.set
    if (who.length === 0) return new Set()
    const got = await this.ask({ kinds: [10000], authors: [...who] })
    if (!got) return this.mutesKept?.set ?? new Set()
    const newest = new Map<string, NostrEvent>()
    for (const e of got) if (who.includes(e.pubkey) && isAuthentic(e) && (!newest.has(e.pubkey) || e.created_at > newest.get(e.pubkey)!.created_at)) newest.set(e.pubkey, e)
    const set = new Set<string>()
    for (const e of newest.values()) for (const t of e.tags) if (t[0] === 'p' && /^[0-9a-f]{64}$/.test(t[1] ?? '')) set.add(t[1])
    this.mutesKept = { set, at: now, who: key }
    return set
  }
}
