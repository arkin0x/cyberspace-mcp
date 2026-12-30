// nebula.ts: the hardness round a place agrees with the generator's own
// facts, and the survey queue's plan (the spots that cover a nebula) and its
// file across restarts. No relay, no key.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StateDir } from '../src/state/dir.js'
import { chunkId, chunkPlus, groundOf, type ChunkBase } from '../src/blocks/ground.js'
import { REPORT_MAX, SurveyQueue, chunkHardness, chunksApart, chunksRound, surveyReportText, type QueueFile } from '../src/blocks/nebula.js'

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

describe('the survey report', () => {
  const link = (id: string): string => `https://www.onosendai.tech/C/${id.replace(/[^0-9a-f]/g, '').padStart(64, '0').slice(0, 64)}`
  const rich = { hardness: { max: 7, mean: 3.1, outOf: 8 }, finds: [1, 2, 3, 4, 5, 6].map((id) => ({ id, name: 'Voidpearl shard of length', left: 1234, showing: 34, buried: 1200 })) }
  const plain = { hardness: { max: 2, mean: 1, outOf: 8 }, finds: [] }
  const queue = (nRich: number, nPlain: number): QueueFile => ({
    version: 1, middle: chunkId(C), radius: 2, minHardness: 0, startedAt: 1, state: 'done', nextSpot: null,
    chunks: chunksRound(C, 2).slice(0, nRich + nPlain).map((n, i) => ({ id: chunkId(n.chunk), offset: n.offset, hardness: 7, state: 'surveyed' as const, card: { text: '', data: i < nRich ? rich : plain } })),
  })

  it('never goes past message_operator\'s 4,000 characters, and counts what it leaves out', () => {
    for (const [r, p] of [[0, 1], [1, 0], [5, 5], [20, 0], [21, 0], [22, 0], [0, 125], [20, 105], [125, 0], [60, 65]]) {
      const text = surveyReportText(queue(r, p), link, (id) => id)
      expect(text.length, `${r} rich, ${p} plain`).toBeLessThanOrEqual(REPORT_MAX)
      const listed = (text.match(/\[-?\d,-?\d,-?\d\] h\d/g) ?? []).length
      const more = Number(/And (\d+) more not listed here\./.exec(text)?.[1] ?? 0)
      expect(listed + more, `${r} rich, ${p} plain`).toBe(r + p)
    }
  })

  it('fills to the edge: every size of a long report stays within the limit', () => {
    for (let r = 0; r <= 125; r += 1) {
      const text = surveyReportText(queue(r, 125 - r), link, (id) => id)
      expect(text.length).toBeLessThanOrEqual(REPORT_MAX)
    }
  })

  it('remembers tries and unreported cards', () => {
    const q = new SurveyQueue(StateDir.open(mkdtempSync(join(tmpdir(), 'cyberspace-mcp-queue-'))))
    const f = q.start(C, 0, 0, 1)
    expect(q.tried(f.chunks[0].id)).toBe(1)
    expect(q.tried(f.chunks[0].id)).toBe(2)
    expect(q.unreported()).toBe(0)
    q.mark(f.chunks[0].id, 'surveyed', { card: { text: '', data: plain } })
    expect(q.unreported()).toBe(1)
    q.reported()
    expect(q.unreported()).toBe(0)
  })
})
