// blocks.test.ts: survey, dig and build with blocks, as an MCP client calls
// them, on fake relays with throwaway keys (nothing leaves the process). The
// agent stands just outside a chunk nobody has surveyed; its builder key is
// named on a real one-gibson hop; then it surveys the chunk, looks, digs what
// shows into its bag, and places a block back. Another player's work in the
// chunk is never touched, and the pace stops a new chunk past its limit.

import { afterEach, describe, expect, it } from 'vitest'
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
import { fakeHopProof } from './fakeHop.js'

const CANON = 'wss://canon.test'
const C: ChunkBase = { X: 3n << 60n, Y: 5n << 60n, Z: 7n << 60n, P: 0 }
/** Where the agent's seeded chain ends: two gibsons outside the chunk's x = 0 face, at its middle. */
const START: Place = placeOf({ x: C.X - 1n, y: C.Y + 16n, z: C.Z + 16n }, 0)

const running: World[] = []
afterEach(async () => { while (running.length) await running.pop()!.stop() })

async function agentBeside(config: Parameters<typeof world>[1] = {}): Promise<World> {
  const w = await world([CANON], { blocksHoldMs: 0, blocksDigMs: 0, ...config })
  running.push(w)
  const sk = keyOf(w)
  const at = nowSeconds() - 600
  const spawn = signEvent(spawnTemplate(getPublicKey(sk), at), sk)
  const head = signEvent(hopTemplate({ createdAt: at + 1, genesisId: spawn.id, previousId: spawn.id, prevCoordHex: spawn.tags.find((t) => t[0] === 'C')![1], to: START.position, plane: 0, ...fakeHopProof() }), sk)
  w.relays[0].seed(spawn, head)
  return w
}

/** Open what the agent sealed to itself, as its own nip44 self conversation. */
const nip44Self = (sk: Uint8Array) => (payload: string): string => nip44.decrypt(payload, nip44.utils.getConversationKey(sk, getPublicKey(sk)))

const layersOn = (w: World): NostrEvent[] => w.relays[0].all().filter((e) => e.kind === LAYER_KIND)

/** Another player's layer in the chunk: surveyed at revision 5, with these cells changed. */
async function othersLayer(changes: Map<number, number>, surveyed: number): Promise<NostrEvent> {
  const builder = generateSecretKey()
  const author = getPublicKey(generateSecretKey())
  const { key, lookupId } = chunkKeys(C)
  const plaintext = { planes: [encodePlane(C, 5, surveyed, changes)] }
  return signEvent({ kind: LAYER_KIND, created_at: surveyed, content: '', tags: [['d', lookupId], ['p', author], ['encrypted', 'aes-256-gcm', await encryptForRegion(key, JSON.stringify(plaintext))], ['version', '1']] }, builder)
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
    expect(deep.data.stopped).toMatch(/buried/)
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

  it('never touches another player\'s blocks, and the pace stops a new chunk', async () => {
    const w = await agentBeside({ blocksPace: { perHour: 1, perDay: 68 } })
    // The first block action makes the key; the next hop names it.
    expect((await w.call('blocks')).data.builderNamed).toBe(false)
    expect((await w.call('survey_chunk', { at: { dx: 5 } })).isError).toBe(true)
    await w.agent.hop({ target: { dx: -1 } })
    expect(w.agent.blocks.builder.named).toBe(true)
    const head = w.agent.here().position
    const ground = groundOf(C, 5)!
    // Someone surveyed the chunk and placed a block on its face right in front of the agent, where the ground is open or not.
    const y = Number(head.y - C.Y), z = Number(head.z - C.Z)
    const front = cellIndex(0, y, z)
    const placedId = ground.blocks[front] === 2 ? 3 : 2
    w.relays[0].seed(await othersLayer(new Map([[front, placedId]]), nowSeconds() - 3600))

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

    // The chunk the agent stands in is a second new chunk this hour: refused before anything is published.
    const second = await w.call('survey_chunk')
    expect(second.isError).toBe(true)
    expect(second.text).toMatch(/1 new chunks in the last hour/)
    expect(layersOn(w).filter((e) => e.pubkey === w.agent.blocks.builder.pubkey)).toHaveLength(0)
  }, 120_000)
})
