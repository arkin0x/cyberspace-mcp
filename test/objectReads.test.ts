// What one read of bags takes in: each referenced object once, and no more
// from other authors than its bound, said plainly (hidden/objectReads.ts).

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Agent } from '../src/agent.js'
import { bagTemplate, objectTemplateOf, unbag, type Reference } from '../src/hidden/bags.js'
import { ObjectReads, READ_OBJECT_BYTES } from '../src/hidden/objectReads.js'
import { regionKeyAt } from '../src/hidden/crypto.js'
import { bytesToHex, type NostrEvent } from '../src/nostr/event.js'
import { placeFromHex, placeOf, type Place } from '../src/space/coords.js'
import { KEY_GENERATED_BY, StateDir } from '../src/state/dir.js'
import { FakeNetwork } from './fakeRelay.js'

const now = Math.floor(Date.now() / 1000)
const sk = generateSecretKey()
const author = getPublicKey(sk)
const home = placeFromHex(getPublicKey(generateSecretKey()))
const right = (p: Place, dx: number): Place => placeOf({ ...p.position, x: p.position.x + BigInt(dx) }, p.plane)
const payload = (name: string, points = 3): string => JSON.stringify({ v: 2, name, mode: 'solid', unit: 0, vertices: Array.from({ length: points }, (_, i) => [i % 7, 0, 0]), colors: Array.from({ length: points }, () => 1), faces: [] })
const object = (d: string, points?: number): NostrEvent => finalizeEvent({ kind: 33331, created_at: now, tags: [['d', d]], content: payload(d, points) }, sk) as NostrEvent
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

  it('takes in no more than its bound, stops asking, and counts what it left out', async () => {
    const stones = Array.from({ length: 500 }, (_, i) => object(`stone ${i}`, 40))
    const size = JSON.stringify(stones[499]).length
    const from = relay(stones)
    const reads = new ObjectReads(undefined, size * 10)
    const got = await unbag(await bag(stones.map((s) => refTo(s, home)), 12), h(12).key, from.resolve, undefined, 12, reads)
    expect(got).toHaveLength(10)
    expect(reads.leftOut).toHaveLength(490)
    expect(from.asked).toHaveLength(200)
    // The next bag of the same read gets nothing new; what is already open is there for it.
    const next = await unbag(await bag([refTo(stones[499], home)], 5), h(5).key, from.resolve, undefined, 5, reads)
    expect(next).toHaveLength(0)
    expect(from.asked).toHaveLength(200)
    expect(reads.leftOut).toHaveLength(491)
  })

  it('reads the reader\'s own bags whole, whatever others filled the read with', async () => {
    const me = generateSecretKey()
    const stones = [object('one', 40), object('two', 40)]
    const from = relay(stones)
    const reads = new ObjectReads(getPublicKey(me), 10)
    const theirs = await unbag(await bag(stones.map((s) => refTo(s, home)), 12), h(12).key, from.resolve, undefined, 12, reads)
    const mine = await unbag(await bag(stones.map((s) => refTo(s, home)), 12, me), h(12).key, from.resolve, undefined, 12, reads)
    expect(theirs).toHaveLength(0)
    expect(mine).toHaveLength(2)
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
    expect(r.text).toContain(`${found.leftOut} object(s) placed by reference in other authors' bags were left out`)
    // Nor are they all held afterwards for render: a few of these, by size, not 64 of any size.
    const kept = [...(a as unknown as { objectsSeen: Map<string, { vertices: unknown[] }> }).objectsSeen.values()]
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.reduce((n, s) => n + s.vertices.length, 0)).toBeLessThanOrEqual(200_000)
  }, 60_000)
})
