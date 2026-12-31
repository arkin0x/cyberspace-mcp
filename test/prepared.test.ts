// prepared.test.ts: a whole prepared place (src/prepared/), through the
// command a person types. Every relay is a pretend one in this process, every
// key is made here and thrown away, and every place and shape is made up.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { npubEncode } from 'nostr-tools/nip19'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Agent } from '../src/agent.js'
import { createServer } from '../src/server.js'
import { AUDIO_KIND, HIDDEN_KIND, OBJECT_KIND, SHARD_KIND, isReference, type BagEntry } from '../src/hidden/bags.js'
import { decryptForRegion, encryptForRegion, regionKeyAt } from '../src/hidden/crypto.js'
import { bytesToHex, signEvent, type NostrEvent } from '../src/nostr/event.js'
import { fadeCap, fadeEndCap, sealSound, soundTemplate } from '../src/prepared/sounds.js'
import { AURORA_KIND, CARD_KIND, WELL_KIND, pickedUp, readWell, recordText, readsAsCard, signStanding, wellTemplate } from '../src/prepared/gameItems.js'
import { prepared } from '../src/prepared/command.js'
import { pretendRelay } from '../src/prepared/pretendRelay.js'
import { placeFromHex, positionHex, type Position } from '../src/space/coords.js'
import { KEY_GENERATED_BY } from '../src/state/dir.js'
import { FakeNetwork, type FakeRelay } from './fakeRelay.js'
import { Hider, crate, plus } from './hiddenWorld.js'

const RELAY = 'wss://canonical.example'
/** A made-up place in the middle of an h12 cube. */
const ANCHOR: Position = { x: (3n << 60n) + 1000n, y: (5n << 60n) + 1000n, z: (7n << 60n) + 1000n }
const deck = JSON.parse(readFileSync(new URL('./fixtures/deck10-game-items.json', import.meta.url), 'utf8')) as {
  room: { x: string; y: string; z: string }; card: NostrEvent
  entries: Array<{ name: string; bag_created_at: number; entry: NostrEvent; valid: boolean; standing?: boolean }>
}
const RECORD = JSON.parse(deck.card.content) as NostrEvent

let dir: string, state: string, file: string
let sk: Uint8Array, pubkey: string
let network: FakeNetwork, relay: FakeRelay
let said: string[]
let clock: number
let files: Map<string, Uint8Array>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-prepared-'))
  state = join(dir, 'keyfolder')
  file = join(dir, 'place.json')
  sk = generateSecretKey()
  pubkey = getPublicKey(sk)
  mkdirSync(state)
  writeFileSync(join(state, 'key'), JSON.stringify({ generatedBy: KEY_GENERATED_BY, secret: bytesToHex(sk), createdAt: 'test' }))
  network = new FakeNetwork()
  relay = network.add(RELAY)
  clock = Math.floor(Date.now() / 1000) - 5000
  files = new Map()
})

type Raw = Record<string, unknown>
const fetcher = (async (url: string) => { const b = files.get(url); return b ? new Response(new Uint8Array(b)) : new Response('', { status: 404 }) }) as unknown as typeof fetch
async function run(...argv: string[]): Promise<{ code: number; text: string }> {
  said = []
  const code = await prepared(argv, { print: (l) => said.push(l), fetch: fetcher, websocketImplementation: network.WebSocket, perSecond: 10_000, now: () => clock })
  return { code, text: said.join('\n') }
}

/** Every type of piece, each in the bag of its own height. */
async function pieces(): Promise<Raw[]> {
  const sound = await sealSound(new TextEncoder().encode('a made-up hum'), 'audio/mpeg')
  const url = `https://files.example/${sound.file.hash}`
  files.set(url, sound.sealed)
  return [
    { id: 'floor', type: 'shard', object: crate('Quiet Floor', 8), at: [0, 0, 0], height: 9 },
    { id: 'lamp', type: 'shard', object: crate('Small Lamp'), at: [4, 2.5, 4], height: 5, turn: 90 },
    { id: 'hum', type: 'sound', sound: { ...sound.file, url }, title: 'Hum', at: [2, 0, 2], height: 9, autoplay: true, loop: true, fade: 10, fadeEnd: 20 },
    { id: 'pull', type: 'well', at: [100, 0, 0], cores: 4, strength: '1' },
    { id: 'sky', type: 'aurora', at: [0, 50, 0], color: '#3a2fd0' },
    { id: 'print', type: 'card', record: RECORD, at: [1, 1, 1], height: 10 },
  ]
}
/** A shard too large for its bag: it goes by reference. */
function large(): Raw {
  const big = crate('Big Hall', 20)
  const many = Array.from({ length: 2000 }, (_, i) => [i % 90, Math.floor(i / 90), -(i % 7)])
  return { ...big, vertices: [...(big.vertices as number[][]), ...many], colors: [...(big.colors as number[]), ...many.map(() => 1)], ticks: Array.from({ length: 2008 }, (_, i) => [i % 119, (i * 7) % 119, (i * 13) % 119]) }
}
const write = (list: Raw[], more: Raw = {}): void => writeFileSync(file, JSON.stringify({ format: 'cyberspace-prepared-place-1', id: 'made-up-place', anchor: { x: String(ANCHOR.x), y: String(ANCHOR.y), z: String(ANCHOR.z), plane: 1 }, relays: [RELAY], pieces: list, ...more }))
const ALL = ['--allow', 'wells,auroras,cards']
const shown = (text: string): string => /Fingerprint: (\w+)/.exec(text)![1]
const check = async (...more: string[]): Promise<{ code: number; text: string }> => run('check', file, '--no-pictures', ...more)
async function place(...more: string[]): Promise<{ code: number; text: string }> {
  const c = await check(...ALL)
  return run('place', file, '--state', state, '--as', npubEncode(pubkey), '--confirm', shown(c.text), ...ALL, ...more)
}
const bagAt = (d: number[], height: number): NostrEvent | undefined => {
  const { lookupId } = regionKeyAt(plus(ANCHOR, d[0], d[1], d[2]), height, 20)
  return relay.all().find((e) => e.kind === HIDDEN_KIND && e.pubkey === pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === lookupId))
}
async function entriesOf(bag: NostrEvent | undefined, height: number, d = [0, 0, 0]): Promise<BagEntry[]> {
  const sealed = bag!.tags.find((t) => t[0] === 'encrypted')![2]
  return JSON.parse((await decryptForRegion(regionKeyAt(plus(ANCHOR, d[0], d[1], d[2]), height, 20).key, sealed))!) as BagEntry[]
}
const kinds = (es: BagEntry[]): number[] => es.map((e) => (isReference(e) ? OBJECT_KIND : e.kind))
const sent = (): NostrEvent[] => relay.published

describe('a dry run', () => {
  it('sends nothing, needs no key, and names no place, piece or word of the plan', async () => {
    write(await pieces())
    const r = await check()
    expect(r.code, r.text).toBe(0)
    expect(relay.received).toEqual([])
    expect(relay.connectionsOpened).toEqual([])
    expect(r.text).toContain('6 pieces (2 shards, 1 sound, 1 gravity well, 1 Aurora, 1 blueprint card) in 4 bag(s)')
    expect(r.text).toContain('all 6 pieces open')
    expect(r.text).toMatch(/finds all 3 shards and sounds/)
    for (const secret of [String(ANCHOR.x), 'Quiet Floor', 'Small Lamp', 'Hum', 'made-up-place', 'floor']) expect(r.text).not.toContain(secret)
    // Smallest cube first, the card's bag last.
    expect([...r.text.matchAll(/^ {2}\d+\. h(\d+):/gm)].map((m) => Number(m[1]))).toEqual([5, 9, 12, 10])
    expect(r.text).toContain('gravity wells, Auroras, blueprint cards wait for the owner\'s word')
    expect(statSync(`${file}.check`).mode & 0o777).toBe(0o700)
  })

  it('draws the place with scene, into a folder beside the plan', async () => {
    write((await pieces()).slice(0, 2), { views: [{ view: 'back' }] })
    const r = await run('check', file)
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('1 picture(s) drawn')
    expect(readdirSync(`${file}.check`).sort()).toEqual(['picture-1.png', 'report.txt'])
    expect(relay.connectionsOpened).toEqual([])
  })

  it('has another fingerprint when anything that would be sent changes, and the same when nothing does', async () => {
    const list = await pieces()
    write(list)
    const first = shown((await check()).text)
    expect(shown((await check()).text)).toBe(first)
    write(list, { walk: [[0, 0, 0]] })
    expect(shown((await check()).text)).toBe(first)
    write([{ ...list[0], at: [1, 0, 0] }, ...list.slice(1)])
    expect(shown((await check()).text)).not.toBe(first)
    write(list, { relays: [RELAY, 'wss://other.example'] })
    expect(shown((await check()).text)).not.toBe(first)
    write(list)
    expect(shown((await check(...ALL)).text)).not.toBe(first)
  })

  it('says when a walk misses a piece, and when a shard is cut at its cube\'s walls', async () => {
    write([{ id: 'near', type: 'shard', object: crate('A'), at: [0, 0, 0], height: 5 }, { id: 'far', type: 'shard', object: crate('B', 100), at: [500, 0, 0], height: 5 }], { walk: [[0, 0, 0]] })
    const r = await check()
    expect(r.code).toBe(1)
    expect(r.text).toContain('a stranger never finds 1 of 2 shards and sounds: piece 2')
    expect(r.text).toContain('so the app cuts them at its walls: piece 2')
    expect(r.text).not.toMatch(/Fingerprint: /)
  })

  it('names what is wrong by number, and keeps the words beside the plan', async () => {
    write([{ id: 'floor', type: 'shard', object: { name: 'Secret Name' }, at: [0, 0, 0], height: 9 }, { id: 'w', type: 'well', at: [0, 0, 0], cores: 3 }, { id: 'a', type: 'well', at: [0, 0, 0], cores: 1 }, { id: 'b', type: 'well', at: [0, 0, 0], cores: 1 }])
    const r = await check()
    expect(r.code).toBe(1)
    expect(r.text).toContain('piece 1, piece 2, piece 4.')
    expect(r.text).not.toContain('Secret Name')
    expect(readFileSync(join(`${file}.check`, 'problems.txt'), 'utf8')).toContain('a well has cores (1, 2, 4, 8, 16, 32)')
  })
})

describe('placing', () => {
  it('refuses without the fingerprint, the right key, or leave for what a player earns', async () => {
    write(await pieces())
    const code = shown((await check()).text)
    const as = ['--as', npubEncode(pubkey)]
    expect((await run('place', file, '--state', state, ...as)).text).toContain('needs --confirm')
    expect((await run('place', file, '--state', state, '--as', npubEncode(getPublicKey(generateSecretKey())), '--confirm', code)).text).toContain('--as is not the key')
    expect((await run('place', file, '--state', state, ...as, '--confirm', code)).text).toContain("wait for the owner's word")
    // Leave given is another fingerprint: what was looked at without it is not confirmed with it.
    expect((await run('place', file, '--state', state, ...as, '--confirm', code, ...ALL)).text).toContain('changed since that fingerprint')
    expect((await run('place', file, '--state', join(dir, 'nobody'), ...as, '--confirm', code)).text).toContain('no key')
    expect(existsSync(join(dir, 'nobody'))).toBe(false)
    expect(sent()).toEqual([])
  })

  it('puts each piece in the bag of its height, silent, and the card last', async () => {
    write(await pieces())
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('all 6 pieces are there and open')
    expect(sent().map((e) => e.kind)).toEqual([HIDDEN_KIND, HIDDEN_KIND, HIDDEN_KIND, HIDDEN_KIND])
    expect(sent().at(-1)!.id).toBe(bagAt([0, 0, 0], 10)!.id)
    for (const e of sent()) expect(e.tags.map((t) => t[0]).sort()).toEqual(['client', 'd', 'encrypted', 'no-broadcast', 'version'])
    expect(kinds(await entriesOf(bagAt([0, 0, 0], 9), 9))).toEqual([SHARD_KIND, AUDIO_KIND])
    expect(kinds(await entriesOf(bagAt([4, 2, 4], 5), 5, [4, 2, 4]))).toEqual([SHARD_KIND])
    const room = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    expect(kinds(room)).toEqual([WELL_KIND, AURORA_KIND])
    expect(room[0].tags.map((t) => t[0])).toEqual(['version', 'C', 'cores', 'strength', 'placed', '-'])
    expect(room[1].tags.map((t) => t[0])).toEqual(['version', 'C', 'color', 'placed', '-'])
    expect(room[0].tags[4][1]).toBe(String(room[0].created_at))
    const [card] = await entriesOf(bagAt([1, 1, 1], 10), 10) as NostrEvent[]
    expect(card.kind).toBe(CARD_KIND)
    expect(card.content).toBe(deck.card.content)
    expect(r.text).not.toContain(String(ANCHOR.x))
  })

  it('sends large shards first, as objects, and doubles nothing after a break', async () => {
    write([{ id: 'hall', type: 'shard', object: large(), at: [0, 0, 0], height: 9 }, { id: 'lamp', type: 'shard', object: crate('Lamp'), at: [0, 0, 0], height: 5 }, { id: 'hall2', type: 'shard', object: large(), at: [-30, 0, 0], height: 9 }])
    let refusing = true
    relay.policy.refuse = (e) => (refusing && e.kind === HIDDEN_KIND && relay.published.some((p) => p.kind === HIDDEN_KIND) ? 'error: full' : null)
    const broke = await place()
    expect(broke.code).toBe(1)
    expect(broke.text).toContain('it goes on from here')
    expect(sent().map((e) => e.kind)).toEqual([OBJECT_KIND, OBJECT_KIND, HIDDEN_KIND])
    refusing = false
    clock += 100
    const again = await place()
    expect(again.code, again.text).toBe(0)
    expect(again.text).toContain('1 of 4 events left')
    expect(sent().map((e) => e.kind)).toEqual([OBJECT_KIND, OBJECT_KIND, HIDDEN_KIND, HIDDEN_KIND])
    expect(kinds(await entriesOf(bagAt([0, 0, 0], 9), 9))).toEqual([OBJECT_KIND, OBJECT_KIND])
    // And once more, with nothing to do.
    const third = await place()
    expect(third.text).toContain('Nothing to send')
    expect(sent().length).toBe(4)
  })

  it('counts what a lost answer sent, when the plan then changes', async () => {
    write([{ id: 'a', type: 'shard', object: crate('A'), at: [0, 0, 0], height: 5 }, { id: 'b', type: 'shard', object: crate('B'), at: [0, 0, 0], height: 9 }])
    // The relay keeps the first bag and says it did not.
    relay.policy.refuse = (e) => { if (e.kind === HIDDEN_KIND) { relay.seed(e); return 'error: disk' } return null }
    expect((await place()).code).toBe(1)
    relay.policy.refuse = () => null
    const first = bagAt([0, 0, 0], 5)!
    write([{ id: 'a', type: 'shard', object: crate('A'), at: [0, 0, 0], height: 5 }, { id: 'b', type: 'shard', object: crate('B'), at: [1, 0, 0], height: 9 }])
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect(bagAt([0, 0, 0], 5)!.id).toBe(first.id)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(1)
  })

  it('stops when somebody else has things there, says what, and goes on when told', async () => {
    const stranger = new Hider([relay], 1)
    await stranger.bag(plus(ANCHOR, 300), 9, [stranger.shard(crate('Pebble'), plus(ANCHOR, 300)), stranger.message('hi', plus(ANCHOR, 301))])
    write([{ id: 'a', type: 'shard', object: crate('A'), at: [0, 0, 0], height: 9 }])
    const r = await place()
    expect(r.code).toBe(1)
    expect(r.text).toContain('1 x shard, in an h9 bag')
    expect(r.text).toContain('1 x message, in an h9 bag')
    expect(sent()).toEqual([])
    const code = /--beside (\w+)/.exec(r.text)![1]
    // Something new there is not what was agreed to.
    await stranger.bag(ANCHOR, 5, [stranger.shard(crate('Another'), ANCHOR)])
    const other = await place('--beside', code)
    expect(other.code).toBe(1)
    const now = /--beside (\w+)/.exec(other.text)![1]
    expect((await place('--beside', now)).code).toBe(0)
  })

  it('sends nothing when a sound does not open', async () => {
    write(await pieces())
    files.clear()
    const r = await place()
    expect(r.code).toBe(1)
    expect(r.text).toContain('piece 3 is a sound, and its file server answered 404')
    expect(sent()).toEqual([])
  })

  it('sends nothing when the relay does not answer', async () => {
    write(await pieces())
    relay.policy.reachable = false
    const r = await place()
    expect(r.code).toBe(1)
    expect(sent()).toEqual([])
  })
})

describe('changing and taking down', () => {
  it('moving one piece rewrites only its bag, keeps its name for comments, and saves what was there', async () => {
    const list = await pieces()
    write(list)
    await place()
    const before = new Map([5, 9, 10, 12].map((h) => [h, bagAt(h === 5 ? [4, 2, 4] : [0, 0, 0], h)!.id]))
    const old = (await entriesOf(bagAt([0, 0, 0], 9), 9))[0] as NostrEvent
    clock += 100
    write([{ ...list[0], at: [0, 1, 0] }, ...list.slice(1)])
    const c = await check(...ALL, '--state', state)
    expect(c.text).toContain('1 of 4 bag(s) would be written')
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect(sent().length).toBe(5)
    const bag = bagAt([0, 0, 0], 9)!
    expect(bag.id).not.toBe(before.get(9))
    for (const h of [5, 10, 12]) expect(bagAt(h === 5 ? [4, 2, 4] : [0, 0, 0], h)!.id).toBe(before.get(h))
    const [floor] = await entriesOf(bag, 9) as NostrEvent[]
    expect(placeFromHex(floor.tags.find((t) => t[0] === 'C')![1]).position.y).toBe(ANCHOR.y + 1n)
    expect(floor.tags.find((t) => t[0] === 'd')![1]).toBe(old.id)
    // The exact events that were there, and the plan they came from.
    const [stamp] = readdirSync(`${file}.saved`)
    const saved = JSON.parse(readFileSync(join(`${file}.saved`, stamp, 'events.json'), 'utf8')) as { events: NostrEvent[] }
    expect(saved.events.map((e) => e.id)).toEqual([before.get(9)])
    expect(statSync(join(`${file}.saved`, stamp, 'events.json')).mode & 0o777).toBe(0o600)

    // Put back: the saved plan has the first one's fingerprint, though it needs no other file.
    const back = join(`${file}.saved`, stamp, 'plan.json')
    clock += 100
    const again = await run('check', back, '--no-pictures', ...ALL)
    write(list)
    expect(shown(again.text)).toBe(shown((await check(...ALL)).text))
    const put = await run('place', back, '--state', state, '--as', npubEncode(pubkey), '--confirm', shown(again.text), ...ALL)
    expect(put.code, put.text).toBe(0)
    expect(sent().length).toBe(6)
    expect(placeFromHex(((await entriesOf(bagAt([0, 0, 0], 9), 9))[0] as NostrEvent).tags[0][1]).position.y).toBe(ANCHOR.y)
  })

  it('changes a well as the DECK says: its strength in place, its place as a new one, at most once a minute', async () => {
    const list = (await pieces()).slice(3, 5)
    write(list)
    await place()
    const [well] = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    write([{ ...list[0], strength: '2' }, list[1]])
    clock += 10
    const soon = await place()
    expect(soon.code).toBe(1)
    expect(soon.text).toContain('Run it again in 50 s')
    clock += 60
    expect((await place()).code).toBe(0)
    const placedAt = (e: NostrEvent): string => e.tags.find((t) => t[0] === 'placed')![1]
    let room = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    expect(room.length).toBe(2)
    expect(placedAt(room[0])).toBe(placedAt(well))
    clock += 100
    write([{ ...list[0], strength: '2', at: [200, 0, 0] }, list[1]])
    expect((await place()).code).toBe(0)
    room = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    expect(room.length).toBe(2)
    expect(placedAt(room[0])).toBe(String(clock))
    // Into the next room: marked picked up in the old, never taken out of it.
    clock += 100
    write([{ ...list[0], strength: '2', at: [4096, 0, 0] }, list[1]])
    expect((await place()).code).toBe(0)
    room = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    expect(room[0].tags).toContainEqual(['status', 'out'])
    expect(kinds(await entriesOf(bagAt([4096, 0, 0], 12), 12, [4096, 0, 0]))).toEqual([WELL_KIND])
  })

  // DECK-0010 §8.12.9: a change of strength and a pick-up keep `from` as the entry has it.
  for (const [name, from, kept] of [
    ['keeps ["from", "well"]', [['from', 'well']], [['from', 'well']]],
    ['adds no from tag where there is none', [], []],
    ['writes no from tag for one of another value, which reads as from cores', [['from', 'cores']], []],
  ] as Array<[string, string[][], string[][]]>) {
    it(`${name}, through a change of strength and a take-down`, async () => {
      const list = (await pieces()).slice(3, 4)
      write(list)
      await place()
      const bag = bagAt([0, 0, 0], 12)!
      const [well] = await entriesOf(bag, 12) as NostrEvent[]
      // The same placement, as another of the key's clients would have left it.
      const tags = [...well.tags.slice(0, -1), ...from, ...well.tags.slice(-1)]
      const theirs = signStanding({ kind: WELL_KIND, created_at: well.created_at, content: '', tags }, sk)
      const key = regionKeyAt(ANCHOR, 12, 20)
      const sealed = await encryptForRegion(key.key, JSON.stringify([theirs]))
      clock += 100
      relay.seed(signEvent({ kind: HIDDEN_KIND, created_at: clock, content: '', tags: bag.tags.map((t) => (t[0] === 'encrypted' ? ['encrypted', 'aes-256-gcm', sealed] : t)) }, sk))
      const fromOf = async (): Promise<string[][]> => {
        const room = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
        expect(room.length).toBe(1)
        return room[0].tags.filter((t) => t[0] === 'from')
      }
      clock += 100
      write([{ ...list[0], strength: '2' }])
      let changed = await place()
      // An entry that is not the one we left is written over only when the run says so.
      const edited = /--edited (\w+)/.exec(changed.text)?.[1]
      if (edited) changed = await place('--edited', edited)
      expect(changed.code, changed.text).toBe(0)
      expect((await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[])[0].tags).toContainEqual(['strength', '2'])
      expect(await fromOf()).toEqual(kept)
      const code = /--confirm (\w+)/.exec((await run('down', file, '--state', state)).text)![1]
      clock += 100
      const down = await run('down', file, '--state', state, '--as', npubEncode(pubkey), '--confirm', code)
      expect(down.code, down.text).toBe(0)
      expect((await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[])[0].tags).toContainEqual(['status', 'out'])
      expect(await fromOf()).toEqual(kept)
    })
  }

  it('takes everything down: the card first, wells and Auroras marked and not removed, the rest deleted; and puts it back', async () => {
    write(await pieces())
    await place()
    const look = await run('down', file, '--state', state)
    expect(look.text).toContain('Placed with this key: 2 shards, 1 sound, 1 gravity well, 1 Aurora, 1 blueprint card, in 4 bag(s)')
    expect(sent().length).toBe(4)
    const code = /--confirm (\w+)/.exec(look.text)![1]
    expect((await run('down', file, '--state', state, '--as', npubEncode(pubkey), '--confirm', '0'.repeat(16))).text).toContain('Nothing was taken down')
    clock += 100
    const cardBag = regionKeyAt(ANCHOR, 10, 20).lookupId
    const r = await run('down', file, '--state', state, '--as', npubEncode(pubkey), '--confirm', code)
    expect(r.code, r.text).toBe(0)
    const taking = sent().slice(4)
    expect(taking.map((e) => e.kind)).toEqual([5, HIDDEN_KIND, 5, 5])
    expect(taking[0].tags[0][1]).toContain(cardBag)
    for (const h of [9, 10]) expect(bagAt([0, 0, 0], h)).toBeUndefined()
    const room = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    expect(room.map((e) => e.tags.some((t) => t[0] === 'status'))).toEqual([true, true])
    expect((await run('down', file, '--state', state)).text).toContain('Nothing of this plan is placed')

    const [stamp] = readdirSync(`${file}.saved`)
    const saved = join(`${file}.saved`, stamp)
    expect((JSON.parse(readFileSync(join(saved, 'events.json'), 'utf8')) as { events: NostrEvent[] }).events.length).toBe(4)
    clock += 100
    const again = await run('check', join(saved, 'plan.json'), '--no-pictures', ...ALL)
    const put = await run('place', join(saved, 'plan.json'), '--state', state, '--as', npubEncode(pubkey), '--confirm', shown(again.text), ...ALL)
    expect(put.code, put.text).toBe(0)
    expect(put.text).toContain('all 6 pieces are there and open')
    // The picked-up entries stand again; no second well or Aurora.
    expect(kinds(await entriesOf(bagAt([0, 0, 0], 12), 12))).toEqual([WELL_KIND, AURORA_KIND])
  })

  it('leaves what else the key has in a bag alone, and will not touch a bag that speaks in public', async () => {
    write([{ id: 'a', type: 'shard', object: crate('A'), at: [0, 0, 0], height: 9 }])
    await place()
    const mine = new Hider([relay], 1, sk)
    const other = mine.shard(crate('Mine'), plus(ANCHOR, 1))
    const bag = bagAt([0, 0, 0], 9)!
    const key = regionKeyAt(ANCHOR, 9, 20)
    const sealed = await encryptForRegion(key.key, JSON.stringify([...await entriesOf(bag, 9), other]))
    clock += 100
    relay.seed(signEvent({ kind: HIDDEN_KIND, created_at: clock, content: '', tags: [['d', key.lookupId], ['encrypted', 'aes-256-gcm', sealed], ['version', '2']] }, sk))
    clock += 100
    const code = /--confirm (\w+)/.exec((await run('down', file, '--state', state)).text)![1]
    expect((await run('down', file, '--state', state, '--as', npubEncode(pubkey), '--confirm', code)).code).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9) as NostrEvent[]).map((e) => e.id)).toEqual([(other as NostrEvent).id])

    await mine.bag(ANCHOR, 5, [mine.shard(crate('Loud'), ANCHOR)])
    write([{ id: 'a', type: 'shard', object: crate('A'), at: [0, 0, 0], height: 5 }])
    clock = Math.floor(Date.now() / 1000)
    expect((await place()).text).toContain('says something about itself in public')
  })
})

// Review of #120: each of these left something behind, wrote over something, or said it was done when it was not.
describe('when a run breaks, a relay is wrong, or somebody else writes', () => {
  const shard = (id: string, d: number[], height: number): Raw => ({ id, type: 'shard', object: crate(id.toUpperCase()), at: d, height })
  const OTHER = 'wss://second.example'
  const as = (): string[] => ['--state', state, '--as', npubEncode(pubkey)]
  const code = async (what = file): Promise<string> => /--confirm (\w+)/.exec((await run('down', what, '--state', state)).text)?.[1] ?? ''
  const down = async (...more: string[]): Promise<{ code: number; text: string }> => run('down', file, ...as(), '--confirm', await code(), ...more)
  const bagOn = (r: FakeRelay, d: number[], height: number): NostrEvent | undefined => {
    const { lookupId } = regionKeyAt(plus(ANCHOR, d[0], d[1], d[2]), height, 20)
    return r.all().find((e) => e.kind === HIDDEN_KIND && e.pubkey === pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === lookupId))
  }
  /** Another program with the same key writes one of its bags again. */
  async function rewrite(d: number[], height: number, change: (es: BagEntry[]) => BagEntry[], tags: string[][] = [], content = '', hold = false): Promise<NostrEvent> {
    const key = regionKeyAt(plus(ANCHOR, d[0], d[1], d[2]), height, 20)
    const bag = bagOn(relay, d, height)!
    const sealed = await encryptForRegion(key.key, JSON.stringify(change(await entriesOf(bag, height, d))))
    const made = signEvent({ kind: HIDDEN_KIND, created_at: Math.max(clock, bag.created_at + 1), content, tags: [['d', key.lookupId], ['encrypted', 'aes-256-gcm', sealed], ['version', '2'], ...tags] }, sk)
    if (!hold) relay.seed(made)
    return made
  }
  const own = (name: string): BagEntry => new Hider([relay], 1, sk).shard(crate(name), ANCHOR)
  const nothing = (subid: string): string[] => [JSON.stringify(['EOSE', subid])]

  it('1: a piece whose move stopped between its two bags is taken down from both', async () => {
    write([shard('a', [0, 0, 0], 5)])
    await place()
    clock += 100
    write([shard('a', [0, 0, 0], 9)])
    relay.policy.refuse = (e) => (e.kind === 5 ? 'error: busy' : null)
    expect((await place()).code).toBe(1)
    expect([5, 9].map((h) => !!bagAt([0, 0, 0], h))).toEqual([true, true])
    relay.policy.refuse = () => null
    clock += 100
    const r = await down()
    expect(r.code, r.text).toBe(0)
    expect([5, 9].map((h) => !!bagAt([0, 0, 0], h))).toEqual([false, false])
  })

  it('1: or left in the one place a plan edited after the stop has it', async () => {
    write([shard('a', [0, 0, 0], 5)])
    await place()
    clock += 100
    write([shard('a', [0, 0, 0], 9)])
    relay.policy.refuse = (e) => (e.kind === 5 ? 'error: busy' : null)
    await place()
    relay.policy.refuse = () => null
    clock += 100
    write([shard('a', [0, 0, 0], 7)])
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect([5, 7, 9].map((h) => !!bagAt([0, 0, 0], h))).toEqual([false, true, false])
  })

  it('1: and from its old bag when that is written again while the move runs', async () => {
    write([shard('a', [0, 0, 0], 5)])
    await place()
    clock += 100
    write([shard('a', [0, 0, 0], 9)])
    const extra = own('Extra')
    const again = await rewrite([0, 0, 0], 5, (es) => [...es, extra], [], '', true)
    // The moment the new bag is taken, before the old one is looked at.
    relay.onPublished.push((e) => { if (e.id === bagAt([0, 0, 0], 9)?.id) relay.seed(again) })
    const r = await place()
    expect(relay.published.at(-1)!.kind).toBe(HIDDEN_KIND)
    expect(r.code, r.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 5), 5) as NostrEvent[]).map((e) => e.id)).toEqual([(extra as NostrEvent).id])
  })

  it('1: and when another program with an old copy of the bag writes the piece back into it', async () => {
    write([shard('a', [0, 0, 0], 5), shard('b', [1, 0, 0], 5)])
    await place()
    clock += 100
    write([shard('a', [0, 0, 0], 9), shard('b', [1, 0, 0], 5)])
    clock += 50
    const again = await rewrite([0, 0, 0], 5, (es) => [...es, own('Extra')], [], '', true)
    clock -= 50
    // Right after the old bag is written without it.
    let written = false
    relay.onPublished.push(() => { if (!written) { written = true; relay.seed(again) } })
    const r = await place()
    expect(r.code).toBe(1)
    expect(r.text).toContain('wrote 1 bag(s) again while this ran')
    clock += 100
    const put = await place()
    expect(put.code, put.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 5), 5)).length).toBe(2)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(1)
  })

  it('2: an empty answer for a bag that stands stops both down and place', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    await place()
    await rewrite([0, 0, 0], 9, (es) => [...es, own('Mine')])
    const before = sent().length
    const taking = await code()
    clock += 100
    relay.policy.onReq = nothing
    const r = await run('down', file, ...as(), '--confirm', taking)
    expect(r.code).toBe(1)
    expect(r.text).toContain('there is nothing where this key has an h')
    write([shard('a', [1, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    expect((await place()).code).toBe(1)
    expect(sent().length).toBe(before)
    relay.policy.onReq = null
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(2)
  })

  it('2: every relay must answer, and an older version is not written over', async () => {
    const second = network.add(OTHER)
    write([shard('a', [0, 0, 0], 9)], { relays: [RELAY, OTHER] })
    await place()
    const first = bagAt([0, 0, 0], 9)!
    second.policy.reachable = false
    clock += 100
    write([shard('a', [1, 0, 0], 9)], { relays: [RELAY, OTHER] })
    const r = await place()
    expect(r.code).toBe(1)
    expect(r.text).toContain('second.example')
    expect(sent().length).toBe(1)
    second.policy.reachable = true
    expect((await place()).code).toBe(0)
    for (const x of [relay, second]) { x.events.clear(); x.seed(first) }
    clock += 100
    write([shard('a', [2, 0, 0], 9)], { relays: [RELAY, OTHER] })
    const old = await place()
    expect(old.code).toBe(1)
    expect(old.text).toContain('older version')
    expect(sent().length).toBe(2)
  })

  it('3: down goes to the relays the place is on, whatever the plan says now, and names one that still serves it', async () => {
    const second = network.add(OTHER)
    network.add('wss://third.example')
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)], { relays: [RELAY, OTHER] })
    expect((await place()).code).toBe(0)
    write([shard('a', [0, 0, 0], 9)], { relays: ['wss://third.example'] })
    clock += 100
    const moved = await place()
    expect(moved.code).toBe(1)
    expect(moved.text).toContain('on other relays than the plan names now')
    second.policy.refuse = (e) => (e.kind === 5 ? 'blocked: kept for ever' : null)
    const r = await down()
    expect(r.code).toBe(1)
    expect(r.text).toContain('Not all of it is down.')
    expect(r.text).not.toContain('Taken down')
    expect(r.text).toContain(`${OTHER}/ still serves an old version of 2 bag(s)`)
    expect(r.text).not.toContain('kept for ever')
    expect(relay.all().filter((e) => e.kind === HIDDEN_KIND)).toEqual([])
    second.policy.refuse = () => null
    const again = await down()
    expect(again.code, again.text).toBe(0)
    expect(second.all().filter((e) => e.kind === HIDDEN_KIND)).toEqual([])
  })

  it('4: a copy on the second relay is not taken for the first one\'s', async () => {
    const second = network.add(OTHER)
    write([shard('a', [0, 0, 0], 5), shard('b', [0, 0, 0], 9)], { relays: [RELAY, OTHER] })
    relay.policy.refuse = (e) => (e.kind === HIDDEN_KIND ? 'error: disk' : null)
    expect((await place()).code).toBe(1)
    expect([!!bagOn(relay, [0, 0, 0], 5), !!bagOn(second, [0, 0, 0], 5)]).toEqual([false, true])
    // The same plan, still refused: it must not go on to the next bag.
    expect((await place()).code).toBe(1)
    expect(bagOn(second, [0, 0, 0], 9)).toBeUndefined()
    relay.policy.refuse = () => null
    clock += 100
    // Another plan: the bag only the second relay has goes to the first as well.
    write([shard('a', [0, 0, 0], 5), shard('b', [1, 0, 0], 9)], { relays: [RELAY, OTHER] })
    const r = await place()
    expect(r.code, r.text).toBe(0)
    for (const h of [5, 9]) expect(bagOn(relay, [0, 0, 0], h)!.id).toBe(bagOn(second, [0, 0, 0], h)!.id)
    expect(second.published.filter((e) => e.kind === HIDDEN_KIND).length).toBeGreaterThan(0)
    expect((await entriesOf(bagAt([0, 0, 0], 5), 5)).length).toBe(1)
  })

  it('takes pieces out of a bag that says something in public, and leaves it saying it', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    await place()
    clock += 100
    const mine = own('Mine')
    await rewrite([0, 0, 0], 9, (es) => [...es, mine], [['H', '9'], ['made-up', 'x']], 'Under the lamp')
    clock += 100
    const r = await down()
    expect(r.code, r.text).toBe(0)
    const bag = bagAt([0, 0, 0], 9)!
    expect((await entriesOf(bag, 9) as NostrEvent[]).map((e) => e.id)).toEqual([(mine as NostrEvent).id])
    expect(bag.content).toBe('Under the lamp')
    expect(bag.tags).toContainEqual(['H', '9'])
    expect(bag.tags).toContainEqual(['made-up', 'x'])
    expect(bagAt([0, 0, 0], 5)).toBeUndefined()
  })

  it('down needs no more of the plan than its id, or only that', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    await place()
    clock += 100
    writeFileSync(file, JSON.stringify({ id: 'made-up-place', pieces: [{ type: 'shard', file: 'lost.json' }] }))
    expect((await run('status', file, '--state', state)).text).toContain('all 2 pieces are there and open')
    writeFileSync(file, 'not a plan')
    expect((await run('down', file, '--state', state)).text).toContain('Give the id itself')
    expect((await run('down', 'some-other-place', '--state', state)).text).toContain('no record of that place')
    const r = await run('down', 'made-up-place', ...as(), '--confirm', await code('made-up-place'))
    expect(r.code, r.text).toBe(0)
    expect(relay.all().filter((e) => e.kind === HIDDEN_KIND)).toEqual([])
    expect(readdirSync(`${file}.saved`).length).toBe(1)
  })

  it('stops when a piece was changed or moved with the same key, and goes on when told', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [1, 0, 0], 9)])
    await place()
    clock += 100
    // As the app moves a thing in its bag: signed again, with its first version as its lineage.
    await rewrite([0, 0, 0], 9, ([a, b]) => { const e = a as NostrEvent; return [signEvent({ kind: e.kind, created_at: clock, content: e.content, tags: [new Hider([], 1, sk).shard({}, plus(ANCHOR, 7)) as NostrEvent].map((x) => x.tags[0]).concat([['d', e.id], ['-']]) }, sk), b] })
    clock += 100
    const r = await down()
    expect(r.code).toBe(1)
    expect(r.text).toContain('moved or changed in its bag: 1 shard')
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(2)
    // Put back as the plan has it: one of each, no second copy.
    const edited = /--edited (\w+)/.exec(r.text)![1]
    const put = await place('--edited', edited)
    expect(put.code, put.text).toBe(0)
    const now = await entriesOf(bagAt([0, 0, 0], 9), 9) as NostrEvent[]
    expect(now.length).toBe(2)
    expect(placeFromHex(now[0].tags[0][1]).position.x).toBe(ANCHOR.x)

    clock += 100
    await rewrite([0, 0, 0], 9, ([, b]) => [b])
    const gone = await down()
    expect(gone.text).toContain('no longer in its bag: 1 shard')
    expect((await down('--edited', '0'.repeat(12))).code).toBe(1)
    const go = await down('--edited', /--edited (\w+)/.exec(gone.text)![1])
    expect(go.code, go.text).toBe(0)
    expect(bagAt([0, 0, 0], 9)).toBeUndefined()
  })

  it('knows its pieces in a bag whose answer was lost and that was written again since', async () => {
    write([shard('a', [0, 0, 0], 9)])
    relay.policy.refuse = (e) => { if (e.kind === HIDDEN_KIND) { relay.seed(e); return 'error: disk' } return null }
    expect((await place()).code).toBe(1)
    relay.policy.refuse = () => null
    clock += 100
    const mine = own('Mine')
    await rewrite([0, 0, 0], 9, (es) => [...es, mine])
    clock += 100
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(2)
    clock += 100
    expect((await down()).code).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9) as NostrEvent[]).map((e) => e.id)).toEqual([(mine as NostrEvent).id])
  })

  it('goes on after the answer to a deletion was lost', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    await place()
    clock += 100
    relay.policy.refuse = (e) => { if (e.kind === 5) { relay.seed(e); return 'error: disk' } return null }
    const taking = await code()
    expect((await run('down', file, ...as(), '--confirm', taking)).code).toBe(1)
    relay.policy.refuse = () => null
    // The same command, or down with the code of what stands now: both end in the same.
    const r = await run('down', file, ...as(), '--confirm', taking)
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('Taken down')
    expect(relay.all().filter((e) => e.kind === HIDDEN_KIND)).toEqual([])

    clock += 100
    expect((await place()).code).toBe(0)
    clock += 100
    relay.policy.refuse = (e) => { if (e.kind === 5) { relay.seed(e); return 'error: disk' } return null }
    expect((await down()).code).toBe(1)
    relay.policy.refuse = () => null
    write([shard('a', [0, 0, 0], 9)])
    clock += 100
    const back = await place()
    expect(back.code, back.text).toBe(0)
    expect([5, 9].map((h) => !!bagAt([0, 0, 0], h))).toEqual([false, true])
  })

  it('takes a bag for gone when the key\'s own request to delete it is there to see', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    await place()
    clock += 100
    const bag = bagAt([0, 0, 0], 9)!
    relay.seed(signEvent({ kind: 5, created_at: clock, content: '', tags: [['a', `${HIDDEN_KIND}:${pubkey}:${bag.tags[0][1]}`]] }, sk))
    clock += 100
    const r = await down()
    expect(r.text).toContain('no longer in its bag: 1 shard')
    const go = await down('--edited', /--edited (\w+)/.exec(r.text)![1])
    expect(go.code, go.text).toBe(0)
    expect(relay.all().filter((e) => e.kind === HIDDEN_KIND)).toEqual([])
  })

  it('refuses a damaged record instead of taking it for an empty one', async () => {
    write([shard('a', [0, 0, 0], 9)])
    await place()
    const folder = join(state, 'prepared', readdirSync(join(state, 'prepared'))[0])
    const kept = readFileSync(join(folder, 'state.json'), 'utf8')
    for (const bad of ['', kept.slice(0, 40), '{}']) {
      writeFileSync(join(folder, 'state.json'), bad)
      const r = await place()
      expect(r.code).toBe(1)
      expect((await run('down', file, '--state', state)).text).toContain('is damaged')
      expect((await check('--state', state)).text).toContain('is damaged')
    }
    expect(sent().length).toBe(1)
  })

  it('sees what others have in wide bags around a piece, and in the piece\'s own room', async () => {
    const stranger = new Hider([relay], 1)
    // Far into its h16 cube, so the cube's corner is in another room.
    const d = [40000, 0, 0]
    const at = plus(ANCHOR, ...d as [number, number, number])
    write([shard('a', d, 9)])
    await stranger.bag(at, 16, [stranger.message('wide', at)])
    await stranger.bag(plus(at, 60), 10, [stranger.message('near', plus(at, 60))])
    const r = await place()
    expect(r.code).toBe(1)
    expect(r.text).toContain('1 x message, in an h16 bag')
    expect(r.text).toContain('1 x message, in an h10 bag')
    expect(sent()).toEqual([])
  })

  it('fails when a relay does not have what it took, and keeps a relay\'s words off the screen', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    relay.policy.refuse = (e) => (e.kind === HIDDEN_KIND ? 'error: <words a relay chose>' : null)
    const r = await place()
    expect(r.text).not.toContain('words a relay chose')
    expect(readFileSync(join(`${file}.check`, 'relay.txt'), 'utf8')).toContain('words a relay chose')
    relay.policy.refuse = () => null
    relay.onPublished.push((e) => { if (e.kind === HIDDEN_KIND) relay.events.delete(`${e.kind}:${e.pubkey}:${e.tags[0][1]}`) })
    const lost = await place()
    expect(lost.code).toBe(1)
    expect(lost.text).toContain('Sent, but not all as it should be')
    expect(lost.text).toContain('is missing 2 bag(s)')
  })

  it('warns of a plan others can read', async () => {
    write([shard('a', [0, 0, 0], 9)])
    chmodSync(file, 0o644)
    expect((await check()).text).toContain('chmod 600')
    chmodSync(file, 0o600)
    expect((await check()).text).not.toContain('chmod 600')
  })
})

describe('what was sent stays known, and stays out of an agent\'s hands', () => {
  const shard = (id: string, d: number[], height: number, scale?: number): Raw => ({ id, type: 'shard', object: crate(id.toUpperCase(), scale), at: d, height })
  const OTHER = 'wss://second.example'
  const as = (): string[] => ['--state', state, '--as', npubEncode(pubkey)]
  const code = async (): Promise<string> => /--confirm (\w+)/.exec((await run('down', file, '--state', state)).text)?.[1] ?? ''
  const down = async (...more: string[]): Promise<{ code: number; text: string }> => run('down', file, ...as(), '--confirm', await code(), ...more)
  const nothing = (subid: string): string[] => [JSON.stringify(['EOSE', subid])]
  const lookup = (d: number[], height: number): string => regionKeyAt(plus(ANCHOR, d[0], d[1], d[2]), height, 20).lookupId
  const hidden = (r: FakeRelay): NostrEvent[] => r.all().filter((e) => e.kind === HIDDEN_KIND && e.pubkey === pubkey)
  /** The relay keeps the bag at this lookup id, and the word that it did is lost. */
  const loseTheWord = (id: string): void => { relay.policy.refuse = (e) => { if (e.kind === HIDDEN_KIND && e.tags[0][1] === id) { relay.seed(e); return 'error: gone' } return null } }
  async function rewrite(height: number, change: (es: BagEntry[]) => BagEntry[]): Promise<NostrEvent> {
    const key = regionKeyAt(ANCHOR, height, 20)
    const bag = bagAt([0, 0, 0], height)!
    const sealed = await encryptForRegion(key.key, JSON.stringify(change(await entriesOf(bag, height))))
    const made = signEvent({ kind: HIDDEN_KIND, created_at: Math.max(clock, bag.created_at + 1), content: '', tags: [['d', key.lookupId], ['encrypted', 'aes-256-gcm', sealed], ['version', '2']] }, sk)
    relay.seed(made)
    return made
  }
  /** What the server's own tools keep of a bag they wrote with this key. */
  function toolsKnow(height: number, more: Raw): void {
    const key = regionKeyAt(ANCHOR, height, 20)
    const h = BigInt(height)
    const base = { x: String((ANCHOR.x >> h) << h), y: String((ANCHOR.y >> h) << h), z: String((ANCHOR.z >> h) << h) }
    mkdirSync(join(state, 'keys'), { recursive: true })
    writeFileSync(join(state, 'keys', 'mine.json'), JSON.stringify({ version: 1, bags: [{ lookupId: key.lookupId, keyHex: bytesToHex(key.key), height, base, ...more }] }))
  }

  const agents: Agent[] = []
  afterEach(async () => { for (const a of agents.splice(0)) await a.stop() })
  /** An agent's server on the key's folder, and its tools. */
  async function server(): Promise<{ agent: Agent; call: (name: string, args?: Raw) => Promise<string> }> {
    const agent = await Agent.start({
      stateDir: state, relays: [RELAY], capCallSeconds: 30, capSessionSeconds: 120, maxSidestepHeight: 24, allowRespawn: false,
      websocketImplementation: network.WebSocket, relayMaxWaitMs: 1200, ordersPollMs: 0,
    })
    agents.push(agent)
    const [ours, theirs] = InMemoryTransport.createLinkedPair()
    await createServer(agent).connect(theirs)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(ours)
    return { agent, call: async (name, args = {}) => JSON.stringify(await client.callTool({ name, arguments: args })) }
  }

  it('a new bag whose answer was lost is taken down, though the relay then says it has none', async () => {
    write([shard('a', [0, 0, 0], 9)])
    loseTheWord(lookup([0, 0, 0], 9))
    expect((await place()).code).toBe(1)
    relay.policy.refuse = () => null
    clock += 100
    relay.policy.onReq = nothing
    const r = await down()
    expect(r.text).not.toContain('Nothing is left')
    relay.policy.onReq = null
    expect(hidden(relay)).toEqual([])
    expect(r.code, r.text).toBe(0)
    expect((await run('status', file, '--state', state)).code).toBe(0)
  })

  it('and is not forgotten while nothing shows that it is gone', async () => {
    write([shard('a', [0, 0, 0], 9)])
    loseTheWord(lookup([0, 0, 0], 9))
    await place()
    clock += 100
    relay.policy.onReq = nothing
    relay.policy.refuse = (e) => (e.kind === 5 ? 'error: busy' : null)
    for (let k = 0; k < 2; k++) {
      const r = await down()
      expect(r.code).toBe(1)
      expect(r.text).not.toContain('Nothing is left')
      clock += 100
    }
    const s = await run('status', file, '--state', state)
    expect(s.code).toBe(1)
    expect(s.text).toContain('no relay said it took')
    relay.policy.onReq = null
    relay.policy.refuse = () => null
    const r = await down()
    expect(r.code, r.text).toBe(0)
    expect(hidden(relay)).toEqual([])
  })

  it('or when the plan no longer has its piece', async () => {
    write([shard('a', [0, 0, 0], 5), shard('b', [0, 0, 0], 9)])
    loseTheWord(lookup([0, 0, 0], 5))
    await place()
    expect(hidden(relay).length).toBe(1)
    relay.policy.refuse = () => null
    clock += 100
    write([shard('b', [0, 0, 0], 9)])
    relay.policy.onReq = nothing
    await place()
    relay.policy.onReq = null
    expect([5, 9].map((h) => !!bagAt([0, 0, 0], h))).toEqual([false, true])
    const again = await place()
    expect(again.code, again.text).toBe(0)
  })

  it('and keeps what else its bag held, and marks the well in it picked up', async () => {
    write([shard('a', [0, 0, 0], 5)])
    await place()
    clock += 100
    const mine = new Hider([relay], 1, sk).shard(crate('Mine'), ANCHOR)
    await rewrite(5, (es) => [...es, mine])
    clock += 100
    write([shard('a', [0, 0, 0], 5), shard('b', [1, 0, 0], 5), { id: 'pull', type: 'well', at: [1, 0, 0], cores: 4, strength: '1' }])
    // Neither the new version of the one nor the new bag of the other is ever taken.
    relay.policy.refuse = (e) => (e.kind === HIDDEN_KIND && e.tags[0][1] !== lookup([0, 0, 0], 5) ? 'error: gone' : null)
    expect((await place()).code).toBe(1)
    relay.policy.refuse = () => null
    clock += 100
    const r = await down()
    expect(r.code, r.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 5), 5) as NostrEvent[]).map((e) => e.id)).toEqual([(mine as NostrEvent).id])
    const well = await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]
    expect(well.map((e) => e.tags.some((t) => t[0] === 'status' && t[1] === 'out'))).toEqual([true])
  })

  it('two versions refused one after the other, with the plan changed between, leave nothing behind', async () => {
    const versions: Raw[][][] = [
      [[shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 9), shard('c', [0, 0, 0], 9)], [shard('a', [0, 0, 0], 9), shard('c', [0, 0, 0], 9)], [shard('a', [0, 0, 0], 9)]],
      // By reference: another object each time.
      [1, 2, 3].map((n) => [{ id: 'hall', type: 'shard', object: { ...large(), name: `Hall ${n}` }, at: [0, 0, 0], height: 9 }]),
    ]
    for (const [first, second, third] of versions) {
      relay.policy.refuse = () => null
      write(first)
      expect((await place()).code).toBe(0)
      relay.policy.refuse = (e) => (e.kind === HIDDEN_KIND ? 'blocked: no' : null)
      for (const list of [second, third]) {
        clock += 100
        write(list)
        expect((await place()).code).toBe(1)
      }
      relay.policy.refuse = () => null
      clock += 100
      const r = await down()
      expect(r.code, r.text).toBe(0)
      expect(relay.all().filter((e) => e.kind === HIDDEN_KIND || e.kind === OBJECT_KIND)).toEqual([])
      clock += 100
    }
  })

  it('an agent\'s server on the key\'s folder neither lists, opens nor moves any of it', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5, 8)])
    expect((await place()).code).toBe(0)
    const before = relay.published.length
    const ids = hidden(relay).map((e) => e.id)
    // The agent may even have the cube's key, from standing there.
    const { agent, call } = await server()
    const key = regionKeyAt(ANCHOR, 9, 20)
    const said: string[] = []
    said.push(await call('placed'), await call('placed', { match: 'A' }), await call('move_placed', { target: 'last', by: { dz: 1 } }), await call('remove_placed', { target: 'last' }))
    for (const text of said) for (const h of [5, 9]) {
      const { lookupId } = regionKeyAt(ANCHOR, h, 20)
      expect(text).not.toContain(lookupId.slice(0, 12))
    }
    // Asked for by its very id, it is not there.
    expect(await call('remove_placed', { bag: key.lookupId.slice(0, 12) })).toContain('None of your bags')
    for (const id of ids) expect(said.join()).not.toContain(id.slice(0, 8))
    expect(hidden(relay).map((e) => e.id)).toEqual(ids)
    expect(said[0]).toContain('nothing placed')
    expect(said.join()).not.toMatch(/\\"[AB]\\"/)
    for (const word of [String(ANCHOR.x), bytesToHex(key.key)]) {
      expect(said.join()).not.toContain(word)
      for (const f of readdirSync(join(state, 'keys'))) expect(readFileSync(join(state, 'keys', f), 'utf8'), f).not.toContain(word)
    }
    const { placements } = agent as unknown as { placements: { ownBag(id: string, key: Uint8Array): Promise<unknown>; floor(id: string): number } }
    await expect(placements.ownBag(key.lookupId, key.key)).rejects.toThrow('not written by the tools')
    expect(placements.floor(key.lookupId)).toBeGreaterThan(bagAt([0, 0, 0], 9)!.created_at)
    expect(relay.published.slice(before).filter((e) => e.kind === HIDDEN_KIND || e.kind === OBJECT_KIND || e.kind === 5)).toEqual([])
  })

  it('refuses the folder of an agent\'s server, and still takes down what stands there', async () => {
    write([shard('a', [0, 0, 0], 9)])
    expect((await place()).code).toBe(0)
    await server()
    await agents.pop()!.stop()
    clock += 100
    write([shard('a', [1, 0, 0], 9)])
    const fingerprint = shown((await check(...ALL)).text)
    const before = relay.published.length
    const r = await run('place', file, ...as(), '--confirm', fingerprint, ...ALL)
    expect(r.code).toBe(1)
    expect(r.text).toContain('an agent\'s server uses')
    const c = await check('--state', state)
    expect(c.code).toBe(1)
    expect(c.text).toContain('an agent\'s server uses')
    expect(relay.published.length).toBe(before)
    const taken = await down()
    expect(taken.code, taken.text).toBe(0)
    expect(hidden(relay)).toEqual([])
  })

  it('a bag left up for something else in it, and then taken down by the tools or the app, is not missed for ever', async () => {
    for (const tools of [false, true]) {
      write([shard('a', [0, 0, 0], 9)])
      expect((await place()).code).toBe(0)
      clock += 100
      await rewrite(9, (es) => [...es, new Hider([relay], 1, sk).shard(crate('Mine'), ANCHOR)])
      clock += 100
      expect((await down()).code).toBe(0)
      const left = bagAt([0, 0, 0], 9)!
      clock += 100
      relay.seed(signEvent({ kind: 5, created_at: clock, content: '', tags: [['a', `${HIDDEN_KIND}:${pubkey}:${left.tags[0][1]}`]] }, sk))
      if (tools) toolsKnow(9, { lastAt: left.created_at, lastBagId: left.id, deletedAt: clock })
      clock += 100
      const s = await run('status', file, '--state', state)
      expect(s.code, s.text).toBe(0)
      if (tools) break
      const back = await place()
      expect(back.code, back.text).toBe(0)
      clock += 100
      expect((await down()).code).toBe(0)
      clock += 100
    }
  })

  it('a version the tools signed and no relay has says how to go on, and does', async () => {
    write([shard('a', [0, 0, 0], 9)])
    await place()
    toolsKnow(9, { lastAt: clock + 50, lastBagId: 'f'.repeat(64) })
    clock += 100
    const r = await down()
    expect(r.code).toBe(1)
    expect(r.text).toContain('older version')
    expect(bagAt([0, 0, 0], 9)).toBeDefined()
    const edited = /--edited (\w+)/.exec(r.text)?.[1]
    expect(edited).toBeDefined()
    const go = await down('--edited', edited!)
    expect(go.code, go.text).toBe(0)
    expect(bagAt([0, 0, 0], 9)).toBeUndefined()
  })

  it('the same when they signed one after the bag was deleted, and no relay ever had it', async () => {
    write([shard('a', [0, 0, 0], 9), shard('b', [0, 0, 0], 5)])
    await place()
    clock += 100
    relay.seed(signEvent({ kind: 5, created_at: clock, content: '', tags: [['a', `${HIDDEN_KIND}:${pubkey}:${lookup([0, 0, 0], 9)}`]] }, sk))
    toolsKnow(9, { lastAt: clock + 50, lastBagId: 'f'.repeat(64) })
    clock += 100
    const r = await down()
    expect(r.code).toBe(1)
    expect(r.text).toContain('that no relay has')
    // What left its bag is asked about too, each by its own code.
    const more = await down('--edited', /--edited (\w+)/.exec(r.text)![1])
    expect(more.text).toContain('no longer in its bag: 1 shard')
    const go = await down('--edited', /--edited ([\w,]+)/.exec(more.text)![1])
    expect(go.code, go.text).toBe(0)
    expect(hidden(relay)).toEqual([])
  })

  it('down leaves out a relay that is dead, says what stays up there, and takes it down when it is back', async () => {
    const second = network.add(OTHER)
    write([shard('a', [0, 0, 0], 9), { id: 'hall', type: 'shard', object: large(), at: [0, 0, 0], height: 5 }], { relays: [RELAY, OTHER] })
    expect((await place()).code).toBe(0)
    const objects = (r: FakeRelay): number => r.all().filter((e) => e.kind === OBJECT_KIND).length
    expect([objects(relay), objects(second)]).toEqual([1, 1])
    second.policy.reachable = false
    clock += 100
    expect((await down()).code).toBe(1)
    expect(hidden(relay).length).toBe(2)
    expect((await down('--without', RELAY)).text).toContain('first relay')
    expect((await down('--without', 'wss://third.example')).text).toContain('not on')
    const r = await down('--without', OTHER)
    expect(r.code).toBe(1)
    expect(r.text).toContain('Taken down')
    expect(r.text).toContain(`${OTHER}/ was left out: 2 bag(s) and 1 object(s) of this place stay up there`)
    expect([hidden(relay).length, objects(relay)]).toEqual([0, 0])
    expect((await run('down', file, '--state', state)).text).toContain(`Still up on ${OTHER}/`)
    expect((await run('status', file, '--state', state)).code).toBe(1)
    second.policy.reachable = true
    clock += 100
    const rest = await down()
    expect(rest.code, rest.text).toBe(0)
    expect([hidden(second).length, objects(second)]).toEqual([0, 0])
    expect((await run('status', file, '--state', state)).code).toBe(0)
  })

  it('leaves it out of a run that had begun as well, and still owes it every deletion', async () => {
    const second = network.add(OTHER)
    write([shard('a', [0, 0, 0], 5), { id: 'hall', type: 'shard', object: large(), at: [0, 0, 0], height: 9 }], { relays: [RELAY, OTHER] })
    expect((await place()).code).toBe(0)
    clock += 100
    const taking = await code()
    // It stops after the first bag, and then the second relay dies.
    relay.policy.refuse = (e) => (e.kind === 5 && e.tags[0][1].endsWith(lookup([0, 0, 0], 5)) ? 'error: busy' : null)
    expect((await run('down', file, ...as(), '--confirm', taking)).code).toBe(1)
    relay.policy.refuse = () => null
    second.policy.reachable = false
    const r = await run('down', file, ...as(), '--confirm', taking, '--without', OTHER)
    expect(r.text).toContain('Going on with the run that stopped')
    expect(r.text).toContain('was left out: 2 bag(s) and 1 object(s)')
    second.policy.reachable = true
    clock += 100
    const rest = await down()
    expect(rest.code, rest.text).toBe(0)
    expect(second.all().filter((e) => e.kind === HIDDEN_KIND || e.kind === OBJECT_KIND)).toEqual([])
  })

  it('counts what a stopped run took down already, when it is confirmed with the new code', async () => {
    const second = network.add(OTHER)
    write([shard('a', [0, 0, 0], 5), shard('b', [0, 0, 0], 9)], { relays: [RELAY, OTHER] })
    expect((await place()).code).toBe(0)
    clock += 100
    const taking = await code()
    second.policy.refuse = () => 'error: full'
    relay.policy.refuse = (e) => (e.kind === 5 && e.tags[0][1].endsWith(lookup([0, 0, 0], 5)) ? 'error: busy' : null)
    expect((await run('down', file, ...as(), '--confirm', taking)).code).toBe(1)
    expect(hidden(relay).length).toBe(1)
    relay.policy.refuse = () => null
    second.policy.reachable = false
    const next = await code()
    expect(next).not.toBe(taking)
    const r = await run('down', file, ...as(), '--confirm', next, '--without', OTHER)
    expect(r.text).toContain('was left out: 2 bag(s) of this place stay up there')
    second.policy.reachable = true
    second.policy.refuse = () => null
    clock += 100
    const rest = await down()
    expect(rest.code, rest.text).toBe(0)
    expect(hidden(second)).toEqual([])
  })

  it('a large shard written back after its object was deleted is made anew', async () => {
    const hall = { id: 'hall', type: 'shard', object: large(), at: [0, 0, 0], height: 9 }
    write([hall, shard('b', [0, 0, 0], 9)])
    await place()
    const old = (await entriesOf(bagAt([0, 0, 0], 9), 9)).find(isReference)!
    clock += 100
    write([shard('b', [0, 0, 0], 9)])
    expect((await place()).code).toBe(0)
    clock += 100
    await rewrite(9, (es) => [...es, old])
    clock += 100
    write([hall, shard('b', [0, 0, 0], 9)])
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('all 2 pieces are there and open')
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(2)
    // Moved in its cube it keeps its object, also when the reference before is written back beside it.
    const now = (await entriesOf(bagAt([0, 0, 0], 9), 9)).find(isReference)!
    clock += 100
    write([{ ...hall, at: [1, 0, 0] }, shard('b', [0, 0, 0], 9)])
    expect((await place()).code).toBe(0)
    clock += 100
    await rewrite(9, (es) => [...es, now])
    clock += 100
    const again = await place()
    expect(again.code, again.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(2)
  })

  it('has no way past an older answer than a version a relay is known to have had', async () => {
    write([shard('a', [0, 0, 0], 9)])
    await place()
    const first = bagAt([0, 0, 0], 9)!
    clock += 100
    write([shard('a', [1, 0, 0], 9)])
    await place()
    relay.events.clear()
    relay.seed(first)
    clock += 100
    const r = await down()
    expect(r.code).toBe(1)
    expect(r.text).toContain('older version')
    expect(r.text).not.toContain('--edited')
  })

  it('an Aurora of the key\'s own in the same room is never taken for the plan\'s', async () => {
    write([{ id: 'sky', type: 'aurora', at: [0, 50, 0], color: '#3a2fd0' }])
    expect((await place()).code).toBe(0)
    clock += 100
    const at = positionHex(plus(ANCHOR, 5), 1)
    const mine = signStanding({ kind: AURORA_KIND, created_at: clock, content: '', tags: [['version', '1'], ['C', at], ['color', '#112233'], ['placed', String(clock)], ['-']] }, sk)
    await rewrite(12, () => [mine])
    clock += 100
    const r = await down()
    expect(r.code).toBe(1)
    expect(r.text).toContain('no longer in its bag: 1 Aurora')
    const go = await down('--edited', /--edited (\w+)/.exec(r.text)![1])
    expect(go.code, go.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 12), 12) as NostrEvent[]).map((e) => e.id)).toEqual([mine.id])
  })

  it('an old version of a piece written back beside the new one goes with the next run', async () => {
    write([shard('a', [0, 0, 0], 9)])
    await place()
    const [old] = await entriesOf(bagAt([0, 0, 0], 9), 9)
    clock += 100
    write([shard('a', [1, 0, 0], 9)])
    expect((await place()).code).toBe(0)
    clock += 100
    await rewrite(9, (es) => [...es, old])
    clock += 100
    // The first plan again.
    write([shard('a', [0, 0, 0], 9)])
    const r = await place()
    expect(r.code, r.text).toBe(0)
    expect((await entriesOf(bagAt([0, 0, 0], 9), 9)).length).toBe(1)
    clock += 100
    expect((await down()).code).toBe(0)
    expect(hidden(relay)).toEqual([])
  })
})

describe('the entries, against the published vectors and ONOSENDAI', () => {
  it('reads every well of DECK-0010 §8.12 as the DECK does', () => {
    const [mine, others] = [generateSecretKey(), generateSecretKey()]
    const room = { x: BigInt(deck.room.x), y: BigInt(deck.room.y), z: BigInt(deck.room.z) }
    const owner = deck.entries[0].entry.pubkey
    for (const v of deck.entries) {
      const { kind, created_at, tags, content } = v.entry
      const entry = finalizeEvent({ kind, created_at, tags, content }, v.entry.pubkey === owner ? mine : others)
      const well = readWell(entry, { pubkey: getPublicKey(mine), createdAt: v.bag_created_at, room })
      expect(well !== null, v.name).toBe(v.valid)
      if (well) expect(!well.out, v.name).toBe(v.standing)
    }
  })

  it('takes a well as from a Well only with exactly one ["from", "well"], and rewrites it so', () => {
    const owner = generateSecretKey()
    const room = { x: 0n, y: 0n, z: 0n }
    const bag = { pubkey: getPublicKey(owner), createdAt: 100, room }
    const base = wellTemplate({ at: room, plane: 0, cores: 4, strength: '1', placed: 100, out: false }, 100)
    const cases: Array<[string[][], boolean]> = [
      [[['from', 'well']], true], [[], false], [[['from', 'cores']], false], [[['from', 'well', 'x']], false], [[['from', 'well'], ['from', 'well']], false],
    ]
    for (const [from, fromWell] of cases) {
      const entry = signStanding({ ...base, tags: [...base.tags, ...from] }, owner)
      const well = readWell(entry, bag)!
      expect(well.fromWell === true).toBe(fromWell)
      const want = fromWell ? [['from', 'well']] : []
      expect(pickedUp(entry, bag, 100)!.tags.filter((t) => t[0] === 'from')).toEqual(want)
      expect(wellTemplate({ ...well, strength: '2' }, 100).tags.filter((t) => t[0] === 'from')).toEqual(want)
    }
  })

  it('leaves the client tag off wells and Auroras only', () => {
    expect(signStanding({ kind: WELL_KIND, created_at: 1, tags: [], content: '' }, generateSecretKey()).tags).toEqual([])
    expect(() => signStanding({ kind: CARD_KIND, created_at: 1, tags: [], content: '' }, generateSecretKey())).toThrow('only a well or an Aurora')
  })

  it('carries a blueprint record byte for byte, and refuses one that was altered', () => {
    expect(recordText(RECORD)).toBe(deck.card.content)
    expect(readsAsCard(deck.card, { pubkey: deck.card.pubkey })).toBe(true)
    expect(() => recordText({ ...RECORD, content: RECORD.content.replace('3', '4') })).toThrow('signature')
    expect(() => recordText({ ...RECORD, kind: 1 })).toThrow('not a blueprint record')
  })

  it('writes a sound with the tags ONOSENDAI writes', () => {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/onosendai-audio.json', import.meta.url), 'utf8')) as { template: { kind: number; created_at: number; content: string; tags: string[][] } }
    const tag = (n: string): string => fx.template.tags.find((t) => t[0] === n)![1]
    const at = placeFromHex(tag('C'))
    expect(soundTemplate({
      title: 'Temple bell', about: 'Listen by the altar.', autoplay: true, loop: false, retrigger: 'auto', fade: 9, walkOnly: true,
      file: { url: tag('url'), mime: tag('m'), hash: tag('x'), originalHash: tag('ox'), size: 4096, key: tag('decryption-key'), nonce: tag('decryption-nonce') },
    }, at.position, at.plane, fx.template.created_at)).toEqual(fx.template)
    // DECK-0007 §4.1's own examples.
    expect([fadeCap(5), fadeEndCap(5)]).toEqual([27, 29])
  })

  it('seals a sound on this machine and uploads nothing', async () => {
    const tune = join(dir, 'tune.mp3')
    writeFileSync(tune, 'la')
    const r = await run('seal-sound', tune, '--type', 'audio/mpeg')
    expect(r.code, r.text).toBe(0)
    const made = JSON.parse(readFileSync(`${tune}.sound.json`, 'utf8')) as { hash: string; key: string }
    expect(existsSync(join(dir, made.hash))).toBe(true)
    expect(r.text).not.toContain(made.key)
  })

  it('the pretend relay takes no event', async () => {
    const Socket = pretendRelay([]) as new () => { onmessage: (m: { data: string }) => void; onopen: () => void; send: (s: string) => void }
    const s = new Socket()
    const answer = await new Promise<string>((done) => { s.onmessage = (m) => done(m.data); s.onopen = () => s.send(JSON.stringify(['EVENT', { id: 'x' }])) })
    expect(JSON.parse(answer)).toEqual(['OK', 'x', false, 'blocked: this relay is only pretend'])
  })
})
