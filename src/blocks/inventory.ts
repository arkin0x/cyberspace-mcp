// inventory.ts: the agent's bag of blocks, the same record ONOSENDAI syncs a
// player's bag in (src/lib/inventoryRecord.ts, store/inventorySync.ts at v2
// 832ba8ae4), so the agent's bag is what any device signed in as the agent
// would show.
//
// THE EVENT. NIP-78 kind 30078, `d` = `onosendai/inventory`. Content
// `1:<wrapped>:<body>`: `body` is the record's JSON, deflated (raw DEFLATE)
// and base64'd, sealed with NIP-44 v2 under a random 32-byte record key used as
// the conversation key; `wrapped` is that key, in hex, sealed with NIP-44 from
// the agent to itself. Only the `d` tag is public.
//
// THE RECORD. A PN-counter per device: each device's entry `devices[id]` has
// `a` (added, by item) and `s` (spent), and only that device ever raises them.
// What is held is every `a` less every `s`, over the devices and the folded
// (`retired`) entries. This server is one device. It raises only its own
// entry and carries everything else in the record exactly as read, every
// field it does not know included (ONOSENDAI's rule: never drop what a newer
// client wrote). A record is never written over one it could not read.
//
// FOLDED. When a record grows large, an ONOSENDAI device folds idle devices
// into `retired`. A device that finds its id folded takes a new id and starts
// it with what it had not yet written (inventorySync.ts): it may count a
// little less, never twice. This server does the same, and never folds
// anyone itself; a record too large to write is refused and said.

import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { bytesToHex, hexToBytes, type EventTemplate, type NostrEvent } from '../nostr/event.js'
import type { StateDir } from '../state/dir.js'

export const INVENTORY_KIND = 30078
export const INVENTORY_D = 'onosendai/inventory'
/** The longest sealed text ONOSENDAI writes (inventoryRecord.ts MAX_RECORD_CHARS). */
export const MAX_RECORD_CHARS = 40_000
const FORMAT = '1'
const FILE = 'blocks-inventory.json'

const DEVICE_ID = /^[0-9a-f]{16}$/
const BLOCK_KEY = /^(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/
const NAME_KEY = /^[a-z][a-z0-9_]{0,31}$/
const isItem = (k: string): boolean => BLOCK_KEY.test(k) || NAME_KEY.test(k)
const okCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

type Counts = Record<string, number>

/** What this device keeps: its id, its own numbers, and what it last wrote of them. */
interface DeviceFile {
  version: 1
  id: string
  a: Counts
  s: Counts
  /** The numbers as last written to the relays (to start again under a new id when folded). */
  wa: Counts
  ws: Counts
}

function countsOf(o: unknown): Counts {
  const out: Counts = {}
  if (!o || typeof o !== 'object') return out
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) if (isItem(k) && okCount(v) && v > 0) out[k] = v
  return out
}

const maxCounts = (a: Counts, b: Counts): Counts => {
  const out: Counts = { ...a }
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v)
  return out
}

const minus = (a: Counts, b: Counts): Counts => {
  const out: Counts = {}
  for (const [k, v] of Object.entries(a)) { const d = v - (b[k] ?? 0); if (d > 0) out[k] = d }
  return out
}

/** A new device id: 16 hex, as ONOSENDAI's. */
export const newDeviceId = (): string => randomBytes(8).toString('hex')

/** A record as read: the raw JSON, its record key, and the wrapped form of that key. */
export interface ReadRecord { raw: Record<string, unknown>; key: Uint8Array; wrapped: string; createdAt: number }

/** The sealed content of a record (`1:<wrapped>:<body>`), opened with the agent's self-seal; throws when it is not one. */
export function openRecord(content: string, openFromSelf: (payload: string) => string): { raw: Record<string, unknown>; key: Uint8Array; wrapped: string } {
  const parts = content.split(':')
  if (parts.length !== 3 || parts[0] !== FORMAT || !parts[1] || !parts[2]) throw new Error('not an inventory record')
  const key = hexToBytes(openFromSelf(parts[1]).trim().toLowerCase())
  if (key.length !== 32) throw new Error('not a record key')
  const text = nip44.decrypt(parts[2], key)
  const raw = JSON.parse(inflateRawSync(Buffer.from(text, 'base64')).toString('utf8')) as unknown
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as { v?: unknown }).v !== 1) throw new Error('not an inventory record this server reads')
  return { raw: raw as Record<string, unknown>, key, wrapped: parts[1] }
}

/** Seal a record's JSON as ONOSENDAI does. */
export function sealRecord(raw: Record<string, unknown>, key: Uint8Array, wrapped: string): string {
  const text = deflateRawSync(Buffer.from(JSON.stringify(raw), 'utf8'), { level: 9 }).toString('base64')
  if (text.length > MAX_RECORD_CHARS) throw new RecordTooLarge()
  return `${FORMAT}:${wrapped}:${nip44.encrypt(text, key)}`
}

export class RecordTooLarge extends Error {
  constructor() { super('the inventory record is past the size limit') }
}

/** The folded entries of a record, as read. */
function foldsOf(raw: Record<string, unknown>): Array<{ ids: Record<string, unknown>; a: Counts; s: Counts }> {
  const r = raw.retired
  if (!r || typeof r !== 'object') return []
  return Object.values(r as Record<string, unknown>).filter((f): f is Record<string, unknown> => !!f && typeof f === 'object').map((f) => ({
    ids: f.ids && typeof f.ids === 'object' ? (f.ids as Record<string, unknown>) : {}, a: countsOf(f.a), s: countsOf(f.s),
  }))
}

/** What a record holds, by item: every device's added less spent, the folded ones too (inventoryRecord.ts totalsOf). */
export function totalsOf(raw: Record<string, unknown>): Counts {
  const out: Counts = {}
  const folded = new Set(foldsOf(raw).flatMap((f) => Object.keys(f.ids)))
  const devices = raw.devices && typeof raw.devices === 'object' ? Object.entries(raw.devices as Record<string, unknown>) : []
  const entries = [
    ...devices.filter(([id, d]) => DEVICE_ID.test(id) && !folded.has(id) && !!d && typeof d === 'object').map(([, d]) => ({ a: countsOf((d as Record<string, unknown>).a), s: countsOf((d as Record<string, unknown>).s) })),
    ...foldsOf(raw),
  ]
  for (const e of entries) {
    for (const [k, n] of Object.entries(e.a)) out[k] = (out[k] ?? 0) + n
    for (const [k, n] of Object.entries(e.s)) out[k] = (out[k] ?? 0) - n
  }
  return out
}

/** The record with this device's entry raised to its numbers; every other field exactly as read. */
export function withDevice(raw: Record<string, unknown> | null, id: string, a: Counts, s: Counts, nowS: number): Record<string, unknown> {
  const base: Record<string, unknown> = raw ? { ...raw } : { v: 1, devices: {}, tools: {} }
  const devices = base.devices && typeof base.devices === 'object' && !Array.isArray(base.devices) ? { ...(base.devices as Record<string, unknown>) } : {}
  const held = devices[id] && typeof devices[id] === 'object' ? (devices[id] as Record<string, unknown>) : {}
  devices[id] = { ...held, a: maxCounts(countsOf(held.a), a), s: maxCounts(countsOf(held.s), s), u: nowS }
  base.devices = devices
  if (!base.tools || typeof base.tools !== 'object') base.tools = {}
  base.v = 1
  return base
}

/** What the relays hold, as the reads below see it. */
/** A read of the record. `canonical`: the canonical relay answered, so the read is whole and the record may be written. */
export type RecordRead = { status: 'found'; record: ReadRecord; canonical: boolean } | { status: 'none' } | { status: 'unknown'; why: string }

export interface InventoryDeps {
  dir: StateDir
  pubkey: string
  /** Read the agent's newest record event: `none` only when a relay answered and held none. */
  /** Every relay's events, and whether the canonical relay answered. */
  fetch: () => Promise<{ events: NostrEvent[]; answered: boolean }>
  sealToSelf: (text: string) => string
  openFromSelf: (payload: string) => string
  /** Sign and publish (through the outbox); resolves to whether some relay took it. */
  publish: (template: EventTemplate) => Promise<boolean>
  now: () => number
}

/** The agent's bag. */
export class Inventory {
  private device: DeviceFile
  /** The record as last read from or written to the relays. */
  private last: ReadRecord | null = null
  private loaded = false

  constructor(private readonly deps: InventoryDeps) {
    const f = deps.dir.readJson<DeviceFile | null>(FILE, null)
    this.device = f?.version === 1 && DEVICE_ID.test(f.id) ? { ...f, a: countsOf(f.a), s: countsOf(f.s), wa: countsOf(f.wa), ws: countsOf(f.ws) } : { version: 1, id: newDeviceId(), a: {}, s: {}, wa: {}, ws: {} }
  }

  private save(): void { this.deps.dir.writeJson(FILE, this.device) }

  /** Read the record from the relays. */
  async read(): Promise<RecordRead> {
    let got: { events: NostrEvent[]; answered: boolean }
    try { got = await this.deps.fetch() } catch (err) { return { status: 'unknown', why: err instanceof Error ? err.message : String(err) } }
    let newest: NostrEvent | null = null
    for (const ev of got.events) {
      if (ev.pubkey !== this.deps.pubkey || ev.kind !== INVENTORY_KIND || ev.tags.find((t) => t[0] === 'd')?.[1] !== INVENTORY_D) continue
      if (!newest || ev.created_at > newest.created_at || (ev.created_at === newest.created_at && ev.id < newest.id)) newest = ev
    }
    // No record is real only when the canonical relay said so: another relay's silence or empty answer proves nothing.
    if (!newest) return got.answered ? { status: 'none' } : { status: 'unknown', why: 'the canonical relay did not answer' }
    try {
      const r = openRecord(newest.content, this.deps.openFromSelf)
      return { status: 'found', record: { ...r, createdAt: newest.created_at }, canonical: got.answered }
    } catch (err) {
      return { status: 'unknown', why: `the record on the relays could not be read (${err instanceof Error ? err.message : String(err)}), so it is never written over` }
    }
  }

  /** Take a read in: a newer record replaces the one held, and a folded id starts again under a new one. */
  private take(r: RecordRead): void {
    if (r.status === 'none') { this.loaded = true; return }
    if (r.status !== 'found') return
    this.loaded = true
    if (!this.last || r.record.createdAt >= this.last.createdAt) this.last = r.record
    const folded = foldsOf(r.record.raw).some((f) => f.ids[this.device.id] !== undefined)
    if (folded) {
      // Folded by another device: a new id, with only what was not yet written (inventorySync.ts).
      this.device = { version: 1, id: newDeviceId(), a: minus(this.device.a, this.device.wa), s: minus(this.device.s, this.device.ws), wa: {}, ws: {} }
      this.save()
    }
  }

  /** What is held, by item: the record's totals with this device's own numbers raised to what it knows. */
  totals(): Counts {
    const raw = withDevice(this.last?.raw ?? null, this.device.id, this.device.a, this.device.s, 0)
    return totalsOf(raw)
  }

  /** How many of a block are held (never below 0: a debt shows as 0, as in ONOSENDAI). */
  held(id: number): number { return Math.max(0, this.totals()[String(id)] ?? 0) }

  /** Whether the relays' record has been read this session (or is known not to exist). */
  get synced(): boolean { return this.loaded }

  /** Read the relays once, if not yet. */
  async load(): Promise<RecordRead> {
    const r = await this.read()
    this.take(r)
    return r
  }

  /** Blocks in and out, on this device's numbers (kept at once, written by sync). */
  add(id: number, n = 1): void { const k = String(id); this.device = { ...this.device, a: { ...this.device.a, [k]: (this.device.a[k] ?? 0) + n } }; this.save() }
  spend(id: number, n = 1): void { const k = String(id); this.device = { ...this.device, s: { ...this.device.s, [k]: (this.device.s[k] ?? 0) + n } }; this.save() }

  /** Whether this device holds numbers the relays have not got yet. */
  get unsynced(): boolean {
    const d = this.device
    return Object.entries(d.a).some(([k, v]) => v > (d.wa[k] ?? 0)) || Object.entries(d.s).some(([k, v]) => v > (d.ws[k] ?? 0))
  }

  /**
   * Write this device's numbers into the record: read first, raise only its
   * own entry, carry the rest, seal, publish. Never over a record that could
   * not be read, nor when no relay answered. Returns what happened, in words
   * for the tool.
   */
  async sync(): Promise<{ ok: boolean; why: string | null }> {
    if (!this.unsynced) return { ok: true, why: null }
    const r = await this.read()
    if (r.status === 'unknown') return { ok: false, why: r.why }
    this.take(r)
    // Written only over a whole read: a record from another relay alone may be older than the canonical relay's.
    if (r.status === 'found' && !r.canonical) return { ok: false, why: 'the canonical relay did not answer, so the newest record is not known' }
    const raw = withDevice(this.last?.raw ?? null, this.device.id, this.device.a, this.device.s, this.deps.now())
    let key = this.last?.key ?? null
    let wrapped = this.last?.wrapped ?? null
    if (!key || !wrapped) {
      key = new Uint8Array(randomBytes(32))
      wrapped = this.deps.sealToSelf(bytesToHex(key))
    }
    let content: string
    try { content = sealRecord(raw, key, wrapped) } catch (err) {
      if (err instanceof RecordTooLarge) return { ok: false, why: 'the bag\'s record is past its size limit; an ONOSENDAI device signed in as you folds it the next time it saves' }
      throw err
    }
    const createdAt = Math.max(this.deps.now(), (this.last?.createdAt ?? 0) + 1)
    const ok = await this.deps.publish({ kind: INVENTORY_KIND, created_at: createdAt, tags: [['d', INVENTORY_D]], content })
    if (!ok) return { ok: false, why: 'no relay took the bag\'s record yet; it is sent again with your next change' }
    this.last = { raw, key, wrapped, createdAt }
    this.device = { ...this.device, wa: { ...this.device.a }, ws: { ...this.device.s } }
    this.save()
    return { ok: true, why: null }
  }

  /** This device's id in the record (for tests). */
  get deviceId(): string { return this.device.id }
}
