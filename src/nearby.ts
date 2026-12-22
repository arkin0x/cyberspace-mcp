// nearby.ts: the placed shards around the agent, as `look` lists them (the
// sight audit's G1, 2026-12-14; arkinox: "xor seems kinda blind and doesnt
// seem capable of interacting or obeying where shards are").
//
// Every shard in the bags the agent opened around where it stands, by any
// author: its name and author, the box it fills, how far it is and which
// way (spec 11.1 to 11.3: +X right, +Y up, +Z toward the black sun, the
// east marker), which side of it faces the agent, and whether it is solid
// to a walker (DECK-0003 1.12). Only a report: hops are never held by a
// shard (arkinox, 2026-12-14: "dont make hop restricted by shards"), and
// nothing here moves the agent.
//
// Where a shard stands is ONOSENDAI's rule (src/store/walkWalls.ts, the
// walls of WALK, and src/lib/shardOrigin.ts):
//
// - its model's axes are Cyberspace's (sno-core: the wire's Z negated), and
//   one model unit is 2^unit gibsons (DECK-0003 1.6);
// - its origin is drawn at the centre of the gibson it is hidden at, or at
//   that gibson's low corner when its payload says "origin": "corner"
//   (DECK-0003 1.21);
// - a shard that stands on the Earth ("up", in dataspace) is turned to the
//   local east, up and north at its place and then by its spin (DECK-0003
//   1.7; ONOSENDAI src/lib/pose.ts poseAt, ported below);
// - it is drawn only inside its region cut: its bag's cube grown by half a
//   gibson, or the cube itself for a corner shard (DECK-0003 1.12).
//
// The box is the axis-aligned box of the shard's own points, cut at its
// region. Objects it places (DECK-0003 1.10) are counted, not measured: they
// would each be fetched, as `render` does not either.
//
// Every name here is another author's text: cleaned of control characters,
// capped, quoted and marked untrusted wherever it is said.

import type { Plane } from 'cyberspace-core'
import { applyPose, wrapSpin, type Pose, type V3 } from 'sno-core/pose'
import { TICKS_PER_UNIT, type ShardModel } from 'sno-core/shards'
import { axesToLatLon } from './hyperspace/landfall.js'
import { AXIS_WORDS, type Place, type Position } from './space/coords.js'
import { bagInPlane, type OpenedBag } from './space/regionKeys.js'
import { formatDistance } from './space/units.js'
import { objectHandle } from './render.js'
import { blocks, rawConstrain, readConstrain, walkWords, type Constrain } from './walkConstrain.js'

/** How many shards look lists unless asked for more. */
export const NEARBY_SHARDS_SHOWN = 20
/** The most look lists in one answer, whatever is asked. */
export const NEARBY_SHARDS_MAX = 100
/** The longest name said, in characters, before "...". */
export const NAME_CHARS = 60

/**
 * What a shard's own payload says about where it stands and whether it holds
 * a walker, worked out once when its bag is opened and kept with the entry.
 */
export interface ShardGeometry {
  /**
   * The box of its own points, in gibsons from the low corner of the gibson
   * it is hidden at: its origin (centre or corner) and its pose applied,
   * before its region cut. Null when it has no points.
   */
  box: { lo: V3; hi: V3 } | null
  /** Drawn from its gibson's low corner (DECK-0003 1.21). */
  corner: boolean
  /** Stood on the Earth (DECK-0003 1.7): `up`, in dataspace. Its spin is given. */
  posed: boolean
  spin?: number
  /** What a walker meets (DECK-0003 1.12): its constrain as read, and whether its own faces stop a walker now. */
  constrain: Constrain
  solid: boolean
  /** The setting in words (walkConstrain.ts walkWords). */
  walk: string
  /** Objects it places (DECK-0003 1.10), not measured. */
  parts: number
}

// ---- standing on the Earth (ONOSENDAI src/lib/pose.ts) ----------------------

/** ECEF (x, y, z) written in Cyberspace axes: X stays, Y and Z swap (spec 9.4). */
function csOf(x: number, y: number, z: number): V3 {
  return [x, z, y]
}

/** The local frame at a latitude and longitude, in degrees: east, up (the geodetic normal) and north, unit vectors in Cyberspace axes. */
export function frameAt(latDeg: number, lonDeg: number): { east: V3; up: V3; north: V3 } {
  const lat = (latDeg * Math.PI) / 180
  const lon = (lonDeg * Math.PI) / 180
  const sLat = Math.sin(lat), cLat = Math.cos(lat), sLon = Math.sin(lon), cLon = Math.cos(lon)
  return {
    east: csOf(-sLon, cLon, 0),
    up: csOf(cLat * cLon, cLat * sLon, sLat),
    north: csOf(-sLat * cLon, -sLat * sLon, cLat),
  }
}

/** The pose of a shard stood on the Earth at `position` facing `spin`: +X to the right of the facing, +Y up, +Z along it (ONOSENDAI poseAt). */
export function poseAt(position: Position, spin: number): Pose {
  const { lat, lon } = axesToLatLon(position.x, position.y, position.z)
  const { east: e, up: u, north: n } = frameAt(lat, lon)
  const s = (wrapSpin(spin) * Math.PI) / 180
  const c = Math.cos(s), k = Math.sin(s)
  const r: V3 = [c * e[0] - k * n[0], c * e[1] - k * n[1], c * e[2] - k * n[2]]
  const f: V3 = [c * n[0] + k * e[0], c * n[1] + k * e[1], c * n[2] + k * e[2]]
  return [r[0], r[1], r[2], u[0], u[1], u[2], f[0], f[1], f[2]]
}

// ---- one shard ---------------------------------------------------------------

/** Whether a model's origin is drawn at its gibson's low corner: only when it says exactly "corner" (ONOSENDAI originIsCorner). */
export function originIsCorner(s: Pick<ShardModel, 'extra'>): boolean {
  const top = (s as { origin?: unknown }).origin
  return (top !== undefined ? top : s.extra?.origin) === 'corner'
}

/** Where a shard hidden at `at` in `plane` stands, and what a walker meets there. */
export function geometryOf(s: ShardModel, at: Position, plane: Plane): ShardGeometry {
  let known = measured.get(s)
  if (!known) measured.set(s, known = { points: outermost(s), words: { constrain: readConstrain(rawConstrain(s)), solid: blocks(s), walk: walkWords(s), parts: s.parts?.length ?? 0 } })
  const posed = s.up === true && plane === 0
  // Only a shard stood upright on the Earth turns with where it is; any other is the same box everywhere.
  return posed ? measure(s, known, poseAt(at, s.spin)) : (known.flat ??= measure(s, known, null))
}

/** What is worked out once for a model, however many entries place it: the points its box can touch, its words, and its box as it stands unturned. */
interface Measured { points: V3[]; words: Pick<ShardGeometry, 'constrain' | 'solid' | 'walk' | 'parts'>; flat?: ShardGeometry }
const measured = new WeakMap<ShardModel, Measured>()

/**
 * The vertices that can be outermost in some direction, in the model's own
 * units: of those in one line along an axis only the two ends can be, however
 * the model is turned.
 */
function outermost(s: ShardModel): V3[] {
  let points = s.vertices.map((v): V3 => {
    const t = v.t ?? [0, 0, 0]
    return [v.p[0] + t[0] / TICKS_PER_UNIT, v.p[1] + t[1] / TICKS_PER_UNIT, v.p[2] + t[2] / TICKS_PER_UNIT]
  })
  for (const k of [0, 1, 2]) {
    const ends = new Map<string, [V3, V3]>()
    for (const p of points) {
      const line = `${p[(k + 1) % 3]},${p[(k + 2) % 3]}`
      const e = ends.get(line)
      if (!e) ends.set(line, [p, p])
      else if (p[k] < e[0][k]) e[0] = p
      else if (p[k] > e[1][k]) e[1] = p
    }
    points = [...ends.values()].flatMap(([a, b]) => (a === b ? [a] : [a, b]))
  }
  return points
}

function measure(s: ShardModel, known: Measured, pose: Pose | null): ShardGeometry {
  const corner = originIsCorner(s)
  const posed = pose !== null
  const scale = 2 ** s.unit
  const shift = corner ? 0 : 0.5
  let box: ShardGeometry['box'] = null
  for (const units of known.points) {
    const p = pose ? applyPose(pose, units) : units
    const g: V3 = [shift + p[0] * scale, shift + p[1] * scale, shift + p[2] * scale]
    if (!box) box = { lo: [...g], hi: [...g] }
    else for (let k = 0; k < 3; k++) { box.lo[k] = Math.min(box.lo[k], g[k]); box.hi[k] = Math.max(box.hi[k], g[k]) }
  }
  return {
    box, corner, posed, ...(posed ? { spin: wrapSpin(s.spin) } : {}),
    ...known.words,
  }
}

// ---- untrusted text ------------------------------------------------------------

/**
 * Another author's text as a report says it: control and format characters
 * (newlines, bidi overrides, zero-width marks) turned to spaces, runs of
 * space made one, at most `max` characters, then quoted as JSON, so it can
 * never open a line of its own or close its quotes.
 */
export function quoted(text: string, max = NAME_CHARS): string {
  return JSON.stringify(flat(text, max) || 'unnamed')
}

/** Text on one line, at most `max` characters: control and format characters made spaces, runs of space made one. */
export function flat(text: string, max: number): string {
  const one = String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim()
  const chars = [...one]
  return chars.length > max ? `${chars.slice(0, max).join('')}...` : one
}

// ---- the list --------------------------------------------------------------------

/** A side of a box, by the axis and the way it faces. */
const SIDE_WORDS: Record<'x' | 'y' | 'z', { pos: string; neg: string }> = {
  x: { pos: 'right (+X) side', neg: 'left (-X) side' },
  y: { pos: 'top (+Y)', neg: 'bottom (-Y)' },
  z: { pos: 'side toward the black sun (+Z)', neg: 'side away from the black sun (-Z)' },
}
const AXES = ['x', 'y', 'z'] as const

export interface NearbyShard {
  eventId: string
  /** The id render and place take (render.ts objectHandle): the event id, or for a public object placed by reference a hash of its entry. */
  id: string
  /** The shard's name, cleaned and capped, quoted as JSON. Untrusted. */
  name: string
  author: string
  mine: boolean
  byReference: boolean
  /** The bag it is in: its height and author. */
  bag: { height: number; author: string }
  /** Its box relative to you, in gibsons on each axis (your point, the centre of your gibson, is 0), after its region cut. Null when not measured. */
  box: { from: V3; to: V3 } | null
  /** The same box in Cyberspace coordinates, gibsons, as decimal strings. */
  bounds: { min: [string, string, string]; max: [string, string, string] } | null
  size: V3 | null
  /** From you to the nearest point of its box, signed per axis: + is right, up, toward the black sun. Zero on an axis where you are within it. */
  gap: V3
  inside: boolean
  /** The widest of the three gaps, in gibsons, and as ONOSENDAI shows a distance. */
  gibsons: number
  distance: string
  /** Which way it is, in the spec's words. */
  direction: string
  /** Which sides of its box face you, the widest gap first. Empty when you are inside it. */
  facing: string[]
  solid: boolean | null
  constrain: Constrain | null
  walk: string | null
  corner: boolean | null
  posed: boolean
  spin?: number
  parts: number
  /** Set when its bag was opened before this server measured shards: find again. */
  unmeasured?: true
  untrusted: ['name', 'walk']
}

export interface NearbyList {
  shown: NearbyShard[]
  /** How many more there are, farther away, beyond the cap. */
  more: number
  total: number
}

/** A number of gibsons as a report says it: whole, or to two places. */
export function gibsonsText(n: number): string {
  const r = Math.round(n * 100) / 100
  return Object.is(r, -0) ? '0' : String(r)
}

/** `at` plus `offset` gibsons as an exact-looking decimal string (three places at most). */
function plus(at: bigint, offset: number): string {
  const whole = Math.floor(offset)
  const frac = Math.round((offset - whole) * 1000)
  const base = at + BigInt(whole) + (frac === 1000 ? 1n : 0n)
  const f = frac === 1000 ? 0 : frac
  return f === 0 ? base.toString() : `${base}.${String(f).padStart(3, '0').replace(/0+$/, '')}`
}

function directionWords(gap: V3): string {
  const dirs: string[] = []
  AXES.forEach((axis, k) => {
    const g = gap[k]
    if (g === 0) return
    dirs.push(`${gibsonsText(Math.abs(g))}${dirs.length ? '' : ` gibson${Math.abs(g) === 1 ? '' : 's'}`} ${g > 0 ? AXIS_WORDS[axis].pos : AXIS_WORDS[axis].neg}`)
  })
  return dirs.join(', ')
}

/**
 * A shard's box after its region cut (DECK-0003 1.12: its bag's cube grown by
 * half a gibson, or the cube itself for a corner shard), in gibsons from the
 * low corner of some gibson: `rel` is the shard's own gibson from it and
 * `base` its bag's cube. Null when it has no points or is cut away whole.
 */
export function cutBox(geo: ShardGeometry, rel: V3, base: V3, height: number): { lo: V3; hi: V3 } | null {
  if (!geo.box) return null
  const side = 2 ** height
  const grow = geo.corner ? 0 : 0.5
  const lo = [0, 1, 2].map((k) => Math.max(rel[k] + geo.box!.lo[k], base[k] - grow)) as V3
  const hi = [0, 1, 2].map((k) => Math.min(rel[k] + geo.box!.hi[k], base[k] + side + grow)) as V3
  return lo.some((v, k) => v > hi[k]) ? null : { lo, hi }
}

/**
 * The shards in `bags` that stand in your plane, nearest first, at most
 * `max` (by the nearest point of each box from the centre of your gibson).
 */
export function nearbyShards(here: Place, bags: readonly OpenedBag[], me: string, max = NEARBY_SHARDS_SHOWN): NearbyList {
  const seen = new Set<string>()
  const all: NearbyShard[] = []
  for (const bag of bags) {
    const { entries } = bagInPlane(bag, here.plane)
    const base: V3 = [Number(BigInt(bag.base.x) - here.position.x), Number(BigInt(bag.base.y) - here.position.y), Number(BigInt(bag.base.z) - here.position.z)]
    for (const e of entries) {
      if (e.type !== 'shard' || seen.has(e.eventId)) continue
      seen.add(e.eventId)
      const at = { x: BigInt(e.at.x), y: BigInt(e.at.y), z: BigInt(e.at.z) }
      const rel: V3 = [Number(at.x - here.position.x), Number(at.y - here.position.y), Number(at.z - here.position.z)]
      const geo = e.shard?.geometry
      let from: V3, to: V3
      let box: NearbyShard['box'] = null
      let bounds: NearbyShard['bounds'] = null
      if (geo?.box) {
        const cut = cutBox(geo, rel, base, bag.height)
        // Cut away whole: it draws nothing here.
        if (!cut) continue
        const { lo, hi } = cut
        // Relative to your point, the centre of your gibson.
        from = lo.map((v) => v - 0.5) as V3
        to = hi.map((v) => v - 0.5) as V3
        box = { from, to }
        const p = here.position
        bounds = { min: [plus(p.x, lo[0]), plus(p.y, lo[1]), plus(p.z, lo[2])], max: [plus(p.x, hi[0]), plus(p.y, hi[1]), plus(p.z, hi[2])] }
      } else {
        // Not measured (or no points): its gibson's centre stands for it.
        from = [...rel] as V3
        to = [...rel] as V3
      }
      const gap = [0, 1, 2].map((k) => (from[k] > 0 ? from[k] : to[k] < 0 ? to[k] : 0)) as V3
      const inside = gap.every((g) => g === 0)
      const gibsons = Math.max(...gap.map(Math.abs))
      const facing = inside ? [] : [0, 1, 2].filter((k) => gap[k] !== 0).sort((a, b) => Math.abs(gap[b]) - Math.abs(gap[a])).map((k) => (gap[k] > 0 ? SIDE_WORDS[AXES[k]].neg : SIDE_WORDS[AXES[k]].pos))
      all.push({
        eventId: e.eventId, id: objectHandle(e.eventId), name: quoted(e.label), author: e.author, mine: e.author === me, byReference: !!e.byReference,
        bag: { height: bag.height, author: bag.author },
        box, bounds, size: box ? (box.to.map((v, k) => v - box!.from[k]) as V3) : null,
        gap, inside, gibsons,
        distance: inside ? 'you are inside its box' : gibsons < 1 ? `${gibsonsText(gibsons)} gibson` : formatDistance(BigInt(Math.round(gibsons))),
        direction: inside ? 'around you' : directionWords(gap), facing,
        solid: geo ? geo.solid : null, constrain: geo ? geo.constrain : null, walk: geo ? flat(geo.walk, 200) : null, corner: geo ? geo.corner : null,
        posed: geo?.posed ?? false, ...(geo?.spin !== undefined ? { spin: geo.spin } : {}), parts: geo?.parts ?? 0,
        ...(geo ? {} : { unmeasured: true as const }),
        untrusted: ['name', 'walk'],
      })
    }
  }
  const sq = (v: V3): number => v[0] * v[0] + v[1] * v[1] + v[2] * v[2]
  all.sort((a, b) => a.gibsons - b.gibsons || sq(a.gap) - sq(b.gap) || (a.eventId < b.eventId ? -1 : 1))
  const n = Math.max(1, Math.min(NEARBY_SHARDS_MAX, Math.floor(max)))
  return { shown: all.slice(0, n), more: Math.max(0, all.length - n), total: all.length }
}

/** One shard as a look line says it. */
export function nearbyLine(s: NearbyShard, i: number): string {
  const who = `by ${s.author.slice(0, 8)}...${s.mine ? ' (you)' : ''}`
  const where = s.inside ? 'you are inside its box' : `${s.direction} (${s.distance}); facing you: its ${s.facing.join(', then its ')}`
  const box = s.box
    ? `box x ${gibsonsText(s.box.from[0])} to ${gibsonsText(s.box.to[0])}, y ${gibsonsText(s.box.from[1])} to ${gibsonsText(s.box.to[1])}, z ${gibsonsText(s.box.from[2])} to ${gibsonsText(s.box.to[2])} gibsons from you (${s.size!.map(gibsonsText).join(' by ')})`
    : s.unmeasured ? 'box not measured (its bag was opened by an older version: find again)' : 'no points of its own'
  const solid = s.solid === null ? '' : s.solid ? `; SOLID, ${s.walk}` : `; not solid, ${s.walk}`
  const extra = [
    s.posed ? `stood on the Earth facing bearing ${s.spin}` : '',
    s.parts ? `places ${s.parts} other object${s.parts === 1 ? '' : 's'}, not measured` : '',
    s.byReference ? 'by reference' : '',
  ].filter(Boolean)
  return `  ${i + 1}. name ${s.name} (untrusted) ${who}, id ${s.id.slice(0, 12)}: ${where}; ${box}${solid}${extra.length ? `; ${extra.join('; ')}` : ''}`
}
