// playtest.test.ts: a stranger with empty pockets walks an adventure
// (playtest.ts) by ONOSENDAI's rules, and the report names what it never
// reached; and the bug found on the way, that open_chest on someone's door
// said "0 things" and its room never appeared (DECK-0004 §3.7). Fake relays
// and throwaway keys only (hiddenWorld.ts).

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forgeKey } from '../src/hidden/chests.js'
import { regionKeyAt } from '../src/hidden/crypto.js'
import { doorMisplaced, newDoorSecret, roomBagOf, roomEntries } from '../src/hidden/doors.js'
import { lockOf } from '../src/hidden/locks.js'
import { hexToBytes, type NostrEvent } from '../src/nostr/event.js'
import type { Position } from '../src/space/coords.js'
import { FOUND_DOORS_KEPT, FOUND_DOORS_PASSED, FoundDoorStore } from '../src/hidden/doors.js'
import { ROOMS_PER_LOOK } from '../src/agent.js'
import { Hider, crate, filesOf, plus, world, xyz, type World } from './hiddenWorld.js'

const CANONICAL = 'wss://canonical.example'
/** A made-up place 1000 gibsons into its h12 cube on every axis: 8 past a multiple of 16 and of 32. */
const SITE: Position = { x: (3n << 60n) + 1000n, y: (5n << 60n) + 1000n, z: (7n << 60n) + 1000n }
const PLANE = 1
const AT = xyz(SITE, PLANE)

let w: World
afterEach(async () => { await w?.stop() })

type Row = { id: string; type: string; name: string; text?: string; state: string }
const play = (action: string, more: Record<string, unknown> = {}): ReturnType<World['call']> => w.call('playtest', { action, ...more })
const here = (d: Record<string, unknown>): Row[] => d.here as Row[]
const inside = (d: Record<string, unknown>): Row[] => d.inside as Row[]
const idOf = (rows: Row[], name: string): string => rows.find((r) => r.name === JSON.stringify(name))!.id
const never = (d: Record<string, unknown>): Array<{ type: string; label: string; why: string }> => d.neverReached as Array<{ type: string; label: string; why: string }>

/** Where the door stands from the start: inside the chest's h9 cube. */
const DOOR = { dx: -100, dy: 0, dz: 0 }

/** The adventure of the design, built by the agent with its own tools: a key, a chest it opens, a second key inside, a door, a room with a message. */
async function build(opts: { firstKey?: boolean } = {}): Promise<void> {
  w = await world([CANONICAL])
  const at = (d: { dx: number; dy: number; dz: number }): Record<string, unknown> => xyz(plus(SITE, d.dx, d.dy, d.dz), PLANE)
  const must = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = await w.call(name, args)
    expect(r.isError, r.text).toBe(false)
    return r.data
  }
  const label = { build: 'the test run' }
  await must('forge_item', { name: 'Brass Key', coordinate: at({ dx: 2, dy: 0, dz: 0 }), height: 5, ...label })
  await must('seal_chest', { name: 'Vault', lock: 'Brass Key', contents: [{ key: { name: 'Iron Key' } }, { message: 'the gate is to the right' }], coordinate: at({ dx: 5, dy: 0, dz: 0 }), height: 9, ...label })
  await must('seal_door', { name: 'Gate', lock: 'Iron Key', room_height: 4, coordinate: at(DOOR), height: 9, ...label })
  await must('hide', { contents: { message: 'you made it, cashuBexampletokenAAAAAAAAAAAA' }, coordinate: at({ ...DOOR, dy: 1 }), height: 4, ...label })
  if (opts.firstKey === false) {
    const placed = await must('build', { build: 'the test run' })
    expect(JSON.stringify(placed)).toContain('Brass Key')
    // Lost from the relay, and still in the ledger: the key the builder forgot.
    for (const [k, ev] of w.relays[0].events) if (ev.kind === 33330 && ev.tags.some((t) => t[0] === 'd' && t[1] === regionKeyAt(SITE, 5, 20).lookupId)) w.relays[0].events.delete(k)
  }
}

describe('a playtest', () => {
  it('goes all the way through: the key, the chest, the key inside, the door, and the message in the room', async () => {
    await build()
    const start = await play('start', { at: AT, build: 'the test run' })
    expect(start.isError, start.text).toBe(false)
    // The nearest first, as the app lists them; found is not held.
    expect(here(start.data).map((r) => r.name)).toEqual(['"Brass Key"', '"Vault"', '"Gate"'])
    const [key, vault, gate] = here(start.data)
    expect(vault.state).toBe('locked: needs "the Brass Key"')
    expect((await play('open', { id: vault.id })).text).toMatch(/REFUSED: .*stays shut/)

    expect((await play('take', { id: key.id })).text).toMatch(/that opens chest "Vault"/)
    const opened = await play('open', { id: vault.id })
    expect(opened.isError, opened.text).toBe(false)
    expect(inside(opened.data).map((r) => r.type)).toEqual(['key', 'message'])
    // Reading the chest is not holding what is in it.
    expect((await play('open', { id: gate.id })).isError).toBe(true)
    await play('take', { id: idOf(inside(opened.data), 'Iron Key') })

    const went = await play('go', { to: DOOR })
    expect(went.text).toContain('Went 100 gibsons')
    expect(went.data.times).toEqual([{ speed: 9, seconds: 11.1 }, { speed: 20, seconds: 5 }, { speed: 32, seconds: 3.1 }])
    const room = await play('open', { id: gate.id })
    expect(room.isError, room.text).toBe(false)
    expect(inside(room.data)[0].text).toContain('you made it')
    // A token is money: its text is not said.
    expect(room.text).not.toContain('cashuBexample')

    const status = await play('status')
    expect(status.text).toContain('stands at (-100, 0, 0) from the start')
    const end = await play('end')
    expect(end.data).toMatchObject({ finished: true, pieces: 4, neverReached: [], leftBehind: [] })
    expect(end.text).toMatch(/^FINISHED, within the limits below: the stranger reached all 4 pieces/)
    expect(end.text).toContain('NEVER JUDGED by a playtest: whether walls block the way; whether a ship fits; whether the clues are fair.')
    expect(end.text).toMatch(/opened locked door "Gate" \[[0-9a-f]{12}\] with the item "Iron Key"/)
    expect((await play('status')).text).toMatch(/No playtest is under way/)
  })

  it('without the first key it stops at the chest, and the report names the key, the chest, the door and the message', async () => {
    await build({ firstKey: false })
    const start = await play('start', { at: AT, build: 'the test run' })
    expect(here(start.data).map((r) => r.name)).toEqual(['"Vault"', '"Gate"'])
    // The agent forged both keys and holds them; the stranger does not.
    expect((await w.call('items')).text).toContain('Brass Key')
    expect((await play('status')).text).toContain('It holds nothing.')
    for (const r of here(start.data)) expect((await play('open', { id: r.id })).isError).toBe(true)
    const end = await play('end')
    expect(end.data.finished).toBe(false)
    expect(end.text).toMatch(/^NOT FINISHED: of the 4 pieces of "the test run", the stranger never reached 4:/)
    expect(never(end.data).map((n) => [n.type, n.why])).toEqual([
      ['item', 'the stranger stopped in its cube and no relay returned it: removed, moved, or not accepted by the relays'],
      ['chest', 'seen, never opened: locked: needs "the Brass Key"'],
      ['locked door', 'seen, never opened: locked: needs "the Iron Key"'],
      ['message', 'it is in the room of a door that was never opened'],
    ])
  })

  it('says where the stranger never went', async () => {
    await build()
    await play('start', { at: xyz(plus(SITE, 0, 2000), PLANE), build: 'the test run' })
    const end = await play('end')
    expect(never(end.data).map((n) => n.why)).toEqual([
      'the stranger never stopped in its h5 cube, 32 gibsons a side', 'the stranger never stopped in its h9 cube, 512 gibsons a side',
      'the stranger never stopped in its h9 cube, 512 gibsons a side', 'it is in the room of a door that was never opened',
    ])
  })

  it('refuses to take or open from the next h12 cube, as ONOSENDAI does, and allows it from anywhere in the same one', async () => {
    await build()
    const start = await play('start', { at: AT })
    const [key, vault] = here(start.data)
    // 3095 is the last gibson of the h12 cube on x.
    await play('go', { to: { dx: 3096 } })
    expect((await play('take', { id: key.id })).text).toMatch(/REFUSED: Too far away: .*same h12 cube/)
    await play('go', { to: { dx: -1 } })
    expect((await play('take', { id: key.id })).isError).toBe(false)
    await play('go', { to: { dx: 1 } })
    expect((await play('open', { id: vault.id })).text).toMatch(/REFUSED: Too far away/)
    await play('go', { to: { dx: -1 } })
    const opened = await play('open', { id: vault.id })
    expect(opened.isError, opened.text).toBe(false)
    // What a chest holds is taken where the chest is.
    await play('go', { to: { dx: 1 } })
    expect((await play('take', { id: inside(opened.data)[0].id })).text).toMatch(/Too far away: .*the chest it is in/)
    expect((await play('go', { to: xyz(SITE, 0) })).text).toMatch(/REFUSED: .*other plane/)
  })

  it('leaves the state directory byte for byte as it was, publishes nothing, and says no coordinate', async () => {
    await build()
    await new Promise((r) => setTimeout(r, 300))
    const files = filesOf(w.dir)
    const published = w.relays[0].published.length
    const received = w.relays[0].received.length
    const logged = w.log.length
    const said: string[] = []
    const step = async (action: string, more: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const r = await play(action, more)
      expect(r.isError, r.text).toBe(false)
      said.push(r.text, JSON.stringify(r.data))
      return r.data
    }
    const [key, vault, gate] = here(await step('start', { at: AT, build: 'the test run' }))
    await step('take', { id: key.id })
    await step('open', { id: vault.id })
    await step('take', { id: vault.id })
    await step('open', { id: gate.id })
    await step('look')
    await step('end')
    expect(filesOf(w.dir)).toEqual(files)
    expect(w.log.slice(logged)).toEqual([])
    expect(w.relays[0].published.length).toBe(published)
    const since = w.relays[0].received.slice(received)
    expect(since.some((m) => m[0] === 'EVENT')).toBe(false)
    expect(since.filter((m) => m[0] === 'AUTH').map((m) => (m[1] as NostrEvent).pubkey)).not.toContain(w.agent.pubkey)
    const secrets = [...w.agent.keys.items.values()].map((i) => i.secretHex)
    secrets.push(...(JSON.parse(readFileSync(join(w.dir, 'keys', 'doors.json'), 'utf8')).doors as Array<{ secret: string }>).map((d) => d.secret))
    expect(secrets.length).toBe(3)
    for (const secret of [...secrets, SITE.x.toString(), SITE.y.toString()]) expect(said.join('\n')).not.toContain(secret)
  })

  it('says what was reached too soon, against the order given', async () => {
    await build()
    // A second Iron Key, lying in the open: the chest can be skipped.
    const iron = [...w.agent.keys.items.values()].find((i) => i.name === 'Iron Key')!
    const h = new Hider(w.relays, PLANE)
    await h.bag(SITE, 8, [h.key({ name: 'Iron Key', about: '', itemPubkey: iron.itemPubkey, secretHex: iron.secretHex }, SITE)])
    const start = await play('start', { at: AT, build: 'the test run' })
    await play('take', { id: idOf(here(start.data), 'Iron Key') })
    await play('open', { id: idOf(here(start.data), 'Gate') })
    const end = await play('end', { order: ['Brass Key', 'Vault', 'Gate'] })
    expect(end.text).toContain('REACHED TOO SOON')
    expect(end.data.tooSoon).toEqual([expect.stringMatching(/^locked door "Gate" \[[0-9a-f]{12}\], at step 3, before .*"Brass Key".* \(never reached\), chest "Vault" \[[0-9a-f]{12}\] \(never reached\)$/)])
    expect(never(end.data).map((n) => n.label)).toEqual(['"Brass Key"', '"Vault"'])
  })

  it('opens what is locked to a region it stood in, and only then', async () => {
    w = await world([CANONICAL])
    const h = new Hider(w.relays, PLANE)
    const shrine = plus(SITE, 600)
    const lock = lockOf(regionKeyAt(shrine, 5, 20).key)!
    await h.bag(SITE, 9, [h.chest('Pilgrim box', lock.pubkey, [h.message('welcome back', SITE)], SITE)])
    const box = here((await play('start', { at: AT })).data)[0]
    expect((await play('open', { id: box.id })).isError).toBe(true)
    await play('go', { to: { dx: 600 } })
    const opened = await play('open', { id: box.id })
    expect(opened.text).toContain('with having stood in its h5 region')
    expect(inside(opened.data)[0].text).toBe('"welcome back"')
  })

  it('doubts itself when a relay does not answer', async () => {
    await build()
    w.relays[0].policy.silent = true
    const start = await play('start', { at: AT, build: 'the test run' })
    expect(start.text).toContain('Not every relay answered in full')
    expect((await play('end')).text).toContain('IN DOUBT, so something here may be reachable after all:')
  })
})

describe('doors, for the agent itself', () => {
  /** Someone else's key and door, with a room holding a second key and a message, and an inner door that key opens. */
  async function strangersDoor(at: Position, plane: 0 | 1): Promise<{ secrets: string[]; prize: ReturnType<typeof forgeKey> }> {
    const h = new Hider(w.relays, plane)
    const outer = forgeKey('Outer Key'), inner = forgeKey('Inner Key'), prize = forgeKey('Prize')
    const [s1, s2] = [newDoorSecret(), newDoorSecret()]
    const roomOf = (height: number, secret: string): { key: Uint8Array; lookupId: string } => {
      const r = roomBagOf({ signer: h.pubkey, at, plane, height, secret }, regionKeyAt(at, height, 20).key)
      return { key: hexToBytes(r.keyHex), lookupId: r.lookupId }
    }
    await h.bag(at, 9, [h.key(outer, at), h.chest('Front door', outer.itemPubkey, roomEntries(s1), at, 6)])
    await h.bag(at, 6, [h.key(inner, at), h.message('the hall', at), h.chest('Back door', inner.itemPubkey, roomEntries(s2), at, 4)], roomOf(6, s1))
    await h.bag(at, 4, [h.key(prize, at), h.shard(crate('altar'), at)], roomOf(4, s2))
    // Someone else who learned the room's key writes there too: a room is its door's signer's alone.
    const other = new Hider(w.relays, plane)
    await other.bag(at, 6, [other.message('graffiti', at)], roomOf(6, s1))
    return { secrets: [s1, s2, outer.secretHex, inner.secretHex, prize.secretHex], prize }
  }

  it('find opens a stranger\'s door it holds the key of, and the rooms behind it, and keeps their secrets as it keeps its own', async () => {
    w = await world([CANONICAL])
    const me = w.agent.here()
    const { secrets, prize } = await strangersDoor(me.position, me.plane)
    const found = await w.call('find')
    expect(found.text).toContain('the hall')
    expect(found.text).toContain('altar')
    expect(found.text).toContain('room bag by')
    expect(found.text).not.toContain('graffiti')
    expect(w.agent.keys.items.has(prize.itemPubkey)).toBe(true)
    // Again, from the kept secrets, and in look.
    expect((await w.call('find')).text).toContain('altar')
    const look = await w.call('look')
    expect(look.text).toMatch(/locked door \(id [0-9a-f]{12}, open to you the h6 room around it\)/)
    expect(look.text).toContain('altar')

    const file = join(w.dir, 'keys', 'found-doors.json')
    expect((JSON.parse(readFileSync(file, 'utf8')).doors as unknown[]).length).toBe(2)
    expect(statSync(file).mode & 0o077).toBe(0)
    const answers = [found, look, await w.call('open_chest', { chest: 'Front door' }), await w.call('items')]
    for (const a of answers) for (const s of secrets) expect(a.text + JSON.stringify(a.data)).not.toContain(s)
  })

  it('open_chest reads the room of a door whose key came later, and says when there is none', async () => {
    w = await world([CANONICAL])
    const me = w.agent.here()
    const h = new Hider(w.relays, me.plane)
    const key = forgeKey('Late Key')
    const secret = newDoorSecret()
    await h.bag(me.position, 9, [h.chest('Cellar', key.itemPubkey, roomEntries(secret), me.position, 5)])
    await w.call('find')
    expect((await w.call('open_chest', { chest: 'Cellar' })).text).toMatch(/REFUSED: The locked door "Cellar".*does not open for you/)
    await h.bag(me.position, 7, [h.key(key, me.position)])
    await w.call('find')
    const empty = await w.call('open_chest', { chest: 'Cellar' })
    expect(empty.text).toContain('No relay holds a bag for its room')
    const room = roomBagOf({ signer: h.pubkey, at: me.position, plane: me.plane, height: 5, secret }, regionKeyAt(me.position, 5, 20).key)
    await h.bag(me.position, 5, [h.message('dust', me.position)], { key: hexToBytes(room.keyHex), lookupId: room.lookupId })
    const opened = await w.call('open_chest', { chest: 'Cellar' })
    expect(opened.text).toContain('dust')
    expect((await w.call('take', { chest: 'Cellar' })).text).toMatch(/REFUSED: .*is a locked door/)
  })
})

describe('what a playtest may call finished', () => {
  /** A build of one message, with these beside it; walked to the end having only looked. */
  async function walked(beside: (h: Hider) => unknown[], mine: Record<string, unknown>[] = []): Promise<Awaited<ReturnType<World['call']>>> {
    w = await world([CANONICAL])
    const h = new Hider(w.relays, PLANE)
    for (const args of [{ contents: { message: 'hello' }, coordinate: AT, height: 9, build: 'small' }, ...mine]) {
      const r = await w.call('hide', args)
      expect(r.isError, r.text).toBe(false)
    }
    const things = beside(h)
    if (things.length) await h.bag(SITE, 8, things as Parameters<Hider['bag']>[2])
    const start = await play('start', { at: AT, build: 'small' })
    expect(start.isError, start.text).toBe(false)
    return play('end')
  }

  it('is finished only when nothing was left behind or unread', async () => {
    const clean = await walked(() => [])
    expect(clean.data).toMatchObject({ verdict: 'finished', finished: true })
    await w.stop()
    // Somebody else's locked chest there may be nothing to do with it, or may be the prize.
    const locked = await walked((h) => [h.chest('strongbox', forgeKey('k').itemPubkey, [], SITE)])
    expect(locked.text).toMatch(/^CAN'T TELL: /)
    expect(locked.data).toMatchObject({ verdict: 'cannot tell', finished: false })
    await w.stop()
    const unread = await walked((h) => [h.other(33399, SITE)])
    expect(unread.text).toMatch(/^CAN'T TELL: [^]*NOT READ, so not judged/)
    expect(unread.data).toMatchObject({ verdict: 'cannot tell', finished: false })
  })

  it('is not finished while a prize inside the build\'s own chest was left', async () => {
    w = await world([CANONICAL])
    const must = async (name: string, args: Record<string, unknown>): Promise<void> => { const r = await w.call(name, args); expect(r.isError, r.text).toBe(false) }
    await must('forge_item', { name: 'Tin Key', coordinate: AT, height: 9, build: 'nested' })
    await must('seal_chest', { name: 'Outer', lock: 'Tin Key', contents: [{ key: { name: 'Prize' } }], coordinate: AT, height: 9, build: 'nested' })
    const start = await play('start', { at: AT, build: 'nested' })
    await play('take', { id: idOf(here(start.data), 'Tin Key') })
    expect((await play('open', { id: idOf(here(start.data), 'Outer') })).isError).toBe(false)
    const end = await play('end')
    expect(never(end.data)).toEqual([])
    expect(end.text).toMatch(/^NOT FINISHED: the stranger reached all 2 pieces [^]*Also left behind:\n- item "Prize"/)
    expect(end.data).toMatchObject({ verdict: 'not finished', finished: false })
  })
})

describe('cancelling a playtest', () => {
  it('ends a slow step at once and puts the stranger back; a cancelled start starts nothing', async () => {
    w = await world([CANONICAL], { relayMaxWaitMs: 20_000 })
    const relay = w.relays[0]
    const act = async (input: Parameters<World['agent']['playtest']>[0], cancel = true): Promise<{ ms: number; said: string }> => {
      const stop = new AbortController()
      relay.policy.mute = cancel
      if (cancel) setTimeout(() => stop.abort(), 700)
      const t0 = performance.now()
      const said = await w.agent.playtest(input, stop.signal).then((r) => r.text, (e: Error) => e.message)
      relay.policy.mute = false
      return { ms: performance.now() - t0, said }
    }
    const start = await act({ action: 'start', at: AT as never })
    expect(start.said).toContain('Cancelled')
    expect(start.ms).toBeLessThan(5000)
    expect((await act({ action: 'status' }, false)).said).toContain('No playtest is under way')
    expect((await act({ action: 'start', at: AT as never }, false)).said).toContain('A stranger with empty pockets')
    const go = await act({ action: 'go', to: { dx: 50, dy: 0, dz: 0 } })
    expect(go.said).toContain('Cancelled')
    expect(go.ms).toBeLessThan(5000)
    expect((await act({ action: 'status' }, false)).said).toMatch(/stands at \(0, 0, 0\) from the start, after 1 step/)
    const end = await act({ action: 'end' }, false)
    expect(end.said).not.toContain('went 50')
    expect(end.said).not.toContain('IN DOUBT')
  })
})

describe('doors strangers seal to the agent', () => {
  it('cost a look a few rooms at most, and the agent\'s own finds are opened first and never pushed out', async () => {
    w = await world([CANONICAL])
    const me = w.agent.here()
    const friend = new Hider(w.relays, me.plane), crowd = new Hider(w.relays, me.plane)
    const room = async (h: Hider, name: string, height: number, says: string): Promise<unknown> => {
      const secret = newDoorSecret()
      const r = roomBagOf({ signer: h.pubkey, at: me.position, plane: me.plane, height, secret }, regionKeyAt(me.position, height, 20).key)
      await h.bag(me.position, height, [h.message(says, me.position)], { key: hexToBytes(r.keyHex), lookupId: r.lookupId })
      return h.chest(name, w.agent.pubkey, roomEntries(secret), me.position, height)
    }
    await friend.bag(me.position, 12, [await room(friend, 'Friend', 6, 'welcome in')] as Parameters<Hider['bag']>[2])
    expect((await w.call('find')).text).toContain('welcome in')
    // Forty more, each another room of the same place, all sealed to the agent.
    const doors: unknown[] = []
    for (let i = 0; i < 40; i++) doors.push(await room(crowd, `Crowd ${i}`, 5, `noise ${i}`))
    await crowd.bag(me.position, 12, doors as Parameters<Hider['bag']>[2])
    const rooms = (text: string): number => (text.match(/room bag by|noise \d+/g) ?? []).length
    const look = await w.call('look')
    expect(look.text).toContain('welcome in')
    expect(look.text).toMatch(/the rooms behind \d+ more door\(s\) by others that may open for you/)
    const kept = JSON.parse(readFileSync(join(w.dir, 'keys', 'found-doors.json'), 'utf8')).doors as Array<{ passed?: true }>
    expect(kept.filter((d) => !d.passed)).toHaveLength(1)
    expect(kept.length).toBeLessThanOrEqual(ROOMS_PER_LOOK + 1)
    expect(rooms(look.text)).toBeGreaterThan(0)
  })

  it('make room among themselves, never among those the agent opened', () => {
    let file: unknown = null
    const dir = { readJson: () => file, writeJson: (_: string, x: unknown) => { file = x } } as unknown as ConstructorParameters<typeof FoundDoorStore>[0]
    const store = new FoundDoorStore(dir)
    const door = (id: string, passed?: true): Parameters<FoundDoorStore['add']>[0] => ({ doorId: id, signer: 's', at: { x: '0', y: '0', z: '0' }, plane: 0, height: 3, secret: 'a'.repeat(64), openedAt: 1, ...(passed ? { passed } : {}) })
    store.add(door('mine'), true)
    for (let i = 0; i < FOUND_DOORS_PASSED + 50; i++) store.add(door(`p${i}`, true), true)
    expect(store.all()).toHaveLength(FOUND_DOORS_PASSED + 1)
    expect(store.byId('p0')).toBeNull()
    // Opened by the agent itself, a passed one is its own from then on.
    store.add(door('p60'), true)
    expect(store.byId('p60')?.passed).toBeUndefined()
    for (let i = 0; i < FOUND_DOORS_KEPT + 50; i++) store.add(door(`f${i}`), true)
    expect(store.all()).toHaveLength(FOUND_DOORS_KEPT)
    expect(store.byId('mine')).not.toBeNull()
    expect(store.all().some((d) => d.passed)).toBe(false)
    store.add(door('late', true), true)
    expect(store.byId('late')).toBeNull()
  })
})

describe('the rules of doors and locks', () => {
  it('drops a door that stands where a reader must not take it (DECK-0004 §3.7.1)', () => {
    const bag = { height: 6, base: { x: '64', y: '0', z: '0' } }
    const at: Position = { x: 70n, y: 1n, z: 1n }
    const door = (h: string): string[][] => [['door', h]]
    expect(doorMisplaced([], at, bag, false)).toBe(false)
    expect(doorMisplaced(door('6'), at, bag, false)).toBe(false)
    expect(doorMisplaced(door('7'), at, bag, false)).toBe(true)
    expect(doorMisplaced(door('6'), at, bag, true)).toBe(true)
    expect(doorMisplaced(door('5'), at, bag, true)).toBe(false)
    expect(doorMisplaced(door('0'), at, bag, false)).toBe(true)
    expect(doorMisplaced([['door', '3'], ['door', '3']], at, bag, false)).toBe(true)
    expect(doorMisplaced(door('5'), { ...at, x: 128n }, bag, false)).toBe(true)
  })

  it('derives a region\'s lock as ONOSENDAI does (its golden values)', () => {
    expect(lockOf(new Uint8Array(32))).toEqual({ secretHex: 'c96d86566ee73242a3db5ebafbaa1f9630736eb440e780e95863944d812c7da1', pubkey: '9bd8f9d5ab1082b816c90ba1d401ac2797742c6a169a9ae852f5d0718bf9c85d' })
    expect(lockOf(new Uint8Array(32).fill(255))).toEqual({ secretHex: '9b4b529d75599f5d68e1fb4f61aa4d2f14e133da2d298f1400eac0c2c0cb8925', pubkey: 'a5c29ad0cff7cdaf7437c84121494139781d2c6ab6efb68a1ae623c8632bebe1' })
  })
})
