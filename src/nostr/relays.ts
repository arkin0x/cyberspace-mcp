// relays.ts: the relays this server talks to, and how.
//
// Ported from ONOSENDAI src/lib/relay.ts at commit c9dbf53 and
// src/store/useRelays.ts at commit 8e4d0e3 (branch feat/keys-and-chests),
// rebuilt on one nostr-tools AbstractRelay per URL instead of the pool, so
// that every question is asked of each relay on its own and each relay's
// answer is kept apart (relayOutcome.ts). The policy is ONOSENDAI's:
//
//   - publishing counts on any OK true; a refusal (a NIP-01 machine-readable
//     prefix) is returned verbatim and never retried; when every relay
//     failed for a reason that is not a refusal the sockets are presumed dead,
//     dropped once, and the event is sent once more over fresh ones;
//   - every read authenticates first (NIP-42), because the canonical relay
//     auth-gates reads and answers an unauthenticated REQ with CLOSED;
//   - nostr-tools' own EOSE timer is pushed far past any deadline of ours, so
//     "answered" always means the relay said so, and our own timer decides
//     "no answer";
//   - queryEachSettled waits for the primary relay and the relays that hold
//     the chain, for up to maxWait from when the requests went out, and for
//     no other (the head-confirmation rule, chain/resolve.ts).
//
// The WebSocket implementation is injectable so the tests run this very code
// against the in-memory relay. One deliberate difference from ONOSENDAI:
// `relay.onauth` is never set, because nostr-tools rethrows an AUTH failure
// out of its own promise chain as an unhandled rejection, which ends a Node
// process; the server authenticates explicitly and catches its own errors.

import { AbstractRelay } from 'nostr-tools/abstract-relay'
import type { EventTemplate as AuthTemplate, VerifiedEvent } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { verifyEvent } from 'nostr-tools/pure'
import { normalizeURL } from 'nostr-tools/utils'
import type { NostrEvent } from './event.js'
import { LiveRegistry, type Handlers } from './liveSub.js'
import { classifyClose, mergeAnswers, type RelayAnswer } from './relayOutcome.js'
import { GuardedWebSocket } from './websocket.js'

/**
 * The canonical relay (brief, ruling 9). Configurable; this is the default.
 * It is ONOSENDAI's DEFAULT_RELAY (src/store/useRelays.ts), so an agent and
 * the people it meets read the chain's truth from the same relay. Since
 * 2026-11-05 it is the owner's own relay, wss://relay.onosendai.tech, which
 * holds the verified history copied from wss://cyberspace.nostr1.com (the
 * default from 2026-10-22). Before that the default was
 * wss://onosendai.feeds.relay.tools.
 */
export const DEFAULT_RELAY = 'wss://relay.onosendai.tech'

/**
 * The former canonical relay (canonical from 2026-10-22 to 2026-11-05), being
 * retired (the owner, 2026-11-22: "it's time to deprecate cyberspace.nostr1").
 * It is no longer in the default list, so a server started without --relay or
 * config.json relays never publishes there, never reads there, and never takes
 * its word for a head; ONOSENDAI stopped pinning it and publishing to it by
 * default the same day (ONOSENDAI #878). A list that still names it keeps
 * working, and doctor warns. The relay's history is on DEFAULT_RELAY.
 */
export const DEPRECATED_RELAY = 'wss://cyberspace.nostr1.com'

/** Whether a relay URL is on the deprecated former canonical relay's host, however it is written (as isRetiredRelay). */
export function isDeprecatedRelay(url: string): boolean {
  try {
    return new URL(normalizeURL(url.trim())).hostname.replace(/\.+$/, '') === new URL(DEPRECATED_RELAY).hostname
  } catch {
    return false
  }
}

/** The relays a server uses when neither --relay nor config.json names any: the canonical one alone. */
export const DEFAULT_RELAYS: readonly string[] = [DEFAULT_RELAY]

/** Whether a relay URL is the default canonical relay, compared the way nostr-tools normalizes URLs. */
export function isDefaultRelay(url: string): boolean {
  return normalizeURL(url) === normalizeURL(DEFAULT_RELAY)
}

/**
 * Hosts this server never dials, whichever list names them: a flag, config.json,
 * holders.json, a kind 10050, a hint. The owner ruled on 2026-10-31 that
 * wss://onosendai.feeds.relay.tools is down indefinitely: it answered HTTP 502 or
 * refused for days, and every read and write waited on it. Taking a host off this
 * list is all it takes to dial it again.
 */
export const RETIRED_HOSTS: readonly string[] = ['onosendai.feeds.relay.tools']

/**
 * Whether a relay URL is on a retired host, however it is written: by host, the
 * way nostr-tools opens it, so a scheme, a path or a trailing dot cannot get
 * around it. Not a URL at all: not retired.
 */
export function isRetiredRelay(url: string): boolean {
  try {
    return RETIRED_HOSTS.includes(new URL(normalizeURL(url.trim())).hostname.replace(/\.+$/, ''))
  } catch {
    return false
  }
}

/**
 * Where a person's contact list (kind 3) and DM relay list (kind 10050) are
 * most likely to be found, besides the configured relays: ONOSENDAI's
 * GENERAL_RELAYS (src/lib/contacts.ts), so both sides look in the same
 * places. The cyberspace relays hold movement, not these.
 */
export const GENERAL_RELAYS = ['wss://relay.primal.net', 'wss://relay.damus.io', 'wss://nos.lol']

/** ws:// or wss:// with a real host; null for anything else. */
export function normalizeRelay(input: string): string | null {
  const s = input.trim()
  if (!s || /\s/.test(s)) return null
  const withScheme = /^wss?:\/\//i.test(s) ? s : `wss://${s}`
  try {
    const u = new URL(withScheme)
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null
    if (!/^[a-z0-9.-]+$/i.test(u.hostname) || (!u.hostname.includes('.') && u.hostname !== 'localhost')) return null
    const path = u.pathname === '/' ? '' : u.pathname
    return `${u.protocol}//${u.host}${path}`.replace(/\/$/, '')
  } catch {
    return null
  }
}

export type AuthSigner = (template: AuthTemplate) => Promise<VerifiedEvent>

export interface RelaysOptions {
  /** The relays, the canonical one first. */
  urls: string[]
  /** Signs a NIP-42 AUTH template with the identity's key. */
  signAuth: AuthSigner
  /** A WebSocket class to use instead of the global one (tests). */
  websocketImplementation?: unknown
  /** How long a publish or a one-shot query waits before giving up. */
  maxWaitMs?: number
  /** Where a line of diagnostics goes; never stdout, which is the MCP channel. */
  log?: (line: string) => void
  /**
   * Print nothing at all, whatever a relay sends (hidden/quietReader.ts).
   * nostr-tools warns on the console about a message it cannot process, with
   * the relay and the event, and about an AUTH its signer refused.
   */
  silent?: boolean
  /** Called synchronously before every publish; throws to stop it (the state directory's lock, lock.ts). */
  beforePublish?: () => void
}

/** `accepted`: the relays that took the event (normalized URLs). `reasons`: each failure, verbatim, by relay. */
export type PublishResult =
  | { ok: true; accepted: string[]; reasons: Record<string, string> }
  | { ok: false; reason: string; reasons: Record<string, string> }

/**
 * A relay's own final refusal (NIP-01 OK false prefixes): asking again would
 * get the same answer. strfry also says `replaced:` (it holds a newer version
 * at that address) and `deleted:` (its author deleted it), RelayWriter.cpp.
 */
export const REFUSED = /^(blocked|invalid|duplicate|pow|restricted|error|mute|replaced|deleted)\b/i
/**
 * A relay's rate limit: NIP-01's `rate-limited:`, and grain's own words
 * (relay.onosendai.tech says "Rate limit exceeded for category: addressable"
 * with no prefix). The socket is alive: it is never dropped for this, and the
 * same event is sent again later.
 */
export const RATE_LIMITED = /^rate-limited\b|\brate limit exceeded\b/i
/** A relay's answer that may change by itself: not retried at once, left to the outbox's backoff (or a caller's own pacing). */
export const TRANSIENT = /^(rate-limited|auth-required)\b|\brate limit exceeded\b/i

/**
 * NIP-01's "already have this event": the relay holds this exact id, so it
 * took it. strfry (cyberspace.nostr1.com) says so with OK true, grain
 * (relay.onosendai.tech, canonical since 2026-11-05) with OK false, which
 * nostr-tools rejects. Taken for a refusal, the outbox settled the entry as
 * refused by the canonical relay, the agent was told nothing took it, and the
 * other relays were never asked again.
 */
export const DUPLICATE = /^duplicate:/i

/** What nostr-tools is told to wait for an EOSE: far longer than any deadline of ours. */
const NOSTR_TOOLS_EOSE_MS = 10 * 60_000

/**
 * The longest message holding an event that is read from a relay, in
 * characters: above the canonical relay's own limit on one event, 262,200
 * bytes. Other relays set other limits, or none; a longer one is not parsed.
 */
export const MAX_EVENT_MESSAGE = 300_000
/** The same for a follow list (kind 3), some 75 characters a follow: the operator's may name many thousands (operator.ts). */
export const MAX_FOLLOWS_MESSAGE = 2_000_000
/** A follow list by its own field: inside a string the quotes before the colon would be escaped. */
const IS_FOLLOWS = /"kind"\s*:\s*3\s*[,}]/

/** Drop a message holding an event past its limit before the nostr library parses it. */
function dropOversized(relay: AbstractRelay, log: (line: string) => void): void {
  const r = relay as unknown as { _onmessage(ev: { data?: unknown }): void }
  const handle = r._onmessage.bind(relay)
  r._onmessage = (ev) => {
    if (typeof ev.data === 'string' && ev.data.length > MAX_EVENT_MESSAGE && /^\s*\[\s*"EVENT"/.test(ev.data) && !(ev.data.length <= MAX_FOLLOWS_MESSAGE && IS_FOLLOWS.test(ev.data))) {
      log(`${relay.url} sent an event of ${ev.data.length} characters, over what this server reads: ignored`)
      return
    }
    handle(ev)
  }
}

interface OpenSub {
  close(reason?: string): void
  eoseTimeoutHandle?: ReturnType<typeof setTimeout>
}

interface AuthRelay {
  challenge?: string
}

interface AskOptions {
  answerMs?: number
  onSent?: () => void
  stop?: AbortSignal
  onEvent?: (ev: NostrEvent) => void
}

/** An error thrown by beforePublish (the lock's LockLostError), told apart by name so this file needs no import of the lock. */
const isLockRefusal = (err: unknown): boolean => err instanceof Error && err.name === 'LockLostError'

/** Keep nostr-tools from warning about a message it cannot process. It handles one in a single synchronous call, so nothing else's warning is lost. */
function hush(relay: AbstractRelay): void {
  const r = relay as unknown as { _onmessage(ev: unknown): void }
  const handle = r._onmessage.bind(relay)
  r._onmessage = (ev) => {
    const warn = console.warn
    console.warn = () => {}
    try { handle(ev) } finally { console.warn = warn }
  }
}

export class Relays {
  readonly canonical: string
  readonly urls: string[]
  private readonly maxWaitMs: number
  private readonly signAuth: AuthSigner
  private readonly websocketImplementation: unknown
  private readonly log: (line: string) => void
  private pool = new Map<string, AbstractRelay>()
  private authedFor = new Map<string, string>()
  /**
   * Publishes of one event on one relay socket, in flight. nostr-tools keeps
   * a socket's open publishes by event id, so a second publish of the same
   * event on it replaced the first one's promise, which then never settled:
   * an outbox retry pass sending an entry while a tool call was still sending
   * it hung that tool call. The second caller now waits on the first.
   */
  private publishing = new Map<AbstractRelay, Map<string, Promise<string>>>()
  private noChallenge = new Set<string>()
  private authSigning = new Map<string, number>()
  private registries = new Map<string, LiveRegistry>()
  private closed = false

  private readonly beforePublish?: () => void
  private readonly silent: boolean

  constructor(opts: RelaysOptions) {
    const urls = [...new Set(opts.urls.map((u) => normalizeURL(u)))]
    if (urls.length === 0) throw new Error('at least one relay is needed')
    this.canonical = urls[0]
    this.urls = urls
    this.maxWaitMs = opts.maxWaitMs ?? 8000
    this.signAuth = opts.signAuth
    this.beforePublish = opts.beforePublish
    this.silent = opts.silent ?? false
    // Node's own WebSocket, behind the guard of websocket.ts, unless a test hands in the fake one.
    this.websocketImplementation = opts.websocketImplementation ?? GuardedWebSocket
    this.log = opts.log ?? (() => {})
  }

  /** The relays other than the canonical one. */
  get others(): string[] {
    return this.urls.filter((u) => u !== this.canonical)
  }

  /** The connection to one relay, opened if it is not. Throws when it cannot be reached in time. */
  async ensureRelay(url: string, connectionTimeout = 3000): Promise<AbstractRelay> {
    if (this.closed) throw new Error('relays closed')
    const norm = normalizeURL(url)
    // Every connection comes through here, so no list can bring a retired relay back.
    if (isRetiredRelay(norm)) throw new Error('retired relay, not dialed')
    let relay = this.pool.get(norm)
    if (!relay) {
      relay = new AbstractRelay(norm, {
        verifyEvent: (ev) => verifyEvent(ev),
        websocketImplementation: this.websocketImplementation as typeof WebSocket | undefined,
        enablePing: false,
        enableReconnect: false,
      })
      relay.onnotice = (msg) => this.log(`NOTICE from ${norm}: ${msg}`)
      dropOversized(relay, this.log)
      if (this.silent) hush(relay)
      relay.publishTimeout = this.maxWaitMs
      const mine = relay
      relay.onclose = () => {
        if (this.pool.get(norm) === mine) this.pool.delete(norm)
        this.authedFor.delete(norm)
      }
      this.pool.set(norm, relay)
    }
    try {
      await relay.connect({ timeout: connectionTimeout })
    } catch (err) {
      if (this.pool.get(norm) === relay) this.pool.delete(norm)
      try { relay.close() } catch { /* never opened */ }
      throw err instanceof Error ? err : new Error(String(err ?? 'connection failed'))
    }
    return relay
  }

  /** Whether an AUTH for this relay is waiting on the signer. */
  authPending(url: string): boolean {
    return this.authSigning.has(normalizeURL(url))
  }

  private async sign(template: AuthTemplate): Promise<VerifiedEvent> {
    const relayTag = template.tags.find((t) => t[0] === 'relay')?.[1]
    const key = relayTag ? normalizeURL(relayTag) : null
    if (key) this.authSigning.set(key, (this.authSigning.get(key) ?? 0) + 1)
    try {
      const signed = await this.signAuth(template)
      // Closed while it was signed: nostr-tools would send it on a closed
      // socket from a promise nobody awaits, an unhandled rejection that ends
      // a long-lived serve. Refused here, it is caught and dropped inside
      // nostr-tools instead (arkinox, 2026-10-13).
      // The library prints that error, so a silent client leaves the AUTH unanswered: nobody waits on it once closed.
      if (this.closed && this.silent) return await new Promise<never>(() => {})
      if (this.closed) throw new Error('the relays were closed while an AUTH was signed')
      return signed
    } finally {
      if (key) {
        const left = (this.authSigning.get(key) ?? 1) - 1
        if (left > 0) this.authSigning.set(key, left)
        else this.authSigning.delete(key)
      }
    }
  }

  /**
   * Make sure the connection is authenticated before a read or write. The
   * relay is opened, its challenge waited for briefly, and the challenge
   * answered up front; a relay that never challenged is not waited for again.
   */
  async authRelay(url: string): Promise<void> {
    const norm = normalizeURL(url)
    if (this.noChallenge.has(norm)) return
    try {
      const relay = await this.ensureRelay(norm)
      const r = relay as unknown as AuthRelay
      for (let i = 0; i < 10 && !r.challenge; i++) await new Promise((res) => setTimeout(res, 40))
      if (r.challenge) {
        if (this.authedFor.get(norm) !== r.challenge) {
          await relay.auth((t) => this.sign(t))
          this.authedFor.set(norm, r.challenge)
        }
      } else {
        this.noChallenge.add(norm)
      }
    } catch (err) {
      this.log(`auth with ${norm} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async authAll(urls: string[]): Promise<void> {
    await Promise.allSettled(urls.map((u) => this.authRelay(u)))
  }

  /** Drop the sockets to these relays so the next operation opens fresh ones. Also forgets their auth. */
  dropRelays(urls: string[]): void {
    for (const url of urls) {
      const norm = normalizeURL(url)
      const relay = this.pool.get(norm)
      this.pool.delete(norm)
      this.authedFor.delete(norm)
      try { relay?.close() } catch { /* nothing open */ }
    }
  }

  /** `relay.publish`, shared by every caller publishing the same event on the same socket at once. */
  private publishOn(relay: AbstractRelay, event: NostrEvent): Promise<string> {
    let mine = this.publishing.get(relay)
    if (!mine) { mine = new Map(); this.publishing.set(relay, mine) }
    const had = mine.get(event.id)
    if (had) return had
    const sent = relay.publish(event).finally(() => {
      mine.delete(event.id)
      if (mine.size === 0 && this.publishing.get(relay) === mine) this.publishing.delete(relay)
    })
    mine.set(event.id, sent)
    return sent
  }

  private async publishOnce(urls: string[], event: NostrEvent): Promise<PublishResult> {
    this.beforePublish?.()
    await this.authAll(urls)
    const results = await Promise.allSettled(urls.map(async (url) => {
      const relay = await this.ensureRelay(url)
      try {
        // Checked once more after every wait (a connect, an AUTH), the moment before the event leaves for each relay.
        this.beforePublish?.()
        return await this.publishOn(relay, event)
      } catch (err) {
        // A relay that wants AUTH before it takes an event (some DM inboxes do) and sent its challenge only now: answer it and send once more.
        if (!/^auth-required\b/i.test(err instanceof Error ? err.message : String(err))) throw err
        if (!(await this.challengeOf(relay, 1000))) throw err
        await relay.auth((t) => this.sign(t))
        this.beforePublish?.()
        return this.publishOn(relay, event)
      }
    }))
    // A refusal by the lock (lock.ts) is no relay's answer: it stops the publish, whatever the relays said.
    const stopped = results.find((r) => r.status === 'rejected' && this.beforePublish && isLockRefusal(r.reason))
    if (stopped) throw (stopped as PromiseRejectedResult).reason
    const accepted: string[] = []
    const reasons: Record<string, string> = {}
    results.forEach((r, i) => {
      const url = normalizeURL(urls[i])
      if (r.status === 'fulfilled') { accepted.push(url); return }
      const why = r.reason instanceof Error ? r.reason.message : String(r.reason ?? 'connection failure')
      if (DUPLICATE.test(why)) accepted.push(url)
      else reasons[url] = why
    })
    if (accepted.length > 0) return { ok: true, accepted, reasons }
    const reason = Object.values(reasons).find(Boolean)
    return { ok: false, reason: reason || 'no relay accepted it', reasons }
  }

  /**
   * Send to a set of relays; ok if any accepts, the first failure otherwise.
   * When every relay failed for a reason that is not a refusal (a timeout, a
   * closed socket), the sockets are presumed dead: they are dropped and the
   * event is sent once more over fresh ones. A refusal is never retried; a
   * rate limit or an auth demand is left to the outbox's backoff.
   */
  async publishMany(urls: string[], event: NostrEvent, opts: { fresh?: boolean } = {}): Promise<PublishResult> {
    if (urls.length === 0) return { ok: false, reason: 'no relays configured', reasons: {} }
    const first = await this.publishOnce(urls, event)
    // `fresh: false`: one try only, for a caller that checked the relay is up just before (the outbox's other-relay pass).
    if (first.ok || REFUSED.test(first.reason) || TRANSIENT.test(first.reason) || opts.fresh === false) return first
    this.dropRelays(urls)
    return this.publishOnce(urls, event)
  }

  /** Whether a relay can be connected to now (one socket, or the one already open). */
  async reachable(url: string): Promise<boolean> {
    try { await this.ensureRelay(url); return true } catch { return false }
  }

  /** Send one event to every configured relay. */
  publish(event: NostrEvent): Promise<PublishResult> {
    return this.publishMany(this.urls, event)
  }

  /**
   * Ask one relay, and say which of the three things happened. A CLOSED with
   * auth-required is answered with NIP-42 auth and asked once more.
   */
  async askOne(url: string, filter: Filter, deadline: number, opts: AskOptions = {}): Promise<RelayAnswer> {
    const { answerMs, onSent, stop, onEvent } = opts
    const norm = normalizeURL(url)
    const remaining = (): number => Math.max(0, deadline - Date.now())
    const late = (events: NostrEvent[] = []): RelayAnswer => ({ url: norm, outcome: 'unreachable', reason: 'no answer in time', events })
    if (stop?.aborted) return late()
    let relay: AbstractRelay
    try {
      relay = await this.ensureRelay(norm, Math.max(answerMs === undefined ? 1 : 1_000, remaining()))
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err ?? '')
      return { url: norm, outcome: 'unreachable', reason: reason || 'connection failed', events: [] }
    }
    if (stop?.aborted) return late()
    return new Promise((resolve) => {
      const events = new Map<string, NostrEvent>()
      const got = (): NostrEvent[] => [...events.values()]
      let settled = false
      let sub: OpenSub | null = null
      let authTried = false
      const onStop = (): void => finish(late(got()))
      stop?.addEventListener('abort', onStop, { once: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (answer: RelayAnswer): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        stop?.removeEventListener('abort', onStop)
        if (sub) {
          clearTimeout(sub.eoseTimeoutHandle)
          try { sub.close() } catch { /* already closed */ }
        }
        resolve(answer)
      }
      const arm = (ms: number): void => { clearTimeout(timer); timer = setTimeout(() => finish(late(got())), ms) }
      if (answerMs === undefined) arm(remaining())
      const open = (): void => {
        try {
          sub = relay.subscribe([filter], {
            onevent: (e) => {
              if (settled || events.has(e.id)) return
              events.set(e.id, e as NostrEvent)
              onEvent?.(e as NostrEvent)
            },
            oneose: () => finish({ url: norm, outcome: 'answered', events: got() }),
            onclose: (reason) => {
              if (settled) return
              if (/^auth-required:/i.test(reason) && !authTried) {
                authTried = true
                // Some relays (grain among them) send their challenge with or after the CLOSED rather than on connect: wait for it briefly.
                this.challengeOf(relay, Math.min(1000, remaining())).then(() => relay.auth((t) => this.sign(t))).then(
                  () => { if (!settled) open() },
                  (err) => finish({ url: norm, outcome: 'refused', reason: `auth-required: ${err instanceof Error ? err.message : String(err)}`, events: got() }),
                )
                return
              }
              finish(classifyClose(norm, reason, got()))
            },
            eoseTimeout: NOSTR_TOOLS_EOSE_MS,
          }) as unknown as OpenSub
          if (answerMs !== undefined && timer === undefined) arm(answerMs)
          onSent?.()
        } catch (err) {
          finish({ url: norm, outcome: 'unreachable', reason: err instanceof Error ? err.message : String(err), events: got() })
        }
      }
      open()
    })
  }

  /** The relay's NIP-42 challenge, waited for up to `ms` when it has not come yet. */
  private async challengeOf(relay: AbstractRelay, ms: number): Promise<string | undefined> {
    const r = relay as unknown as AuthRelay
    for (let waited = 0; !r.challenge && waited < ms; waited += 40) await new Promise((res) => setTimeout(res, 40))
    return r.challenge
  }

  /** One-shot query, each relay asked and answered on its own, then closed. */
  async queryEach(filter: Filter, maxWait = this.maxWaitMs, urls: string[] = this.urls): Promise<RelayAnswer[]> {
    const list = [...new Set(urls.map((r) => normalizeURL(r)))]
    await this.authAll(list)
    const deadline = Date.now() + maxWait
    return Promise.all(list.map((url) => this.askOne(url, filter, deadline)))
  }

  /** One-shot query, merged across relays. */
  async query(filter: Filter, maxWait = this.maxWaitMs, urls: string[] = this.urls): Promise<NostrEvent[]> {
    return mergeAnswers(await this.queryEach(filter, maxWait, urls))
  }

  /**
   * Ask several relays at once, each on its own, and settle as soon as the
   * answers that matter are in: when `primary` has answered and every relay
   * of `waitFor` has answered or given up, or `maxWait` after this question's
   * first REQ went out with `primary` answered, or when every relay has
   * answered, or at `stop`, whichever comes first. A relay that has not
   * answered by then reads as unreachable ("no answer in time"); an answer
   * that comes after is handed to `onLate`.
   */
  queryEachSettled(
    urls: string[],
    filter: Filter,
    maxWait: number,
    primary: string,
    waitFor: string[],
    opts: { onSent?: () => void; stop?: AbortSignal; onLate?: (answer: RelayAnswer) => void } = {},
  ): Promise<RelayAnswer[]> {
    const list = [...new Set(urls.map((r) => normalizeURL(r)))]
    const main = normalizeURL(primary)
    const held = new Set(waitFor.map((r) => normalizeURL(r)).filter((url) => list.includes(url) && url !== main))
    const unanswered = (url: string): RelayAnswer => ({ url, outcome: 'unreachable', reason: 'no answer in time', events: [] })
    if (opts.stop?.aborted) return Promise.resolve(list.map(unanswered))
    const deadline = Date.now() + maxWait
    const answers = new Map<string, RelayAnswer>()
    const done = new AbortController()
    let primaryAnswered = false
    let firstSent: number | undefined
    const onSent = (): void => { firstSent ??= Date.now(); opts.onSent?.() }
    let cap: ReturnType<typeof setTimeout> | undefined
    return new Promise((resolve) => {
      let settled = false
      const settle = (): void => {
        if (settled) return
        settled = true
        clearTimeout(backstop)
        clearTimeout(cap)
        opts.stop?.removeEventListener('abort', settle)
        done.abort()
        resolve(list.map((url) => answers.get(url) ?? unanswered(url)))
      }
      opts.stop?.addEventListener('abort', settle, { once: true })
      const backstop = setTimeout(settle, 4 * maxWait + 50)
      const enough = (): boolean => answers.size === list.length || (primaryAnswered && [...held].every((url) => answers.has(url)))
      for (const url of list) {
        const left = (): number => Math.max(0, deadline - Date.now())
        const ask: AskOptions = held.has(url) ? { answerMs: maxWait, onSent, stop: done.signal } : { answerMs: maxWait, onSent }
        void Promise.race([this.authRelay(url), new Promise<void>((r) => setTimeout(r, left()))])
          .then(() => this.askOne(url, filter, deadline, ask))
          .then((answer) => {
            if (settled) { opts.onLate?.(answer); return }
            answers.set(url, answer)
            if (url === main && answer.outcome === 'answered') {
              primaryAnswered = true
              cap = setTimeout(settle, Math.max(0, (firstSent ?? Date.now()) + maxWait - Date.now()))
            }
            if (enough()) settle()
          })
      }
    })
  }

  private registryFor(url: string): LiveRegistry {
    let reg = this.registries.get(url)
    if (reg) return reg
    reg = new LiveRegistry({
      open: async (filter, handlers: Handlers, onClose) => {
        await this.authRelay(url)
        const relay = await this.ensureRelay(url)
        const sub = relay.subscribe([filter], {
          onevent: (e) => handlers.onEvent(e as NostrEvent),
          oneose: () => handlers.onEose?.(),
          onclose: (reason) => onClose(reason),
          eoseTimeout: NOSTR_TOOLS_EOSE_MS,
        }) as unknown as OpenSub
        return () => {
          clearTimeout(sub.eoseTimeoutHandle)
          try { sub.close() } catch { /* already closed */ }
        }
      },
    })
    this.registries.set(url, reg)
    return reg
  }

  /**
   * A live subscription on every configured relay (or on `urls`) that stays
   * open for the life of its closer: reissued after any close a relay makes.
   * Events are handed over as they land, from whichever relay sent them;
   * consumers merge by id.
   */
  subscribe(filter: Filter, onEvent: (ev: NostrEvent) => void, onEose?: () => void, urls: string[] = this.urls): () => void {
    const closers = [...new Set(urls.map((u) => normalizeURL(u)))].map((url) => this.registryFor(url).subscribe(filter, { onEvent, onEose }))
    return () => { for (const c of closers) c() }
  }

  /** Close every subscription and every socket. */
  close(): void {
    this.closed = true
    for (const reg of this.registries.values()) reg.closeAll()
    this.registries.clear()
    for (const relay of this.pool.values()) { try { relay.close() } catch { /* already closed */ } }
    this.pool.clear()
  }
}
