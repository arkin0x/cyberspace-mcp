// state.ts: what the block tools keep in the state directory. Device-local by
// design, and named so here:
// - the builder key (keys/builder.json, mode 600): DECK-0009 §4.1 says a
//   builder key never leaves its device; only its naming is published;
// - the agent's own layers (blocks-layers.json): the claim and the changes
//   of each chunk it built in, so a new version carries everything it does
//   not change; the same content is on the relays, sealed to each chunk;
// - the pace (blocks-pace.json): the chunks the agent began work in lately,
//   for the pace guard. Bookkeeping for a limit, not player state: a fresh
//   or deleted state directory starts the pace again (it guards an agent
//   playing on, not someone who controls its files).
// - the undone layers (blocks-undone.json): versions the canonical relay
//   refused and the agent undid, never taken back from another relay.
// The bag itself syncs across devices (inventory.ts).

import { bytesToHex, hexToBytes } from '../nostr/event.js'
import type { StateDir } from '../state/dir.js'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'

const BUILDER_FILE = 'keys/builder.json'
const LAYERS_FILE = 'blocks-layers.json'
const PACE_FILE = 'blocks-pace.json'

/** The builder key and whether a movement event of the agent's has named it. */
export interface BuilderFile {
  version: 1
  secret: string
  pubkey: string
  createdAt: number
  /** The movement event that named it, once the canonical relay took it; null until then. */
  namedBy: string | null
  namedAt: number | null
}

export class BuilderKey {
  private file: BuilderFile | null

  constructor(private readonly dir: StateDir) {
    const f = dir.readJson<BuilderFile | null>(BUILDER_FILE, null)
    this.file = f && f.version === 1 && /^[0-9a-f]{64}$/.test(f.secret) ? f : null
  }

  /** The key, made now if there is none yet. */
  ensure(now: number): BuilderFile {
    if (this.file) return this.file
    const sk = generateSecretKey()
    this.file = { version: 1, secret: bytesToHex(sk), pubkey: getPublicKey(sk), createdAt: now, namedBy: null, namedAt: null }
    this.dir.writeJson(BUILDER_FILE, this.file)
    return this.file
  }

  get pubkey(): string | null { return this.file?.pubkey ?? null }
  get named(): boolean { return !!this.file?.namedBy }
  get namedBy(): string | null { return this.file?.namedBy ?? null }

  /** The key to name on the next movement event: one that exists and is not yet named. */
  pending(): string | null {
    return this.file && !this.file.namedBy ? this.file.pubkey : null
  }

  /** A movement event naming the key was taken by the canonical relay. */
  noteNamed(eventId: string, at: number): void {
    if (!this.file || this.file.namedBy) return
    this.file = { ...this.file, namedBy: eventId, namedAt: at }
    this.dir.writeJson(BUILDER_FILE, this.file)
  }

  /**
   * The key was retired, by name or by an `all` (§4.2: void for good, never
   * named again). Kept aside in its own file, never deleted, and a new key
   * made, dated `createdAt` (after the retirement), to be named on the next move.
   */
  replace(createdAt: number): BuilderFile {
    if (this.file) this.dir.writeJson(`keys/builder-retired-${this.file.pubkey.slice(0, 16)}.json`, this.file)
    this.file = null
    return this.ensure(createdAt)
  }

  /** The secret, to sign a layer; never shown. */
  secret(): Uint8Array {
    if (!this.file) throw new Error('no builder key')
    return hexToBytes(this.file.secret)
  }
}

/** The agent's own layer at a chunk (both planes), as last written. */
export interface OwnLayer {
  /** The chunk, plane 0 (its twin shares the layer). */
  chunk: string
  plaintext: Record<string, unknown>
  createdAt: number
  eventId: string | null
}

export class OwnLayers {
  private layers: Record<string, OwnLayer>

  constructor(private readonly dir: StateDir) {
    const f = dir.readJson<{ version?: number; layers?: Record<string, OwnLayer> } | null>(LAYERS_FILE, null)
    this.layers = f?.version === 1 && f.layers && typeof f.layers === 'object' ? f.layers : {}
  }

  get(lookupId: string): OwnLayer | undefined { return this.layers[lookupId] }

  set(lookupId: string, layer: OwnLayer): void {
    this.layers = { ...this.layers, [lookupId]: layer }
    this.dir.writeJson(LAYERS_FILE, { version: 1, layers: this.layers })
  }

  count(): number { return Object.keys(this.layers).length }

  /** Put a chunk's layer back as it was before a version the relay refused (none: forget it). */
  restore(lookupId: string, prev: OwnLayer | undefined): void {
    const next = { ...this.layers }
    if (prev) next[lookupId] = prev
    else delete next[lookupId]
    this.layers = next
    this.dir.writeJson(LAYERS_FILE, { version: 1, layers: this.layers })
  }

  /** The layers of a retired builder key: kept aside in their own file, never deleted; the agent starts with none. */
  setAside(suffix: string): void {
    if (this.count() === 0) return
    this.dir.writeJson(`blocks-layers-${suffix}.json`, { version: 1, layers: this.layers })
    this.layers = {}
    this.dir.writeJson(LAYERS_FILE, { version: 1, layers: this.layers })
  }
}

const UNDONE_FILE = 'blocks-undone.json'
const UNDONE_MAX = 2000

/**
 * The agent's own layer versions it undid because the canonical relay
 * refused them outright (blocks.ts commit): a relay that stored one anyway
 * must never bring it back, and the next version of that chunk is dated
 * after it so it wins wherever it was stored.
 */
export class UndoneLayers {
  private ids: Record<string, { lookupId: string; createdAt: number }>

  constructor(private readonly dir: StateDir) {
    const f = dir.readJson<{ version?: number; ids?: Record<string, { lookupId: string; createdAt: number }> } | null>(UNDONE_FILE, null)
    this.ids = f?.version === 1 && f.ids && typeof f.ids === 'object' ? f.ids : {}
  }

  has(id: string): boolean { return id in this.ids }

  /** The newest undone version's created_at at a chunk, or 0. */
  newestAt(lookupId: string): number {
    let n = 0
    for (const v of Object.values(this.ids)) if (v.lookupId === lookupId && v.createdAt > n) n = v.createdAt
    return n
  }

  note(id: string, lookupId: string, createdAt: number): void {
    const all = Object.entries({ ...this.ids, [id]: { lookupId, createdAt } }).sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, UNDONE_MAX)
    this.ids = Object.fromEntries(all)
    this.dir.writeJson(UNDONE_FILE, { version: 1, ids: this.ids })
  }
}

/** The pace guard's limits: new chunks begun in an hour and in a day. */
export interface PaceLimits { perHour: number; perDay: number }

/**
 * The rare band's curve assumes 17 chunks surveyed an hour of play (DECK-0009
 * reference code SURVEYS_PER_HOUR); the day is 4 hours of it.
 */
export const DEFAULT_PACE: PaceLimits = { perHour: 17, perDay: 68 }

const HOUR = 3600
const DAY = 86_400

export class Pace {
  private began: Record<string, number>

  constructor(private readonly dir: StateDir, readonly limits: PaceLimits = DEFAULT_PACE) {
    const f = dir.readJson<{ version?: number; began?: Record<string, number> } | null>(PACE_FILE, null)
    this.began = f?.version === 1 && f.began && typeof f.began === 'object' ? f.began : {}
  }

  private live(now: number): Array<[string, number]> {
    return Object.entries(this.began).filter(([, t]) => now - t < DAY)
  }

  /** Whether work in this chunk is free now: begun in the last day. */
  counted(chunk: string, now: number): boolean {
    const t = this.began[chunk]
    return t !== undefined && now - t < DAY
  }

  /** What is left: new chunks this hour and today, and when the next frees up. */
  left(now: number): { hour: number; day: number; hourFreesAt: number | null; dayFreesAt: number | null } {
    const live = this.live(now).map(([, t]) => t).sort((a, b) => a - b)
    const inHour = live.filter((t) => now - t < HOUR)
    return {
      hour: Math.max(0, this.limits.perHour - inHour.length),
      day: Math.max(0, this.limits.perDay - live.length),
      hourFreesAt: inHour.length >= this.limits.perHour ? inHour[inHour.length - this.limits.perHour] + HOUR : null,
      dayFreesAt: live.length >= this.limits.perDay ? live[live.length - this.limits.perDay] + DAY : null,
    }
  }

  /** Why work may not begin in a new chunk now, or null; a chunk already counted is always free. */
  refusal(chunk: string, now: number): string | null {
    if (this.counted(chunk, now)) return null
    const l = this.left(now)
    if (l.day === 0) return `You have begun work in ${this.limits.perDay} new chunks today, the most an agent may (the pace the rare finds are tuned for: about 4 hours of a player's surveying a day). Work in chunks you began today is still open; a new chunk frees up in ${minutes(l.dayFreesAt! - now)}.`
    if (l.hour === 0) return `You have begun work in ${this.limits.perHour} new chunks in the last hour, the most an agent may (the pace a player surveys at, which the rare finds are tuned for). Work in chunks you began this hour is still open; a new chunk frees up in ${minutes(l.hourFreesAt! - now)}.`
    return null
  }

  /** Count a chunk as begun now (once a day). */
  note(chunk: string, now: number): void {
    if (this.counted(chunk, now)) return
    const kept = Object.fromEntries(this.live(now))
    this.began = { ...kept, [chunk]: now }
    this.dir.writeJson(PACE_FILE, { version: 1, began: this.began })
  }
}

function minutes(s: number): string {
  const m = Math.max(1, Math.ceil(s / 60))
  return m >= 90 ? `about ${Math.round(m / 60)} h` : `${m} min`
}
