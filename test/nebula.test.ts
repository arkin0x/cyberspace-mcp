// nebula.ts: the hardness round a place agrees with the generator's own
// facts, and the survey queue's plan (the spots that cover a nebula) and its
// file across restarts. No relay, no key.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StateDir } from '../src/state/dir.js'
import { chunkId, chunkPlus, groundOf, type ChunkBase } from '../src/blocks/ground.js'
import { SurveyQueue, chunkHardness, chunksApart } from '../src/blocks/nebula.js'

const C: ChunkBase = { X: 3n << 60n, Y: 5n << 60n, Z: 7n << 60n, P: 0 }

describe('the hardness round a place', () => {
  it('is the survey card\'s hardness, from terrain alone', () => {
    for (const [dx, dy, dz] of [[0, 0, 0], [1, 0, 0], [0, -1, 2], [5, 5, 5]]) {
      const c = chunkPlus(C, dx, dy, dz)
      const h = chunkHardness(c)
      const f = groundOf(c, 5)!.facts!
      expect(h.max).toBe(f.maxHardness)
      expect(h.mean).toBe(Math.round(f.meanHardness * 10) / 10)
    }
  })

  it('counts chunks apart on the widest axis, across the wrap', () => {
    expect(chunksApart(C, chunkPlus(C, 2, -1, 0))).toBe(2)
    const edge: ChunkBase = { X: 0n, Y: 0n, Z: 0n, P: 0 }
    expect(chunksApart(edge, chunkPlus(edge, -1, 0, 0))).toBe(1)
    expect(chunksApart(C, { ...C, P: 1 })).toBe(Infinity)
  })
})

describe('the survey queue', () => {
  it('surveys what one charge reaches, then names the spot that covers the most of the rest, and is kept across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-queue-'))
    const q = new SurveyQueue(StateDir.open(dir))
    q.start(C, 2, 0, 1000)
    expect(q.file!.chunks).toHaveLength(125)
    const reach = q.waitingInReach(C)
    expect(reach).toHaveLength(27)
    for (const c of reach) q.mark(c.id, 'surveyed')
    q.settle(C)
    expect(q.file!.state).toBe('hop')
    const spot = q.file!.nextSpot!
    expect(spot).not.toBe(chunkId(C))
    // A restart keeps the queue where it was.
    const again = new SurveyQueue(StateDir.open(dir))
    expect(again.file!.state).toBe('hop')
    expect(again.file!.chunks.filter((c) => c.state === 'surveyed')).toHaveLength(27)
    for (const c of again.file!.chunks) again.mark(c.id, c.state === 'waiting' ? 'surveyed' : c.state)
    again.settle(C)
    expect(again.file!.state).toBe('done')
    expect(again.active()).toBe(false)
  })

  it('queues only chunks hard enough, and stops', () => {
    const q = new SurveyQueue(StateDir.open(mkdtempSync(join(tmpdir(), 'cyberspace-mcp-queue-'))))
    const all = q.start(C, 1, 0, 1).chunks.length
    const hard = q.start(C, 1, 6, 2).chunks
    expect(hard.length).toBeLessThanOrEqual(all)
    expect(hard.every((c) => c.hardness >= 6)).toBe(true)
    q.stop()
    expect(q.file!.state).toBe('stopped')
  })
})
