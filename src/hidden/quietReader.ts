// quietReader.ts: reading bags and leaving no trace of having done so
// (survey, 2026-12-21). What an agent asks a relay about is telling: a lookup
// id is a hash anyone can compute for a place they suspect, and the server's
// own connections answer AUTH with the agent's key, so a relay would hold
// "this agent asked about that place". So a quiet read:
//
//   - goes over connections of its own, which answer AUTH with a key made for
//     that one read and thrown away: nothing is signed by the agent;
//   - logs nothing, not even a relay's NOTICE, which may quote the question,
//     nor the nostr library's own warning about a malformed message, which
//     quotes the message (relays.ts `silent`);
//   - publishes nothing, and hands what it read to its caller alone.
//
// A relay still sees the lookup ids and the address they came from.
//
// It is also strict about what it could not learn. A relay that did not
// answer in full is named, whatever its reason, and not asked again in that
// read, so one dead relay costs one wait and not one a question. When the time
// is up, or the caller cancels, the questions in flight end there and then.

import type { Plane } from 'cyberspace-core'
import type { Filter } from 'nostr-tools/filter'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { mergeAnswers, type RelayAnswer } from '../nostr/relayOutcome.js'
import { Relays } from '../nostr/relays.js'
import type { NostrEvent } from '../nostr/event.js'
import { quoted } from '../nearby.js'
import { readBags, type BagKey, type ReadBag } from './bagReader.js'
import type { Reference } from './bags.js'
import { ObjectReads } from './objectReads.js'
import { ReferenceBatcher } from './referenceBatch.js'

export interface QuietReaderOptions {
  /** The relays to ask, the canonical one first. */
  urls: readonly string[]
  websocketImplementation?: unknown
  maxWaitMs?: number
  /** How long the whole read may take: at that moment every question still open ends unanswered. */
  deadlineMs: number
  signal?: AbortSignal
  /** What the read shares between its bags, and its limit (objectReads.ts). */
  reads?: ObjectReads
}

/** How a quiet read went: all an answer needs to say what it could not see. */
export interface QuietOutcome {
  /** Every relay answered every question in full, nothing was cut or left out, and every cube was asked about. */
  whole: boolean
  /** The relays that answered everything they were asked. */
  answered: string[]
  /** The relays that did not, with why: a relay's own words among them, so each is quoted. */
  failed: Array<{ url: string; reason: string }>
  /** Cubes no relay was asked about: the time ran out, or no relay was left. */
  unasked: number
  /** Bags that came but were not opened: the time ran out. */
  unopened: number
  /** Referenced objects left out: the read had taken in all it may. */
  leftOut: number
  /** Reads that stopped at the most one question set holds. */
  cuts: number
  /** Questions sent, over all relays. */
  requests: number
  seconds: number
}

/** The author an object named by no bag counts under: with what strangers place. */
const NOBODY = ''

export class QuietReader {
  private readonly relays: Relays
  private readonly references: ReferenceBatcher
  private readonly reads: ObjectReads
  private readonly failed = new Map<string, string>()
  private readonly began = performance.now()
  private requests = 0
  private unasked = 0
  private unopened = 0
  /** Fires when the time is up or the caller cancels. */
  private readonly over = new AbortController()
  private readonly timer: ReturnType<typeof setTimeout>
  private readonly cancel = (): void => this.over.abort('the call was cancelled')
  private cuts = 0
  private readonly wanted: Array<{ name: string; ref: Reference; done: () => void }> = []
  private stepping = false

  constructor(private readonly options: QuietReaderOptions) {
    const once = generateSecretKey()
    this.reads = options.reads ?? new ObjectReads()
    this.relays = new Relays({ urls: [...options.urls], signAuth: async (t) => finalizeEvent(t, once), websocketImplementation: options.websocketImplementation, maxWaitMs: options.maxWaitMs, log: () => {}, silent: true })
    this.timer = setTimeout(() => this.over.abort(`the ${Math.round(options.deadlineMs / 1000)} s this read may take ran out`), options.deadlineMs)
    if (options.signal?.aborted) this.cancel()
    else options.signal?.addEventListener('abort', this.cancel, { once: true })
    this.references = new ReferenceBatcher(async (filter) => mergeAnswers(await this.ask(filter)))
  }

  /** The relays still answering. */
  private get live(): string[] {
    return this.relays.urls.filter((u) => !this.failed.has(u))
  }

  private get stopped(): boolean {
    return this.over.signal.aborted
  }

  /** One relay's answer, or, when the read is over first, that it gave none. */
  private askRelay(url: string, filter: Filter): Promise<RelayAnswer> {
    const { signal } = this.over
    const none = (): RelayAnswer => ({ url, outcome: 'unreachable', reason: String(signal.reason), events: [] })
    if (signal.aborted) return Promise.resolve(none())
    return new Promise((done) => {
      const end = (): void => done(none())
      signal.addEventListener('abort', end, { once: true })
      this.relays.queryEach(filter, undefined, [url])
        .then(([answer]) => done(answer), () => done({ url, outcome: 'unreachable', reason: 'connection failed', events: [] }))
        .finally(() => signal.removeEventListener('abort', end))
    })
  }

  private async ask(filter: Filter): Promise<RelayAnswer[]> {
    const urls = this.live
    if (urls.length === 0) return []
    if (!this.stopped) this.requests += urls.length
    const answers = await Promise.all(urls.map((url) => this.askRelay(url, filter)))
    for (const a of answers) if (a.outcome !== 'answered') this.failed.set(a.url, a.reason)
    return answers
  }

  /** Every bag sealed to these cubes, each as it opens. */
  async read(keys: ReadonlyMap<string, BagKey>, plane: Plane, onBag: (bag: ReadBag) => void): Promise<void> {
    let left = keys.size
    const { cuts, unopened } = await readBags({ ask: (f) => this.ask(f), canonical: this.relays.canonical, resolve: (ref) => this.references.resolve(ref), reads: this.reads }, keys, plane, onBag, (cubes) => {
      if (this.stopped || this.live.length === 0) return false
      left -= cubes
      return true
    })
    this.unasked += left
    this.cuts += cuts
    this.unopened += unopened
  }

  /** The event a reference names, once a read and within what a read takes in: a public object something placed is made of (scene). Or why there is none. */
  async resolve(ref: Reference): Promise<NostrEvent | 'not found' | 'not asked' | 'too much'> {
    const asking = (): boolean => !this.stopped && this.live.length > 0
    const name = `${ref[0]}:${ref[1]}`
    if (!this.reads.has(name)) {
      if (!asking()) return 'not asked'
      await new Promise<void>((done) => {
        this.wanted.push({ name, ref, done })
        if (!this.stepping) { this.stepping = true; setTimeout(() => void this.steps(), 0) }
      })
      if (!this.reads.has(name)) return this.reads.room(NOBODY) > 0 ? 'not asked' : 'too much'
    }
    return this.reads.get(name) ?? (asking() ? 'not found' : 'not asked')
  }

  /** Ask for the objects `resolve` wants in growing steps, as unbag asks for a bag's: few until their size is known, and none once there is no room. */
  private async steps(): Promise<void> {
    while (this.wanted.length) {
      await Promise.all(this.wanted.splice(0, this.reads.step(NOBODY)).map(async ({ name, ref, done }) => {
        if (!this.stopped && this.live.length > 0 && this.reads.room(NOBODY) > 0) await this.reads.take(name, NOBODY, () => this.references.resolve(ref))
        done()
      }))
    }
    this.stepping = false
  }

  outcome(): QuietOutcome {
    const failed = [...this.failed].map(([url, reason]) => ({ url, reason: quoted(reason, 120) }))
    const leftOut = this.reads.leftOut.length
    return { whole: failed.length === 0 && leftOut === 0 && this.cuts === 0 && this.unasked === 0 && this.unopened === 0, answered: this.live, failed, unasked: this.unasked, unopened: this.unopened, leftOut, cuts: this.cuts, requests: this.requests, seconds: (performance.now() - this.began) / 1000 }
  }

  /** Close its connections; its key goes with it. */
  close(): void {
    clearTimeout(this.timer)
    this.options.signal?.removeEventListener('abort', this.cancel)
    this.relays.close()
  }
}
