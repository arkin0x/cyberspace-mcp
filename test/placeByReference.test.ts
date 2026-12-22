// placeByReference.test.ts: a bag that would pass its cap stores what it is
// writing by reference instead, as ONOSENDAI's bagFit.ts decides (arkinox,
// 2026-12-10: the Cyber City, hundreds of pieces in one bag), and
// place_layout places a whole layout of kit pieces into one bag, signed once.
//
// Covers: the bag meter measures a bag exactly as signed; planFit moves the
// largest first and only what it must; place moves a small shard by reference
// when its bag is full, with the object ONOSENDAI would write (the inline
// payload, byte for byte); place_layout's dry run sends nothing; a layout
// past the cap goes out as objects first and the bag once, every piece opens
// again from the relay with its payload, place and turn; parts of a gibson
// are baked into the copy, refused for a piece that turns off its axis and
// for a unit that cannot carry them; a placement outside the cube refuses the
// whole call with nothing sent; references are read up to 1,024 a bag, in
// batches of 100, and none past that. Fake relays only; nothing leaves the
// process. The kit is made up here: no real kit is in this repository.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { generateSecretKey } from 'nostr-tools/pure'
import { ticksOf } from 'sno-core/shards'
import { Agent } from '../src/agent.js'
import { BAG_SAFE_BYTES, HIDDEN_KIND, bagEntries, MAX_REFERENCES_PER_BAG, OBJECT_KIND, SHARD_KIND, bagTemplate, isReference, shardInnerTemplate, unbag, type BagEntry, type Reference } from '../src/hidden/bags.js'
import { bagMeter, planFit, referenceFor, utf8Bytes, withReferences } from '../src/hidden/bagFit.js'
import { decryptForRegion, encryptForRegion, regionKeyAt } from '../src/hidden/crypto.js'
import { REFERENCE_BATCH, ReferenceBatcher } from '../src/hidden/referenceBatch.js'
import { FIRST_ASKED } from '../src/hidden/objectReads.js'
import { installKit } from '../src/kits/install.js'
import { KitLibrary } from '../src/kits/library.js'
import { kitObject, shiftModel, splitOffset, turnModel } from '../src/kits/transform.js'
import { openEntries } from '../src/placed.js'
import { createServer } from '../src/server.js'
import { validateSnoPayload } from '../src/sno.js'
import type { Calibration } from '../src/space/calibration.js'
import { positionHex } from '../src/space/coords.js'
import { bytesToHex, signEvent, type NostrEvent } from '../src/nostr/event.js'
import { KEY_GENERATED_BY, StateDir } from '../src/state/dir.js'
import { FakeNetwork, type FakeRelay } from './fakeRelay.js'

const CANONICAL = 'wss://canonical.example'
const MINE = 'wss://mine.example'
const cal: Calibration = { version: 1, at: Date.now(), fingerprint: 'test', cantorMsByHeight: { 12: 10, 14: 60, 16: 400 }, sha256PerSec: 2_000_000 }
/** 100 into its h10 cube on every axis: a layout reaching 64 either way stays in it. */
const BASE = (1n << 40n) + 100n
const ORIGIN = { x: BASE.toString(), y: BASE.toString(), z: BASE.toString(), plane: 0 }

type V = [number, number, number]

/** A unit-0 payload of `n` little triangles inside a 6-gibson box: about 49 bytes a triangle (300 is 14,609, 420 is 20,538). */
function blocks(name: string, n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const vertices: V[] = []
  const faces: V[] = []
  const colors: number[] = []
  for (let i = 0; i < n; i++) {
    const x = (i % 6) - 3, y = Math.floor(i / 6) % 6 - 3, z = Math.floor(i / 36) % 6 - 3
    vertices.push([x, y, z], [x + 1, y, z], [x, y + 1, z])
    colors.push(1 + (i % 7), 2, 3)
    faces.push([3 * i, 3 * i + 1, 3 * i + 2])
  }
  return { v: 2, name, unit: 0, mode: 'solid', vertices, colors, faces, ...extra }
}

/** A stored (uncompressed) zip of these files. */
function zipOf(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const n = Buffer.from(name)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, n, data); centrals.push(central, n)
    offset += 30 + n.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

const ROOT = mkdtempSync(join(tmpdir(), 'byref-test-'))
const KITS = join(ROOT, 'kits')
mkdirSync(KITS, { recursive: true })
const T = 'Test Town'
const piece = (id: string): string => `test-town/${id}`
{
  const files: Record<string, string> = {
    [`${piece('tower')}.json`]: JSON.stringify(blocks(`${T}: tower`, 300)),
    [`${piece('kiosk')}.json`]: JSON.stringify(blocks(`${T}: kiosk`, 200)),
    [`${piece('giant')}.json`]: JSON.stringify(blocks(`${T}: giant`, 420)),
    // Moves along x as dot lines do: a translation, so any shift keeps it.
    [`${piece('dots')}.json`]: JSON.stringify(blocks(`${T}: dots`, 12, { mode: 'points', anim: [['path', 1, 1, 0, [120, 0, 0, 999], [0, 0, 0, 1]]] })),
    // Turns about y as a ring does: a shift along y keeps its axis, across it does not.
    [`${piece('ring')}.json`]: JSON.stringify(blocks(`${T}: ring`, 12, { anim: [['turn', 'y', 1, 24, 0]] })),
    [`${piece('big-unit')}.json`]: JSON.stringify({ ...blocks(`${T}: big unit`, 4), unit: 4 }),
  }
  const pieces = Object.fromEntries(Object.keys(files).map((f) => [f.replace(/\.json$/, ''), { kind: 'decor' }]))
  writeFileSync(join(ROOT, 'test-town.zip'), zipOf({ 'kit.json': JSON.stringify({ format: 'cyberspace-kit-1', kit: 'test-town', title: T, pieces }), ...files }))
  installKit(join(ROOT, 'test-town.zip'), KITS)
}
const lib = new KitLibrary([KITS])

type Call = (name: string, args?: Record<string, unknown>) => Promise<{ text: string; data: Record<string, unknown>; isError: boolean }>
interface World { a: Agent; call: Call; canonical: FakeRelay; mine: FakeRelay }
const agents: Agent[] = []
afterAll(async () => { for (const a of agents) await a.stop() })

async function setup(objectsPerSecond = 1000): Promise<World> {
  const network = new FakeNetwork()
  const canonical = network.add(CANONICAL)
  const mine = network.add(MINE)
  const sk = generateSecretKey()
  const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-byref-'))
  StateDir.open(dir)
  writeFileSync(join(dir, 'key'), JSON.stringify({ generatedBy: KEY_GENERATED_BY, secret: bytesToHex(sk), createdAt: 'test' }), { mode: 0o600 })
  const a = await Agent.start({
    stateDir: dir, kitsDir: KITS, relays: [CANONICAL, MINE], capCallSeconds: 60, capSessionSeconds: 600, maxSidestepHeight: 24, allowRespawn: false,
    websocketImplementation: network.WebSocket, calibration: cal, relayMaxWaitMs: 1500, ordersPollMs: 0, objectsPerSecond,
  })
  agents.push(a)
  const server = createServer(a)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(clientSide)
  const call: Call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    return { text: (r.content as Array<{ text: string }>).map((c) => c.text ?? '').join('\n'), data: (r.structuredContent ?? {}) as Record<string, unknown>, isError: !!r.isError }
  }
  return { a, call, canonical, mine }
}

const region = (height: number) => regionKeyAt({ x: BASE, y: BASE, z: BASE }, height, 20)
const bagOn = (relay: FakeRelay, pubkey: string, lookupId: string): NostrEvent | undefined =>
  relay.all().filter((e) => e.kind === HIDDEN_KIND && e.pubkey === pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === lookupId)).sort((x, y) => y.created_at - x.created_at)[0]
const bagWrites = (relay: FakeRelay, pubkey: string, lookupId: string): number =>
  new Set(relay.published.filter((e) => e.kind === HIDDEN_KIND && e.pubkey === pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === lookupId)).map((e) => e.id)).size
/** What a relay holds, as a resolver: the newest at an address, or the event by id. */
const resolverOn = (relay: FakeRelay) => async (ref: Reference): Promise<NostrEvent | null> => {
  if (ref[0] === 'e') return relay.all().find((e) => e.id === ref[1]) ?? null
  const [kind, pubkey, ...rest] = ref[1].split(':')
  return relay.all().filter((e) => String(e.kind) === kind && e.pubkey === pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === rest.join(':'))).sort((x, y) => y.created_at - x.created_at)[0] ?? null
}
const signedSize = (ev: NostrEvent): number => utf8Bytes(JSON.stringify(ev))

describe('the bag meter and the plan (bagFit.ts, ONOSENDAI lib/bagFit.ts)', () => {
  const sk = generateSecretKey()
  const k = region(8)
  const at = (dz: number) => ({ x: BASE, y: BASE, z: BASE + BigInt(dz) })
  const shard = (n: number) => validateSnoPayload(blocks(`s${n}`, n)).ok ? (validateSnoPayload(blocks(`s${n}`, n)) as { shard: Parameters<typeof shardInnerTemplate>[0] }).shard : null

  it('measures a bag as signed, to the byte, without sealing it: inline shards, references, a riddle, a hint and contents tags', async () => {
    const entries: BagEntry[] = [1, 2, 3].map((i) => signEvent(shardInnerTemplate(shard(40 * i)!, at(i), 0, 1000), sk))
    entries.push(['a', `${OBJECT_KIND}:${'b'.repeat(64)}:${'c'.repeat(32)}`, 'wss://relay.example', positionHex(at(9), 0)])
    const settings = { heightTag: true, hint: [8, 9, 10] as [number, number, number], riddle: 'where the — dots run', contents: true, money: false }
    const place = { at: at(0), plane: 0 as const }
    const real = signEvent(await bagTemplate(entries, k.key, k.lookupId, 8, 2000, HIDDEN_KIND, settings, place), sk)
    expect(bagMeter(k.lookupId, 8, settings, place, 2000)(entries)).toBe(signedSize(real))
  })

  it('moves the largest of what is being written first, and no more than the bag needs', () => {
    const pk = signEvent({ kind: 1, created_at: 1, content: '', tags: [] }, sk).pubkey
    const fresh = [100, 300, 200].map((n, i) => signEvent(shardInnerTemplate(shard(n)!, at(i), 0, 1000), sk))
    const candidates = fresh.map((e, i) => referenceFor(e, pk, String(i).repeat(32), 'wss://relay.example')!)
    const measure = bagMeter(k.lookupId, 8, { heightTag: true, hint: null, riddle: '' })
    const full = measure(fresh)
    // A cap that only the largest moving out can meet: exactly one goes, the 300.
    const cap = measure(withReferences(fresh, new Map([[candidates[1].key, candidates[1]]])))
    const plan = planFit(fresh, candidates, (es) => (measure(es) > cap ? 'too big' : null))
    expect(full).toBeGreaterThan(cap)
    expect([...plan.convert.keys()]).toEqual([fresh[1].id])
    expect(plan.refusal).toBeNull()
    // Not a shard of the writer's own, or not signed: never a candidate.
    expect(referenceFor(fresh[0], 'f'.repeat(64), 'd', '')).toBeNull()
    expect(referenceFor(['a', 'x', '', ''], pk, 'd', '')).toBeNull()
    // Nothing fits: refused, with every candidate tried.
    expect(planFit(fresh, candidates, () => 'never').refusal).toBe('never')
  })
})

describe('place falls back to by reference when the bag is full (ONOSENDAI lib/bagFit.ts)', () => {
  it('a shard under 16,384 bytes into a bag near the cap goes as its own sealed kind 33331 object, the inline payload byte for byte', async () => {
    const s = await setup()
    const k = region(10)
    // Fill the agent's h10 bag with shards of 14,609 bytes, each inline, until one would take it past the cap.
    const filler = blocks('filler', 300)
    let before = null as NostrEvent | null
    let r = null as Awaited<ReturnType<Call>> | null
    let n = 0
    for (; n < 40; n++) {
      before = bagOn(s.canonical, s.a.pubkey, k.lookupId) ?? null
      r = await s.call('place', { object: { ...filler, name: `filler ${n}` }, coordinate: { ...ORIGIN, z: (BASE + 7n).toString(), x: (BASE + BigInt(n)).toString() }, height: 10 })
      expect(r.isError).toBe(false)
      if (r.text.includes('by reference')) break
    }
    expect(n).toBeGreaterThan(10)
    // Inline, a shard of 14,609 bytes takes some 20 KB of the bag as sealed (escaped, then base64).
    expect(signedSize(before!)).toBeGreaterThan(BAG_SAFE_BYTES - 21_000)
    expect(r!.text).toContain('by reference, because the bag would not hold it inline')
    const small = { ...filler, name: `filler ${n}` }
    const point = { x: BASE + BigInt(n), y: BASE, z: BASE + 7n }
    const after = bagOn(s.canonical, s.a.pubkey, k.lookupId)!
    expect(signedSize(after)).toBeLessThanOrEqual(BAG_SAFE_BYTES)
    const entries = (await openEntries(after, k.key))!
    const kept = (await openEntries(before!, k.key))!
    // Everything that stood there keeps its form and its id.
    expect(entries.slice(0, kept.length).map((e) => (isReference(e) ? e[1] : e.id))).toEqual(kept.map((e) => (isReference(e) ? e[1] : e.id)))
    const ref = entries[entries.length - 1] as Reference
    expect(isReference(ref)).toBe(true)
    expect(ref[1]).toMatch(new RegExp(`^${OBJECT_KIND}:${s.a.pubkey}:[0-9a-f]{32}$`))
    expect(ref[2]).toBe(`${CANONICAL}/`)
    expect(ref[3]).toBe(positionHex(point, 0))
    const object = (await resolverOn(s.canonical)(ref))!
    expect(r!.data.objectEventId).toBe(object.id)
    expect(object.tags.slice(0, 3).map((t) => t.slice(0, 2))).toEqual([['d', ref[1].split(':')[2]], ['alt', object.content], ['encrypted', 'aes-256-gcm']])
    expect(object.tags.find((t) => t[0] === 'encrypted')![3]).toBe('cyberspace:region')
    // What it seals is exactly what the inline entry would have carried.
    const sealed = await decryptForRegion(k.key, object.tags.find((t) => t[0] === 'encrypted')![2])
    const v = validateSnoPayload(small)
    expect(v.ok).toBe(true)
    expect(sealed).toBe(shardInnerTemplate((v as { shard: Parameters<typeof shardInnerTemplate>[0] }).shard, { x: 0n, y: 0n, z: 0n }, 0, 0).content)
    // And it opens as a find.
    const opened = await unbag(after, k.key, resolverOn(s.canonical), undefined, 10)
    expect(opened.find((h) => h.ref?.[1] === ref[1])?.shard?.name).toBe(`filler ${n}`)
  }, 120_000)
})

describe('place_layout: a layout of kit pieces into one bag, signed once', () => {
  /** 60 pieces of 10 and 15 KB: some 680 KB, far past one bag. One giant over 16,384. */
  const layout = (): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = []
    for (let i = 0; i < 60; i++) out.push({ piece: piece(i % 3 ? 'kiosk' : 'tower'), at: [(i % 10) * 8 - 40, 0, Math.floor(i / 10) * 8 - 24], turn: (i % 4) * 90 })
    out.push({ piece: piece('giant'), at: [0, 20, 0] })
    out.push({ piece: piece('dots'), at: [-8, -7.6, 4.5], turn: 90 })
    out.push({ piece: piece('ring'), at: [0, -7.7, 0] })
    return out
  }

  it('dry run: measures everything, says what goes by reference, and sends nothing', async () => {
    const s = await setup()
    const r = await s.call('place_layout', { placements: layout(), origin: ORIGIN, height: 10, build: 'test town', dry_run: true })
    expect(r.isError).toBe(false)
    expect(r.text).toMatch(/^Dry run, nothing signed was sent: 63 piece\(s\)/)
    expect(r.data.byReference).toBeGreaterThan(1)
    expect(r.data.large).toBe(1)
    expect(r.data.bagBytes as number).toBeLessThanOrEqual(BAG_SAFE_BYTES)
    expect(r.data.offGrid).toBe(2)
    expect(s.canonical.published.filter((e) => e.kind === HIDDEN_KIND || e.kind === OBJECT_KIND)).toEqual([])
    expect(s.mine.published.filter((e) => e.kind === HIDDEN_KIND || e.kind === OBJECT_KIND)).toEqual([])
  }, 60_000)

  it('places every piece: the objects first, the bag once, and each piece opens again with its payload, place and turn', async () => {
    const s = await setup()
    const k = region(10)
    const placements = layout()
    const r = await s.call('place_layout', { placements, origin: ORIGIN, height: 10, build: 'test town' })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('Placed 63 kit piece(s)')
    expect(bagWrites(s.canonical, s.a.pubkey, k.lookupId)).toBe(1)
    const bag = bagOn(s.canonical, s.a.pubkey, k.lookupId)!
    expect(signedSize(bag)).toBeLessThanOrEqual(BAG_SAFE_BYTES)
    const objects = s.canonical.all().filter((e) => e.kind === OBJECT_KIND)
    expect(objects).toHaveLength(r.data.byReference as number)
    // Every object went out before the bag that names it.
    const order = s.canonical.published.map((e) => e.id)
    for (const o of objects) expect(order.indexOf(o.id)).toBeLessThan(order.indexOf(bag.id))
    // Read back as a stranger reads it: every piece, from the relay alone.
    const opened = await unbag(bag, k.key, resolverOn(s.canonical), undefined, 10)
    expect(opened).toHaveLength(63)
    const entries = (await openEntries(bag, k.key))!
    // The largest go first: every tower (15 KB) before any kiosk (10 KB); the giant always; the small dots and ring stay inline.
    const byRef = new Map((r.data.ids as Array<{ placement: number; byReference: boolean }>).map((x) => [x.placement, x.byReference]))
    const towers = placements.map((p, i) => [p, i] as const).filter(([p]) => p.piece === piece('tower'))
    const kiosks = placements.map((p, i) => [p, i] as const).filter(([p]) => p.piece === piece('kiosk'))
    expect(towers.every(([, i]) => byRef.get(i))).toBe(true)
    expect(kiosks.some(([, i]) => byRef.get(i))).toBe(true)
    expect(kiosks.some(([, i]) => !byRef.get(i))).toBe(true)
    expect([byRef.get(60), byRef.get(61), byRef.get(62)]).toEqual([true, false, false])
    expect(opened[60].shard?.name).toBe('giant')
    for (const [i, p] of placements.entries()) {
      const at = p.at as V
      const whole = at.map((n) => Math.floor(n))
      const h = opened[i]
      expect(h.at).toEqual({ x: BASE + BigInt(whole[0]), y: BASE + BigInt(whole[1]), z: BASE + BigInt(whole[2]) })
      // The payload is the kit piece turned as asked, moved by its part of a gibson.
      const k0 = kitObject(lib, p.piece as string, { turn: p.turn as number | undefined })
      const expected = shiftModel(k0.shard, splitOffset(at, 0).ticks)
      expect(h.shard!.vertices.map(ticksOf)).toEqual(expected.vertices.map(ticksOf))
      expect(h.shard!.name).toBe(k0.shard.name)
    }
    // The dots stand at y -7.6: placed at -8 with every point 48 ticks up; turned 90 as a placed kit piece turns.
    const dots = opened[61]
    const plain = validateSnoPayload(lib.payload(lib.get(piece('dots'))))
    const turned = turnModel((plain as { shard: Parameters<typeof turnModel>[0] }).shard, 1)
    expect(dots.shard!.vertices.map(ticksOf)).toEqual(turned.vertices.map(ticksOf).map(([x, y, z]) => [x, y + 48, z + 60]))
    // Recorded under the build, with the ids placed lists.
    const build = await s.call('build', { build: 'test town' })
    expect(build.text).toContain('63')
    const ids = r.data.ids as Array<{ id: string; byReference: boolean }>
    expect(ids.filter((x) => x.byReference)).toHaveLength(objects.length)
    // A second call adds to the same bag, keeping every entry.
    const more = await s.call('place_layout', { placements: [{ piece: piece('kiosk'), at: [40, 0, 40] }], origin: ORIGIN, height: 10, build: 'test town' })
    expect(more.isError).toBe(false)
    const again = (await openEntries(bagOn(s.canonical, s.a.pubkey, k.lookupId)!, k.key))!
    expect(again).toHaveLength(64)
    expect(again.slice(0, 63)).toEqual(entries)
  }, 120_000)

  it('refuses, with nothing sent: a piece outside the cube, a turning piece moved across its axis, a fraction a big unit cannot carry', async () => {
    const s = await setup()
    const outside = await s.call('place_layout', { placements: [{ piece: piece('kiosk'), at: [0, 0, 0] }, { piece: piece('kiosk'), at: [0, 0, 2000] }], origin: ORIGIN, height: 10 })
    expect(outside.isError).toBe(true)
    expect(outside.text).toMatch(/placement 1 \(test-town\/kiosk\): it lies outside the height-10 cube/)
    const ring = await s.call('place_layout', { placements: [{ piece: piece('ring'), at: [0.5, 0, 0] }], origin: ORIGIN, height: 10 })
    expect(ring.text).toMatch(/turns about its y axis as it moves/)
    const unit = await s.call('place_layout', { placements: [{ piece: piece('big-unit'), at: [0, 0.5, 0] }], origin: ORIGIN, height: 10 })
    expect(unit.text).toMatch(/needs a piece of unit 3 or less/)
    const unknown = await s.call('place_layout', { placements: [{ piece: piece('nope'), at: [0, 0, 0] }], origin: ORIGIN, height: 10 })
    expect(unknown.isError).toBe(true)
    expect([...s.canonical.published, ...s.mine.published].filter((e) => e.kind === HIDDEN_KIND || e.kind === OBJECT_KIND)).toEqual([])
  }, 60_000)
})

describe('reading a bag of many references (ONOSENDAI MAX_REFERENCES_PER_BAG 1024, lib/references.ts)', () => {
  it('opens a bag of 1,030 references in batches of 100 per kind and author, and fetches none past 1,024', async () => {
    const sk = generateSecretKey()
    const k = region(10)
    // One sealed payload for all of them: the test is about reading, not sealing.
    const sealed = await encryptForRegion(k.key, JSON.stringify(blocks('mote', 4)))
    const objects = new Map<string, NostrEvent>()
    const refs: Reference[] = []
    for (let i = 0; i < 1030; i++) {
      const d = i.toString(16).padStart(32, '0')
      const ev = signEvent({ kind: OBJECT_KIND, created_at: 1000, content: 'hidden', tags: [['d', d], ['encrypted', 'aes-256-gcm', sealed, 'cyberspace:region']] }, sk)
      objects.set(d, ev)
      refs.push(['a', `${OBJECT_KIND}:${ev.pubkey}:${d}`, '', positionHex({ x: BASE, y: BASE, z: BASE + BigInt(i % 900) }, 0)])
    }
    const bag = signEvent(await bagTemplate(refs, k.key, k.lookupId, 10, 2000), sk)
    const filters: Array<Record<string, unknown>> = []
    const batcher = new ReferenceBatcher(async (f) => {
      filters.push(f)
      return ((f['#d'] as string[]) ?? []).map((d) => objects.get(d)!).filter(Boolean)
    })
    const opened = await unbag(bag, k.key, (r) => batcher.resolve(r), undefined, 10)
    expect(opened).toHaveLength(MAX_REFERENCES_PER_BAG)
    // Two more than the batches alone: a read asks for a few first, then at most twice as many each time (objectReads.ts step).
    expect(filters).toHaveLength(Math.ceil(MAX_REFERENCES_PER_BAG / REFERENCE_BATCH) + 2)
    expect((filters[0]['#d'] as string[]).length).toBe(FIRST_ASKED)
    for (const f of filters) {
      expect(Object.keys(f).sort()).toEqual(['#d', 'authors', 'kinds'])
      expect((f['#d'] as string[]).length).toBeLessThanOrEqual(REFERENCE_BATCH)
    }
    expect(opened[0].shard?.name).toBe('mote')
    expect(SHARD_KIND).toBe(3330)
  }, 60_000)

  it('asks for an e reference by id, and answers a reference it cannot fetch with nothing', async () => {
    const sk = generateSecretKey()
    const ev = signEvent({ kind: 1, created_at: 1, content: 'x', tags: [] }, sk)
    const asked: Array<Record<string, unknown>> = []
    const batcher = new ReferenceBatcher(async (f) => { asked.push(f); return f.ids ? [ev] : [] })
    const [byId, missing, junk] = await Promise.all([
      batcher.resolve(['e', ev.id, '', '']),
      batcher.resolve(['a', `${OBJECT_KIND}:${ev.pubkey}:none`, '', '']),
      batcher.resolve(['a', 'not an address', '', '']),
    ])
    expect(byId?.id).toBe(ev.id)
    expect(missing).toBeNull()
    expect(junk).toBeNull()
    expect(asked).toHaveLength(2)
  })
})

/**
 * grain's limits (relay.onosendai.tech, deploy/onosendai/config.yml): for
 * addressable kinds 3 a second with a burst of 8 per connection and 10 a
 * second with a burst of 20 overall, refused as grain words it (no
 * `rate-limited:` prefix). `scale` speeds the clock: 10 is ten times every
 * rate, for a city-sized run inside a test's time.
 */
function grainLimits(relay: FakeRelay, scale = 1, perConn = { rate: 3, burst: 8 }): { refusals: () => number } {
  type Bucket = { tokens: number; at: number }
  const buckets = new Map<number, Bucket>()
  const all: Bucket = { tokens: 20, at: Date.now() }
  const take = (b: Bucket, rate: number, burst: number): boolean => {
    const now = Date.now()
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) * rate * scale) / 1000)
    b.at = now
    return b.tokens >= 1
  }
  let refusals = 0
  relay.policy.refuse = (ev, conn = 0) => {
    if (ev.kind < 30000 || ev.kind >= 40000) return null
    if (!buckets.has(conn)) buckets.set(conn, { tokens: perConn.burst, at: Date.now() })
    const mine = buckets.get(conn)!
    if (!take(mine, perConn.rate, perConn.burst) || !take(all, 10, 20)) { refusals++; return 'Rate limit exceeded for category: addressable' }
    mine.tokens -= 1
    all.tokens -= 1
    return null
  }
  return { refusals: () => refusals }
}

/** A layout of `n` towers (14.6 kB each, under the 16,384 by themselves) on a grid: past the cap after about 16, the rest by reference. */
const towers = (n: number): Array<Record<string, unknown>> =>
  Array.from({ length: n }, (_, i) => ({ piece: piece('tower'), at: [(i % 20) * 6, 0, Math.floor(i / 20) * 6], turn: (i % 4) * 90 }))

/** Every object on the relay is named by the newest bag: none orphaned. */
async function orphansOn(relay: FakeRelay, a: Agent): Promise<string[]> {
  const k = region(10)
  const bag = bagOn(relay, a.pubkey, k.lookupId)
  const entries = bag ? await bagEntries(bag, k.key) : []
  const refs = new Set(entries.filter(isReference).map((r) => r[1]))
  return relay.all().filter((e) => e.kind === OBJECT_KIND && e.pubkey === a.pubkey).map((e) => `${OBJECT_KIND}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')![1]}`).filter((addr) => !refs.has(addr))
}

describe('place_layout under the canonical relay\'s rate limit (grain: addressable 3/s burst 8 per connection, 10/s burst 20 overall)', () => {
  it('paced at 2.5 a second on one connection, a layout of 30 objects goes out with no refusal, the bag once, nothing orphaned', async () => {
    const s = await setup(2.5)
    const limits = grainLimits(s.canonical)
    const t0 = Date.now()
    const r = await s.call('place_layout', { placements: towers(46), origin: ORIGIN, height: 10, build: 'paced' })
    expect(r.isError, r.text).toBe(false)
    const n = Number(r.data.byReference)
    expect(n).toBeGreaterThanOrEqual(28)
    // About n / 2.5 seconds: paced, never in a burst.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(((n - 1) / 2.5) * 1000 - 50)
    expect(limits.refusals()).toBe(0)
    expect(bagWrites(s.canonical, s.a.pubkey, region(10).lookupId)).toBe(1)
    expect(s.canonical.all().filter((e) => e.kind === OBJECT_KIND)).toHaveLength(n)
    expect(await orphansOn(s.canonical, s.a)).toEqual([])
    // One socket for everything: grain allows 30 new connections a minute.
    expect(s.canonical.connectionsOpened.length).toBeLessThanOrEqual(2)
    expect(r.text).toContain('Read back from the relays: all 46 entries open.')
  }, 60_000)

  it('a relay that rate-limits harder is waited out: the SAME signed event is sent again, never a new d, and the socket is kept', async () => {
    const s = await setup(50)
    const limits = grainLimits(s.canonical, 1, { rate: 4, burst: 3 })
    const r = await s.call('place_layout', { placements: towers(26), origin: ORIGIN, height: 10, build: 'limited' })
    expect(r.isError, r.text).toBe(false)
    expect(limits.refusals()).toBeGreaterThan(0)
    const n = Number(r.data.byReference)
    // Every d was signed once: each object the relay was asked to take, refused or not, is one event per d.
    const sentObjects = s.canonical.received.filter((m) => m[0] === 'EVENT' && (m[1] as NostrEvent).kind === OBJECT_KIND).map((m) => m[1] as NostrEvent)
    const idsByD = new Map<string, Set<string>>()
    for (const e of sentObjects) { const d = e.tags.find((t) => t[0] === 'd')![1]; if (!idsByD.has(d)) idsByD.set(d, new Set()); idsByD.get(d)!.add(e.id) }
    expect(idsByD.size).toBe(n)
    for (const ids of idsByD.values()) expect(ids.size).toBe(1)
    expect(sentObjects.length).toBeGreaterThan(n)
    expect(s.canonical.connectionsOpened.length).toBeLessThanOrEqual(2)
    expect(await orphansOn(s.canonical, s.a)).toEqual([])
    expect(bagWrites(s.canonical, s.a.pubkey, region(10).lookupId)).toBe(1)
  }, 60_000)

  it('a city-sized layout (about 390 objects) completes under grain\'s limits, ten times faster on both sides: the bag once, nothing orphaned', async () => {
    const s = await setup(25)
    const limits = grainLimits(s.canonical, 10)
    const r = await s.call('place_layout', { placements: towers(406), origin: ORIGIN, height: 10, build: 'city' })
    expect(r.isError, r.text).toBe(false)
    const n = Number(r.data.byReference)
    expect(n).toBeGreaterThanOrEqual(385)
    expect(limits.refusals()).toBe(0)
    expect(bagWrites(s.canonical, s.a.pubkey, region(10).lookupId)).toBe(1)
    expect(s.canonical.all().filter((e) => e.kind === OBJECT_KIND)).toHaveLength(n)
    expect(await orphansOn(s.canonical, s.a)).toEqual([])
    expect(s.canonical.connectionsOpened.length).toBeLessThanOrEqual(2)
    expect(r.text).toContain('Read back from the relays: all 406 entries open.')
  }, 120_000)

  it('resumes: a call stopped by a refusal names every object out by its full address, and the same layout again reuses them all; once placed, a third call places nothing', async () => {
    const s = await setup(1000)
    // Every relay stops taking objects after the 7th (any one relay taking an object is enough).
    let taken = 0
    const full = (ev: NostrEvent): string | null => (ev.kind === OBJECT_KIND && ++taken > 7 ? 'blocked: storage full' : null)
    s.canonical.policy.refuse = full
    s.mine.policy.refuse = (ev) => (ev.kind === OBJECT_KIND ? 'blocked: storage full' : null)
    const layout = towers(30)
    const first = await s.call('place_layout', { placements: layout, origin: ORIGIN, height: 10, build: 'resume' })
    expect(first.isError, first.text).toBe(true)
    const out = s.canonical.all().filter((e) => e.kind === OBJECT_KIND)
    expect(out).toHaveLength(7)
    for (const e of out) expect(first.text).toContain(`${OBJECT_KIND}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')![1]}`)
    expect(first.text).toContain('calling place_layout again with the same layout reuses every one of them')
    expect(bagOn(s.canonical, s.a.pubkey, region(10).lookupId)).toBeUndefined()
    // The relay takes events again: the same layout reuses the 7 and sends only the rest.
    s.canonical.policy.refuse = () => null
    s.mine.policy.refuse = () => null
    const second = await s.call('place_layout', { placements: layout, origin: ORIGIN, height: 10, build: 'resume' })
    expect(second.isError, second.text).toBe(false)
    expect(second.data.reused).toBe(7)
    const n = Number(second.data.byReference)
    expect(s.canonical.all().filter((e) => e.kind === OBJECT_KIND)).toHaveLength(n)
    expect(await orphansOn(s.canonical, s.a)).toEqual([])
    expect(bagWrites(s.canonical, s.a.pubkey, region(10).lookupId)).toBe(1)
    // A lost answer: the same call again places nothing twice.
    const third = await s.call('place_layout', { placements: layout, origin: ORIGIN, height: 10, build: 'resume' })
    expect(third.isError).toBe(false)
    expect(third.data.alreadyPlaced).toBe(true)
    expect(third.text).toContain('Already placed')
    expect(bagWrites(s.canonical, s.a.pubkey, region(10).lookupId)).toBe(1)
    expect(s.canonical.all().filter((e) => e.kind === OBJECT_KIND)).toHaveLength(n)
  }, 60_000)

  it('a lost lock part way names every object already out by its full address, and the error stays the lock\'s', async () => {
    const s = await setup(1000)
    const relays = s.a.relays as unknown as { beforePublish?: () => void }
    let taken = 0
    s.canonical.policy.refuse = (ev) => {
      if (ev.kind === OBJECT_KIND && ++taken === 5) relays.beforePublish = () => { throw Object.assign(new Error('this server lost its lock on the state directory'), { name: 'LockLostError' }) }
      return null
    }
    const r = await s.call('place_layout', { placements: towers(30), origin: ORIGIN, height: 10, build: 'lock' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('lost its lock')
    const out = s.canonical.all().filter((e) => e.kind === OBJECT_KIND)
    expect(out).toHaveLength(5)
    for (const e of out) expect(r.text).toContain(`${OBJECT_KIND}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')![1]}`)
  }, 60_000)
})
