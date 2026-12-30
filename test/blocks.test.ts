// blocks.test.ts: survey, dig and build with blocks, as an MCP client calls
// them, on fake relays with throwaway keys (nothing leaves the process). The
// agent stands just outside a chunk nobody has surveyed; its builder key is
// named on a real one-gibson hop; then it surveys the chunk, looks, digs what
// shows into its bag, and places a block back. Another player's work in the
// chunk is never touched, and the pace stops a new chunk past its limit.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { chainTemplateProblem, hopTemplate, spawnTemplate } from '../src/chain/builder.js'
import { CLIENT_NAME, nowSeconds, signEvent, type NostrEvent } from '../src/nostr/event.js'
import { placeOf, type Place } from '../src/space/coords.js'
import { encryptForRegion } from '../src/hidden/crypto.js'
import { cellIndex, chunkKeys, decodePlane, encodePlane, groundOf, type ChunkBase } from '../src/blocks/ground.js'
import { LAYER_KIND, openLayer } from '../src/blocks/view.js'
import { INVENTORY_KIND, openRecord, totalsOf } from '../src/blocks/inventory.js'
import { keyOf, world, type World } from './hiddenWorld.js'
import { Refusal } from '../src/tool.js'
import { fakeHopProof } from './fakeHop.js'

const CANON = 'wss://canon.test'
const MINOR = 'wss://minor.test'
const C: ChunkBase = { X: 3n << 60n, Y: 5n << 60n, Z: 7n << 60n, P: 0 }
/** Where the agent's seeded chain ends: two gibsons outside the chunk's x = 0 face, at its middle. */
const START: Place = placeOf({ x: C.X - 1n, y: C.Y + 16n, z: C.Z + 16n }, 0)

const running: World[] = []
afterEach(async () => { while (running.length) await running.pop()!.stop() })

async function agentBeside(config: Parameters<typeof world>[1] = {}, start: Place = START, urls: string[] = [CANON]): Promise<World> {
  const w = await world(urls, { blocksHoldMs: 0, blocksClaimGapMs: 0, blocksDigMs: 0, blocksChargeSeconds: 0, ...config })
  running.push(w)
  const sk = keyOf(w)
  const at = nowSeconds() - 600
  const spawn = signEvent(spawnTemplate(getPublicKey(sk), at), sk)
  const head = signEvent(hopTemplate({ createdAt: at + 1, genesisId: spawn.id, previousId: spawn.id, prevCoordHex: spawn.tags.find((t) => t[0] === 'C')![1], to: start.position, plane: 0, ...fakeHopProof() }), sk)
  w.relays[0].seed(spawn, head)
  return w
}

/** Open what the agent sealed to itself, as its own nip44 self conversation. */
const nip44Self = (sk: Uint8Array) => (payload: string): string => nip44.decrypt(payload, nip44.utils.getConversationKey(sk, getPublicKey(sk)))

const layersOn = (w: World): NostrEvent[] => w.relays[0].all().filter((e) => e.kind === LAYER_KIND)

/**
 * Another player's layer in the chunk: surveyed at revision 5, with these
 * cells changed. `named`: its builder key named on one of the author's own
 * moves (seeded beside it), so it counts; 'retired': named, then retired by
 * name on a later move (void: ignored, as ONOSENDAI ignores it); 'moves':
 * named nowhere by an author who has moves (unknown: does not count); false:
 * a throwaway forgery by a key with no moves at all (void). `at`: the
 * layer's created_at, when not `surveyed`.
 */
async function othersLayer(w: World, changes: Map<number, number>, surveyed: number, named: boolean | 'retired' | 'moves', at = surveyed): Promise<void> {
  const builder = generateSecretKey()
  const authorSk = generateSecretKey()
  const author = getPublicKey(authorSk)
  const { key, lookupId } = chunkKeys(C)
  const plaintext = { planes: [encodePlane(C, 5, surveyed, changes)], cobuilders: [] }
  w.relays[0].seed(signEvent({ kind: LAYER_KIND, created_at: at, content: '', tags: [['d', lookupId], ['p', author], ['encrypted', 'aes-256-gcm', await encryptForRegion(key, JSON.stringify(plaintext))], ['version', '1']] }, builder))
  if (named === 'moves') w.relays[0].seed(signEvent({ kind: 3333, created_at: surveyed - 60, content: '', tags: [['A', 'hop']] }, authorSk))
  else if (named) {
    const k = getPublicKey(builder)
    w.relays[0].seed(signEvent({ kind: 3333, created_at: surveyed - 60, content: '', tags: [['A', 'hop'], ['builder', k], ['b', k]] }, authorSk))
    if (named === 'retired') w.relays[0].seed(signEvent({ kind: 3333, created_at: surveyed - 30, content: '', tags: [['A', 'hop'], ['builder-retire', k], ['R', k]] }, authorSk))
  }
}

/** A row of the chunk's x = 0 face where the ground is solid four cells deep (local x 0 to 3), near the middle. */
function solidRow(): { y: number; z: number } {
  const g = groundOf(C, 5)!
  for (let r = 0; r < 14; r++) for (let y = 16 - r; y <= 16 + r; y++) for (let z = 16 - r; z <= 16 + r; z++) {
    if ([0, 1, 2, 3].every((x) => g.blocks[cellIndex(x, y, z)] !== 0)) return { y, z }
  }
  throw new Error('no solid row')
}

/** An agent named and standing two gibsons outside the chunk's x = 0 face, at row (y, z). */
async function namedAt(y: number, z: number, config: Parameters<typeof world>[1] = {}): Promise<World> {
  const w = await agentBeside(config, placeOf({ x: C.X - 1n, y: C.Y + BigInt(y), z: C.Z + BigInt(z) }, 0))
  expect((await w.call('survey_chunk', { at: { dx: 5 } })).isError).toBe(true)
  await w.agent.hop({ target: { dx: -1 } })
  expect(w.agent.blocks.builder.named).toBe(true)
  return w
}

describe('blocks', () => {
  it('names the builder key on a hop, surveys, looks, digs into the bag and places a block back', async () => {
    const w = await agentBeside()
    const first = await w.call('survey_chunk', { at: { dx: 3 } })
    expect(first.isError).toBe(true)
    expect(first.text).toMatch(/builder key is not named/)
    expect(layersOn(w)).toHaveLength(0)

    // One gibson back, away from the chunk: the move names the key.
    const hop = await w.agent.hop({ target: { dx: -1 } })
    expect(hop.data).toBeTruthy()
    const move = w.relays[0].all().find((e) => e.kind === 3333 && e.tags.some((t) => t[0] === 'builder'))!
    const builder = w.agent.blocks.builder.pubkey!
    expect(move.tags.filter((t) => t[0] === 'builder' || t[0] === 'b')).toEqual([['builder', builder], ['b', builder]])
    expect(chainTemplateProblem(move, w.agent.pubkey)).toBeNull()
    expect(w.agent.blocks.builder.named).toBe(true)

    const s = await w.call('survey_chunk', { at: { dx: 4 } })
    expect(s.isError, s.text).toBe(false)
    expect(s.data.surveyedNow).toBe(true)
    expect(s.text).toMatch(/Surveyed/)
    // The card says what and how many, never where.
    expect(s.text).not.toMatch(/[0-9a-f]{64}/)
    expect(s.text).not.toContain(C.X.toString())
    expect(JSON.stringify(s.data)).not.toMatch(/"(x|y|z|at|position|offset)"/)
    const ground = groundOf(C, 5)!
    const solid = ground.blocks.filter((b) => b !== 0).length
    expect(s.data.total).toBe(solid)

    // The layer: §5.1's tags and nothing else, signed by the builder key, opened with the chunk's key.
    const [layer] = layersOn(w)
    expect(layer.pubkey).toBe(builder)
    expect(layer.pubkey).not.toBe(w.agent.pubkey)
    expect(layer.tags.map((t) => t[0])).toEqual(['d', 'p', 'encrypted', 'version'])
    expect(layer.tags.some((t) => t.includes(CLIENT_NAME))).toBe(false)
    expect(layer.content).toBe('')
    const opened = (await openLayer(layer, C, chunkKeys(C).key))!
    expect(opened.author).toBe(w.agent.pubkey)
    expect((opened.plaintext.planes as unknown[])[0]).toMatchObject({ plane: 0, survey: true, ground: 5, pal: [null], cells: [0, -32767] })

    // A chunk already surveyed shows its card at once and publishes nothing new.
    const again = await w.call('survey_chunk', { at: { dx: 4 } })
    expect(again.data.surveyedNow).toBe(false)
    expect(layersOn(w)).toHaveLength(1)

    const look = await w.call('look_blocks')
    expect(look.isError, look.text).toBe(false)
    const kinds = look.data.kinds as Array<{ id: number; name: string; count: number; at: Array<[number, number, number]> }>
    expect(kinds.length).toBeGreaterThan(0)
    // Every listed block is in the chunk's ground where the offset says, and shows.
    const head = w.agent.here().position
    for (const k of kinds) for (const [dx, dy, dz] of k.at) {
      const x = Number(head.x + BigInt(dx) - C.X), y = Number(head.y + BigInt(dy) - C.Y), z = Number(head.z + BigInt(dz) - C.Z)
      expect(ground.blocks[cellIndex(x, y, z)]).toBe(k.id)
    }
    const target = kinds[kinds.length - 1]
    const [dx, dy, dz] = target.at[0]

    // A buried block in reach (solid ground that look_blocks does not list) is refused.
    const listed = new Set(kinds.flatMap((k) => k.at.map((a) => a.join(','))))
    let buried: [number, number, number] | null = null
    for (let bx = 2; bx <= 5 && !buried; bx++) for (let by = -2; by <= 2 && !buried; by++) for (let bz = -2; bz <= 2 && !buried; bz++) {
      if (bx * bx + by * by + bz * bz > 25 || listed.has(`${bx},${by},${bz}`)) continue
      const id = ground.blocks[cellIndex(Number(head.x + BigInt(bx) - C.X), Number(head.y + BigInt(by) - C.Y), Number(head.z + BigInt(bz) - C.Z))]
      if (id !== 0) buried = [bx, by, bz]
    }
    expect(buried).not.toBeNull()
    const deep = await w.call('dig', { cells: [{ dx: buried![0], dy: buried![1], dz: buried![2] }] })
    expect(deep.data.stopped).toMatch(/out of sight/)
    expect(layersOn(w)).toHaveLength(1)

    const dug = await w.call('dig', { cells: [{ dx, dy, dz }] })
    expect(dug.isError, dug.text).toBe(false)
    expect((dug.data.dug as unknown[]).length).toBe(1)
    expect(dug.data.bagSynced).toBe(true)
    const bag = w.relays[0].all().filter((e) => e.kind === INVENTORY_KIND && e.pubkey === w.agent.pubkey)
    expect(bag).toHaveLength(1)
    const record = openRecord(bag[0].content, nip44Self(keyOf(w)))
    expect(totalsOf(record.raw)[String(target.id)]).toBe(1)
    const status = await w.call('blocks')
    expect(status.data.held).toEqual([{ id: target.id, name: target.name, count: 1 }])

    // The layer now holds the dug cell as open space.
    const after = layersOn(w).filter((e) => e.pubkey === builder).sort((a, b) => b.created_at - a.created_at)[0]
    const o = cellIndex(Number(head.x + BigInt(dx) - C.X), Number(head.y + BigInt(dy) - C.Y), Number(head.z + BigInt(dz) - C.Z))
    const plane = ((await openLayer(after, C, chunkKeys(C).key))!.plaintext.planes as unknown[])[0]
    expect([...decodePlane(C, plane).changed!]).toEqual([[o, 0]])

    // Digging the same cell again: nothing there now.
    const twice = await w.call('dig', { cells: [{ dx, dy, dz }] })
    expect(twice.data.stopped).toMatch(/no block there/)

    const placed = await w.call('place_blocks', { block: target.name, cells: [{ dx, dy, dz }] })
    expect(placed.isError, placed.text).toBe(false)
    expect((placed.data.placed as unknown[]).length).toBe(1)
    const status2 = await w.call('blocks')
    expect(status2.data.held).toEqual([])
    // Back to the ground's own block: the layer is a survey alone again.
    const last = layersOn(w).filter((e) => e.pubkey === builder).sort((a, b) => b.created_at - a.created_at)[0]
    expect(((await openLayer(last, C, chunkKeys(C).key))!.plaintext.planes as unknown[])[0]).toMatchObject({ pal: [null], cells: [0, -32767] })
    // With nothing in the bag, place refuses before anything is read.
    const none = await w.call('place_blocks', { block: target.name, cells: [{ dx, dy, dz }] })
    expect(none.isError).toBe(true)
    expect(none.text).toMatch(/holds no/)
  }, 120_000)

  it('never touches another player\'s blocks, and the survey charge spaces surveys', async () => {
    const w = await agentBeside({ blocksChargeSeconds: 600 })
    // The first block action makes the key; the next hop names it.
    expect((await w.call('blocks')).data.builderNamed).toBe(false)
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).isError).toBe(true)
    await w.agent.hop({ target: { dx: -1 } })
    expect(w.agent.blocks.builder.named).toBe(true)
    const head = w.agent.here().position
    const ground = groundOf(C, 5)!
    // Someone (a named key) surveyed the chunk and placed a block on its face right in front of the agent.
    const y = Number(head.y - C.Y), z = Number(head.z - C.Z)
    const front = cellIndex(0, y, z)
    const placedId = ground.blocks[front] === 2 ? 3 : 2
    await othersLayer(w, new Map([[front, placedId]]), nowSeconds() - 3600, true)

    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.isError, s.text).toBe(false)
    expect(s.data.surveyedNow).toBe(false)
    expect(s.text).toMatch(/Someone surveyed this chunk before you/)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(0)

    const look = await w.call('look_blocks')
    expect(look.data.othersBlocks).toBeGreaterThan(0)
    const dx = Number(C.X - head.x)
    const dig = await w.call('dig', { cells: [{ dx, dy: 0, dz: 0 }] })
    expect(dig.data.stopped).toMatch(/another player's work/)
    expect((dig.data.dug as unknown[]).length).toBe(0)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(0)

    // Showing a chunk someone surveyed cost nothing: the chunk the agent stands in is surveyed on the charge.
    const first = await w.call('survey_chunk')
    expect(first.data.surveyedNow, first.text).toBe(true)
    // The next new chunk waits for the charge: refused before anything is published.
    const second = await w.call('survey_chunk', { at: { dy: 17 } })
    expect(second.isError).toBe(true)
    expect(second.text).toMatch(/survey charge is not ready/)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(1)
    expect((await w.call('blocks')).data.surveyCharge).toMatchObject({ everySeconds: 600, chunks: 27 })
  }, 120_000)

  it('surveys the 27 chunks round the agent on one charge, past the reach rule, as ULTRASURVEY does', async () => {
    const sleeps: number[] = []
    const w = await agentBeside({ blocksChargeSeconds: 600, blocksClaimGapMs: 400 })
    expect((await w.call('survey_chunk', { around: true })).isError).toBe(true)
    await w.agent.hop({ target: { dx: -1 } })
    // The claims go out 0.4 s apart, under the canonical relay's rate limit (the hold and the gaps, counted, not slept).
    ;(w.agent.blocks as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async (ms) => { sleeps.push(ms) }
    const s = await w.call('survey_chunk', { around: true })
    expect(s.isError, s.text).toBe(false)
    expect(s.data.surveyedNow).toBe(27)
    const rows = s.data.chunks as Array<{ offset: number[]; state: string }>
    expect(rows).toHaveLength(27)
    expect(rows[0].offset).toEqual([0, 0, 0])
    expect(rows.every((r) => r.state === 'surveyed now')).toBe(true)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(27)
    expect(sleeps.filter((ms) => ms === 400)).toHaveLength(26)
    // The cards say what and how many, never where.
    expect(s.text).not.toMatch(/[0-9a-f]{64}/)
    expect(JSON.stringify(s.data)).not.toMatch(/"(x|y|z|at|position)"/)
    // All surveyed: asked again, it spends nothing and publishes nothing.
    const again = await w.call('survey_chunk', { around: true })
    expect(again.isError, again.text).toBe(false)
    expect(again.data.surveyedNow).toBe(0)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(27)
    // One of them, asked alone, shows its full card at once, with no charge.
    const past = await w.call('survey_chunk', { at: { dy: 17 } })
    expect(past.isError, past.text).toBe(false)
    expect(past.data.surveyedNow).toBe(false)
  }, 120_000)

  it('reads the hardness round a place, then the survey queue surveys a nebula between turns and reports it', async () => {
    const w = await agentBeside({ blocksQueueMs: 3_600_000 })
    // A queue never starts before the builder key is named: it makes the key, and the next hop names it.
    expect((await w.call('survey_queue', { at: { dx: -33 }, radius: 1 })).text).toMatch(/not named yet/)
    expect(w.agent.blocks.queueData()).toBeNull()
    await w.agent.hop({ target: { dx: -1 } })
    // nebula: terrain only, 27 chunks hardest first, no ground and no block anywhere.
    const neb = await w.call('nebula', { at: { dx: 3 } })
    expect(neb.isError, neb.text).toBe(false)
    const rows = neb.data.chunks as Array<{ offset: number[]; max: number; mean: number; side: string }>
    expect(rows).toHaveLength(27)
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].max).toBeGreaterThanOrEqual(rows[i].max)
    expect(JSON.stringify(neb.data)).not.toMatch(/ground|finds|"(x|y|z|at|position)"/)
    expect(layersOn(w)).toHaveLength(0)
    // The queue round the chunk two from C; the agent stands in the chunk beside that, so 18 of the 27 are in its reach.
    const q = await w.call('survey_queue', { at: { dx: -33 }, radius: 1 })
    expect(q.isError, q.text).toBe(false)
    await w.agent.blocks.pump()
    let d = w.agent.blocks.queueData()!
    expect(d.surveyed, w.log.filter((l) => l.includes('survey queue')).join('\n')).toBe(18)
    expect(d).toMatchObject({ state: 'hop', surveyed: 18, waiting: 9, total: 27 })
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(18)
    // The queue never moves the agent: it names the chunk to stand in (the middle one's center), and orders_waiting carries it.
    expect(d.nextSpot).toBe(placeOf({ x: C.X - 64n + 16n, y: C.Y + 16n, z: C.Z + 16n }, 0).hex)
    expect(w.agent.keeper.place().position.x).toBe(C.X - 2n)
    const ow = await w.agent.ordersWaiting()
    expect((ow.data.surveyQueue as { wakeKey: string }).wakeKey).toMatch(/^hop:/)
    await w.agent.hop({ target: { dx: -32 } })
    await w.agent.blocks.pump()
    d = w.agent.blocks.queueData()!
    expect(d).toMatchObject({ state: 'done', surveyed: 27, waiting: 0 })
    expect(d.wakeKey).toMatch(/^done:/)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(27)
    // The report: one DM's words, each chunk linked by its center, cards with showing and buried, never where a block lies.
    const r = await w.call('survey_report', { send: false })
    expect(r.isError, r.text).toBe(false)
    const text = r.data.report as string
    expect(text.length).toBeLessThanOrEqual(4000)
    expect(text).toContain('Survey of 27 chunk(s) round https://www.onosendai.tech/C/')
    // Every chunk is in it, by its offset from the middle one; the richest with a link of its own.
    expect((text.match(/\[-?\d,-?\d,-?\d\] (h\d|plot)/g) ?? []).length, text).toBe(27)
    expect(text.match(/https:\/\/www\.onosendai\.tech\/C\/[0-9a-f]{64}/g)!.length).toBeGreaterThan(1)
    expect(text).not.toMatch(/not listed/)
    if (/showing/.test(text)) expect(text).toMatch(/\d+ showing, \d+ buried/)
    // A done queue nobody reported: a new one is refused unless it says to drop the cards.
    const over = await w.call('survey_queue', { radius: 0 })
    expect(over.isError).toBe(true)
    expect(over.text).toMatch(/1?\d+ surveyed chunk\(s\) whose cards were not reported yet/)
    expect((await w.call('survey_queue', { radius: 0, replace: true })).isError).toBe(false)
    expect(w.agent.blocks.queueData()!.total).toBe(1)
  }, 180_000)

  it('stops a queue\'s charge part way on a STOP, and wakes the model when the queue is stuck', async () => {
    const w = await agentBeside({ blocksQueueMs: 3_600_000, blocksClaimGapMs: 1 })
    expect((await w.call('survey_chunk')).isError).toBe(true)
    await w.agent.hop({ target: { dx: -1 } })
    const blocks = w.agent.blocks as unknown as { sleep: (ms: number) => Promise<void>; now: () => number; read: () => Promise<unknown> }
    const reads = vi.spyOn(blocks as unknown as { read: (c: unknown, radius?: number) => Promise<unknown> }, 'read')
    expect((await w.call('survey_queue', { radius: 1 })).isError).toBe(false)
    // The operator's STOP lands in the gap after the first claim: the rest are never claimed.
    blocks.sleep = async (ms) => { if (ms === 1) w.agent.blocks.queue.stop() }
    await w.agent.blocks.pump()
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(1)
    expect(w.agent.blocks.queueData()!.state).toBe('stopped')
    // What to claim came from the 27 round the agent; only the cards from the wider read.
    expect(reads.mock.calls.map((c) => c[1] ?? 1)).toEqual([1, 2])
    reads.mockRestore()
    // The chunks the STOP left unclaimed were never tried.
    expect(w.agent.blocks.queue.file!.chunks.every((c) => !c.tries)).toBe(true)
    // A new queue whose steps keep failing the same way: after a minute and three steps the model is woken, once.
    blocks.sleep = async () => {}
    expect((await w.call('survey_queue', { radius: 1, replace: true })).isError).toBe(false)
    let t = nowSeconds()
    blocks.now = () => t
    // An unanswered key check is a hiccup, not a key problem: it does not wake the model at once.
    const hiccup = 'The canonical relay did not answer whether your builder key is still valid, so nothing was changed. Try again in a moment.'
    const spy = vi.spyOn(blocks, 'read').mockRejectedValue(new Refusal(hiccup))
    for (let i = 0; i < 3; i++) { await w.agent.blocks.pump(); expect(w.agent.blocks.queueData()!.wake).toBeNull(); t += 20 }
    t += 60
    await w.agent.blocks.pump()
    const d = w.agent.blocks.queueData()!
    expect(d).toMatchObject({ wake: 'stuck', problem: hiccup })
    const ow = await w.agent.ordersWaiting()
    expect(ow.text).toMatch(/Survey queue stuck/)
    expect((ow.data.surveyQueue as { wakeKey: string }).wakeKey).toBe(d.wakeKey)
    // The same trouble keeps the same wake key: one wake. Once a step works, it is gone.
    t += 10
    await w.agent.blocks.pump()
    expect(w.agent.blocks.queueData()!.wakeKey).toBe(d.wakeKey)
    spy.mockRestore()
    t += 300
    await w.agent.blocks.pump()
    expect(w.agent.blocks.queueData()!.wake).not.toBe('stuck')
  }, 180_000)

  it('ignores a throwaway key\'s forged survey and tunnel: the chunk is unsurveyed and the buried block stays out of sight', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    // A key with no move at all claims the chunk and carves a tunnel from the face to the fourth cell in.
    await othersLayer(w, new Map([[cellIndex(0, y, z), 0], [cellIndex(1, y, z), 0], [cellIndex(2, y, z), 0]]), nowSeconds() - 3600, false)
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.isError, s.text).toBe(false)
    expect(s.data.surveyedNow).toBe(true)
    const look = await w.call('look_blocks')
    const listed = (look.data.kinds as Array<{ at: number[][] }>).flatMap((k) => k.at.map((a) => a.join(',')))
    expect(listed).not.toContain('5,0,0')
    expect(listed).not.toContain('2,0,0')
    const deep = await w.call('dig', { cells: [{ dx: 5, dy: 0, dz: 0 }] })
    expect(deep.data.stopped).toMatch(/out of sight/)
    // Its cells are still never the agent's to touch.
    const face = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    expect(face.data.stopped).toMatch(/another player's work/)
    expect((await w.call('blocks')).data.held).toEqual([])
  }, 120_000)

  it('closes a chunk to agents when a player\'s claim there cannot be counted', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    // An author with moves, whose key no move of theirs names (as far as the b index shows).
    await othersLayer(w, new Map([[cellIndex(0, y, z), 0]]), nowSeconds() - 3600, 'moves')
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.isError).toBe(true)
    expect(s.text).toMatch(/closed to agents/)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(0)
    const look = await w.call('look_blocks')
    expect(look.isError).toBe(true)
    expect(look.text).toMatch(/closed to agents/)
    expect((await w.call('dig', { cells: [{ dx: 5, dy: 0, dz: 0 }] })).isError).toBe(true)
  }, 120_000)

  it('ignores a claim dated more than 600 s ahead, as ONOSENDAI does', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    await othersLayer(w, new Map([[cellIndex(0, y, z), 0]]), nowSeconds() - 3600, 'moves', nowSeconds() + 3600)
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.isError, s.text).toBe(false)
    expect(s.data.surveyedNow).toBe(true)
  }, 120_000)

  it('says a survey the canonical relay refuses was not made, and keeps no claim', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    w.relays[0].policy.refuse = (ev) => (ev.kind === LAYER_KIND ? 'blocked: not today' : null)
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.isError).toBe(true)
    expect(s.text).toMatch(/survey was not made: the canonical relay refused it/)
    expect(w.agent.blocks.own.count()).toBe(0)
    w.relays[0].policy.refuse = () => null
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).data.surveyedNow).toBe(true)
  }, 120_000)

  it('ignores a claim whose key was retired, as ONOSENDAI does: the chunk is unsurveyed and open', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    await othersLayer(w, new Map([[cellIndex(0, y, z), 0]]), nowSeconds() - 3600, 'retired')
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.isError, s.text).toBe(false)
    expect(s.data.surveyedNow).toBe(true)
    // The retired layer's cell is still never the agent's to touch.
    const face = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    expect(face.data.stopped).toMatch(/another player's work/)
  }, 120_000)

  it('refuses when the relay does not answer for a builder key in the chunk', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    await othersLayer(w, new Map([[cellIndex(0, y, z), 0]]), nowSeconds() - 3600, true)
    const checks = w.agent.blocks.checks as unknown as { ask: (f: Record<string, unknown>) => Promise<unknown> }
    const real = checks.ask.bind(checks)
    // Every b question times out; the R questions and the layers answer.
    const spy = vi.spyOn(checks, 'ask').mockImplementation(async (f) => (f['#b'] ? null : real(f)))
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    // The batch the same: that chunk's row says it cannot be checked, with no counts from a partial set of layers.
    const batch = await w.call('survey_chunk', { around: true })
    spy.mockRestore()
    expect(s.isError).toBe(true)
    expect(s.text).toMatch(/cannot be checked right now/)
    const rows = batch.data.chunks as Array<{ why: string | null; total?: number }>
    const row = rows.find((r) => r.why && /cannot be checked right now/.test(r.why))
    expect(row, batch.text).toBeDefined()
    expect(row!.total).toBeUndefined()
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey).every((e) => !e.tags.some((t) => t[0] === 'd' && t[1] === chunkKeys(C).lookupId))).toBe(true)
    // The survey queue the same: a chunk the relay did not answer for stays waiting, never skipped for good.
    expect((await w.call('survey_queue', { at: { dx: 5 }, radius: 0 })).isError).toBe(false)
    const spy2 = vi.spyOn(checks, 'ask').mockImplementation(async (f) => (f['#b'] ? null : real(f)))
    const clock = w.agent.blocks as unknown as { now: () => number }
    let t = nowSeconds()
    clock.now = () => t
    await w.agent.blocks.pump()
    expect(w.agent.blocks.queueData()).toMatchObject({ waiting: 1, skipped: 0, wake: null })
    expect(w.agent.blocks.queueData()!.problem).toMatch(/cannot be checked right now/)
    // It backs off (5 s, then 10, 20), and once it has lasted a minute and three steps the model is woken.
    const readSpy = vi.spyOn(w.agent.blocks as unknown as { read: () => Promise<unknown> }, 'read')
    await w.agent.blocks.pump()
    expect(readSpy).not.toHaveBeenCalled()
    for (const step of [5, 10, 20, 40]) { t += step; await w.agent.blocks.pump() }
    expect(readSpy.mock.calls.length).toBeGreaterThanOrEqual(4)
    readSpy.mockRestore()
    expect(w.agent.blocks.queueData()).toMatchObject({ wake: 'stuck', waiting: 1 })
    spy2.mockRestore()
    t += 300
    await w.agent.blocks.pump()
    expect(w.agent.blocks.queueData()).toMatchObject({ state: 'done', surveyed: 1, wake: 'done', problem: null })
    // Answered again, the named layer counts.
    const again = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(again.data.surveyedNow).toBe(false)
  }, 120_000)

  it('undoes a dig the canonical relay refuses for good, and puts the bag back', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).data.surveyedNow).toBe(true)
    let refusedLayer: NostrEvent | null = null
    w.relays[0].policy.refuse = (ev) => { if (ev.kind !== LAYER_KIND) return null; refusedLayer = ev; return 'blocked: not today' }
    const dug = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    expect(dug.text).toMatch(/refused 1 layer/)
    expect((await w.call('blocks')).data.held).toEqual([])
    w.relays[0].policy.refuse = () => null
    // A relay that stored the refused version anyway (its OK lost) never brings it back.
    w.relays[0].seed(refusedLayer!)
    const look = await w.call('look_blocks')
    const listed = (look.data.kinds as Array<{ at: number[][] }>).flatMap((k) => k.at.map((a) => a.join(',')))
    expect(listed).toContain('2,0,0')
    // The cell is still the ground's: it digs once the relay takes layers again.
    const again = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    expect((again.data.dug as unknown[]).length).toBe(1)
    expect(((await w.call('blocks')).data.held as Array<{ count: number }>)[0].count).toBe(1)
  }, 120_000)

  it('sees by line of sight: a block over a cave that opens far away is neither listed nor dug', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    // A named builder hollowed a cave behind the face (local x 3) and a tunnel from it out of the far side (x 31).
    const cave = new Map<number, number>()
    for (let x = 3; x < 32; x++) cave.set(cellIndex(x, y, z), 0)
    await othersLayer(w, cave, nowSeconds() - 3600, true)
    const s = await w.call('survey_chunk', { at: { dx: 5 } })
    expect(s.data.surveyedNow).toBe(false)
    // Local x 2 opens onto the cave (the flood would call it showing) but no straight line from the agent reaches it.
    const look = await w.call('look_blocks')
    const listed = (look.data.kinds as Array<{ at: number[][] }>).flatMap((k) => k.at.map((a) => a.join(',')))
    expect(listed).toContain('2,0,0')
    expect(listed).not.toContain('4,0,0')
    const dig = await w.call('dig', { cells: [{ dx: 4, dy: 0, dz: 0 }] })
    expect(dig.data.stopped).toMatch(/out of sight/)
    // The same answer for an open cell out of sight: nothing about the cave is told.
    const hollow = await w.call('dig', { cells: [{ dx: 5, dy: 0, dz: 0 }] })
    expect(hollow.data.stopped).toMatch(/out of sight/)
  }, 120_000)

  it('signs and queues the layer before the bag changes: a failure mid-dig leaves the bag as it was', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).data.surveyedNow).toBe(true)
    const before = layersOn(w).length
    const spy = vi.spyOn(w.agent.outbox, 'add').mockImplementationOnce(() => { throw new Error('the disk is full') })
    const dug = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    spy.mockRestore()
    expect(dug.isError).toBe(true)
    expect(layersOn(w)).toHaveLength(before)
    expect(w.agent.blocks.inventory.unsynced).toBe(false)
    expect((await w.call('blocks')).data.held).toEqual([])
    expect(w.relays[0].all().filter((e) => e.kind === INVENTORY_KIND)).toHaveLength(0)
    // The same cell digs once all is well, and is credited once.
    const again = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    expect((again.data.dug as unknown[]).length).toBe(1)
    expect(((await w.call('blocks')).data.held as Array<{ count: number }>)[0].count).toBe(1)
  }, 120_000)

  it('stops with nothing done when the agent moves during a dig', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).data.surveyedNow).toBe(true)
    const before = layersOn(w).length
    const real = w.agent.keeper.place.bind(w.agent.keeper)
    const load = w.agent.blocks.inventory.load.bind(w.agent.blocks.inventory)
    let landed = false
    // Once the dig has read the chunk and the bag, the head stands somewhere else, as if a move landed mid-dig.
    const bag = vi.spyOn(w.agent.blocks.inventory, 'load').mockImplementation(async () => { const r = await load(); landed = true; return r })
    const spy = vi.spyOn(w.agent.keeper, 'place').mockImplementation(() => (landed ? { ...real(), hex: 'f'.repeat(64) } : real()))
    const dug = await w.call('dig', { from: { dx: 2 }, direction: { dx: 1 }, length: 2 })
    spy.mockRestore()
    bag.mockRestore()
    expect(dug.isError).toBe(true)
    expect(dug.text).toMatch(/moved during the dig/)
    expect(layersOn(w)).toHaveLength(before)
    expect((await w.call('blocks')).data.held).toEqual([])
  }, 120_000)

  it('writes the bag only over the canonical relay\'s answer', async () => {
    const w = await agentBeside({}, START, [CANON, MINOR])
    // The canonical relay is silent; the other relay has no record. That proves nothing: nothing is written.
    w.relays[0].policy.silent = true
    w.agent.blocks.inventory.add(1, 2)
    const r = await w.agent.blocks.inventory.sync()
    expect(r.ok).toBe(false)
    expect(r.why).toMatch(/canonical relay did not answer/)
    expect(w.relays[1].all().filter((e) => e.kind === INVENTORY_KIND)).toHaveLength(0)
  }, 120_000)

  it('replaces a builder key retired by name on one of its own moves', async () => {
    const w = await agentBeside()
    // One of the agent's own moves (another device's) retired its builder key by name: a new key is made.
    const sk = keyOf(w)
    const old = w.agent.blocks.builder.ensure(nowSeconds()).pubkey
    w.relays[0].seed(signEvent({ kind: 3333, created_at: nowSeconds() - 30, content: '', tags: [['A', 'hop'], ['builder-retire', old], ['R', old]] }, sk))
    const t = await w.call('survey_chunk')
    expect(t.isError).toBe(true)
    expect(t.text).toMatch(/builder key was retired/)
    expect(w.agent.blocks.builder.pubkey).not.toBe(old)
    expect(w.agent.blocks.builder.named).toBe(false)
  }, 120_000)

  it('never names again a key an all retirement voided: it is set aside and a new key is named', async () => {
    const { y, z } = solidRow()
    const w = await namedAt(y, z)
    const old = w.agent.blocks.builder.pubkey!
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).data.surveyedNow).toBe(true)
    // Another device of the agent's retired all its builder keys after this one was named.
    w.relays[0].seed(signEvent({ kind: 3333, created_at: nowSeconds() + 1, content: '', tags: [['A', 'hop'], ['builder-retire', 'all'], ['R', 'all']] }, keyOf(w)))
    w.agent.blocks.checks.forget(w.agent.pubkey, old)
    const t = await w.call('dig', { cells: [{ dx: 2, dy: 0, dz: 0 }] })
    expect(t.isError).toBe(true)
    expect(t.text).toMatch(/retired all your builder keys/)
    const fresh = w.agent.blocks.builder.pubkey!
    expect(fresh).not.toBe(old)
    expect(w.agent.blocks.builder.named).toBe(false)
    expect(w.agent.blocks.pendingNaming()).toBe(fresh)
    // The next hop names the new key, never the old one.
    await w.agent.hop({ target: { dx: -1 } })
    const named = w.relays[0].all().filter((e) => e.kind === 3333 && e.pubkey === w.agent.pubkey).flatMap((e) => e.tags.filter((t) => t[0] === 'builder').map((t) => t[1]))
    expect(named.filter((k) => k === old)).toHaveLength(1)
    expect(named).toContain(fresh)
    expect(w.agent.blocks.builder.named).toBe(true)
  }, 120_000)
})
