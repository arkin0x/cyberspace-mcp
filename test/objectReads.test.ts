// What one read of bags takes in: each referenced object once, and no more
// from other authors than its bound, said plainly (hidden/objectReads.ts).

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { fromPayload } from 'sno-core/shards'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Agent } from '../src/agent.js'
import { bagTemplate, objectTemplateOf, unbag, type Reference } from '../src/hidden/bags.js'
import { FIRST_ASKED, InOrder, ObjectReads, READ_OBJECT_BYTES } from '../src/hidden/objectReads.js'
import { MODELS_REMEMBERED, SeenObjects } from '../src/hidden/seenObjects.js'
import { regionKeyAt } from '../src/hidden/crypto.js'
import { bytesToHex, type NostrEvent } from '../src/nostr/event.js'
import { applyPose } from 'sno-core/pose'
import { geometryOf, poseAt } from '../src/nearby.js'
import { MAX_EVENT_MESSAGE, Relays } from '../src/nostr/relays.js'
import { placeFromHex, placeOf, type Place } from '../src/space/coords.js'
import { KeyStore, type EntrySummary, type OpenedBag } from '../src/space/regionKeys.js'
import { KEY_GENERATED_BY, StateDir } from '../src/state/dir.js'
import { FakeNetwork } from './fakeRelay.js'

const now = Math.floor(Date.now() / 1000)
const sk = generateSecretKey()
const author = getPublicKey(sk)
const home = placeFromHex(getPublicKey(generateSecretKey()))
const right = (p: Place, dx: number): Place => placeOf({ ...p.position, x: p.position.x + BigInt(dx) }, p.plane)
const payload = (name: string, points = 3): string => JSON.stringify({ v: 2, name, mode: 'solid', unit: 0, vertices: Array.from({ length: points }, (_, i) => [i % 7, 0, 0]), colors: Array.from({ length: points }, () => 1), faces: [] })
const object = (d: string, points?: number, by = sk): NostrEvent => finalizeEvent({ kind: 33331, created_at: now, tags: [['d', d]], content: payload(d, points) }, by) as NostrEvent
const refTo = (ev: NostrEvent, at: Place): Reference => ['a', `33331:${ev.pubkey}:${ev.tags[0][1]}`, '', at.hex]
const h = (height: number) => regionKeyAt(home.position, height, 16)

async function bag(entries: Reference[], height: number, by = sk): Promise<NostrEvent> {
  const key = h(height)
  return finalizeEvent(await bagTemplate(entries, key.key, key.lookupId, height, now), by) as NostrEvent
}
/** A resolver over these events that counts what it is asked. */
function relay(events: NostrEvent[]): { asked: string[]; resolve: (r: Reference) => Promise<NostrEvent | null> } {
  const asked: string[] = []
  // A copy each time, as a relay's answers are.
  return { asked, resolve: async (r) => { asked.push(r[1]); const ev = events.find((e) => r[1] === e.id || r[1].endsWith(`:${e.tags[0][1]}`)); return ev ? structuredClone(ev) : null } }
}

describe('one read of bags', () => {
  it('fetches and unpacks an object once, and every entry that names it stands in its own place', async () => {
    const stone = object('stone')
    const from = relay([stone])
    const outer = await bag(Array.from({ length: 300 }, (_, i) => refTo(stone, right(home, i % 5))), 12)
    const got = await unbag(outer, h(12).key, from.resolve, undefined, 12)
    expect(got).toHaveLength(300)
    expect(from.asked).toHaveLength(1)
    expect(new Set(got.map((g) => g.shard)).size).toBe(1)
    expect(new Set(got.map((g) => g.at.x)).size).toBe(5)
  })

  it('shares a public object between bags, and opens a sealed one only with its own region\'s key', async () => {
    const stone = object('stone')
    const sealed = finalizeEvent(await objectTemplateOf(payload('sealed'), h(12).key, 'sealed', now), sk) as NostrEvent
    const from = relay([stone, sealed])
    const reads = new ObjectReads()
    const entries = [refTo(stone, home), refTo(sealed, home)]
    const low = await unbag(await bag(entries, 5), h(5).key, from.resolve, undefined, 5, reads)
    const high = await unbag(await bag(entries, 12), h(12).key, from.resolve, undefined, 12, reads)
    expect(low.map((g) => g.shard?.name)).toEqual(['stone'])
    expect(high.map((g) => g.shard?.name)).toEqual(['stone', 'sealed'])
    expect(high[0].shard).toBe(low[0].shard)
    expect(from.asked).toHaveLength(2)
  })

  it('takes in no more than its limit, asks for few at a time, and counts what it left out', async () => {
    const stones = Array.from({ length: 500 }, (_, i) => object(`stone ${i}`, 40))
    const size = JSON.stringify(stones[499]).length
    const from = relay(stones)
    const reads = new ObjectReads({ limit: size * 50 })
    const got = await unbag(await bag(stones.map((s) => refTo(s, home)), 12), h(12).key, from.resolve, undefined, 12, reads)
    expect(got.length).toBeGreaterThanOrEqual(50)
    expect(got.length).toBeLessThan(55)
    expect(reads.leftOut).toHaveLength(500 - got.length)
    // The first few tell how large they are; after that it asks for about as many as fit.
    expect(from.asked.length).toBeLessThan(got.length + FIRST_ASKED)
  })

  it('still places everything whose object is already open once the limit is reached', async () => {
    // A town of 850 placements of 40 pieces: about 33 of the pieces fit.
    const pieces = Array.from({ length: 40 }, (_, i) => object(`piece ${i}`, 400))
    const from = relay(pieces)
    const reads = new ObjectReads({ limit: JSON.stringify(pieces[39]).length * 33 + 500 })
    const placed = Array.from({ length: 850 }, (_, i) => refTo(pieces[i % 40], right(home, i)))
    const got = await unbag(await bag(placed, 12), h(12).key, from.resolve, undefined, 12, reads)
    const names = new Set(got.map((g) => g.shard?.name))
    expect(names.size).toBeGreaterThanOrEqual(33)
    // Every placement of a piece that is open is there, first to last, and only the others are left out.
    expect(got).toHaveLength(placed.filter((p) => names.has(p[1].split(':')[2])).length)
    expect(got.length).toBeGreaterThanOrEqual(33 * 21)
    expect(got.length + reads.leftOut.length).toBe(850)
    // The next bag of the read has them too, though nothing more is taken in.
    const next = await unbag(await bag([refTo(pieces[0], home), refTo(pieces[39], home)], 5), h(5).key, from.resolve, undefined, 5, reads)
    expect(next.map((g) => g.shard?.name)).toEqual(['piece 0'])
  })

  it('counts what others wrote in the reader\'s own bags, never what it wrote itself', async () => {
    const me = generateSecretKey()
    const mine = Array.from({ length: 30 }, (_, i) => object(`mine ${i}`, 40, me))
    const theirs = Array.from({ length: 30 }, (_, i) => object(`theirs ${i}`, 40))
    const reads = new ObjectReads({ own: getPublicKey(me), limit: JSON.stringify(theirs[29]).length * 5 })
    const got = await unbag(await bag([...theirs, ...mine].map((s) => refTo(s, home)), 12, me), h(12).key, relay([...mine, ...theirs]).resolve, undefined, 12, reads)
    expect(got.filter((g) => g.shard?.name.startsWith('mine'))).toHaveLength(30)
    expect(got.filter((g) => g.shard?.name.startsWith('theirs')).length).toBeLessThanOrEqual(6)
    expect(reads.leftOut.length).toBe(60 - got.length)
  })

  it('opens the agent\'s own bags first, then the operator\'s, then the smallest cube, and gives each other author a share', async () => {
    const [me, operator, near, far] = Array.from({ length: 4 }, () => generateSecretKey())
    const made = (name: string, n: number, by: Uint8Array): NostrEvent[] => Array.from({ length: n }, (_, i) => object(`${name} ${i}`, 40, by))
    // Whatever order the relays send them in: the largest cube, with more than the whole limit, comes first.
    const sets = [
      { by: far, height: 12, objects: made('far', 200, far) },
      { by: near, height: 3, objects: made('near', 10, near) },
      { by: operator, height: 12, objects: made('operator', 20, operator) },
      { by: me, height: 12, objects: made('mine', 20, me) },
    ]
    const from = relay(sets.flatMap((s) => s.objects))
    const limit = JSON.stringify(sets[0].objects[199]).length * 40
    const reads = new ObjectReads({ own: getPublicKey(me), operator: getPublicKey(operator), limit })
    const opened: Array<{ name: string; got: number; left: number }> = []
    const bags = await Promise.all(sets.map(async (s) => ({ author: getPublicKey(s.by), height: s.height, ev: await bag(s.objects.map((o) => refTo(o, home)), s.height, s.by) })))
    const order = new InOrder<(typeof bags)[number], Awaited<ReturnType<typeof unbag>>>(reads, (b) => unbag(b.ev, h(b.height).key, from.resolve, undefined, b.height, reads), (_b, items, left) => { opened.push({ name: items[0].shard!.name.split(' ')[0], got: items.length, left: left.length }) })
    await order.add(bags)
    expect(opened.map((o) => o.name)).toEqual(['mine', 'operator', 'near', 'far'])
    expect(opened.slice(0, 3).map((o) => [o.got, o.left])).toEqual([[20, 0], [20, 0], [10, 0]])
    // The last has what the others did not use, not only its share.
    expect(opened[3].got).toBeGreaterThan(25)
    expect(opened[3].got + opened[3].left).toBe(200)
    expect(reads.leftOut).toHaveLength(opened[3].left)
  })

  it('hands over every bag once, one still over the limit when it is opened again too', async () => {
    const [one, other] = [generateSecretKey(), generateSecretKey()]
    const large = Array.from({ length: 30 }, (_, i) => object(`large ${i}`, 40, one))
    const small = object('small', 40, other)
    const from = relay([...large, small])
    // The first author's bag is over its share, and over everything that is left.
    const reads = new ObjectReads({ limit: JSON.stringify(large[29]).length * 20 })
    const bags = [
      { author: getPublicKey(one), height: 12, ev: await bag(large.map((o) => refTo(o, home)), 12, one) },
      { author: getPublicKey(other), height: 12, ev: await bag([refTo(small, home)], 12, other) },
    ]
    const done: Array<[string, number, number]> = []
    const order = new InOrder<(typeof bags)[number], Awaited<ReturnType<typeof unbag>>>(reads, (b) => unbag(b.ev, h(12).key, from.resolve, undefined, 12, reads), (b, items, left) => { done.push([b.author, items.length, left.length]) })
    await order.add([bags[0]], true)
    expect(done).toEqual([])
    await order.add([bags[1]])
    expect(done.map(([a]) => a)).toEqual([getPublicKey(other), getPublicKey(one)])
    expect(done[0].slice(1)).toEqual([1, 0])
    expect(done[1][1]).toBeGreaterThan(10)
    expect(done[1][1] + done[1][2]).toBe(30)
  })

  it('asks for at most twice as many objects as the time before, however small the first ones are', async () => {
    const tiny = Array.from({ length: 400 }, (_, i) => object(`tiny ${i}`))
    const reads = new ObjectReads()
    const steps: number[] = []
    for (let from = 0; from < tiny.length;) {
      const n = reads.step(author)
      steps.push(n)
      await Promise.all(tiny.slice(from, from + n).map((o) => reads.take(o.id, author, async () => o)))
      from += n
    }
    expect(steps).toEqual([20, 40, 80, 160, 200])
  })
})

describe('what is known already', () => {
  const entry = (id: string, x: number, name: string): EntrySummary => ({ type: 'shard', eventId: id, author, at: { x: String(home.position.x + BigInt(x)), y: String(home.position.y), z: String(home.position.z) }, plane: home.plane, createdAt: now, label: name, byReference: true, object: `a:33331:${author}:${name}` })
  const noted = (entries: EntrySummary[], over: Partial<OpenedBag> = {}): OpenedBag => ({ lookupId: 'd'.repeat(64), bagId: 'a'.repeat(64), author, createdAt: now, height: 12, base: { x: '0', y: '0', z: '0' }, entries, missing: 0, riddle: '', hint: null, at: now, plane: home.plane, ...over })

  it('stays listed when a later read leaves it out, and goes when the bag no longer names it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-known-'))
    const keys = new KeyStore(StateDir.open(dir))
    const names = ['one', 'two', 'three', 'four']
    keys.noteBag(noted(names.map((n, i) => entry(n, i, n))))
    const stones = names.map((n) => object(n))
    // A newer version of the bag, which no longer holds "four", read only as far as "one".
    const now2 = keys.noteBag(noted([entry('one', 0, 'one')], { bagId: 'b'.repeat(64), createdAt: now + 1 }), [refTo(stones[1], right(home, 1)), refTo(stones[2], right(home, 2)), refTo(object('five'), right(home, 9)), refTo(object('new four'), right(home, 3))])
    expect(now2.entries.map((e) => e.label)).toEqual(['one', 'two', 'three'])
    // Nor is "four" shown for the piece that now stands where it stood.
    expect(now2).toMatchObject({ earlier: 2, leftOut: 2 })
    expect(keys.bag('d'.repeat(64), author)?.entries).toHaveLength(3)
  })

  it('render keeps a model once however many placements share it, and forgets the one longest unseen', () => {
    const model = (n: string) => fromPayload(JSON.parse(payload(n)), n)!
    const seen = new SeenObjects()
    const first = model('first'), shared = model('shared')
    seen.add('first', first)
    for (let i = 0; i < 500; i++) seen.add(`shared ${i}`, shared)
    expect(seen.get('first')).toBe(first)
    expect(seen.get('shared 0')).toBe(shared)
    expect(seen.held()).toHaveLength(2)
    for (let i = 0; i < MODELS_REMEMBERED; i++) seen.add(`other ${i}`, model(`other ${i}`))
    expect(seen.held()).toHaveLength(MODELS_REMEMBERED)
    expect(seen.get('first')).toBeUndefined()
    expect(seen.get('shared 499')).toBeUndefined()
  })

  it('a model\'s box is the box of all its points, upright on the Earth or not', () => {
    let n = 7
    const next = (m: number): number => (n = (n * 48271) % 2147483647) % m
    const vertices = Array.from({ length: 400 }, () => [next(9) - 4, next(9) - 4, next(9) - 4])
    const s = fromPayload({ v: 2, name: 'cloud', mode: 'solid', unit: 1, up: true, spin: 37, vertices, colors: vertices.map(() => 1), faces: [] }, 'cloud')!
    const flat = geometryOf(s, home.position, 1)
    expect(flat.box).toEqual({ lo: [-7.5, -7.5, -7.5], hi: [8.5, 8.5, 8.5] })
    expect(geometryOf(s, right(home, 5).position, 1)).toBe(flat)
    expect(s.up).toBe(true)
    for (const at of [home, right(home, 1_000_000_007)]) {
      const pose = poseAt(at.position, s.spin)
      const all = s.vertices.map((v) => applyPose(pose, v.p).map((x) => 0.5 + x * 2))
      const { box } = geometryOf(s, at.position, 0)
      for (let k = 0; k < 3; k++) {
        expect(box!.lo[k]).toBeCloseTo(Math.min(...all.map((p) => p[k])), 9)
        expect(box!.hi[k]).toBeCloseTo(Math.max(...all.map((p) => p[k])), 9)
      }
    }
  })

  it('an event longer than any this server reads is not parsed, whichever relay sends it', async () => {
    const network = new FakeNetwork()
    const url = 'wss://other.example'
    const log: string[] = []
    const large = finalizeEvent({ kind: 33331, created_at: now, tags: [['d', 'large']], content: 'x'.repeat(MAX_EVENT_MESSAGE) }, sk) as NostrEvent
    const follows = finalizeEvent({ kind: 3, created_at: now, tags: Array.from({ length: 5000 }, (_, i) => ['p', i.toString(16).padStart(64, '0')]), content: '' }, sk) as NostrEvent
    expect(JSON.stringify(follows).length).toBeGreaterThan(MAX_EVENT_MESSAGE)
    // One that only says so in its text is held to the limit like any other.
    const posing = finalizeEvent({ kind: 33331, created_at: now, tags: [['d', 'posing']], content: `{"kind":3,"x":"${'x'.repeat(MAX_EVENT_MESSAGE)}"}` }, sk) as NostrEvent
    network.add(url).seed(large, posing, follows, object('small'))
    const relays = new Relays({ urls: [url], signAuth: async (t) => finalizeEvent(t, sk), websocketImplementation: network.WebSocket, maxWaitMs: 2000, log: (l) => { log.push(l) } })
    const got = await relays.query({ kinds: [33331] })
    const lists = await relays.query({ kinds: [3] })
    relays.close()
    // A long follow list is read: the operator's may be one.
    expect(lists.map((e) => e.tags.length)).toEqual([5000])
    expect(got.map((e) => e.tags[0][1])).toEqual(['small'])
    expect(log.some((l) => l.includes('over what this server reads'))).toBe(true)
  })
})

describe('find, over a fake relay', () => {
  const agents: Agent[] = []
  afterAll(async () => { for (const a of agents) await a.stop() })

  it('says how many objects it left out, and still lists the rest', async () => {
    const network = new FakeNetwork()
    const url = 'wss://canonical.example'
    const canonical = network.add(url)
    const agentSk = generateSecretKey()
    const stands = placeFromHex(getPublicKey(agentSk))
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-reads-'))
    StateDir.open(dir)
    writeFileSync(join(dir, 'key'), JSON.stringify({ generatedBy: KEY_GENERATED_BY, secret: bytesToHex(agentSk), createdAt: 'test' }), { mode: 0o600 })
    const big = Array.from({ length: 80 }, (_, i) => object(`big ${i}`, 20_000))
    const fit = Math.floor(READ_OBJECT_BYTES / JSON.stringify(big[79]).length)
    expect(fit).toBeLessThan(80)
    const key = regionKeyAt(stands.position, 12, 16)
    canonical.seed(...big, finalizeEvent(await bagTemplate(big.map((b) => refTo(b, stands)), key.key, key.lookupId, 12, now), sk) as NostrEvent)
    const a = await Agent.start({
      stateDir: dir, relays: [url], capCallSeconds: 30, capSessionSeconds: 300, maxSidestepHeight: 24, allowRespawn: false, websocketImplementation: network.WebSocket, relayMaxWaitMs: 8000,
      calibration: { version: 1, at: Date.now(), fingerprint: 'test', cantorMsByHeight: { 12: 10, 14: 60, 16: 400 }, sha256PerSec: 2_000_000 },
    })
    agents.push(a)
    const r = await a.find({})
    const found = (r.data.bags as Array<{ author: string; entries: unknown[]; missing: number; leftOut?: number }>)[0]
    expect(found.author).toBe(author)
    expect(found.entries.length + (found.leftOut ?? 0)).toBe(80)
    expect(found.entries.length).toBeGreaterThan(0)
    expect(found.leftOut).toBeGreaterThan(0)
    expect(found.missing).toBe(0)
    expect(r.text).toContain(`${found.leftOut} object(s) placed by reference were left out`)
    expect(r.text).toContain('call find with a smaller max_height')
    // Nor are they all held afterwards for render: a few of these, by size, not 64 of any size.
    const kept = [...(a as unknown as { objectsSeen: SeenObjects }).objectsSeen.held()]
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.reduce((n, s) => n + s.vertices.length, 0)).toBeLessThanOrEqual(200_000)
  }, 60_000)

  it('with a hint, lists every bag that carries it, one with more than its share too, and says what to do about the rest', async () => {
    const network = new FakeNetwork()
    const url = 'wss://canonical.example'
    const canonical = network.add(url)
    const agentSk = generateSecretKey()
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-hint-'))
    StateDir.open(dir)
    writeFileSync(join(dir, 'key'), JSON.stringify({ generatedBy: KEY_GENERATED_BY, secret: bytesToHex(agentSk), createdAt: 'test' }), { mode: 0o600 })
    const key = regionKeyAt(home.position, 10, 16)
    const settings = { heightTag: true, hint: [11, 11, 11] as [number, number, number], riddle: '' }
    const hinted = async (entries: Reference[], by: Uint8Array): Promise<NostrEvent> => finalizeEvent(await bagTemplate(entries, key.key, key.lookupId, 10, now, undefined, settings, { at: home.position, plane: home.plane }), by) as NostrEvent
    const big = Array.from({ length: 80 }, (_, i) => object(`big ${i}`, 20_000))
    const others = Array.from({ length: 3 }, (_, i) => { const by = generateSecretKey(); return { by, stone: object(`stone ${i}`, 3, by) } })
    canonical.seed(...big, ...others.map((o) => o.stone), await hinted(big.map((b) => refTo(b, home)), sk), ...await Promise.all(others.map((o) => hinted([refTo(o.stone, home)], o.by))))
    const a = await Agent.start({
      stateDir: dir, relays: [url], capCallSeconds: 30, capSessionSeconds: 300, maxSidestepHeight: 24, allowRespawn: false, websocketImplementation: network.WebSocket, relayMaxWaitMs: 8000,
      calibration: { version: 1, at: Date.now(), fingerprint: 'test', cantorMsByHeight: { 12: 10, 14: 60, 16: 400 }, sha256PerSec: 2_000_000 },
    })
    agents.push(a)
    const r = await a.find({ hint: { coordinate: home.hex, heights: [11, 11, 11] } })
    const found = r.data.bags as Array<{ author: string; entries: unknown[]; leftOut?: number }>
    expect(found).toHaveLength(4)
    const large = found.find((b) => b.author === author)!
    // More than a quarter of the limit: what the three others did not use is its own.
    expect(large.entries.length).toBeGreaterThan(20)
    expect(large.entries.length + large.leftOut!).toBe(80)
    expect(r.text).toContain(`${large.leftOut} object(s) placed by reference were left out`)
    expect(r.text).toContain('call find there without a hint')
    expect(r.text).not.toContain('max_height')
  }, 60_000)
})
