// transform.ts: a kit piece made ready to build with: turned by quarter turns
// about Y and scaled by a power of two, as ONOSENDAI's deploy bar turns and
// scales a copy (src/lib/turn.ts there). A quarter turn is exact on the tick
// lattice and a proper rotation, so every face keeps its winding; the turn is
// baked into the copy, so every reader draws it turned (arkinox chose this
// over an orientation field, 2026-09-27). The scale is the payload's unit:
// one model unit is 2^unit gibsons, so scale 1 doubles every length.
//
// The copy is named by the catalog's name for the piece, which carries no
// kit's title: a piece an agent builds with is part of its build, never a kit
// or catalog under the kit's name. A name that still starts with the kit's
// title ("<title>: ...") loses that prefix.

import { EYE_FIELD, readEye, withEye, type Eye } from 'sno-core/eye'
import { quarterTurnPart } from 'sno-core/parts'
import { ANIM_FIELD, animOf, readMotion } from 'sno-core/anim'
import { MAX_UNIT, TICKS_PER_UNIT, neededExtent, ticksOf, toPayload, vertexAt, type ShardModel, type ShardPayload } from 'sno-core/shards'
import { validateSnoPayload } from '../sno.js'
import { KitError, type KitEntry, type KitLibrary, type V3 } from './library.js'

/** Quarter turns from degrees: 0, 90, 180 or 270 (and -90, 360...), or a sentence. */
export function quarters(turn: number | undefined): number {
  const t = turn ?? 0
  if (!Number.isFinite(t) || t % 90 !== 0) throw new KitError(`turn must be a multiple of 90 degrees (0, 90, 180 or 270); got ${JSON.stringify(turn)}. Kit pieces turn only in quarter turns about Y.`)
  return (((t / 90) % 4) + 4) % 4
}

/** A point turned q quarter turns about +Y: x, z -> z, -x per turn (the kits' and ONOSENDAI's turn). */
export function turnY(p: V3, q: number): V3 {
  let [x, y, z] = p
  for (let i = 0; i < ((q % 4) + 4) % 4; i++) [x, z] = [z, -x]
  return [x, y, z]
}

/** Where one quarter turn takes each axis in the payload's frame, (x, y, z) to (-z, y, x): [axis, sign]. */
const TURNED_AXIS: ReadonlyArray<readonly [number, 1 | -1]> = [[2, 1], [1, 1], [0, -1]]
const AXIS_WORD = ['x', 'y', 'z'] as const
const mod360 = (n: number): number => ((n % 360) + 360) % 360

/**
 * One `anim` entry (DECK-0003 1.14) turned by one quarter turn about Y with
 * its shard, exactly, so a turned copy moves the way the turned piece should
 * (2026-12-10, the Cyber City's turned dot lines: a reader composes `anim` in
 * the payload's frame about the copy's origin and knows nothing of the turn,
 * so a motion left as it was would run along the old direction). Motions are
 * in the payload's frame, where the turn is (x, y, z) to (-z, y, x):
 * - path: every waypoint turned (whole ticks stay whole ticks);
 * - turn, swing, slide, lift: the axis turned; where it lands on a negative
 *   axis the motion is written the other way round with the same pose at
 *   every moment (turn: c and the phase negated; swing and slide: the phase
 *   moved 180 degrees, so c stays positive as a writer writes it; lift: the
 *   travel negated);
 * - orbit: the axis turned, and the start point and the sense of the circle
 *   carried over by a whole number of quarter turns of phase (and c negated
 *   when the turned circle runs the other way about the new axis).
 * The entry keeps its shape and every other number; an entry a reader would
 * ignore is left as it is.
 */
export function turnMotion(raw: unknown): unknown {
  const m = readMotion(raw)
  if (!m || !Array.isArray(raw)) return raw
  const out = [...(raw as unknown[])]
  if (m.word === 'path') {
    for (let i = 4; i < out.length; i++) {
      const [x, y, z, w] = out[i] as number[]
      out[i] = [0 - z, y, x + 0, w]
    }
    return out
  }
  const n = out.length
  const [b, sign] = TURNED_AXIS[m.axis]
  out[1] = AXIS_WORD[b]
  const C = n - 3, PHI = n - 1
  const c = out[C] as number, phi = out[PHI] as number
  if (m.word === 'turn' && sign < 0) { out[C] = 0 - c; out[PHI] = mod360(360 - phi) }
  if ((m.word === 'swing' || m.word === 'slide') && sign < 0) out[PHI] = mod360(phi + 180)
  if (m.word === 'lift' && sign < 0) out[2] = 0 - (out[2] as number)
  if (m.word === 'orbit') {
    // At phase angle θ the origin sits at r (cos θ e1 + sin θ e2), e1 the axis after this one and e2 the next (sno-core anim.ts orbit).
    // The turn takes e1 and e2 into the new axis's plane: a rotation there (det +1) is a phase shift α, a reflection (det -1) runs the circle backward from α.
    const e1 = (m.axis + 1) % 3, e2 = (m.axis + 2) % 3, f1 = (b + 1) % 3, f2 = (b + 2) % 3
    const coords = (e: number): [number, number] => { const [k, s] = TURNED_AXIS[e]; return [k === f1 ? s : 0, k === f2 ? s : 0] }
    const [a1, b1] = coords(e1)
    const [a2, b2] = coords(e2)
    const alpha = mod360(Math.round((Math.atan2(b1, a1) * 180) / Math.PI))
    if (a1 * b2 - a2 * b1 > 0) out[PHI] = mod360(phi + alpha)
    else { out[C] = 0 - c; out[PHI] = mod360(alpha - phi) }
  }
  return out
}

/** A payload's `anim` turned q quarter turns about Y with its shard (turnMotion), or the value as it was when it is no list. */
export function turnAnim(raw: unknown, q: number): unknown {
  if (!Array.isArray(raw)) return raw
  let list: unknown[] = raw
  for (let k = 0; k < ((q % 4) + 4) % 4; k++) list = list.map(turnMotion)
  return list
}

/**
 * The shard turned q quarter turns about Y (ONOSENDAI turnShard, Y only). A
 * chosen eye (DECK-0003 1.17) turns with the vertices: it is held in the
 * payload's frame, Z negated from the model's, so the model's (x, y, z) to
 * (z, y, -x) is (x, y, z) to (-z, y, x) for the eye. An AUTO eye writes
 * nothing and follows the shape by itself. Its motion (`anim`) turns with it
 * too (turnMotion), so a turned dot line flows along its turned line; a shard
 * with no `anim` is turned exactly as before.
 */
export function turnModel(s: ShardModel, q: number): ShardModel {
  const n = ((q % 4) + 4) % 4
  if (n === 0) return s
  let vertices = s.vertices
  let parts = s.parts
  let eye: Eye | undefined = readEye(s.extra?.[EYE_FIELD])
  for (let k = 0; k < n; k++) {
    vertices = vertices.map((v) => {
      const p = ticksOf(v)
      return vertexAt([p[2], p[1], -p[0]], v.c)
    })
    // About Y the plane runs z toward x: quarterTurnPart(part, 2, 0) takes z to x and x to -z.
    if (parts) parts = parts.map((part) => quarterTurnPart(part, 2, 0, [0, 0]) ?? part)
    if (eye) eye = [0 - eye[2], eye[1], eye[0] + 0]
  }
  const anim = s.extra?.[ANIM_FIELD]
  const moved = Array.isArray(anim) ? { extra: { ...s.extra, [ANIM_FIELD]: turnAnim(anim, n) } } : {}
  const turned = parts ? { ...s, vertices, parts, ...moved } : { ...s, vertices, ...moved }
  return eye ? withEye(turned, eye) : turned
}

/** A whole scale step, 0 or more, that keeps the unit inside the format, or a sentence. */
export function scaleStep(scale: number | undefined, unit: number): number {
  const s = scale ?? 0
  if (!Number.isInteger(s) || s < 0) throw new KitError(`scale must be a whole number, 0 or more: each step doubles the piece (0 is the size the kit was built at); got ${JSON.stringify(scale)}.`)
  if (unit + s > MAX_UNIT) throw new KitError(`scale ${s} would put the unit past ${MAX_UNIT}.`)
  return s
}

export interface KitObject {
  entry: KitEntry
  shard: ShardModel
  payload: ShardPayload
  turn: number
  scale: number
}

/** A kit piece as a payload to build with: turned, scaled and named for the build. */
export function kitObject(lib: KitLibrary, piece: string, opts: { turn?: number; scale?: number; name?: string } = {}): KitObject {
  const entry = lib.get(piece)
  const v = validateSnoPayload(lib.payload(entry))
  if (!v.ok) throw new KitError(`${entry.id} is not valid SNO: ${v.errors.join(' ')} Your human should refresh the kit.`)
  const q = quarters(opts.turn)
  const s = scaleStep(opts.scale, v.shard.unit)
  const title = lib.catalogOf(entry).title
  const bare = (opts.name ?? entry.name).trim().replace(new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*`, 'i'), '')
  const name = bare || entry.name
  const shard: ShardModel = { ...turnModel(v.shard, q), unit: v.shard.unit + s, name }
  return { entry, shard, payload: toPayload(shard), turn: q * 90, scale: s }
}

/**
 * A sub-gibson offset baked into a copy (2026-12-10, for the Cyber City). A
 * placement's coordinate is whole gibsons, and ONOSENDAI's deploy never
 * places at anything else (lib/space.ts deployPoint): the only way a piece
 * stands at y -7.6 is a copy whose points sit 0.4 of a gibson higher, placed
 * at y -8. The rest goes into the copy's ticks, 120 to a model unit, so it is
 * exact whenever a gibson is a whole number of ticks: units 0 to 3 (120, 60,
 * 30 or 15 ticks a gibson). Every reader draws the copy where it was meant,
 * with no new field.
 */

/** Ticks in one gibson at this unit, or null when a gibson is not a whole number of ticks (unit 4 and up). */
export function ticksPerGibson(unit: number): number | null {
  const t = TICKS_PER_UNIT / 2 ** unit
  return Number.isInteger(t) && t >= 1 ? t : null
}

/**
 * An offset in gibsons split into whole gibsons (the placement's own
 * coordinate) and the rest as ticks of a model of this unit, each from 0 up
 * to a gibson. `rounded` is how far the ticks are from what was asked, in
 * gibsons (0 when exact). Throws a KitError for a fractional offset a model of
 * this unit cannot carry exactly enough (unit 4 and up).
 */
export function splitOffset(at: V3, unit: number): { whole: V3; ticks: V3; rounded: number } {
  if (at.every((n) => Number.isInteger(n))) return { whole: [...at] as V3, ticks: [0, 0, 0], rounded: 0 }
  const per = ticksPerGibson(unit)
  if (per === null) throw new KitError(`an offset of part of a gibson (${JSON.stringify(at)}) needs a piece of unit 3 or less, where a gibson is a whole number of ticks; this one is unit ${unit}. Place it at whole gibsons.`)
  const whole: number[] = []
  const ticks: number[] = []
  let rounded = 0
  for (const n of at) {
    const total = Math.round(n * per)
    const w = Math.floor(total / per)
    whole.push(w)
    ticks.push(total - w * per)
    rounded = Math.max(rounded, Math.abs(total / per - n))
  }
  return { whole: whole as V3, ticks: ticks as V3, rounded }
}

/**
 * The axes this shard turns about as it moves (DECK-0003 1.14: a turn or a
 * swing, about the object's own origin). A copy shifted off its origin turns
 * about a different line, unless the shift runs along that axis.
 */
export function turningAxes(s: Pick<ShardModel, 'extra'>): Set<number> {
  const out = new Set<number>()
  // By the motion's word (sno-core anim.ts MOTIONS): turn and swing turn about their axis; slide, lift, orbit and path only move.
  for (const m of animOf(s)) if ((m.word === 'turn' || m.word === 'swing') && m.axis >= 0) out.add(m.axis)
  return out
}

/**
 * The shard with every point (and every placed object's origin) moved by
 * `d` ticks in its own frame (the cyberspace axes: +z is the world's +z, the
 * wire's -z), its grid grown to hold them. Refused, as a KitError, when it
 * moves (anim) by turning about an axis the shift is not along: it would
 * turn about another line than its author's.
 */
export function shiftModel(s: ShardModel, d: V3): ShardModel {
  if (d[0] === 0 && d[1] === 0 && d[2] === 0) return s
  for (const axis of turningAxes(s)) {
    if (d.some((n, a) => a !== axis && n !== 0)) throw new KitError(`"${s.name}" turns about its ${'xyz'[axis]} axis as it moves, so it cannot be moved by part of a gibson across that axis (it would turn about another line). Place it at whole gibsons on x and z${axis === 1 ? '' : ' and y'}, or only along ${'xyz'[axis]}.`)
  }
  const vertices = s.vertices.map((v) => {
    const p = ticksOf(v)
    return vertexAt([p[0] + d[0], p[1] + d[1], p[2] + d[2]], v.c)
  })
  const parts = s.parts?.map((part) => ({ ...part, at: [part.at[0] + d[0], part.at[1] + d[1], part.at[2] + d[2]] as [number, number, number] }))
  const moved: ShardModel = parts ? { ...s, vertices, parts } : { ...s, vertices }
  return { ...moved, extent: Math.max(s.extent, neededExtent(moved)) }
}
