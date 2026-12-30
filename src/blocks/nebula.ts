// nebula.ts: the hardness of the chunks round a place, and the survey queue
// that works through them (owner, 2026-12-30: "I would love to have XOR go
// and survey a nebula for me, especially when I find it").
//
// - HARDNESS: each chunk's 64 cubes of 8 gibsons, by terrain K (the same
//   hashes a move's cost and ONOSENDAI's nebula are drawn from), folded as
//   the survey card shows it: |K - 8|, 0 to 8. A nebula is where it is high:
//   blue where K is low, red where it is high. Nothing here generates or
//   shows a chunk's ground or where a block lies; the rare band can only
//   appear in a chunk whose hardest cube is hard enough, which is why a
//   nebula is good hunting ground.
// - THE QUEUE: the chunks to survey and the spots (chunks to stand in) that
//   cover them, kept in the state directory (blocks-queue.json) so a restart
//   goes on. The queue never moves the agent: the server never moves it on
//   its own. It surveys what the agent's charge reaches from where it
//   stands, then asks the model to hop to the next spot, or to report.
//   Nothing here touches a relay.

import type { StateDir } from '../state/dir.js'
import { placeOf, type Place } from '../space/coords.js'
import { chunkFromId, chunkId, chunkOf, chunkPlus, type ChunkBase } from './ground.js'
import * as R from './reference.js'

const AXIS_MASK: bigint = R.AXIS_MASK as bigint

/** The most chunks out from the middle the nebula tool and the queue read: 2 is a 5x5x5 of 125 chunks. */
export const NEBULA_RADIUS_MAX = 2

/** One chunk's hardness: its hardest cube and the mean of its 64, folded (0 to 8), and its side of the nebula. */
export interface ChunkHardness {
  /** Chunks from the middle: [right, up, toward the black sun]. */
  offset: [number, number, number]
  max: number
  mean: number
  /** blue where the hardest cube's K is low, red where it is high, none where it is soft (hardness under 2). */
  side: 'blue' | 'red' | 'none'
}

/** The hardness of a chunk from terrain K at its 64 cubes (never its ground). */
export function chunkHardness(c: ChunkBase): { max: number; mean: number; side: 'blue' | 'red' | 'none' } {
  let max = -1, sum = 0, extremeK = 8
  for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) for (let i = 0; i < 4; i++) {
    const K = R.terrainK((c.X + BigInt(8 * i)) & AXIS_MASK, (c.Y + BigInt(8 * j)) & AXIS_MASK, (c.Z + BigInt(8 * k)) & AXIS_MASK, c.P) as number
    const h = Math.abs(K - 8)
    sum += h
    // As the generator picks its most extreme cube: the greatest hardness, at equal hardness the higher K.
    if (h > max || (h === max && K > extremeK)) { max = h; extremeK = K }
  }
  return { max, mean: Math.round((sum / 64) * 10) / 10, side: max < 2 ? 'none' : extremeK < 8 ? 'blue' : 'red' }
}

/** The chunks within `radius` of a middle chunk (a cube of them), each with its offset. */
export function chunksRound(middle: ChunkBase, radius: number): Array<{ offset: [number, number, number]; chunk: ChunkBase }> {
  const out: Array<{ offset: [number, number, number]; chunk: ChunkBase }> = []
  for (let dy = -radius; dy <= radius; dy++) for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
    out.push({ offset: [dx, dy, dz], chunk: chunkPlus(middle, dx, dy, dz) })
  }
  return out
}

/** The hardness of every chunk round a place, hardest first. */
export function nebulaRound(place: Place, radius: number): ChunkHardness[] {
  return chunksRound(chunkOf(place.position, place.plane), radius)
    .map((n) => ({ offset: n.offset, ...chunkHardness(n.chunk) }))
    .sort((a, b) => b.max - a.max || b.mean - a.mean)
}

/** Chunks apart on the widest axis, wrapping as the axes do; Infinity across planes. */
export function chunksApart(a: ChunkBase, b: ChunkBase): number {
  if (a.P !== b.P) return Infinity
  const axis = (u: bigint, v: bigint): number => {
    const d = (u - v) & AXIS_MASK
    const e = (v - u) & AXIS_MASK
    const m = d < e ? d : e
    return m > 1n << 40n ? Infinity : Number(m >> 5n)
  }
  return Math.max(axis(a.X, b.X), axis(a.Y, b.Y), axis(a.Z, b.Z))
}

// ---- the queue ---------------------------------------------------------------------------------------------------

/** A chunk of the queue, as kept. */
export interface QueuedChunk {
  /** chunkId (ground.ts). */
  id: string
  /** From the queue's middle chunk. */
  offset: [number, number, number]
  hardness: number
  /** waiting: not surveyed yet; surveyed: by the agent now, or by someone before; skipped: closed to agents (why). */
  state: 'waiting' | 'surveyed' | 'skipped'
  why?: string
  /** Passes that reached it and left it unsurveyed (its claim refused): skipped after QUEUE_TRIES. */
  tries?: number
  /** The survey card (blocks.ts card), once read. */
  card?: { text: string; data: Record<string, unknown> }
}

/** The queue as kept in blocks-queue.json. */
export interface QueueFile {
  version: 1
  /** The middle chunk (chunkId) and the place the operator gave. */
  middle: string
  radius: number
  minHardness: number
  startedAt: number
  /** running: surveying what it reaches; hop: the rest needs a hop to nextSpot; done: all surveyed, the report not sent; reported; stopped. */
  state: 'running' | 'hop' | 'done' | 'reported' | 'stopped'
  /** The chunk to stand in next (chunkId), while state is hop. */
  nextSpot: string | null
  chunks: QueuedChunk[]
}

const QUEUE_FILE = 'blocks-queue.json'

/** The survey queue, kept in the state directory. */
export class SurveyQueue {
  private q: QueueFile | null

  constructor(private readonly dir: StateDir) {
    const raw = dir.readJson<QueueFile | null>(QUEUE_FILE, null)
    this.q = raw && raw.version === 1 && Array.isArray(raw.chunks) ? raw : null
  }

  get file(): QueueFile | null { return this.q }

  /** Whether the queue still has work it can do on its own (it surveys what the charge reaches). */
  active(): boolean { return this.q !== null && (this.q.state === 'running' || this.q.state === 'hop') }

  /** A new queue: the chunks round `middle` at least `minHardness` hard, replacing any old one. */
  start(middle: ChunkBase, radius: number, minHardness: number, now: number): QueueFile {
    const chunks: QueuedChunk[] = chunksRound(middle, radius)
      .map((n) => ({ id: chunkId(n.chunk), offset: n.offset, hardness: chunkHardness(n.chunk).max, state: 'waiting' as const }))
      .filter((c) => c.hardness >= minHardness)
    this.q = { version: 1, middle: chunkId(middle), radius, minHardness, startedAt: now, state: 'running', nextSpot: null, chunks }
    this.save()
    return this.q
  }

  stop(): void {
    if (!this.q || !this.active()) return
    this.q.state = 'stopped'
    this.save()
  }

  /** The waiting chunks within one chunk of where the agent stands: what one charge round it surveys. */
  waitingInReach(at: ChunkBase): QueuedChunk[] {
    return (this.q?.chunks ?? []).filter((c) => c.state === 'waiting' && chunksApart(chunkFromId(c.id), at) <= 1)
  }

  /** Mark a chunk of the queue. */
  mark(id: string, state: QueuedChunk['state'], extra: { why?: string; card?: QueuedChunk['card'] } = {}): void {
    const c = this.q?.chunks.find((x) => x.id === id)
    if (!c) return
    c.state = state
    if (extra.why !== undefined) c.why = extra.why
    if (extra.card !== undefined) c.card = extra.card
  }

  /**
   * After a pass: done when nothing waits; otherwise the spot to stand in
   * next, the chunk whose 27 hold the most waiting chunks, nearest the agent
   * at a tie.
   */
  settle(at: ChunkBase): void {
    const q = this.q
    if (!q || !this.active()) return
    const waiting = q.chunks.filter((c) => c.state === 'waiting').map((c) => chunkFromId(c.id))
    if (waiting.length === 0) { q.state = 'done'; q.nextSpot = null; this.save(); return }
    if (waiting.some((c) => chunksApart(c, at) <= 1)) { q.state = 'running'; q.nextSpot = null; this.save(); return }
    let best: ChunkBase | null = null, bestN = -1, bestFar = Infinity
    for (const spot of chunksRound(chunkFromId(q.middle), q.radius).map((n) => n.chunk)) {
      const n = waiting.filter((c) => chunksApart(c, spot) <= 1).length
      const far = chunksApart(spot, at)
      if (n > bestN || (n === bestN && far < bestFar)) { best = spot; bestN = n; bestFar = far }
    }
    q.state = 'hop'
    q.nextSpot = best ? chunkId(best) : null
    this.save()
  }

  /** One more pass that left a chunk unsurveyed; how many now. */
  tried(id: string): number {
    const c = this.q?.chunks.find((x) => x.id === id)
    if (!c) return 0
    c.tries = (c.tries ?? 0) + 1
    return c.tries
  }

  /** Surveyed chunks whose cards no report has sent yet. */
  unreported(): number {
    const q = this.q
    if (!q || q.state === 'reported') return 0
    return q.chunks.filter((c) => c.state === 'surveyed' && c.card).length
  }

  reported(): void {
    if (!this.q) return
    this.q.state = 'reported'
    this.save()
  }

  save(): void {
    if (this.q) this.dir.writeJson(QUEUE_FILE, this.q)
  }
}

/** Passes that leave a chunk unsurveyed (its claim refused) before the queue gives it up. */
export const QUEUE_TRIES = 3

// ---- the report --------------------------------------------------------------------------------------------------

/** The most a survey report holds: message_operator's limit (operator.ts MAX_OPERATOR_MESSAGE). */
export const REPORT_MAX = 4000
/** The chunks of a report with a link of their own (the richest), and the kinds of find listed for each. */
export const REPORT_LINKS = 5
export const REPORT_FINDS = 4

interface Find { id: number; name: string; left: number; showing: number; buried: number }

/**
 * The words of the one DM a survey report is: a link to the middle chunk,
 * each chunk with finds by its offset (the richest with a link of their
 * own), rarest first by `rank`, then the chunks of common rock; never more
 * than REPORT_MAX characters, what does not fit counted on a last line kept
 * room for from the start.
 */
export function surveyReportText(q: QueueFile, link: (id: string) => string, rank: (blockId: number) => number): string {
  const done = q.chunks.filter((c) => c.state === 'surveyed' && c.card)
  const findsOf = (c: QueuedChunk): Find[] => ((c.card!.data.finds as Find[] | undefined) ?? [])
  const rich = done.filter((c) => findsOf(c).length > 0).sort((a, b) => rank(findsOf(a)[0].id) - rank(findsOf(b)[0].id))
  const plain = done.filter((c) => findsOf(c).length === 0)
  const waiting = q.chunks.filter((c) => c.state === 'waiting').length
  const skipped = q.chunks.filter((c) => c.state === 'skipped').length
  const head = `Survey of ${q.chunks.length} chunk(s) round ${link(q.middle)}: ${done.length} surveyed${skipped ? `, ${skipped} skipped` : ''}${waiting ? `, ${waiting} not yet` : ''}. Each is surveyed for everyone now: walk in and dig. Chunks as [right, up, toward the black sun] from the middle one, h its hardness of 8; finds rarest first, how many left (buried). Never where a block lies.`
  const where = (c: QueuedChunk): string => `[${c.offset.join(',')}]`
  const h = (c: QueuedChunk): string => { const x = c.card!.data.hardness as { max: number } | null; return x ? `h${x.max}` : 'plot' }
  const finds = (c: QueuedChunk): string => {
    const all = findsOf(c)
    const top = all.slice(0, REPORT_FINDS).map((f) => `${f.name} ${f.left}${f.buried ? ` (${f.buried} buried)` : ''}`).join(', ')
    return all.length > REPORT_FINDS ? `${top}, ${all.length - REPORT_FINDS} more kind(s)` : top
  }
  const moreLine = (n: number): string => `And ${n} more not listed here.`
  // Room for the last line from the start, sized for every chunk, so adding it never goes past the limit.
  const reserve = 1 + moreLine(done.length).length
  let text = head
  let left = 0
  const fits = (more: string): boolean => text.length + more.length + reserve <= REPORT_MAX
  rich.forEach((c, i) => {
    const l = `\n${i < REPORT_LINKS ? `${link(c.id)} ` : ''}${where(c)} ${h(c)}: ${finds(c)}.`
    if (fits(l)) text += l
    else left++
  })
  if (plain.length) {
    const header = `\nOnly common rock in ${plain.length} chunk(s):`
    let shown = 0
    if (fits(header + ` ${where(plain[0])} ${h(plain[0])}.`)) {
      text += header
      for (const c of plain) {
        const part = ` ${where(c)} ${h(c)},`
        if (!fits(part)) break
        text += part
        shown++
      }
      text = text.replace(/,$/, '.')
    }
    left += plain.length - shown
  }
  if (left) text += `\n${moreLine(left)}`
  return text
}

/** The center of a chunk, as a place: where a hop to the chunk aims and where a report's link points. */
export function chunkCenter(c: ChunkBase): Place {
  return placeOf({ x: c.X + 16n, y: c.Y + 16n, z: c.Z + 16n }, c.P)
}
