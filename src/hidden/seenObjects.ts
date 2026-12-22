// seenObjects.ts: the objects opened this session that render can draw by id.
//
// Many placements may share one model, which is held once: what is bounded is
// how many models there are and how large they are together, and the model
// longest unseen is forgotten first, with every id that named it.

import type { ShardModel } from 'sno-core/shards'

/** The most different models remembered. */
export const MODELS_REMEMBERED = 64
/** The most vertices and faces they may have together. The newest is always kept. */
export const PARTS_REMEMBERED = 200_000
/** The most ids remembered, over all of them; the oldest is forgotten past this. */
export const IDS_REMEMBERED = 5_000

const partsOf = (s: ShardModel): number => s.vertices.length + s.faces.length

export class SeenObjects {
  private readonly byId = new Map<string, ShardModel>()
  /** The ids of each model, the model longest unseen first. */
  private readonly models = new Map<ShardModel, Set<string>>()
  private parts = 0

  get size(): number {
    return this.byId.size
  }

  add(id: string, shard: ShardModel): void {
    this.forget(id, shard)
    const ids = this.models.get(shard) ?? new Set<string>()
    if (!this.models.delete(shard)) this.parts += partsOf(shard)
    ids.add(id)
    this.models.set(shard, ids)
    this.byId.set(id, shard)
    for (const [old, its] of this.models) {
      if (old === shard || (this.models.size <= MODELS_REMEMBERED && this.parts <= PARTS_REMEMBERED)) break
      for (const x of its) this.byId.delete(x)
      this.models.delete(old)
      this.parts -= partsOf(old)
    }
    for (const x of this.byId.keys()) {
      if (this.byId.size <= IDS_REMEMBERED) break
      this.forget(x)
    }
  }

  get(id: string): ShardModel | undefined {
    return this.byId.get(id)
  }

  /** Every id and its model, for a search by the start of an id. */
  entries(): IterableIterator<[string, ShardModel]> {
    return this.byId.entries()
  }

  /** The models held, each once. */
  held(): ShardModel[] {
    return [...this.models.keys()]
  }

  /** Let go of an id, and of its model when no other id names it, unless that is `keep`. */
  private forget(id: string, keep?: ShardModel): void {
    const was = this.byId.get(id)
    if (!was) return
    this.byId.delete(id)
    const ids = this.models.get(was)
    ids?.delete(id)
    if (ids?.size || was === keep) return
    this.models.delete(was)
    this.parts -= partsOf(was)
  }
}
