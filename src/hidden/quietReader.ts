// quietReader.ts: reading bags and leaving no trace of having done so
// (survey, 2026-12-21). What an agent asks a relay about is telling: a lookup
// id is a hash anyone can compute for a place they suspect, and the server's
// own connections answer AUTH with the agent's key, so a relay would hold
// "this agent asked about that place". So a quiet read:
//
//   - goes over connections of its own, which answer AUTH with a key made for
//     that one read and thrown away: nothing is signed by the agent;
//   - logs nothing, not even a relay's NOTICE, which may quote the question;
//   - publishes nothing, and hands what it read to its caller alone.
//
// A relay still sees the lookup ids and the address they came from.
//
// It is also strict about what it could not learn. A relay that did not
// answer in full is named, whatever its reason, and not asked again in that
// read, so one dead relay costs one wait and not one a question.

import type { Plane } from 'cyberspace-core'
import type { Filter } from 'nostr-tools/filter'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { mergeAnswers, type RelayAnswer } from '../nostr/relayOutcome.js'
import { Relays } from '../nostr/relays.js'
import type { NostrEvent } from '../nostr/event.js'
import { readBags, type BagKey, type ReadBag } from './bagReader.js'
import type { Reference } from './bags.js'
import { ReferenceBatcher } from './referenceBatch.js'

export interface QuietReaderOptions {
  /** The relays to ask, the canonical one first. */
  urls: readonly string[]
  websocketImplementation?: unknown
  maxWaitMs?: number
  /** How long the whole read may take before no further question is asked. */
  deadlineMs: number
  signal?: AbortSignal
}

/** How a quiet read went: all an answer needs to say what it could not see. */
export interface QuietOutcome {
  /** Every relay answered every question in full, nothing was cut, and every cube was asked about. */
  whole: boolean
  /** The relays that answered everything they were asked. */
  answered: string[]
  /** The relays that did not, with why. */
  failed: Array<{ url: string; reason: string }>
  /** Cubes no relay was asked about: the time ran out, or no relay was left. */
  unasked: number
  /** Reads that stopped at the most one question set holds. */
  cuts: number
  /** Questions sent, over all relays. */
  requests: number
  seconds: number
}

export class QuietReader {
  private readonly relays: Relays
  private readonly references: ReferenceBatcher
  private readonly failed = new Map<string, string>()
  private readonly began = performance.now()
  private requests = 0
  private unasked = 0
  private cuts = 0

  constructor(private readonly options: QuietReaderOptions) {
    const once = generateSecretKey()
    this.relays = new Relays({ urls: [...options.urls], signAuth: async (t) => finalizeEvent(t, once), websocketImplementation: options.websocketImplementation, maxWaitMs: options.maxWaitMs, log: () => {} })
    this.references = new ReferenceBatcher(async (filter) => mergeAnswers(await this.ask(filter)))
  }

  /** The relays still answering. */
  private get live(): string[] {
    return this.relays.urls.filter((u) => !this.failed.has(u))
  }

  private get stopped(): boolean {
    return !!this.options.signal?.aborted || performance.now() - this.began > this.options.deadlineMs
  }

  private async ask(filter: Filter): Promise<RelayAnswer[]> {
    const urls = this.live
    if (urls.length === 0) return []
    this.requests += urls.length
    const answers = await this.relays.queryEach(filter, undefined, urls)
    for (const a of answers) if (a.outcome !== 'answered') this.failed.set(a.url, a.reason)
    return answers
  }

  /** Every bag sealed to these cubes, each as it opens. */
  async read(keys: ReadonlyMap<string, BagKey>, plane: Plane, onBag: (bag: ReadBag) => void): Promise<void> {
    let left = keys.size
    const { cuts } = await readBags({ ask: (f) => this.ask(f), canonical: this.relays.canonical, resolve: (ref) => this.references.resolve(ref) }, keys, plane, onBag, (cubes) => {
      if (this.stopped || this.live.length === 0) return false
      left -= cubes
      return true
    })
    this.unasked += left
    this.cuts += cuts
  }

  /** Whether a question asked now would reach a relay: there is time, and one still answers. */
  get asking(): boolean {
    return !this.stopped && this.live.length > 0
  }

  /** The event a reference names, or null: a public object something placed is made of (scene). Ask `asking` first: past its time it asks nobody. */
  resolve(ref: Reference): Promise<NostrEvent | null> {
    return this.stopped ? Promise.resolve(null) : this.references.resolve(ref).catch(() => null)
  }

  outcome(): QuietOutcome {
    const failed = [...this.failed].map(([url, reason]) => ({ url, reason }))
    return { whole: failed.length === 0 && this.cuts === 0 && this.unasked === 0, answered: this.live, failed, unasked: this.unasked, cuts: this.cuts, requests: this.requests, seconds: (performance.now() - this.began) / 1000 }
  }

  /** Close its connections; its key goes with it. */
  close(): void {
    this.relays.close()
  }
}
