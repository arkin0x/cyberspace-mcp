// layoutJournal.ts: what one place_layout call sent, kept so a second call of
// the same layout picks up where the first stopped (2026-12-10, review of the
// Cyber City change). A big layout publishes hundreds of hidden objects (kind
// 33331) before its bag, paced under the canonical relay's limit; a call that
// stops part way (a refusal, a STOP, a lost lock, a lost answer) has objects
// out that no bag names yet. Each one is written here, signed, under its
// piece's index, BEFORE it is sent, and marked once a relay took it. Calling
// place_layout again with the same layout:
// - reuses every object a relay took, under the same d (nothing new orphaned);
// - sends again the SAME signed event for one that was signed but not taken
//   (never a new d for the same piece);
// - and, once the bag went out, says the layout is placed instead of placing
//   it twice (a lost answer).
//
// One file per bag and layout: <state>/layouts/<lookup id>-<layout hash>.jsonl,
// mode 600, one JSON line per step, appended (a city's objects come to a few
// megabytes; rewriting the whole file per object would write hundreds). Local
// state only, never published. A layout taken down (none of its pieces left in
// the bag) starts a new generation: its old objects may have been deleted with
// it, so none of them is reused.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { NostrEvent } from '../nostr/event.js'
import type { StateDir } from '../state/dir.js'

/** The folder of the journals, in the state directory. */
export const LAYOUTS_DIR = 'layouts'

/** One object of a layout: its piece, its d, a hash of the payload it seals, the signed event, and the relays that took it (none yet: signed, maybe sent, not taken). */
export interface JournalObject {
  i: number
  d: string
  payloadHash: string
  event: NostrEvent
  accepted: string[]
}

/** The bag that placed the layout: its id, when, and the entry key of every piece it wrote (bags.ts entryKey). */
export interface JournalBag {
  bagId: string
  createdAt: number
  keys: string[]
}

type Line =
  | { t: 'object'; i: number; d: string; payloadHash: string; event: NostrEvent }
  | { t: 'accepted'; i: number; d: string; accepted: string[] }
  | { t: 'bag'; bagId: string; createdAt: number; keys: string[] }
  | { t: 'reset'; at: number; why: string }

/** sha256, hex. */
export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The layout's own hash: the cube, the origin and every placement as given (its piece, offset, turn and scale), in order. */
export function layoutHash(input: { origin: { x: bigint; y: bigint; z: bigint }; plane: number; height: number; placements: ReadonlyArray<{ piece: string; at: readonly number[]; turn: number; scale: number }> }): string {
  return sha256Hex(JSON.stringify({
    origin: [input.origin.x.toString(), input.origin.y.toString(), input.origin.z.toString(), input.plane],
    height: input.height,
    placements: input.placements.map((p) => [p.piece, p.at, p.turn, p.scale]),
  }))
}

export class LayoutJournal {
  readonly file: string
  private objects = new Map<number, JournalObject>()
  private bagLine: JournalBag | null = null

  constructor(private readonly dir: StateDir, readonly lookupId: string, readonly hash: string) {
    this.file = join(LAYOUTS_DIR, `${lookupId.slice(0, 16)}-${hash.slice(0, 16)}.jsonl`)
    this.load()
  }

  private load(): void {
    let text = ''
    try { text = readFileSync(this.dir.file(this.file), 'utf8') } catch { return }
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue
      let line: Line
      try { line = JSON.parse(raw) as Line } catch { continue }
      if (line.t === 'reset') { this.objects.clear(); this.bagLine = null }
      else if (line.t === 'object') this.objects.set(line.i, { i: line.i, d: line.d, payloadHash: line.payloadHash, event: line.event, accepted: [] })
      else if (line.t === 'accepted') { const o = this.objects.get(line.i); if (o && o.d === line.d) o.accepted = line.accepted }
      else if (line.t === 'bag') this.bagLine = { bagId: line.bagId, createdAt: line.createdAt, keys: line.keys }
    }
  }

  private append(line: Line): void {
    this.dir.guard(`write ${this.file}`)
    mkdirSync(this.dir.file(LAYOUTS_DIR), { recursive: true, mode: 0o700 })
    appendFileSync(this.dir.file(this.file), `${JSON.stringify(line)}\n`, { mode: 0o600 })
  }

  /** The object kept for a piece, when it seals this payload (a kit changed since is a new object). */
  objectFor(i: number, payloadHash: string): JournalObject | null {
    const o = this.objects.get(i)
    return o && o.payloadHash === payloadHash ? o : null
  }

  /** Every object a relay took in this generation. */
  accepted(): JournalObject[] {
    return [...this.objects.values()].filter((o) => o.accepted.length > 0)
  }

  /** The bag that placed this layout, once it went out. */
  get bag(): JournalBag | null {
    return this.bagLine
  }

  /** Kept before it is sent: a signed object for a piece. */
  noteSigned(o: Omit<JournalObject, 'accepted'>): void {
    this.append({ t: 'object', i: o.i, d: o.d, payloadHash: o.payloadHash, event: o.event })
    this.objects.set(o.i, { ...o, accepted: [] })
  }

  /** A relay took it. */
  noteAccepted(i: number, d: string, accepted: string[]): void {
    this.append({ t: 'accepted', i, d, accepted })
    const o = this.objects.get(i)
    if (o && o.d === d) o.accepted = accepted
  }

  /** The bag went out (or waits in the outbox). */
  noteBag(bag: JournalBag): void {
    this.append({ t: 'bag', ...bag })
    this.bagLine = bag
  }

  /** A new generation: nothing earlier is reused. */
  reset(why: string): void {
    this.append({ t: 'reset', at: Math.floor(Date.now() / 1000), why })
    this.objects.clear()
    this.bagLine = null
  }
}
