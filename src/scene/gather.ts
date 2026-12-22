// gather.ts: what stands at a place, made ready to draw (model.ts): things
// already hidden there, as a bag reader hands them over, and things only
// planned. Everything is moved to offsets from the scene's origin here, so
// past this file nothing knows where in cyberspace it is.
//
// Most of it is other people's, so all of it is weighed: a scene holds so
// many different corners and faces and no more, whatever it is handed, and
// says what it had no room for. Copies of one object are one model.

import type { Plane } from 'cyberspace-core'
import type { Pose, V3 } from 'sno-core/pose'
import { fromPayload, type Ref, type ShardModel } from 'sno-core/shards'
import { Fetched, partMatrix, refKey, resolveParts, withAuthor, type Missing, type Placed } from 'sno-core/parts'
import type { Hidden } from '../hidden/bags.js'
import { originIsCorner, poseAt } from '../nearby.js'
import type { Place, Position } from '../space/coords.js'
import { sceneModel, type SceneModel, type SceneModels } from './model.js'

/** Placed objects one scene draws at most, over everything in it (DECK-0003 1.10). A visitor's screen has a budget of its own. */
const SCENE_MAX_PARTS = 5000
/** Different objects read for them at most, over everything in it; and of these, fetched. */
const SCENE_MAX_READ = 1000
const SCENE_MAX_FETCHED = 200
/** Corners and faces the different objects of a scene have between them at most. A copy of one costs nothing. */
export const SCENE_MAX_SIZE = 600_000
/** Corners and faces laid out as arrays at most, copies found out only then included. */
const SCENE_MAX_LAID = 5_000_000

/** What an object weighs in a scene: its corners and faces. */
export const sizeOf = (s: Pick<ShardModel, 'vertices' | 'faces'>): number => s.vertices.length + s.faces.length

/** What a fetch answers with: the object, or why there is none. `not asked`: the time ran out or no relay was left. `too much`: the scene reads no more. */
export type SceneFetch = (ref: Ref) => Promise<Fetched | 'not found' | 'not asked' | 'too much'>

/** What a scene could not draw as it is, for its report. */
export interface NotDrawn {
  /** Objects placed by others that no relay had, or that did not verify. */
  parts: number
  /** ... that no relay was asked for. */
  partsNotAsked: number
  /** ... that are not objects this server reads, or are placed too deep or in a loop. */
  partsUnread: number
  /** Objects that place more than one scene draws: the rest of what they place is left out. */
  partsCut: number
  /** Whole objects a scene had no room for, by their corners and faces. */
  tooHeavy: number
  /** Chests, doors, items and messages drawn as a one-gibson blue box in place of what a player sees, by what they are. */
  boxes: Record<string, number>
  /** Hidden sounds: nothing to see. */
  sounds: number
}

/** The blue of a message's box and of an item's (ONOSENDAI src/scene/ItemModel.tsx ITEM_BOX_BLUE), in linear light, as the app's own line colours are. */
const BOX_BLUE: V3 = [0.0685, 0.366, 1]
/** One line that runs along all twelve edges of a cube. */
const CUBE_PATH: V3[] = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 0], [0, 0, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], [0, 0, 1], [0, 1, 1], [1, 1, 1], [0, 1, 1], [0, 1, 0]]
const BLUE_BOX: SceneModel = {
  mode: 'lines', positions: Float32Array.from(CUBE_PATH.flatMap(([x, y, z]) => [x - 0.5, y - 0.5, z - 0.5])), colors: Float32Array.from(CUBE_PATH.flatMap(() => BOX_BLUE)),
  faces: new Uint32Array(0), faceColors: null, opacity: 0.55, motions: [], solid: false,
}

const offset = (p: Position, from: Position): V3 => [Number(p.x - from.x), Number(p.y - from.y), Number(p.z - from.z)]

export class Gather {
  readonly out: SceneModels = { models: [], pieces: [], things: [] }
  readonly notDrawn: NotDrawn = { parts: 0, partsNotAsked: 0, partsUnread: 0, partsCut: 0, tooHeavy: 0, boxes: {}, sounds: 0 }
  /** Models by the object they were made of (null: there was no room), and by what they look like. */
  private readonly numbers = new WeakMap<object, number | null>()
  private readonly alike = new Map<string, number[]>()
  private left = SCENE_MAX_SIZE
  private laid = SCENE_MAX_LAID
  private readonly budget = { left: SCENE_MAX_PARTS, models: { left: SCENE_MAX_READ } }
  /** Each placed object fetched and read once, whatever places it; and why the others were not. */
  private readonly fetched = new Map<string, Promise<Fetched | null>>()
  private readonly whyNot = new Map<string, 'not found' | 'not asked' | 'too much'>()
  private readonly readOnce = new WeakMap<object, ShardModel | null>()
  private readonly authored = new WeakMap<ShardModel, ShardModel>()

  constructor(private readonly origin: Place, private readonly fetch: SceneFetch) {}

  /** Its table counts only under the pubkey of the event it came in. The same object by the same author is the same model. */
  private by(shard: ShardModel, pubkey: string): ShardModel {
    const had = this.authored.get(shard)
    if (had && had.author === pubkey) return had
    const made = withAuthor(shard, pubkey)
    this.authored.set(shard, made)
    return made
  }

  private readonly fetchOnce = (ref: Ref): Promise<Fetched | null> => {
    const key = refKey(ref)
    let got = this.fetched.get(key)
    if (!got) {
      const asked = this.fetched.size < SCENE_MAX_FETCHED ? this.fetch(ref).catch(() => 'not found' as const) : Promise.resolve('too much' as const)
      this.fetched.set(key, (got = asked.then((answer) => { if (typeof answer !== 'string') return answer; this.whyNot.set(key, answer); return null })))
    }
    return got
  }

  private readonly readPayload = (payload: unknown, key: string): ShardModel | null => {
    if (!payload || typeof payload !== 'object') return null
    let m = this.readOnce.get(payload)
    if (m === undefined) this.readOnce.set(payload, (m = fromPayload(payload, key)))
    return m
  }

  private missed(p: Placed): void {
    const why: Missing | undefined = p.missing
    if (why === 'budget' || why === 'objects') { this.notDrawn.partsCut++; return }
    if (why !== 'unreachable') { this.notDrawn.partsUnread++; return }
    const reason = this.whyNot.get(refKey(p.ref))
    if (reason === 'too much') this.notDrawn.partsCut++
    else if (reason === 'not asked') this.notDrawn.partsNotAsked++
    else this.notDrawn.parts++
  }

  /** Something already hidden, in the cube of its bag; `opened` draws a door as it is once opened. */
  async hidden(h: Hidden, opened: boolean): Promise<void> {
    const at = offset(h.at, this.origin.position)
    if (h.type === 'audio') { this.notDrawn.sounds++; return }
    if (h.shard) {
      await this.shard(this.by(h.shard, h.inner.pubkey), at, { name: h.shard.name, position: h.at, height: h.height, planned: false })
      return
    }
    const door = h.type === 'chest' && h.inner.tags.some((t) => t[0] === 'door')
    const name = h.chest?.name ?? h.key?.name ?? 'message'
    if (h.type === 'chest') {
      const look = lookOf(h.inner.tags, door && opened)
      // A door that wears an open look of nothing is gone from sight once opened.
      if (look) {
        await this.shard(this.by(look, h.inner.pubkey), at, { name, position: h.at, height: h.height, planned: false })
        return
      }
    }
    const what = door ? 'door' : h.type === 'chest' ? 'chest' : h.type === 'key' ? 'item' : 'message'
    this.notDrawn.boxes[what] = (this.notDrawn.boxes[what] ?? 0) + 1
    const thing = this.out.things.push({ name, planned: false, at }) - 1
    this.out.pieces.push({ model: this.number(BLUE_BOX, 0, () => BLUE_BOX)!, thing, at: at.map((v) => v + 0.5) as V3, scale: 1, pose: null, links: [], clip: null })
  }

  /** Something planned: `at` may hold parts of a gibson. With a height it is cut as its bag's cube will cut it. */
  async planned(shard: ShardModel, at: V3, name: string, height: number | undefined): Promise<void> {
    const o = this.origin.position
    const [x, y, z] = at.map((v) => BigInt(Math.floor(v)))
    await this.shard(shard, at, { name, position: { x: o.x + x, y: o.y + y, z: o.z + z }, height, planned: true })
  }

  private async shard(shard: ShardModel, at: V3, as: { name: string; position: Position; height: number | undefined; planned: boolean }): Promise<void> {
    const corner = originIsCorner(shard)
    const pose: Pose | null = shard.up === true && this.origin.plane === (0 satisfies Plane) ? poseAt(as.position, shard.spin) : null
    const thing = this.out.things.push({ name: as.name, planned: as.planned, at }) - 1
    const stand = at.map((v) => v + (corner ? 0 : 0.5)) as V3
    const scale = 2 ** shard.unit
    let clip: { lo: V3; hi: V3 } | null = null
    if (as.height !== undefined) {
      // The bag's cube, grown by half a gibson for an object drawn from its gibson's centre (DECK-0003 1.12).
      const h = BigInt(as.height), grow = corner ? 0 : 0.5
      const lo = offset({ x: (as.position.x >> h) << h, y: (as.position.y >> h) << h, z: (as.position.z >> h) << h }, this.origin.position)
      clip = { lo: lo.map((v) => v - grow) as V3, hi: lo.map((v) => v + 2 ** as.height! + grow) as V3 }
    }
    const root = this.number(shard, sizeOf(shard), () => sceneModel(shard))
    if (root === null) { this.notDrawn.tooHeavy++; return }
    if (shard.vertices.length > 0) this.out.pieces.push({ model: root, thing, at: stand, scale, pose, links: [], clip })
    if (!shard.parts?.length) return
    // What it places: never cut at the cube (ONOSENDAI ShardMesh Placements).
    let heavy = false
    const walk = (placed: readonly Placed[], unit: number, parent: number, links: Array<{ matrix: number[]; parent: number }>): void => {
      for (const p of placed) {
        if (!p.model) { this.missed(p); continue }
        const model = this.number(p.model, sizeOf(p.model), () => sceneModel(p.model!))
        if (model === null) { heavy = true; continue }
        const chain = [{ matrix: partMatrix(p.part, unit, p.model.unit), parent }, ...links]
        if (p.model.vertices.length > 0) this.out.pieces.push({ model, thing, at: stand, scale, pose, links: chain, clip: null })
        walk(p.children, p.model.unit, model, chain)
      }
    }
    walk(await resolveParts(shard, this.fetchOnce, { budget: this.budget, read: this.readPayload }), shard.unit, root, [])
    if (heavy) this.notDrawn.partsCut++
  }

  /** The number of an object's model; null when a scene has no more room for one its size. */
  private number(key: object, size: number, make: () => SceneModel): number | null {
    let n = this.numbers.get(key)
    if (n === undefined) this.numbers.set(key, (n = this.add(size, make)))
    return n
  }

  private add(size: number, make: () => SceneModel): number | null {
    if (size > this.laid) return null
    this.laid -= size
    const model = make()
    // The same piece hidden twice is read twice: found alike, it is one model.
    const look = lookKey(model)
    const alike = this.alike.get(look) ?? []
    const twin = alike.find((n) => sameArrays(this.out.models[n], model))
    if (twin !== undefined) return twin
    if (size > this.left) return null
    this.left -= size
    const n = this.out.models.push(model) - 1
    if (alike.length < 8) this.alike.set(look, [...alike, n])
    return n
  }
}

const words = (a: Float32Array | Uint32Array | null): Uint32Array => (a ? new Uint32Array(a.buffer, a.byteOffset, a.length) : new Uint32Array(0))
const arraysOf = (m: SceneModel): Uint32Array[] => [m.positions, m.colors, m.faces, m.faceColors].map(words)
/** A model but for its arrays, and a hash of those. */
function lookKey(m: SceneModel): string {
  const { positions: _p, colors: _c, faces: _f, faceColors: _fc, ...rest } = m
  let h = 0x811c9dc5
  for (const a of arraysOf(m)) { h = Math.imul(h ^ a.length, 0x01000193); for (let i = 0; i < a.length; i++) h = Math.imul(h ^ a[i], 0x01000193) }
  return `${h}|${JSON.stringify(rest)}`
}
function sameArrays(a: SceneModel, b: SceneModel): boolean {
  const [p, q] = [arraysOf(a), arraysOf(b)]
  return p.every((x, k) => x.length === q[k].length && x.every((v, i) => v === q[k][i]))
}

/** The look a chest or a door wears (DECK-0004 3.6), closed or open; null when it names none this server can read, and a player sees the app's own. */
function lookOf(tags: readonly string[][], open: boolean): ShardModel | null {
  const tag = tags.find((t) => t[0] === 'look' && (t[2] === 'open') === open)
  if (!tag) return null
  try { return fromPayload(JSON.parse(tag[1]), 'look') } catch { return null }
}

