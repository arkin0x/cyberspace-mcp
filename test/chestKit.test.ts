// chestKit.test.ts: a kit piece sealed in a chest by its id (seal_chest with
// kit, turn and scale), and what the kit tools say of a kit whose catalog is
// damaged. The kits are made up here; no real kit is in this repository.
//
// Covers: the finder gets the very piece place would have placed, turned and
// scaled as asked, beside an object written out as before; a piece its kit
// does not tag as a gift, an unknown id and a chest past its limit are
// refused in words with nothing sent and no item held; a catalog entry with
// no bag, no bounds or no sense, and a catalog that is not one, are said in a
// sentence by kit_piece, kit, place and seal_chest, while the sound pieces go
// on working. Fake relays only.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chestItemOf, unbag, HIDDEN_KIND } from '../src/hidden/bags.js'
import { CHEST_MAX_PLAINTEXT, openWithSecret, readContents } from '../src/hidden/chests.js'
import { regionKeyAt } from '../src/hidden/crypto.js'
import { CATALOG_FORMAT, KitLibrary } from '../src/kits/library.js'
import { kitPieceIn } from '../src/kits/tools.js'
import { kitObject } from '../src/kits/transform.js'
import { bytesToHex } from '../src/nostr/event.js'
import { crate, keyOf, world, type World } from './hiddenWorld.js'

const HERE = { dx: 0, dy: 0, dz: 0 }

/** A made-up piece whose shape no quarter turn leaves as it was, padded with loose vertices to `extra` more. */
function wedge(name: string, extra = 0): Record<string, unknown> {
  const vertices = [[0, 0, 0], [3, 0, 0], [0, 2, 0], [0, 0, -1], ...Array.from({ length: extra }, (_, i) => [i % 4, 1 + (i % 2), -(i % 3)])]
  return { v: 2, name, unit: 0, mode: 'solid', vertices, colors: vertices.map((_, i) => i % 8), faces: [[0, 1, 2], [0, 2, 3], [0, 3, 1], [1, 3, 2]], constrain: 'all' }
}

/** One catalog entry as `kits add` writes it, for a payload at pieces/<id>.json. */
function entryOf(id: string, payload: Record<string, unknown>, more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, file: `pieces/${id}.json`, name: String(payload.name).replace(/^Toy Gifts: /, ''), set: 'things', group: '', kind: 'prop',
    bytes: JSON.stringify(payload).length, vertices: (payload.vertices as unknown[]).length, faces: (payload.faces as unknown[]).length, unit: 0,
    bounds: { min: [0, 0, 0], max: [3, 2, 2] }, constrain: null, bag: { minHeight: 3, offsets: [[0, 7]], note: 'needs a bag of height 3 or more' }, tags: [], notes: [], ...more,
  }
}

function writeKit(kits: string, kit: string, title: string, pieces: Array<{ entry: unknown; payload?: Record<string, unknown> }>): void {
  mkdirSync(join(kits, kit), { recursive: true })
  for (const { entry, payload } of pieces) {
    if (!payload) continue
    const file = join(kits, kit, (entry as { file: string }).file)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(payload))
  }
  writeFileSync(join(kits, kit, 'catalog.json'), JSON.stringify({ format: CATALOG_FORMAT, kit, title, generated: 'test', source: {}, standard: {}, pieces: pieces.map((p) => p.entry) }))
}

const giftKit = (kits: string): void => {
  const P = (id: string, payload: Record<string, unknown>, more = {}) => ({ entry: entryOf(`toy-gifts/${id}`, payload, more), payload })
  writeKit(kits, 'toy-gifts', 'Toy Gifts', [
    P('things/whistle', wedge('Toy Gifts: whistle'), { tags: ['small', 'gift'] }),
    P('things/anvil', wedge('Toy Gifts: anvil', 1), { tags: ['gift-wrapped'] }),
    P('things/mountain', wedge('Toy Gifts: mountain', 14_000), { tags: ['gift'] }),
  ])
}

describe('a kit piece in a chest', () => {
  const kits = join(mkdtempSync(join(tmpdir(), 'chest-kit-')), 'kits')
  let w: World
  beforeAll(async () => { giftKit(kits); w = await world(['wss://one.example'], { kitsDir: kits }) })
  afterAll(async () => { await w.stop() })

  const bags = () => w.relays[0].all().filter((e) => e.kind === HIDDEN_KIND)
  /** What the chest of this name holds, opened with the agent's own key, out of the bag on the relay. */
  async function opened(name: string, height: number) {
    const at = w.agent.keeper.place()
    const k = regionKeyAt(at.position, height, 16)
    const bag = bags().filter((e) => e.tags.some((t) => t[0] === 'd' && t[1] === k.lookupId)).sort((a, b) => b.created_at - a.created_at)[0]
    const chest = (await unbag(bag, k.key)).map((h) => (h.type === 'chest' ? chestItemOf(h.inner) : null)).find((c) => c?.name === name)!
    return readContents(openWithSecret(chest, bytesToHex(keyOf(w))), w.agent.pubkey)
  }
  const payloadOf = (c: { event: { content: string } }): unknown => JSON.parse(c.event.content)

  it('holds the very piece place would place, turned and scaled as asked, beside an object written out as before', async () => {
    const mine = crate('my own box')
    const r = await w.call('seal_chest', {
      name: 'Present', lock: w.agent.npub, height: 5, coordinate: HERE,
      contents: [{ kit: 'toy-gifts/things/whistle' }, { kit: 'whistle', turn: 90, scale: 1 }, { object: mine }, { message: 'for you' }],
    })
    expect(r.isError, r.text).toBe(false)
    const lib = new KitLibrary([kits])
    const plain = kitObject(lib, 'whistle').payload
    const turned = kitObject(lib, 'whistle', { turn: 90, scale: 1 }).payload
    const size = (p: unknown): number => new TextEncoder().encode(JSON.stringify(p)).length
    expect(r.text).toContain(`holding 1 message, 3 objects; from your kits: toy-gifts/things/whistle, as "whistle" (${size(plain)} bytes); toy-gifts/things/whistle turned 90 at scale 1, as "whistle" (${size(turned)} bytes)`)
    expect((r.data.chest as { kit: unknown[] }).kit).toEqual([
      { piece: 'toy-gifts/things/whistle', name: 'whistle', turn: 0, scale: 0, bytes: size(plain) },
      { piece: 'toy-gifts/things/whistle', name: 'whistle', turn: 90, scale: 1, bytes: size(turned) },
    ])
    const held = await opened('Present', 5)
    expect(held.map((c) => c.verified)).toEqual([true, true, true, true])
    expect(payloadOf(held[0] as never)).toEqual(plain)
    expect(payloadOf(held[1] as never)).toEqual(turned)
    expect(turned.vertices).not.toEqual(plain.vertices)
    // The kit's own title never leaves with the piece.
    expect(JSON.stringify(held)).not.toContain('Toy Gifts')

    // The object written out is what a chest with no kit piece in it holds.
    const before = await w.call('seal_chest', { name: 'Plain', lock: w.agent.npub, height: 4, coordinate: HERE, contents: [{ object: mine }] })
    expect(before.text).toContain('holding 1 object in the h4 cube')
    expect((before.data.chest as Record<string, unknown>).kit).toBeUndefined()
    expect(payloadOf((await opened('Plain', 4))[0] as never)).toEqual(payloadOf(held[2] as never))
  })

  it('works the same through hide', async () => {
    const r = await w.call('hide', { contents: { chest: { name: 'Hidden present', lock: w.agent.npub, entries: [{ kit: 'whistle', turn: 180 }] } }, coordinate: HERE, height: 6 })
    expect(r.isError, r.text).toBe(false)
    expect(payloadOf((await opened('Hidden present', 6))[0] as never)).toEqual(kitObject(new KitLibrary([kits]), 'whistle', { turn: 180 }).payload)
  })

  it('refuses a piece not marked as a gift, an unknown id, a bad turn and a chest past its limit: nothing sent, no item held', async () => {
    const sent = w.relays[0].all().length
    const seal = (piece: Record<string, unknown>) => w.call('seal_chest', { name: 'No', lock: w.agent.npub, height: 5, coordinate: HERE, contents: [{ key: { name: 'Spare Key' } }, piece] })

    const unmarked = await seal({ kit: 'toy-gifts/things/anvil' })
    expect(unmarked.isError).toBe(true)
    expect(unmarked.text).toMatch(/^REFUSED: Not sealed: toy-gifts\/things\/anvil is not marked as a gift\./)

    const unknown = await seal({ kit: 'toy-gifts/things/trumpet' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toBe('REFUSED: No kit piece "toy-gifts/things/trumpet". Search with kit.')

    const crooked = await seal({ kit: 'whistle', turn: 45 })
    expect(crooked.isError).toBe(true)
    expect(crooked.text).toMatch(/^REFUSED: .*turn/)

    // Two things in one entry, or a turn with nothing to turn: never one of them quietly left out.
    const both = await seal({ kit: 'whistle', object: crate('box') })
    expect(both.text).toBe('REFUSED: One chest entry gives object and kit: give each thing an entry of its own.')
    const turned = await seal({ message: 'hello', turn: 90 })
    expect(turned.text).toMatch(/^REFUSED: turn and scale go with kit/)

    const one = new TextEncoder().encode(JSON.stringify(kitObject(new KitLibrary([kits]), 'mountain').payload)).length
    expect(one).toBeGreaterThan(CHEST_MAX_PLAINTEXT)
    const large = await seal({ kit: 'mountain' })
    expect(large.isError).toBe(true)
    expect(large.text).toMatch(/^REFUSED: Too large to seal: \d+ of 131072 bytes\. Take something out\. Nothing was sent\. From your kits: /)
    expect(large.text).toContain(`toy-gifts/things/mountain, as "mountain" (${one} bytes)`)

    expect(w.relays[0].all()).toHaveLength(sent)
    expect([...w.agent.keys.items.values()].some((i) => i.name === 'Spare Key')).toBe(false)
  })
})

describe('a kit whose catalog is damaged', () => {
  const kits = join(mkdtempSync(join(tmpdir(), 'broken-kit-')), 'kits')
  let w: World
  const without = (e: Record<string, unknown>, ...fields: string[]) => Object.fromEntries(Object.entries(e).filter(([k]) => !fields.includes(k)))
  const P = (id: string, change: (e: Record<string, unknown>) => unknown, extra: number) => {
    const payload = wedge(id, extra)
    return { entry: change(entryOf(`cracked/things/${id}`, payload, { tags: ['gift'] })), payload }
  }
  beforeAll(async () => {
    writeKit(kits, 'cracked', 'Cracked', [
      P('sound', (e) => e, 0),
      P('no-bag', (e) => without(e, 'bag'), 1),
      P('no-bounds', (e) => without(e, 'bounds', 'bytes'), 2),
      P('odd-face', (e) => ({ ...e, openings: [{ face: 'north', size: 'gate', w: 1, h: 1, cell: [0, 0, 0] }] }), 3),
      P('bare', (e) => ({ ...without(e, 'tags', 'set', 'group', 'kind'), notes: null }), 4),
      { entry: null },
      { entry: { name: 'no id' } },
    ])
    for (const [folder, text] of [['torn', '{ "format": '], ['empty', 'null']]) {
      mkdirSync(join(kits, folder), { recursive: true })
      writeFileSync(join(kits, folder, 'catalog.json'), text)
    }
    w = await world(['wss://one.example'], { kitsDir: kits })
  })
  afterAll(async () => { await w.stop() })

  it('kit_piece refuses the damaged piece with a sentence that says what is missing and how to mend it', async () => {
    for (const [id, missing] of [['no-bag', 'bag'], ['no-bounds', 'bytes, bounds'], ['odd-face', 'openings']]) {
      for (const piece of [`cracked/things/${id}`, id]) {
        const r = await w.call('kit_piece', { piece })
        expect(r.isError).toBe(true)
        expect(r.text).toBe(`REFUSED: The kit "cracked" is damaged: its catalog does not say, or not readably, the ${missing} of cracked/things/${id}. That piece cannot be used until your human installs the kit again (cyberspace-mcp kits add; docs/kits.md).`)
      }
    }
    const gone = await w.call('kit_piece', { piece: 'torn/things/horn' })
    expect(gone.isError).toBe(true)
    expect(gone.text).toContain('No kit piece "torn/things/horn". Search with kit. The catalog of "empty", "torn" cannot be read')
  })

  it('place and seal_chest refuse it the same way, and nothing is sent', async () => {
    const sent = w.relays[0].all().length
    const placed = await w.call('place', { kit: 'cracked/things/no-bag', coordinate: HERE, height: 5 })
    const sealed = await w.call('seal_chest', { name: 'No', lock: w.agent.npub, height: 5, coordinate: HERE, contents: [{ kit: 'cracked/things/no-bag' }] })
    for (const r of [placed, sealed]) expect(r.text).toMatch(/^REFUSED: The kit "cracked" is damaged/)
    expect(w.relays[0].all()).toHaveLength(sent)
  })

  it('a short name that fits a sound piece and a damaged one is refused, never taken for the sound one', () => {
    const two = join(mkdtempSync(join(tmpdir(), 'two-kits-')), 'kits')
    const lamp = wedge('lamp')
    writeKit(two, 'alpha', 'Alpha', [{ entry: without(entryOf('alpha/a/lamp', lamp), 'bag'), payload: lamp }])
    writeKit(two, 'beta', 'Beta', [{ entry: entryOf('beta/b/lamp', lamp), payload: lamp }])
    const lib = new KitLibrary([two])
    expect(() => lib.get('lamp')).toThrow('"lamp" fits 2 pieces: beta/b/lamp, alpha/a/lamp. Give the whole id.')
    expect(lib.get('b/lamp').id).toBe('beta/b/lamp')
    expect(() => lib.get('a/lamp')).toThrow('The kit "alpha" is damaged')
  })

  it('leaves the sound pieces working, and says what it left out', async () => {
    expect((await w.call('kit_piece', { piece: 'sound', sno: true, turn: 90 })).isError).toBe(false)
    expect((await w.call('kit_piece', { piece: 'bare' })).isError).toBe(false)
    const found = await w.call('kit', { text: 'things' })
    expect(found.isError).toBe(false)
    expect(found.data.total).toBe(2)
    const all = await w.call('kit')
    expect(all.text).toContain('Damaged: 3 pieces are left out because the kit\'s catalog is damaged (cracked/things/no-bag, cracked/things/no-bounds, cracked/things/odd-face)')
    expect(all.text).toContain('the catalog of "empty", "torn" cannot be read')
  })

  it('still knows a damaged entry\'s piece as a kit piece', () => {
    expect(kitPieceIn(new KitLibrary([kits]), { name: 'renamed', vertices: wedge('x', 1).vertices, faces: wedge('x').faces } as never)).toBe('cracked/things/no-bag')
  })
})
