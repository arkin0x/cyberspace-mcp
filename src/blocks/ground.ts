// ground.ts: the generated ground of a chunk (DECK-0009 §3) and the layer
// encoding (§5), as the rest of the server uses them: typed, and with the
// grounds kept, since a chunk's ground never changes. Every cell comes from
// the spec's reference code (reference.ts), the same code ONOSENDAI's
// generator is checked against, so the agent and every player agree on every
// block. Nothing here touches a relay, a key or the clock.

import { createHash } from 'node:crypto'
import type { Plane } from 'cyberspace-core'
import type { Position } from '../space/coords.js'
import * as R from './reference.js'

/** A chunk's side, in gibsons (height 5). */
export const CHUNK = 32
/** Cells in a chunk. */
export const CELLS = 32768
/** The revisions of the ground this server reads, and open ground (0). */
export const GROUND_VALUES: readonly number[] = R.GROUND_VALUES as number[]
/** The revision a first survey writes when nobody has claimed the chunk (ONOSENDAI writes the same). */
export const NEWEST_GROUND_REVISION: number = R.NEWEST_GROUND_REVISION as number
/** Open ground: a developed plot, every cell empty (§3.10a). */
export const OPEN_GROUND = 0
/** The most a layer may be, serialized (§5.5). */
export const LAYER_MAX_BYTES: number = R.LAYER_MAX_BYTES as number
/** The axis mask: every axis wraps at 2^85 (§3.4). */
const AXIS_MASK: bigint = R.AXIS_MASK as bigint

/** A chunk: its base (each a multiple of 32) and its plane. */
export interface ChunkBase { X: bigint; Y: bigint; Z: bigint; P: Plane }

/** The chunk holding a gibson. */
export function chunkOf(pos: Position, plane: Plane): ChunkBase {
  return { X: (pos.x >> 5n) << 5n, Y: (pos.y >> 5n) << 5n, Z: (pos.z >> 5n) << 5n, P: plane }
}

/** The chunk `d` chunks away on each axis, wrapping as the axes do. */
export function chunkPlus(c: ChunkBase, dx: number, dy: number, dz: number): ChunkBase {
  return { X: (c.X + BigInt(32 * dx)) & AXIS_MASK, Y: (c.Y + BigInt(32 * dy)) & AXIS_MASK, Z: (c.Z + BigInt(32 * dz)) & AXIS_MASK, P: c.P }
}

/** A chunk as a string, for maps and the state directory. */
export const chunkId = (c: ChunkBase): string => `${c.X.toString(16)}:${c.Y.toString(16)}:${c.Z.toString(16)}:${c.P}`

/** The chunk a chunkId names. */
export function chunkFromId(id: string): ChunkBase {
  const [x, y, z, p] = id.split(':')
  return { X: BigInt(`0x${x}`), Y: BigInt(`0x${y}`), Z: BigInt(`0x${z}`), P: (p === '1' ? 1 : 0) as Plane }
}

/** The chunk's region key and lookup id (§2.2, spec §7.2): one for the chunk and its twin. */
export function chunkKeys(c: ChunkBase): { key: Uint8Array; lookupId: string } {
  const r = R.chunkRegion(c.X, c.Y, c.Z) as { key: Uint8Array; lookupId: Uint8Array }
  return { key: r.key, lookupId: Buffer.from(r.lookupId).toString('hex') }
}

/** A cell's index in a chunk: x fastest, then z, then y (§2.2). */
export const cellIndex = (x: number, y: number, z: number): number => x + 32 * z + 1024 * y
/** A cell index's local coordinates. */
export const cellXyz = (o: number): [number, number, number] => [o & 31, o >> 10, (o >> 5) & 31]

/** What the generator says about a chunk besides its cells: the survey card's ground type and hardness. */
export interface GroundFacts {
  family: string
  /** Terrain K of the costliest cube, and its mean over the 64 cubes (revisions 2 and 3 show these). */
  maxK: number
  meanK: number
  /** |K - 8| of the most extreme cube, and its mean (revisions 4 and 5 show these, folded). */
  maxHardness: number
  meanHardness: number
}

/** A chunk's generated ground at a revision, with its facts; open ground for 0. */
export interface Ground { revision: number; blocks: Uint8Array; facts: GroundFacts | null }

const grounds = new Map<string, Ground>()
/** How many grounds are kept: a dig reads a chunk and its 26 neighbours. */
const GROUNDS_KEPT = 64

/** The ground of a chunk at a revision (or open ground), kept; null for a revision this server does not read. */
export function groundOf(c: ChunkBase, revision: number): Ground | null {
  if (!GROUND_VALUES.includes(revision)) return null
  const k = `${chunkId(c)}|${revision}`
  const held = grounds.get(k)
  if (held) { grounds.delete(k); grounds.set(k, held); return held }
  let g: Ground
  if (revision === OPEN_GROUND) g = { revision, blocks: new Uint8Array(CELLS), facts: null }
  else {
    const d = R.generateChunk(c.X, c.Y, c.Z, c.P, true, revision) as { blocks: Uint8Array; family: string; maxK: number; maxH: number; L: { A: { K: number[] } } }
    let sumK = 0, sumH = 0
    for (let j = 0; j < 4; j++) for (let k2 = 0; k2 < 4; k2++) for (let i = 0; i < 4; i++) {
      const K = d.L.A.K[i + 5 * (k2 + 5 * j)]
      sumK += K
      sumH += Math.abs(K - 8)
    }
    g = { revision, blocks: d.blocks, facts: { family: d.family, maxK: d.maxK, meanK: sumK / 64, maxHardness: d.maxH, meanHardness: sumH / 64 } }
  }
  grounds.set(k, g)
  while (grounds.size > GROUNDS_KEPT) grounds.delete(grounds.keys().next().value as string)
  return g
}

/** The sha256 of a ground's cells, as the spec's vectors give it. */
export const groundSha256 = (blocks: Uint8Array): string => createHash('sha256').update(blocks).digest('hex')

/** One plane of a layer, decoded (§5.4): its values, the cells it changed, and its claim. */
export interface DecodedPlane {
  plane: Plane
  survey: boolean
  ground: number | null
  surveyed: number | null
  /** Changed cells and their values; null for a plane read for its values only (§3.10). */
  changed: Map<number, number> | null
}

/** A plane object, decoded against the chunk's grounds; throws for a malformed plane or a diff under a revision this server does not read. */
export function decodePlane(c: ChunkBase, pl: unknown): DecodedPlane {
  const plane = pl as { plane: Plane; survey: boolean; ground?: unknown; surveyed?: unknown }
  const d = R.decodePlane(pl, (rev: number) => groundOf({ ...c, P: plane.plane }, rev)?.blocks ?? null) as { values: Int32Array; changed: number[] | null; valuesOnly?: boolean }
  const changed = d.changed === null ? null : new Map(d.changed.map((o) => [o, d.values[o]]))
  return {
    plane: plane.plane, survey: plane.survey,
    ground: Number.isInteger(plane.ground) ? (plane.ground as number) : null,
    surveyed: Number.isInteger(plane.surveyed) ? (plane.surveyed as number) : null,
    changed,
  }
}

/**
 * A plane object for the agent's own layer (§5.4): claimed at `revision`
 * since `surveyed`, with `changes` over that ground, in the shorter of the two
 * forms. Every change differs from the ground (the writer drops the rest).
 */
export function encodePlane(c: ChunkBase, revision: number, surveyed: number, changes: ReadonlyMap<number, number>): Record<string, unknown> {
  const g = groundOf(c, revision)
  if (!g) throw new Error(`ground revision ${revision} is not one this server reads`)
  const values = new Int32Array(g.blocks)
  for (const [o, v] of changes) values[o] = v
  const pl = R.encodePlane(c.P, true, values, g.blocks, new Set(), revision) as Record<string, unknown>
  return { plane: pl.plane, survey: true, surveyed, ground: revision, form: pl.form, pal: pl.pal, cells: pl.cells }
}

/** Whether a chunk is in the home of an identity (§7.2). */
export const inHome = (pubkey: string, c: ChunkBase): boolean => R.inHome(pubkey, c.X, c.Y, c.Z, c.P) as boolean

/** A layer as the Stack reads it, for one plane (reference.ts resolveCell, countedSurveys). */
export interface StackLayer {
  id: string
  author: string
  builder: string
  created_at: number
  cobuilders: string[]
  changed: Map<number, number>
  plane: { survey: boolean; ground: number | null; surveyed: number | null } | null
  takesPart: boolean
}

/** The Stack's reader: who reads, whom they follow, the chunk. */
export interface StackReader { reader: string; follows: ReadonlySet<string>; chunk: ChunkBase }

const ctxOf = (r: StackReader): unknown => ({ reader: r.reader, follows: r.follows, chunk: r.chunk })

/** The base revision of a chunk plane for a reader (§7.5), or null when nobody's claim counts. */
export function baseRevisionOf(layers: readonly StackLayer[], r: StackReader): number | null {
  return R.baseRevision(R.countedSurveys(layers, ctxOf(r))) as number | null
}

/** What a first claim by the reader names (§3.10, §3.10a): the base its view gives, else the newest revision. */
export function firstClaimRevision(layers: readonly StackLayer[], r: StackReader, inOwnHome: boolean): number {
  return R.firstClaimGround(R.countedSurveys(layers, ctxOf(r)), 'survey', inOwnHome) as number
}

/** One cell by the Stack (§7.4, §8): the winning value, or null when no layer changed it (the base shows). */
export function resolveCell(cell: number, layers: readonly StackLayer[], r: StackReader): number | null {
  const v = R.resolveCell(cell, layers, ctxOf(r)) as { value: number } | null
  return v ? v.value : null
}

/** The block names of the registry (§2.3), by id; an id this server does not know is "unknown block <id>". */
export function blockName(id: number): string {
  const r = (R.REGISTRY as unknown as Record<number, string[] | undefined>)[id]
  if (id === 0) return 'open space'
  if (r) return r[0]
  if (id === 71) return 'Mossweave'
  if (id >= 64 && id <= 70) return ['Hullplate', 'Chromeblade', 'Darkglass', 'Strut', 'Coil', 'Thruster', 'Lens'][id - 64]
  return `unknown block ${id}`
}

/** A made block (64 to 191): never generated, placed by players (§2.3). */
export const isMade = (id: number): boolean => id >= 64 && id <= 191

/** Blocks the eye and a walker pass through or see through: open to the flood that decides what shows (ONOSENDAI blocks.ts clearTable). */
export const CLEAR_IDS: ReadonlySet<number> = new Set([10, 11, 12, 14, 66])
