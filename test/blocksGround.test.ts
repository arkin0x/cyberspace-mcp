// blocksGround.test.ts: the pieces under the block tools, alone. The ground
// against the spec's own vectors (DECK-0009, revisions 2 to 5); the layer
// encoding against the spec's layer vector; what shows (the flood); the bag's
// record in ONOSENDAI's format, carried and merged; the pace; and the builder
// key named on a move. No relay, no network.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { describe, expect, it } from 'vitest'
import slim from './fixtures/blocks-vectors-slim.json' with { type: 'json' }
import { CELLS, cellIndex, chunkKeys, decodePlane, encodePlane, groundOf, groundSha256, type ChunkBase } from '../src/blocks/ground.js'
import { Hood, HOOD, type ChunkView } from '../src/blocks/view.js'
import { openRecord, sealRecord, totalsOf, withDevice, Inventory } from '../src/blocks/inventory.js'
import { Pace } from '../src/blocks/state.js'
import { inSight, placeableInSight } from '../src/blocks/sight.js'
import { builderKeyValid } from '../src/blocks/keys.js'
import { chainTemplateProblem, hopTemplate, spawnTemplate, withBuilderNaming } from '../src/chain/builder.js'
import { bytesToHex, signEvent, type NostrEvent } from '../src/nostr/event.js'
import { StateDir } from '../src/state/dir.js'
import { fakeHopProof } from './fakeHop.js'

interface SlimChunk { name: string; revision: number; X: string; Y: string; Z: string; plane: 0 | 1; lookup_id: string; ground_sha256: string; counts: Record<string, number> }
const vectors = slim as unknown as { chunks: SlimChunk[]; layer: { author: string; plaintext: string; changed: number; survey_only_plaintext: string } }
const base = (v: SlimChunk): ChunkBase => ({ X: BigInt(v.X), Y: BigInt(v.Y), Z: BigInt(v.Z), P: v.plane })

describe('the ground', () => {
  it('is the spec\'s, cell for cell, at every revision (DECK-0009 vectors)', () => {
    expect(vectors.chunks.length).toBeGreaterThanOrEqual(30)
    for (const v of vectors.chunks) {
      const g = groundOf(base(v), v.revision)!
      expect(groundSha256(g.blocks), `${v.name} r${v.revision}`).toBe(v.ground_sha256)
      expect(chunkKeys(base(v)).lookupId).toBe(v.lookup_id)
      const counts: Record<string, number> = {}
      for (const id of g.blocks) counts[id] = (counts[id] ?? 0) + 1
      expect(counts).toEqual(v.counts)
    }
  })

  it('is open ground for 0, and nothing for a revision it does not read', () => {
    const c = base(vectors.chunks[0])
    expect(groundOf(c, 0)!.blocks.every((b) => b === 0)).toBe(true)
    expect(groundOf(c, 6)).toBeNull()
  })
})

describe('a layer\'s plane', () => {
  it('decodes the spec\'s layer vector: 36 changed cells against the origin chunk\'s revision 2 ground', () => {
    const origin = base(vectors.chunks.find((v) => v.name === 'origin' && v.revision === 2)!)
    const pt = JSON.parse(vectors.layer.plaintext) as { planes: unknown[] }
    const d = decodePlane(origin, pt.planes[0])
    expect(d.survey).toBe(true)
    expect(d.ground).toBe(2)
    expect(d.changed!.size).toBe(vectors.layer.changed)
    expect(d.changed!.get(cellIndex(0, 0, 0))).toBe(300)
  })

  it('encodes the agent\'s changes as a claim that decodes back, and a survey alone as the spec\'s hundred bytes', () => {
    const c = base(vectors.chunks.find((v) => v.revision === 5)!)
    const g = groundOf(c, 5)!
    const solid = g.blocks.findIndex((b) => b !== 0)
    const empty = g.blocks.findIndex((b) => b === 0)
    const changes = new Map([[solid, 0], [empty, 1]])
    const pl = encodePlane(c, 5, 1_800_000_000, changes)
    expect(pl).toMatchObject({ plane: c.P, survey: true, surveyed: 1_800_000_000, ground: 5 })
    const back = decodePlane(c, pl)
    expect([...back.changed!.entries()].sort()).toEqual([...changes.entries()].sort())
    const only = encodePlane(c, 5, 1_800_000_000, new Map())
    expect(only).toMatchObject({ form: 'diff', pal: [null], cells: [0, -32767] })
  })
})

describe('what shows', () => {
  /** A view of one surveyed chunk with these values. */
  const viewOf = (c: ChunkBase, values: Int32Array): ChunkView => ({ chunk: c, surveyed: true, baseRevision: 5, unreadable: false, ground: null, values, others: new Set(), own: null, homeOf: null, ownOtherKeys: 0, authors: 0, closed: null })
  const c: ChunkBase = { X: 1024n, Y: 1024n, Z: 1024n, P: 0 }
  const at = (x: number, y: number, z: number) => ({ x: c.X + BigInt(x), y: c.Y + BigInt(y), z: c.Z + BigInt(z) })

  it('is a face open to the outside: a full chunk shows only its skin, and a sealed cave shows nothing until dug into', () => {
    const values = new Int32Array(CELLS).fill(1)
    // A sealed cave in the middle.
    for (let y = 14; y <= 17; y++) for (let z = 14; z <= 17; z++) for (let x = 14; x <= 17; x++) values[cellIndex(x, y, z)] = 0
    const hood = new Hood(c, [{ dx: 0, dy: 0, dz: 0, view: viewOf(c, values) }])
    expect(hood.shows(hood.index(at(0, 10, 10)))).toBe(true)
    expect(hood.shows(hood.index(at(1, 10, 10)))).toBe(false)
    // The cave's wall: next to open space, but space nobody can reach.
    expect(hood.shows(hood.index(at(13, 15, 15)))).toBe(false)
    expect(hood.openReached(hood.index(at(15, 15, 15)))).toBe(false)
    // Tunnel in from the x = 0 face to the cave.
    for (let x = 0; x <= 13; x++) {
      const g = hood.index(at(x, 15, 15))
      expect(hood.shows(g), `x ${x}`).toBe(true)
      hood.setCell(g, 0)
    }
    expect(hood.openReached(hood.index(at(15, 15, 15)))).toBe(true)
    expect(hood.shows(hood.index(at(18, 15, 15)))).toBe(true)
    // Filled again, the cave is sealed again.
    hood.setCell(hood.index(at(0, 15, 15)), 1)
    expect(hood.openReached(hood.index(at(15, 15, 15)))).toBe(false)
    expect(HOOD).toBe(98)
  })

  it('sees through clear blocks, but not between two of the same', () => {
    const values = new Int32Array(CELLS).fill(1)
    values[cellIndex(0, 5, 5)] = 10 // Rimeglass on the face
    values[cellIndex(1, 5, 5)] = 10 // and behind it
    const hood = new Hood(c, [{ dx: 0, dy: 0, dz: 0, view: viewOf(c, values) }])
    expect(hood.shows(hood.index(at(0, 5, 5)))).toBe(true)
    expect(hood.shows(hood.index(at(1, 5, 5)))).toBe(false)
    // The rock behind the glass shows through it.
    expect(hood.shows(hood.index(at(1, 4, 5)))).toBe(true)
    expect(hood.shows(hood.index(at(1, 3, 5)))).toBe(false)
    expect(hood.shows(hood.index(at(2, 5, 5)))).toBe(true)
  })
})

describe('the cursor\'s sight', () => {
  /** A little world of cells by offset from the eye. */
  const worldOf = (cells: Record<string, number>) => (i: number, j: number, k: number): number => cells[`${i},${j},${k}`] ?? 0

  it('reaches the first block on a line, and nothing behind it; clear blocks stop it too', () => {
    const at = worldOf({ '3,0,0': 1, '4,0,0': 1, '0,3,0': 10, '0,4,0': 1 })
    expect(inSight(at, [3, 0, 0], 5)).toBe(true)
    expect(inSight(at, [4, 0, 0], 5)).toBe(false)
    expect(inSight(at, [0, 3, 0], 5)).toBe(true)
    expect(inSight(at, [0, 4, 0], 5)).toBe(false)
    // Out of reach, even in the open.
    expect(inSight(worldOf({ '6,0,0': 1 }), [6, 0, 0], 5)).toBe(false)
    // Placed onto a block in sight, into open space; never onto nothing, never behind.
    expect(placeableInSight(at, [2, 0, 0], 5)).toBe(true)
    expect(placeableInSight(worldOf({}), [2, 0, 0], 5)).toBe(false)
    expect(placeableInSight(worldOf({ '2,0,0': 1, '4,0,0': 1 }), [3, 0, 0], 5)).toBe(false)
  })

  it('passes through the liquid the eye is in, and stops at another', () => {
    const swim = worldOf({ '0,0,0': 11, '1,0,0': 11, '2,0,0': 1, '0,1,0': 12 })
    expect(inSight(swim, [2, 0, 0], 5)).toBe(true)
    expect(inSight(swim, [0, 1, 0], 5)).toBe(true)
    // Never the eye's own liquid: not the cell it swims in, nor the next cell of it.
    expect(inSight(swim, [1, 0, 0], 5)).toBe(false)
    expect(inSight(swim, [0, 0, 0], 5)).toBe(false)
    // Once out in open space, a liquid ahead is aimed at again.
    expect(inSight(worldOf({ '0,0,0': 11, '2,0,0': 11 }), [2, 0, 0], 5)).toBe(true)
    expect(inSight(worldOf({ '0,0,0': 1, '1,0,0': 1 }), [1, 0, 0], 5)).toBe(false)
  })
})

describe('a builder key\'s validity (DECK-0009 §4.4)', () => {
  it('is named, never retired by name, and named after the newest all', () => {
    const k = 'a'.repeat(64)
    expect(builderKeyValid(k, [])).toBe(false)
    expect(builderKeyValid(k, [{ created_at: 10, tags: [['builder', k]] }])).toBe(true)
    expect(builderKeyValid(k, [{ created_at: 10, tags: [['builder', k]] }, { created_at: 20, tags: [['builder-retire', 'all']] }])).toBe(false)
    expect(builderKeyValid(k, [{ created_at: 30, tags: [['builder', k]] }, { created_at: 20, tags: [['builder-retire', 'all']] }])).toBe(true)
    expect(builderKeyValid(k, [{ created_at: 30, tags: [['builder', k]] }, { created_at: 5, tags: [['builder-retire', k]] }])).toBe(false)
  })
})

describe('the bag\'s record', () => {
  const sk = generateSecretKey()
  const me = getPublicKey(sk)
  const selfKey = nip44.utils.getConversationKey(sk, me)
  const seal = (t: string): string => nip44.encrypt(t, selfKey)
  const open = (p: string): string => nip44.decrypt(p, selfKey)

  it('round-trips in ONOSENDAI\'s format and keeps every field it does not know', () => {
    const key = generateSecretKey()
    const wrapped = seal(bytesToHex(key))
    const raw = { v: 1, devices: { aaaaaaaaaaaaaaaa: { a: { '1': 5, charge: 7 }, s: { '1': 2 }, u: 10, newer: 'kept' } }, tools: { compiler: 5 }, pads: { x: 1 }, retired: { bbbbbbbbbbbbbbbb: { ids: { cccccccccccccccc: 3 }, a: { '42': 1 }, s: {} } } }
    const content = sealRecord(raw, key, wrapped)
    expect(content.startsWith('1:')).toBe(true)
    const back = openRecord(content, open)
    expect(back.raw).toEqual(raw)
    expect(totalsOf(back.raw)).toEqual({ '1': 3, charge: 7, '42': 1 })
    const mine = withDevice(back.raw, 'dddddddddddddddd', { '1': 4 }, {}, 99)
    expect(totalsOf(mine)).toEqual({ '1': 7, charge: 7, '42': 1 })
    expect(mine.pads).toEqual({ x: 1 })
    expect((mine.devices as Record<string, unknown>).aaaaaaaaaaaaaaaa).toEqual(raw.devices.aaaaaaaaaaaaaaaa)
    // Only ever raised: a lower number of the device's own never lowers what is there.
    const again = withDevice(mine, 'dddddddddddddddd', { '1': 1 }, {}, 100)
    expect(totalsOf(again)['1']).toBe(7)
  })

  it('is never written over a record it could not read, nor when no relay answered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-bag-'))
    const sd = StateDir.open(dir)
    const sent: NostrEvent[] = []
    let events: NostrEvent[] = []
    let answered = false
    const inv = new Inventory({
      dir: sd, pubkey: me, fetch: async () => ({ events, answered }), sealToSelf: seal, openFromSelf: open,
      publish: async (t) => { sent.push(signEvent(t, sk)); return true }, now: () => 1000,
    })
    inv.add(1, 3)
    expect((await inv.sync()).ok).toBe(false)
    events = [signEvent({ kind: 30078, created_at: 900, tags: [['d', 'onosendai/inventory']], content: '1:junk:junk' }, sk)]
    answered = true
    expect((await inv.sync()).ok).toBe(false)
    expect(sent).toHaveLength(0)
    events = []
    expect((await inv.sync()).ok).toBe(true)
    expect(sent).toHaveLength(1)
    const back = openRecord(sent[0].content, open)
    expect(totalsOf(back.raw)).toEqual({ '1': 3 })
    // A record that folded this device: a new id, with only what was not yet written.
    events = [signEvent({ kind: 30078, created_at: 1100, tags: [['d', 'onosendai/inventory']], content: sealRecord({ v: 1, devices: {}, tools: {}, retired: { eeeeeeeeeeeeeeee: { ids: { [inv.deviceId]: 1 }, a: { '1': 3 }, s: {} } } }, back.key, back.wrapped) }, sk)]
    const old = inv.deviceId
    inv.add(1, 1)
    expect((await inv.sync()).ok).toBe(true)
    expect(inv.deviceId).not.toBe(old)
    expect(inv.held(1)).toBe(4)
  })
})

describe('the pace', () => {
  it('lets 17 new chunks begin an hour and 68 a day, and a chunk begun today stays free', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-pace-'))
    const pace = new Pace(StateDir.open(dir))
    let t = 1_000_000
    for (let i = 0; i < 17; i++) { expect(pace.refusal(`c${i}`, t)).toBeNull(); pace.note(`c${i}`, t) }
    expect(pace.refusal('c17', t)).toMatch(/17 new chunks in the last hour/)
    expect(pace.refusal('c3', t)).toBeNull()
    for (let h = 1; h < 4; h++) { t += 3600; for (let i = 0; i < 17; i++) pace.note(`h${h}c${i}`, t) }
    t += 3600
    expect(pace.left(t).day).toBe(0)
    expect(pace.refusal('new', t)).toMatch(/68 new chunks today/)
    expect(pace.refusal('h3c0', t)).toBeNull()
  })
})

describe('the builder key on a move', () => {
  it('rides on a hop as builder and b, and the template stays well formed', () => {
    const sk = generateSecretKey()
    const me = getPublicKey(sk)
    const spawn = signEvent(spawnTemplate(me, 1000), sk)
    const hop = hopTemplate({ createdAt: 1001, genesisId: spawn.id, previousId: spawn.id, prevCoordHex: me, to: { x: 5n, y: 5n, z: 5n }, plane: 0, ...fakeHopProof() })
    const k = getPublicKey(generateSecretKey())
    const named = withBuilderNaming(hop, k)
    expect(named.tags.slice(-2)).toEqual([['builder', k], ['b', k]])
    expect(chainTemplateProblem(named, me)).toBeNull()
    expect(withBuilderNaming(named, k)).toBe(named)
    expect(chainTemplateProblem({ ...hop, tags: [...hop.tags, ['builder', k]] }, me)).toMatch(/b tag/)
    expect(() => withBuilderNaming(spawnTemplate(me, 1000), k)).toThrow()
  })
})
