// state.ts: what the block tools keep in the state directory. Device-local by
// design, and named so here:
// - the builder key (keys/builder.json, mode 600): DECK-0009 §4.1 says a
//   builder key never leaves its device; only its naming is published;
// - the agent's own layers (blocks-layers.json): the claim and the changes
//   of each chunk it built in, so a new version carries everything it does
//   not change; the same content is on the relays, sealed to each chunk;
// - the survey charge (blocks-pace.json): when the agent's next survey may
//   be made. Bookkeeping for a limit, not player state: a fresh or deleted
//   state directory starts it again.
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

/**
 * The agent's survey pace (owner, 2026-12-30, on #122): HALF the Brawler's
 * ULTRASURVEY rate. ULTRASURVEY surveys the 27 chunks round the ship (the
 * 3x3x3, past the reach rule) on one 10-second charge (ships/SHIP-CAPABILITIES.md
 * 3b; ONOSENDAI lib/ships/ultrasurvey.ts), so an agent surveys up to those 27
 * chunks once every 20 seconds. "Brawler should be an advantage the player
 * can gain." The one number to change if the owner lifts or moves the cap.
 */
export const SURVEY_CHARGE_SECONDS = 20
/** The chunks one charge surveys: the 3x3x3 round the agent. */
export const SURVEY_CHARGE_CHUNKS = 27

/**
 * The survey charge: when the next survey that claims a new chunk may be
 * made. One charge pays for one survey, of one chunk or of the whole 3x3x3
 * at once. Kept in the state directory (blocks-pace.json) across restarts:
 * a fresh or deleted state directory starts it again (it guards an agent
 * playing on, not someone who controls its files).
 */
export class SurveyCharge {
  private readyAt: number

  constructor(private readonly dir: StateDir, readonly seconds: number = SURVEY_CHARGE_SECONDS) {
    const f = dir.readJson<{ version?: number; readyAt?: unknown } | null>(PACE_FILE, null)
    this.readyAt = f?.version === 2 && typeof f.readyAt === 'number' ? f.readyAt : 0
  }

  /** Seconds until the charge is ready (0: ready now). */
  wait(now: number): number { return Math.max(0, this.readyAt - now) }

  /** Why a survey may not be made now, or null. */
  refusal(now: number): string | null {
    const w = this.wait(now)
    if (w === 0) return null
    return `Your survey charge is not ready: ${w} s left. An agent surveys up to the 27 chunks round it (survey_chunk with around: true) once every ${this.seconds} s, half the Brawler's ULTRASURVEY rate. Nothing was surveyed; ask again then.`
  }

  /** A survey was made now: the next charge is ready in `seconds`. */
  spend(now: number): void {
    this.readyAt = now + this.seconds
    this.dir.writeJson(PACE_FILE, { version: 2, readyAt: this.readyAt })
  }
}
