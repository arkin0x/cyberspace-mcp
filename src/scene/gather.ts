// gather.ts: what stands at a place, made ready to draw (model.ts): things
// already hidden there, as a bag reader hands them over, and things only
// planned. Everything is moved to offsets from the scene's origin here, so
// past this file nothing knows where in cyberspace it is.

import type { Plane } from 'cyberspace-core'
import type { Pose, V3 } from 'sno-core/pose'
import { fromPayload, type ShardModel } from 'sno-core/shards'
import { partMatrix, resolveParts, withAuthor, type FetchRef, type Placed } from 'sno-core/parts'
import type { Hidden } from '../hidden/bags.js'
import { originIsCorner, poseAt } from '../nearby.js'
import type { Place, Position } from '../space/coords.js'
import { sceneModel, type SceneModel, type SceneModels } from './model.js'

/** Placed objects one scene draws at most, over everything in it (DECK-0003 1.10). A visitor's screen has a budget of its own. */
const SCENE_MAX_PARTS = 5000
/** Different objects fetched for them at most. */
const SCENE_MAX_FETCHED = 200

/** What a scene could not draw as it is, for its report. */
export interface NotDrawn {
  /** Objects placed by others that were not found or did not open. */
  parts: number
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
  readonly notDrawn: NotDrawn = { parts: 0, boxes: {}, sounds: 0 }
  private readonly numbers = new Map<object, number>()
  private readonly budget = { left: SCENE_MAX_PARTS, models: { left: SCENE_MAX_FETCHED } }

  /** `fetch` answers with the payload a reference names, or null. */
  constructor(private readonly origin: Place, private readonly fetch: FetchRef) {}

  /** Something already hidden, in the cube of its bag; `opened` draws a door as it is once opened. */
  async hidden(h: Hidden, opened: boolean): Promise<void> {
    const at = offset(h.at, this.origin.position)
    if (h.type === 'audio') { this.notDrawn.sounds++; return }
    if (h.shard) {
      // Its table counts only under the pubkey of the event it came in.
      await this.shard(withAuthor(h.shard, h.inner.pubkey), at, { name: h.shard.name, position: h.at, height: h.height, planned: false })
      return
    }
    const door = h.type === 'chest' && h.inner.tags.some((t) => t[0] === 'door')
    const name = h.chest?.name ?? h.key?.name ?? 'message'
    if (h.type === 'chest') {
      const look = lookOf(h.inner.tags, door && opened)
      // A door that wears an open look of nothing is gone from sight once opened.
      if (look) {
        await this.shard(withAuthor(look, h.inner.pubkey), at, { name, position: h.at, height: h.height, planned: false })
        return
      }
    }
    const what = door ? 'door' : h.type === 'chest' ? 'chest' : h.type === 'key' ? 'item' : 'message'
    this.notDrawn.boxes[what] = (this.notDrawn.boxes[what] ?? 0) + 1
    const thing = this.out.things.push({ name, planned: false, at }) - 1
    this.out.pieces.push({ model: this.number(BLUE_BOX, () => BLUE_BOX), thing, at: at.map((v) => v + 0.5) as V3, scale: 1, pose: null, links: [], clip: null })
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
    const root = this.number(shard, () => sceneModel(shard))
    if (shard.vertices.length > 0) this.out.pieces.push({ model: root, thing, at: stand, scale, pose, links: [], clip })
    if (!shard.parts?.length) return
    // What it places: never cut at the cube (ONOSENDAI ShardMesh Placements).
    const walk = (placed: readonly Placed[], unit: number, parent: number, links: Array<{ matrix: number[]; parent: number }>): void => {
      for (const p of placed) {
        if (!p.model) { this.notDrawn.parts++; continue }
        const model = this.number(p.model, () => sceneModel(p.model!))
        const chain = [{ matrix: partMatrix(p.part, unit, p.model.unit), parent }, ...links]
        if (p.model.vertices.length > 0) this.out.pieces.push({ model, thing, at: stand, scale, pose, links: chain, clip: null })
        walk(p.children, p.model.unit, model, chain)
      }
    }
    walk(await resolveParts(shard, this.fetch, { budget: this.budget }), shard.unit, root, [])
  }

  private number(key: object, make: () => SceneModel): number {
    let n = this.numbers.get(key)
    if (n === undefined) this.numbers.set(key, (n = this.out.models.push(make()) - 1))
    return n
  }
}

/** The look a chest or a door wears (DECK-0004 3.6), closed or open; null when it names none this server can read, and a player sees the app's own. */
function lookOf(tags: readonly string[][], open: boolean): ShardModel | null {
  const tag = tags.find((t) => t[0] === 'look' && (t[2] === 'open') === open)
  if (!tag) return null
  try { return fromPayload(JSON.parse(tag[1]), 'look') } catch { return null }
}

