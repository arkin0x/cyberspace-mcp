// view.ts: what a chunk holds for the agent, read as ONOSENDAI reads it
// (DECK-0009 §5 to §7): every block layer at the chunk opened with its key,
// its claims and the Stack deciding each cell over the generated ground. And
// what shows: the cells whose faces open onto space reachable from outside
// without digging, across the chunk and its 26 neighbours (ONOSENDAI
// lib/terrain/assay.ts reachOpen), which is all a player can see and touch.
//
// A layer counts (its claim, its cells, what it opens) only as ONOSENDAI
// counts it: its builder key named and not retired, its author not muted,
// dated no more than 600 s ahead, among the 64 authors a chunk counts
// (keys.ts). A layer that does not count, or could not be checked, is still
// read for one thing: the cells it changed are never the agent's to touch.

import type { Plane } from 'cyberspace-core'
import type { Position } from '../space/coords.js'
import { isAuthentic, HEX_64, type NostrEvent } from '../nostr/event.js'
import { decryptForRegion } from '../hidden/crypto.js'
import {
  CELLS, CLEAR_IDS, LAYER_MAX_BYTES, baseRevisionOf, cellXyz, chunkPlus, decodePlane, groundOf, inHome, resolveCell,
  type ChunkBase, type DecodedPlane, type Ground, type StackLayer, type StackReader,
} from './ground.js'

/** The block layer's kind (DECK-0009 §5.1). */
export const LAYER_KIND = 33339
/** The most bytes of free text a reader keeps (§5.5). */
const FREE_TEXT_MAX = 280

/** A layer that passed the reader's checks and opened, both planes decoded where they could be. */
export interface OpenedLayer {
  id: string
  author: string
  builder: string
  createdAt: number
  cobuilders: string[]
  planes: DecodedPlane[]
  /** The plaintext as read, so a writer of its own layer can carry what it does not change. */
  plaintext: Record<string, unknown>
}

const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8')

/** The serialized size §5.5 measures. */
export function serializedBytes(ev: NostrEvent): number {
  return utf8Bytes(JSON.stringify({ id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig }))
}

/** A layer event's checks 1 to 3 of §6 (authentic, its tags, its limits), and its d, p and payload; null when it fails. */
export function layerShape(ev: NostrEvent): { d: string; p: string; payload: string } | null {
  if (ev.kind !== LAYER_KIND) return null
  const all = (k: string): string[][] => ev.tags.filter((t) => t[0] === k)
  const d = all('d'), p = all('p'), enc = all('encrypted'), ver = all('version'), alt = all('alt')
  if (d.length !== 1 || p.length !== 1 || enc.length !== 1 || ver.length !== 1 || alt.length > 1) return null
  if (!HEX_64.test(d[0][1] ?? '') || !HEX_64.test(p[0][1] ?? '') || ver[0][1] !== '1' || enc[0][1] !== 'aes-256-gcm' || typeof enc[0][2] !== 'string') return null
  if (utf8Bytes(ev.content) > FREE_TEXT_MAX || (alt.length === 1 && utf8Bytes(alt[0][1] ?? '') > FREE_TEXT_MAX)) return null
  if (serializedBytes(ev) > LAYER_MAX_BYTES) return null
  if (!isAuthentic(ev)) return null
  return { d: d[0][1], p: p[0][1], payload: enc[0][2] }
}

/** Open one layer of a chunk (checks 5 and 6 of §6); null when it does not open or is malformed. A plane that cannot be read is left out. */
export async function openLayer(ev: NostrEvent, c: ChunkBase, key: Uint8Array): Promise<OpenedLayer | null> {
  const shape = layerShape(ev)
  if (!shape) return null
  const text = await decryptForRegion(key, shape.payload)
  if (text === null) return null
  let plain: unknown
  try { plain = JSON.parse(text) } catch { return null }
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) return null
  const pt = plain as Record<string, unknown>
  if (!Array.isArray(pt.planes) || pt.planes.length < 1 || pt.planes.length > 2) return null
  const cob = Array.isArray(pt.cobuilders) ? pt.cobuilders.filter((x): x is string => typeof x === 'string' && HEX_64.test(x)).slice(0, 64) : []
  const planes: DecodedPlane[] = []
  for (const pl of pt.planes) {
    try { planes.push(decodePlane(c, pl)) } catch { /* a plane under a revision this server does not read, or malformed: set aside */ }
  }
  if (new Set(planes.map((p) => p.plane)).size !== planes.length) return null
  return { id: ev.id, author: shape.p, builder: ev.pubkey, createdAt: ev.created_at, cobuilders: cob, planes, plaintext: pt }
}

/** The newest version of each builder key's layer (a relay keeps one per key and chunk; several relays may disagree). */
export function newestPerBuilder(events: readonly NostrEvent[]): NostrEvent[] {
  const by = new Map<string, NostrEvent>()
  for (const ev of events) {
    const k = `${ev.pubkey}|${ev.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`
    const held = by.get(k)
    if (!held || ev.created_at > held.created_at || (ev.created_at === held.created_at && ev.id < held.id)) by.set(k, ev)
  }
  return [...by.values()]
}

/** The agent's own layer at a chunk as it keeps it: the claim on its plane and its changes there. */
export interface OwnPlane { revision: number; surveyed: number; changes: Map<number, number> }

/** One chunk plane as the agent sees it. */
export interface ChunkView {
  chunk: ChunkBase
  /** Whether anyone's claim counts here: the ground shows. */
  surveyed: boolean
  /** The revision of the ground that shows (0 for open ground), or null when nobody's claim counts. */
  baseRevision: number | null
  /** A claim under a revision this server cannot read decides the ground here. */
  unreadable: boolean
  ground: Ground | null
  /** Every cell's value now. */
  values: Int32Array
  /** Cells another author's layer changed: never the agent's to touch. */
  others: Set<number>
  /** The agent's own claim and changes in this plane, or null. */
  own: OwnPlane | null
  /** Another identity's home this chunk is in (an author whose layers rank first here), or null. */
  homeOf: string | null
  /** Layers of the agent's own identity signed by another builder key (an earlier one). */
  ownOtherKeys: number
  /** How many other authors' layers were read here. */
  authors: number
  /**
   * Why the chunk is closed to the agent, or null: 'unanswered' when the
   * relay did not answer for the key of some author with a layer here;
   * 'claimed' when a layer that does not count (and was not voided by a
   * retirement) claims this plane, so players may see a ground the agent
   * cannot. Set by the reader (blocks.ts read).
   */
  closed: 'unanswered' | 'claimed' | null
}

/** A layer as the Stack reads it for one plane. */
function stackLayer(l: OpenedLayer, plane: Plane): StackLayer {
  const pl = l.planes.find((p) => p.plane === plane) ?? null
  return {
    id: l.id, author: l.author, builder: l.builder, created_at: l.createdAt, cobuilders: l.cobuilders,
    changed: pl?.changed ?? new Map(),
    plane: pl ? { survey: pl.survey, ground: pl.ground, surveyed: pl.surveyed } : null,
    takesPart: !!pl && pl.changed !== null,
  }
}

/**
 * The view of one chunk plane: `layers` the counted layers at the chunk but
 * the agent's own builder key's, `unchecked` those that do not count or could
 * not be checked (their cells only kept out of the agent's hands), `own` the
 * agent's own (as it keeps it).
 */
export function chunkView(c: ChunkBase, layers: readonly OpenedLayer[], unchecked: readonly OpenedLayer[], own: { builder: string; createdAt: number; plane: OwnPlane | null }, reader: StackReader): ChunkView {
  const me = reader.reader
  const stack: StackLayer[] = layers.map((l) => stackLayer(l, c.P))
  if (own.plane) {
    stack.push({
      id: 'f'.repeat(64), author: me, builder: own.builder, created_at: own.createdAt, cobuilders: [], changed: own.plane.changes,
      plane: { survey: true, ground: own.plane.revision, surveyed: own.plane.surveyed }, takesPart: true,
    })
  }
  const claims = stack.filter((l) => l.plane?.survey)
  const base = baseRevisionOf(stack, reader)
  // A claim this server cannot read (a newer revision) that would decide the base: say so rather than draw a guess.
  const unreadable = base === null && claims.some((l) => !l.takesPart)
  const ground = base === null ? null : groundOf(c, base)
  const values = new Int32Array(CELLS)
  if (ground) values.set(ground.blocks)
  const others = new Set<number>()
  const touched = new Set<number>()
  for (const l of stack) {
    if (!l.takesPart) continue
    for (const o of l.changed.keys()) {
      touched.add(o)
      if (l.author !== me || l.builder !== own.builder) others.add(o)
    }
  }
  for (const o of touched) {
    const v = resolveCell(o, stack, reader)
    if (v !== null) values[o] = v
  }
  for (const l of unchecked) {
    if (l.author === me && l.builder === own.builder) continue
    const pl = l.planes.find((p) => p.plane === c.P)
    if (pl?.changed) for (const o of pl.changed.keys()) others.add(o)
  }
  const homeOf = layers.find((l) => l.author !== me && inHome(l.author, c))?.author ?? null
  return {
    chunk: c, surveyed: ground !== null, baseRevision: base, unreadable, ground, values, others, own: own.plane, homeOf,
    ownOtherKeys: [...layers, ...unchecked].filter((l) => l.author === me && l.builder !== own.builder).length,
    authors: new Set(layers.filter((l) => l.author !== me).map((l) => l.author)).size,
    closed: null,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What shows: the hood and its flood (ONOSENDAI lib/terrain/assay.ts hoodBlocks, reachOpen).

/** The chunk and its 26 neighbours side by side, with a border of one cell: 98 cells a side. */
export const HOOD = 98
const HOOD_PLANE = HOOD * HOOD
const HOOD_CELLS = HOOD_PLANE * HOOD

/** Where a neighbour's (at chunk offset dx, dy, dz) cell sits in the hood. */
export const hoodIndex = (dx: number, dy: number, dz: number, x: number, y: number, z: number): number =>
  (1 + 32 * (dx + 1) + x) + HOOD * (1 + 32 * (dz + 1) + z) + HOOD_PLANE * (1 + 32 * (dy + 1) + y)

/** Whether a value lets the eye and a walker through: open space, or a clear or walk-through block. */
const passes = (v: number): boolean => v === 0 || CLEAR_IDS.has(v)

/** The neighbours of a chunk, by offset, in the order a hood lists them (the middle one is the chunk itself). */
export function hoodChunks(c: ChunkBase): Array<{ dx: number; dy: number; dz: number; chunk: ChunkBase }> {
  const out: Array<{ dx: number; dy: number; dz: number; chunk: ChunkBase }> = []
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) out.push({ dx, dy, dz, chunk: chunkPlus(c, dx, dy, dz) })
  return out
}

/**
 * The middle chunk with its neighbours' cells round it, and the open space
 * reachable from outside without digging. Kept up to date as the agent digs
 * and places (setCell), so a tunnel shows what it opens onto.
 */
export class Hood {
  readonly cells = new Int32Array(HOOD_CELLS)
  readonly reached = new Uint8Array(HOOD_CELLS)

  /** `views`: each neighbour's view by offset round `center` (null for a chunk nobody surveyed: open space). */
  constructor(readonly center: ChunkBase, views: ReadonlyArray<{ dx: number; dy: number; dz: number; view: ChunkView | null }>) {
    for (const n of views) {
      if (!n.view?.surveyed) continue
      for (let o = 0; o < CELLS; o++) {
        const v = n.view.values[o]
        if (v === 0) continue
        const [x, y, z] = cellXyz(o)
        this.cells[hoodIndex(n.dx, n.dy, n.dz, x, y, z)] = v
      }
    }
    this.flood()
  }

  /** Mark every passing cell reachable from the border, which stands for the outside. */
  private flood(): void {
    const last = HOOD - 1
    const queue: number[] = []
    for (let a = 0; a < HOOD; a++) for (let b = 0; b < HOOD; b++) {
      for (const g of [a + HOOD * b, a + HOOD * b + HOOD_PLANE * last, a + HOOD_PLANE * b, a + HOOD * last + HOOD_PLANE * b, HOOD * a + HOOD_PLANE * b, last + HOOD * a + HOOD_PLANE * b]) {
        if (!this.reached[g]) { this.reached[g] = 1; queue.push(g) }
      }
    }
    this.spread(queue)
  }

  private spread(queue: number[]): void {
    for (let head = 0; head < queue.length; head++) {
      const g = queue[head]
      for (const n of [g - 1, g + 1, g - HOOD, g + HOOD, g - HOOD_PLANE, g + HOOD_PLANE]) {
        if (n < 0 || n >= HOOD_CELLS || this.reached[n] || !passes(this.cells[n])) continue
        this.reached[n] = 1
        queue.push(n)
      }
    }
  }

  /** The hood index of a gibson, or -1 when it lies outside the 27 chunks round `center`. */
  index(pos: Position): number {
    const dx = Number(pos.x - this.center.X) + 32, dy = Number(pos.y - this.center.Y) + 32, dz = Number(pos.z - this.center.Z) + 32
    if (![dx, dy, dz].every((d) => Number.isInteger(d) && d >= 0 && d < 96)) return -1
    return (1 + dx) + HOOD * (1 + dz) + HOOD_PLANE * (1 + dy)
  }

  /** The cells round a gibson, by offset from it (open space past the hood), for the cursor's rays (sight.ts). */
  around(eye: Position): (i: number, j: number, k: number) => number {
    const ex = Number(eye.x - this.center.X) + 32, ey = Number(eye.y - this.center.Y) + 32, ez = Number(eye.z - this.center.Z) + 32
    return (i, j, k) => {
      const x = ex + i, y = ey + j, z = ez + k
      if (x < 0 || y < 0 || z < 0 || x >= 96 || y >= 96 || z >= 96) return 0
      return this.cells[(1 + x) + HOOD * (1 + z) + HOOD_PLANE * (1 + y)]
    }
  }

  /** A cell's value. */
  at(g: number): number { return this.cells[g] }

  /** Whether a cell's block shows: one of its faces is drawn onto space reachable from outside (assay.ts seen). */
  shows(g: number): boolean {
    const id = this.cells[g]
    if (id === 0) return false
    for (const n of [g - 1, g + 1, g - HOOD, g + HOOD, g - HOOD_PLANE, g + HOOD_PLANE]) {
      if (this.reached[n] && (this.cells[n] === 0 || (CLEAR_IDS.has(this.cells[n]) && this.cells[n] !== id))) return true
    }
    return false
  }

  /** Whether a cell is open space reachable from outside (where a block can be put). */
  openReached(g: number): boolean {
    return this.cells[g] === 0 && this.reached[g] === 1
  }

  /** A cell changes: dug out, it may open the space behind it to the outside; filled, the flood is made again. */
  setCell(g: number, v: number): void {
    const was = this.cells[g]
    this.cells[g] = v
    if (passes(v) && !passes(was)) {
      if ([g - 1, g + 1, g - HOOD, g + HOOD, g - HOOD_PLANE, g + HOOD_PLANE].some((n) => this.reached[n])) {
        this.reached[g] = 1
        this.spread([g])
      }
    } else if (!passes(v) && passes(was)) {
      this.reached.fill(0)
      this.flood()
    }
  }
}
