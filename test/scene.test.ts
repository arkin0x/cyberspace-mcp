// scene.test.ts: the scene tool (src/scene). The drawing itself first, by its
// pixels and by what it says it saw: size and place in perspective, the fog,
// the near plane, colour, see-through faces, glow, motion, faces that flicker.
// Then the tool over MCP: things already hidden and things only planned, in
// one picture, with nothing published, held, written or said that names the
// place. Fake relays, throwaway keys and made-up shapes only.

import { Fetched } from 'sno-core/parts'
import { fromPayload, type ShardModel } from 'sno-core/shards'
import type { V3 } from 'sno-core/pose'
import { afterEach, describe, expect, it } from 'vitest'
import type { Plane } from 'cyberspace-core'
import { drawScene, type Picture, type SceneJob, type Shot } from '../src/scene/draw.js'
import { Allowance, inTurn } from '../src/scene/allowance.js'
import { Gather, SCENE_MAX_SIZE } from '../src/scene/gather.js'
import { EYE_FOG, fogShare, orbitFog, toSrgbByte, verticalFov, zoomFor } from '../src/scene/optics.js'
import { drawInThread } from '../src/scene/thread.js'
import { Held, imageTokens, SCENE_SIZES } from '../src/scene/tool.js'
import type { Hidden } from '../src/hidden/bags.js'
import { forgeKey } from '../src/hidden/chests.js'
import { regionKeyAt } from '../src/hidden/crypto.js'
import { newDoorSecret, roomEntries, roomKey, roomLookupId, type DoorStore } from '../src/hidden/doors.js'
import { QuietReader } from '../src/hidden/quietReader.js'
import { hexToBytes, nowSeconds, signEvent } from '../src/nostr/event.js'
import { placeOf, positionHex, type Position } from '../src/space/coords.js'
import { FakeNetwork } from './fakeRelay.js'
import { Hider, filesOf, keyOf, plus, world, xyz, type World } from './hiddenWorld.js'
import { decode } from './pngDecode.js'

const PALETTE = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [128, 128, 128], [255, 255, 255]]
const RED = 0, GREEN = 1, BLUE = 2, GREY = 3, WHITE = 4

/** A closed box between two corners in cyberspace axes, whole gibsons from its gibson's low corner, one colour. */
function block(name: string, lo: V3, hi: V3, color: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const vertices: number[][] = []
  for (const x of [lo[0], hi[0]]) for (const y of [lo[1], hi[1]]) for (const z of [lo[2], hi[2]]) vertices.push([x, y, 0 - z])
  // Counter-clockwise from outside, in the wire's frame.
  const quads = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]
  const faces = quads.flatMap(([a, b, c, d]) => [[a, c, b], [a, d, c]])
  return { v: 2, name, unit: 0, mode: 'solid', vertices, colors: vertices.map(() => color), faces, palette: PALETTE, origin: 'corner', constrain: 'opaque', ...extra }
}
const points = (name: string, at: V3[], color: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ v: 2, name, unit: 0, mode: 'points', vertices: at.map(([x, y, z]) => [x, y, 0 - z]), colors: at.map(() => color), faces: [], palette: PALETTE, origin: 'corner', ...extra })
const model = (payload: Record<string, unknown>): ShardModel => { const m = fromPayload(payload, 'test'); if (!m) throw new Error(`not SNO: ${String(payload.name)}`); return m }

const ORIGIN = placeOf({ x: (3n << 60n) + 1000n, y: (5n << 60n) + 1000n, z: (7n << 60n) + 1000n }, 1)
interface Drawn { p: Picture; at: (x: number, y: number) => [number, number, number]; names: string[] }

/** Draws these at offsets from an origin, on this thread: 480 by 300, a third of a laptop's screen. */
async function draw(things: Array<[Record<string, unknown>, V3]>, shot: Shot, more: Partial<SceneJob> & { cut?: number } = {}): Promise<Drawn> {
  const { cut, ...rest } = more
  const g = new Gather(ORIGIN, async () => 'not found')
  for (const [payload, at] of things) await g.planned(model(payload), at, String(payload.name), cut)
  const [p] = drawScene({ ...g.out, shots: [shot], shape: 'wide', width: 480, height: 300, time: 0, ...rest })
  return { p, at: decode(Buffer.from(p.png)).at, names: p.seen.map((s) => g.out.things[s.thing].name) }
}
/** The eye at the origin looking level toward the black sun: at [0.5, 0.875, 0.5]. */
const AHEAD: Shot = { view: 'eye', from: [0, 0, 0], yaw: 0, pitch: 0 }
/** The run of columns along a row where a channel leads. */
function run(d: Drawn, y: number, channel: number, width = 480): [number, number] {
  const on = Array.from({ length: width }, (_, x) => x).filter((x) => { const c = d.at(x, y); return c[channel] > 60 && c[channel] === Math.max(...c) && c[channel] > 2 * Math.min(...c) })
  return on.length ? [on[0], on[on.length - 1]] : [-1, -1]
}

describe('perspective', () => {
  it('puts a box ahead in the middle, as wide as its angle, and half as wide twice as far', async () => {
    // 10 wide, its near face 50 from the eye, centred on the eye's line.
    const box = block('box', [-4, -4, 0], [6, 6, 10], RED)
    const near = await draw([[box, [0, 0, 50]]], AHEAD), far = await draw([[box, [0, 0, 100]]], AHEAD)
    const [a, b] = run(near, 150, 0), [c, d] = run(far, 150, 0)
    expect(Math.abs((a + b) / 2 - 239.5 - (0.5 / 49.5) * 288)).toBeLessThan(1.5)
    // 55 degrees tall: 300 pixels show 2 tan(27.5) of depth, so 10 gibsons at 49.5 are 58.2 pixels.
    expect(b - a + 1).toBeGreaterThan(56.5); expect(b - a + 1).toBeLessThan(60)
    expect((b - a + 1) / (d - c + 1)).toBeCloseTo(99.5 / 49.5, 0)
    expect(near.names).toEqual(['box'])
    expect(near.p.seen[0].at[0]).toBeCloseTo(0.5, 1)
  })

  it('turns right with yaw, up with pitch, and looks toward what it is told to', async () => {
    const right = block('right', [0, 0, 0], [4, 4, 4], RED), up = block('up', [0, 0, 0], [4, 4, 4], GREEN)
    const things: Array<[Record<string, unknown>, V3]> = [[right, [40, 0, 0]], [up, [0, 40, 1]]]
    expect((await draw(things, { ...AHEAD, yaw: 90 })).names).toEqual(['right'])
    expect((await draw(things, { ...AHEAD, pitch: 90 })).names).toEqual(['up'])
    const at = await draw(things, { view: 'eye', from: [0, 0, 0], toward: [40, 0, 0] })
    expect(at.names).toEqual(['right'])
    expect(at.p.yaw).toBeGreaterThan(80)
    // Seen facing the black sun, +x is on the right of the picture.
    const [a] = run(await draw([[right, [10, 0, 30]]], AHEAD), 150, 0)
    expect(a).toBeGreaterThan(300)
  })

  it('draws nothing behind the eye, and cuts a floor that runs under it at the near plane', async () => {
    expect((await draw([[block('behind', [0, 0, 0], [4, 4, 4], RED), [0, 0, -20]]], AHEAD)).p.shown).toBe(0)
    const floor = await draw([[block('floor', [-40, -1, -40], [40, 0, 40], GREEN), [0, 0, 0]]], AHEAD)
    expect(floor.at(240, 290)[1]).toBeGreaterThan(150)
    expect(floor.at(240, 100)).toEqual([5, 7, 13])
  })

  it('shows the nearer of two, whichever comes first', async () => {
    const wall = block('wall', [-20, -20, 0], [20, 20, 1], BLUE), box = block('box', [-2, -2, 0], [3, 3, 1], RED)
    for (const things of [[[wall, [0, 0, 30]], [box, [0, 0, 20]]], [[box, [0, 0, 20]], [wall, [0, 0, 30]]]] as Array<Array<[Record<string, unknown>, V3]>>) {
      const d = await draw(things, AHEAD)
      expect(d.at(240, 150)[0]).toBeGreaterThan(200)
      expect(d.names).toEqual(['box', 'wall'])
    }
    const hidden = await draw([[box, [0, 0, 40]], [wall, [0, 0, 30]]], AHEAD)
    expect(hidden.names).toEqual(['wall'])
    expect(hidden.p.covered).toHaveLength(1)
  })
})

describe('the app\'s numbers', () => {
  it('opens a phone\'s lens wide and a laptop\'s to 55, and zooms out past 96 cells', () => {
    expect(verticalFov(1440, 900)).toBe(55)
    // ONOSENDAI portraitFov.ts: 77 degrees across on a screen 390 by 844.
    const tall = verticalFov(390, 844)
    expect((Math.atan(Math.tan((tall * Math.PI) / 360) * (390 / 844)) * 360) / Math.PI).toBeCloseTo(77, 6)
    expect([96, 97, 192, 193].map(zoomFor)).toEqual([0, 1, 1, 2])
  })

  it('fogs an eye from 80 gibsons to black at 300, and VIEW by its distance', async () => {
    expect([80, 190, 300].map((d) => fogShare(EYE_FOG, d))).toEqual([1, 0.5, 0])
    expect(orbitFog(26)).toEqual({ near: 79, far: 251 })
    expect(orbitFog(96)).toEqual({ near: 184, far: 496 })
    const big = block('tower', [-30, -30, 0], [30, 30, 4], WHITE)
    const shade = async (z: number): Promise<number> => (await draw([[big, [0, 0, z]]], AHEAD)).at(240, 150)[0]
    const near = await shade(60), mid = await shade(190), late = await shade(270)
    expect(near).toBeGreaterThan(245)
    // Half the light is not half the number: the screen shows it as sRGB.
    expect(Math.abs(mid - toSrgbByte(0.5 * 0.93))).toBeLessThan(6)
    expect(late).toBeLessThan(110)
    const gone = await draw([[big, [0, 0, 400]]], AHEAD)
    expect([gone.p.shown, gone.p.fogged]).toEqual([0, 1])
    expect(gone.p.foggedFrom).toBeGreaterThan(300)
    expect((await draw([[big, [0, 0, 400]]], { view: 'back', toward: [0, 0, 200], yaw: 0, pitch: 0, distance: 200 })).names).toEqual(['tower'])
  })

  it('shows a palette colour as the app does: taken as linear light, so grey 128 comes out 188', async () => {
    const d = await draw([[block('grey', [-9, -9, 0], [9, 9, 1], GREY), [0, 0, 5]]], AHEAD)
    expect(Math.abs(d.at(240, 150)[0] - 188)).toBeLessThan(2)
  })

  it('stands a player on a face under them, and floats them where there is none', async () => {
    const floor = block('floor', [-5, -2, -5], [5, 0, 5], GREY)
    const on = await draw([[floor, [0, 0, 0]]], AHEAD)
    expect(on.p.feet).toEqual({ y: 0, standing: true })
    expect(on.p.camera).toEqual([0.5, 0.875, 0.5])
    // The top of the gibson below, as when a floor is drawn from its gibson's centre; and a step up onto one inside the player's own.
    expect((await draw([[{ ...floor, origin: 'centre' }, [0, -1, 0]]], AHEAD)).p.feet).toEqual({ y: -0.5, standing: true })
    const float = await draw([[floor, [0, -3, 0]]], AHEAD)
    expect(float.p.feet).toEqual({ y: 0, standing: false })
    expect(float.p.camera[1]).toBe(0.875)
    // A walker passes through what does not hold one.
    expect((await draw([[{ ...floor, constrain: 'off' }, [0, 0, 0]]], AHEAD)).p.feet?.standing).toBe(false)
  })
})

describe('looks', () => {
  it('blends a see-through face over what is behind it, and draws nothing of one at opacity 0', async () => {
    const wall = block('wall', [-20, -20, 0], [20, 20, 1], BLUE), pane = block('pane', [-20, -20, 0], [20, 20, 0], RED, { opacity: 50, faces: [[0, 2, 6], [0, 6, 4]] })
    const both = (await draw([[wall, [0, 0, 30]], [pane, [0, 0, 20]]], AHEAD)).at(240, 150)
    expect(both[0]).toBeGreaterThan(170); expect(both[2]).toBeGreaterThan(170)
    expect((await draw([[{ ...pane, opacity: 0 }, [0, 0, 20]]], AHEAD)).p.shown).toBe(0)
  })

  it('glows round a point, and blooms round a line but never round a face', async () => {
    const dark = [5, 7, 13]
    const mote = await draw([[points('mote', [[0, 1, 0]], GREEN, { pointsize: 12, glow: ['light', 600, 80] }), [0, 0, 20]]], AHEAD)
    // Five gibsons of glow at 20 off: 3.6 gibsons out is still lit, 6 is not.
    expect(mote.at(240 + 50, 150)[1]).toBeGreaterThan(40)
    expect(mote.at(240 + 100, 150)).toEqual(dark)
    expect(mote.p.glow).toEqual({ wanted: 1, drawn: 1 })
    const rod = { v: 2, name: 'rod', unit: 0, mode: 'lines', vertices: [[-9, 1, 0], [9, 1, 0]], colors: [GREEN, GREEN], faces: [], palette: PALETTE }
    const line = await draw([[rod, [0, 0, 20]]], AHEAD)
    const rows = Array.from({ length: 300 }, (_, y) => line.at(240, y)[1])
    const middle = rows.indexOf(Math.max(...rows))
    expect(rows[middle]).toBeGreaterThan(100)
    expect(rows[middle + 3]).toBeGreaterThan(20)
    const face = await draw([[block('face', [-3, -3, 0], [3, 3, 1], GREEN), [0, 0, 60]]], AHEAD)
    const [left] = run(face, 150, 1)
    expect(face.at(left - 6, 150)).toEqual(dark)
  })

  it('draws no more of a stranger\'s glow than a visitor\'s screen has room for, and says so', async () => {
    const many = Array.from({ length: 900 }, (_, i): V3 => [(i % 30) - 15, Math.floor(i / 30) - 15, 0])
    const d = await draw([[points('swarm', many, WHITE, { glow: ['light', 30, 20] }), [0, 0, 40]]], AHEAD, { shape: 'phone', width: 390, height: 844 })
    expect(d.p.glow!.wanted).toBe(900)
    expect(d.p.glow!.drawn).toBeLessThanOrEqual(500)
  })

  it('draws a moving object where it is at the moment asked for', async () => {
    // Ten gibsons to the right, round in 8 seconds about the up axis.
    const arm = block('arm', [9, 0, -1], [11, 2, 1], RED, { anim: [['turn', 'y', 1, 8, 0]] })
    const side = async (time: number): Promise<number> => { const d = await draw([[arm, [0, 0, 40]]], AHEAD, { time }); return d.p.seen[0].at[0] }
    expect(await side(0)).toBeGreaterThan(0.55)
    expect(await side(4)).toBeLessThan(0.45)
    expect(await side(800)).toBeCloseTo(await side(0), 6)
  })

  it('cuts an object at the cube it will be sealed to', async () => {
    // The origin is 1000 into its h12 cube and 8 into its h4 cube: walls at -8 and +8.
    const long = block('long', [-40, 0, 0], [40, 3, 1], RED)
    const whole = run(await draw([[long, [0, 0, 7]]], AHEAD), 150, 0), cut = run(await draw([[long, [0, 0, 7]]], AHEAD, { cut: 4 }), 150, 0)
    expect(whole).toEqual([0, 479])
    // 7.5 gibsons right of the eye at 6.5 off is past the edge of the picture; 8.5 left is too. From farther back both ends show.
    const back: Shot = { view: 'back', toward: [0, 1, 7], yaw: 0, pitch: 0, distance: 30 }
    const [a, b] = run(await draw([[long, [0, 0, 7]]], back, { cut: 4 }), 150, 0)
    expect(cut).toEqual([0, 479])
    expect(b - a + 1).toBeGreaterThan((16 / 30) * 288 - 3); expect(b - a + 1).toBeLessThan((16 / 30) * 288 + 3)
  })
})

describe('warnings', () => {
  it('finds two colours in one plane, and not the seam of two faces that only touch', async () => {
    const wall = block('wall', [-20, -20, 0], [20, 20, 1], BLUE), sign = block('sign', [-3, -3, 0], [4, 4, 1], RED)
    const bad = await draw([[wall, [0, 0, 30]], [sign, [0, 0, 30]]], AHEAD)
    expect(bad.p.flicker).toHaveLength(1)
    expect(bad.p.flicker[0].share).toBeGreaterThan(0.005)
    const beside = await draw([[block('left', [-9, -9, 0], [0, 9, 1], RED), [0, 0, 30]], [block('right', [0, -9, 0], [9, 9, 1], BLUE), [0, 0, 30]]], AHEAD)
    expect(beside.p.flicker).toEqual([])
    // A twentieth of a gibson apart is plenty up close and too little 270 gibsons off, where the screen's depth is coarse.
    const proud = { ...sign, vertices: (sign.vertices as number[][]).map(([x, y, z]) => [x, y, z]), ticks: (sign.vertices as number[][]).map(([, , z]) => (z === 0 ? [0, 0, 6] : [0, 0, 0])) }
    expect((await draw([[wall, [0, 0, 30]], [proud, [0, 0, 30]]], AHEAD)).p.flicker).toEqual([])
    const big = (p: Record<string, unknown>): Record<string, unknown> => ({ ...p, vertices: (p.vertices as number[][]).map(([x, y, z]) => [x * 6, y * 6, z]) })
    expect((await draw([[big(wall), [0, 0, 270]], [big(proud), [0, 0, 270]]], AHEAD)).p.flicker).toHaveLength(1)
  })

  it('knows when the camera is inside a solid, and not when it is in a room', async () => {
    const rock = block('rock', [-9, -9, -9], [9, 9, 9], GREY)
    expect((await draw([[rock, [0, 0, 0]]], AHEAD)).p.inside).toHaveLength(1)
    // A room of six slabs: the eye is in its box, and in nothing.
    const slabs: Array<[V3, V3]> = [[[-9, -9, -9], [9, -8, 9]], [[-9, 8, -9], [9, 9, 9]], [[-9, -8, -9], [-8, 8, 9]], [[8, -8, -9], [9, 8, 9]], [[-8, -8, 8], [8, 8, 9]], [[-8, -8, -9], [8, 8, -8]]]
    const room = await draw(slabs.map(([lo, hi], i) => [block(`slab ${i}`, lo, hi, GREY), [0, 0, 0]]), AHEAD)
    expect(room.p.inside).toEqual([])
    expect(room.p.shown).toBeGreaterThan(0)
  })
})

// ---- limits --------------------------------------------------------------------

const AUTHOR = 'a'.repeat(64)
/** An object that places `ref` this many times, a gibson apart. */
const placing = (name: string, copies: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ v: 2, name, unit: 0, mode: 'solid', vertices: [], colors: [], faces: [], origin: 'corner', refs: [['a', `33331:${AUTHOR}:it`]], parts: Array.from({ length: copies }, (_, i) => [0, (i % 60) - 30, Math.floor(i / 60) - 30, 0, 0, 0, 0, 0]), ...extra })
/** Sheets that each fill the picture, one behind another. */
const sheets = (n: number, extra: Record<string, unknown> = {}): Record<string, unknown> => {
  const v = Array.from({ length: n }, (_, i) => [[-400, -300, -100 + (i % 100)], [400, -300, -100 + (i % 100)], [0, 500, -100 + (i % 100)]]).flat()
  return { v: 2, name: 'sheets', unit: 0, mode: 'solid', vertices: v, colors: v.map((_, i) => i % 3), faces: Array.from({ length: n }, (_, i) => [i * 3, i * 3 + 1, i * 3 + 2]), palette: PALETTE, origin: 'corner', ...extra }
}
const lamp = block('lamp', [-1, -1, 0], [2, 2, 2], WHITE)

describe('limits', () => {
  it('lets one thing have its share, then the others, then what is left', () => {
    const work = new Allowance(1000, Infinity)
    const done: string[] = []
    const cost: Record<string, number> = { heavy: 5000, light: 10, last: 10 }
    const unfinished = inTurn(['heavy', 'light', 'last'], work, 0.1, (n) => Object.keys(cost).indexOf(n), (name, from) => {
      for (let i = from; i < cost[name]; i++) { if (!work.more()) return i; work.spent++ }
      done.push(name)
      return -1
    })
    expect([done, unfinished, work.spent]).toEqual([['light', 'last'], ['heavy'], 1000])
    const late = new Allowance(1000, 0)
    expect([late.more(), late.over]).toEqual([false, true])
  })

  it('draws the rest when one object is too heavy, and names it', async () => {
    for (const extra of [{}, { opacity: 50 }]) {
      const d = await draw([[sheets(20_000, extra), [0, 0, 30]], [lamp, [0, 0, 12]]], AHEAD, { width: 960, height: 600 })
      expect(d.names).toContain('lamp')
      expect([d.p.partly, d.p.leftOut]).toEqual([[0], 0])
      expect(d.p.ms).toBeLessThan(30_000)
    }
  }, 90_000)

  it('stops at its time and hands over what it has', async () => {
    const d = await draw([[lamp, [0, 0, 12]], [sheets(3000), [0, 0, 30]]], AHEAD, { width: 960, height: 600, within: 1 })
    expect(d.p.leftOut + d.p.partly.length).toBeGreaterThan(0)
    expect(d.p.png.byteLength).toBeGreaterThan(100)
  })

  it('keeps one model for every copy of an object, and holds no more than a scene has room for', async () => {
    const g = new Gather(ORIGIN, async () => new Fetched(points('it', Array.from({ length: 400 }, (_, i): V3 => [i % 20, Math.floor(i / 20), 0]), RED), AUTHOR))
    await g.planned(model(placing('one', 300)), [0, 0, 20], 'one', undefined)
    await g.planned(model(placing('two', 300)), [0, 0, 40], 'two', undefined)
    // Read twice from two bags, the same wall is one model.
    await g.planned(model(block('wall', [0, 0, 0], [4, 4, 1], BLUE)), [0, 0, 5], 'wall', undefined)
    await g.planned(model(block('wall', [0, 0, 0], [4, 4, 1], BLUE)), [9, 0, 5], 'wall', undefined)
    expect(g.out.pieces).toHaveLength(602)
    expect(g.out.models.filter((m) => m.mode === 'points')).toHaveLength(1)
    expect(g.out.models.filter((m) => m.positions.length === 24)).toHaveLength(1)
    const big = (seed: number): ShardModel => model(points(`big ${seed}`, Array.from({ length: 150_000 }, (_, i): V3 => [(i + seed) % 90, i % 70, i % 50]), RED))
    for (let i = 0; i < 8; i++) await g.planned(big(i), [0, 0, 0], `big ${i}`, undefined)
    expect(g.notDrawn.tooHeavy).toBe(5)
    expect(g.out.models.reduce((n, m) => n + m.positions.length / 3 + m.faces.length / 3, 0)).toBeLessThanOrEqual(SCENE_MAX_SIZE)
  }, 60_000)

  it('holds the agent\'s own things whatever they weigh, then the lightest of the others', () => {
    const held = new Held()
    const thing = (name: string, corners: number): Hidden => ({ shard: { name, vertices: new Array(corners).fill(0), faces: [] }, inner: { content: name } }) as unknown as Hidden
    for (let i = 0; i < 4; i++) held.add(thing(`heavy ${i}`, 250_000 + i), false)
    held.add(thing('mine', 900_000), true)
    held.add(thing('light', 10), false)
    expect(held.inOrder().map((h) => h.shard!.name)).toEqual(['mine', 'light', 'heavy 0', 'heavy 1'])
    expect(held.dropped).toBe(2)
  })

  it('counts an object once however often it is placed, by name or letter for letter', () => {
    const shard = (): ShardModel => ({ name: 'tower', vertices: new Array(2000).fill(0), faces: [] }) as unknown as ShardModel
    const one = shard()
    for (const copy of [(): Hidden => ({ shard: one, ref: ['a', 'x'], inner: { content: '' } }) as unknown as Hidden, (): Hidden => ({ shard: shard(), inner: { content: 'the same words' } }) as unknown as Hidden]) {
      const held = new Held()
      for (let i = 0; i < 1000; i++) held.add(copy(), false)
      const town = held.inOrder()
      expect([town.length, held.dropped, new Set(town.map((h) => h.shard)).size]).toEqual([1000, 0, 1])
      // The object goes when its last copy does, and its weight with it.
      for (let i = 0; i < 6000; i++) held.add({ inner: { content: '' } } as unknown as Hidden, false)
      expect(held.inOrder().some((h) => h.shard)).toBe(false)
      expect(held.inOrder()).toHaveLength(6000)
    }
  })

  it('counts what a cut makes, not what it was made from', async () => {
    // Every one of these faces hangs out of the cube on all sides, and comes out as several.
    const [base, at]: [V3, V3] = [[0, 0, 0], [0, 0, 0]]
    const wide = { ...block('wide', base, [1, 1, 1], RED), vertices: [[-9, -5, 6], [20, 3, -6], [2, 20, -12]], colors: [RED, RED, RED], faces: Array.from({ length: 200_000 }, () => [0, 1, 2]) }
    const few = await draw([[{ ...wide, faces: [[0, 1, 2]] }, at]], { ...AHEAD, from: [4, 4, -20] }, { cut: 3 })
    expect(few.p.faces).toBeGreaterThan(2)
    const d = await draw([[wide, at], [lamp, [4, 4, 4]]], { ...AHEAD, from: [4, 4, -20] }, { cut: 3 })
    expect([d.names, d.p.leftOut]).toEqual([['lamp'], 1])
  }, 60_000)

  const empty: SceneJob = { models: [], pieces: [], things: [], shots: [AHEAD], shape: 'wide', width: 480, height: 300, time: 0 }
  const drawsAgain = async (): Promise<void> => {
    const s = await site()
    const r = await s.w.call('scene', { origin: s.origin, placed: false, layout: [{ object: lamp, at: [0, 0, 0] }], ...small })
    expect(pictures(r.data)[0].seen.map((t) => t.name)).toEqual(['lamp'])
  }

  // Node started with --max-old-space-size gives every thread that limit in place of its own.
  it.skipIf(/max[-_]old[-_]space/.test([process.env.NODE_OPTIONS, ...process.execArgv].join(' ')))('ends a drawing thread that outgrows its memory, and draws the next scene', async () => {
    const outgrows = { ...empty, things: Array.from({ length: 600_000 }, (_, i) => ({ name: `thing ${i}`, planned: false, at: [i, 0.5, 0] as V3 })) }
    await expect(drawInThread(outgrows, undefined, { heapMb: 32 })).rejects.toThrow(/memory/)
    await drawsAgain()
  }, 60_000)

  it('ends a drawing thread that is stuck, and draws the next scene', async () => {
    await expect(drawInThread(empty, undefined, { maxMs: 5 })).rejects.toThrow('longer than 0.005 s')
    await drawsAgain()
  }, 60_000)

  it('asks for what objects place in growing steps, and for no more once there is no room', async () => {
    const network = new FakeNetwork(), relay = network.add(CANONICAL)
    const a = new Hider([relay], 0)
    const words = 'x'.repeat(200_000)
    const events = Array.from({ length: 120 }, (_, i) => signEvent({ kind: 33331, created_at: nowSeconds() - 60, tags: [['d', `part ${i}`]], content: words }, a.sk))
    relay.seed(...events)
    const reader = new QuietReader({ urls: [CANONICAL], websocketImplementation: network.WebSocket, maxWaitMs: 8000, deadlineMs: 30_000 })
    const answers = await Promise.all(events.map((_, i) => reader.resolve(['a', `33331:${a.pubkey}:part ${i}`, '', ''] as unknown as Parameters<QuietReader['resolve']>[0])))
    reader.close()
    const got = answers.filter((x) => typeof x !== 'string').length
    expect(got).toBeGreaterThan(30)
    expect(answers.filter((x) => x === 'too much')).toHaveLength(120 - got)
    const asked = relay.received.filter((m) => m[0] === 'REQ').map((m) => (m[2] as { '#d': string[] })['#d'].length)
    expect(asked[0]).toBe(20)
    expect(asked.reduce((x, y) => x + y, 0)).toBeLessThan(60)
  }, 60_000)

  it('tells what no relay had from what none was asked for, and from what is too much', async () => {
    for (const [why, field] of [['not found', 'parts'], ['not asked', 'partsNotAsked'], ['too much', 'partsCut']] as const) {
      const g = new Gather(ORIGIN, async () => why)
      await g.planned(model(placing('one', 3)), [0, 0, 20], 'one', undefined)
      expect(g.notDrawn).toEqual({ parts: 0, partsNotAsked: 0, partsUnread: 0, partsCut: 0, tooHeavy: 0, boxes: {}, sounds: 0, [field]: 3 })
    }
    const g = new Gather(ORIGIN, async () => new Fetched(lamp, AUTHOR))
    await g.planned(model(placing('many', 5200)), [0, 0, 20], 'many', undefined)
    expect([g.out.pieces.length, g.notDrawn.partsCut]).toEqual([5000, 1])
  })
})

// ---- the tool ------------------------------------------------------------------

const CANONICAL = 'wss://canonical.example'
const SITE: Position = ORIGIN.position
let w: World | null = null
afterEach(async () => { await w?.stop(); w = null })

async function site(): Promise<{ w: World; plane: Plane; a: Hider; origin: Record<string, unknown> }> {
  w = await world([CANONICAL])
  const plane: Plane = w.agent.here().plane === 0 ? 1 : 0
  return { w, plane, a: new Hider(w.relays, plane), origin: xyz(SITE, plane) }
}
interface SaidPicture { seen: Array<{ name: string; planned: boolean }>; shown: number; warnings: string[] }
const pictures = (d: Record<string, unknown>): SaidPicture[] => d.pictures as SaidPicture[]
const small = { size: 'small', shots: [{ from: { dz: -30 }, yaw: 0, pitch: 0 }] }

describe('scene', () => {
  it('draws what is there and what is planned in one picture, and leaves no trace of having looked', async () => {
    const s = await site()
    await s.a.bag(SITE, 12, [s.a.shard(block('old arch', [-9, 0, 0], [-4, 9, 2], RED), SITE), s.a.message('a private line', plus(SITE, 0, 3))])
    const before = filesOf(s.w.dir), sent = s.w.relays[0].published.length, logged = s.w.log.length
    const r = await s.w.call('scene', { origin: s.origin, layout: [{ object: block('new arch', [4, 0, 0], [9, 9, 2], BLUE), at: [0, 0, 0] }], ...small })
    expect(r.isError, r.text).toBe(false)
    expect(pictures(r.data)[0].seen.map((t) => [t.name, t.planned]).sort()).toEqual([['message', false], ['new arch', true], ['old arch', false]])
    expect(r.text).toContain('"new arch" (planned)')
    expect(r.data.notDrawn).toMatchObject({ parts: 0, partsNotAsked: 0, partsCut: 0, tooHeavy: 0, boxes: { message: 1 }, sounds: 0 })
    // Nothing published, held, written or logged, and neither the place nor the message is in the answer.
    expect(s.w.relays[0].published.length).toBe(sent)
    expect(filesOf(s.w.dir)).toEqual(before)
    expect(s.w.agent.keys.bagsContaining(SITE)).toEqual([])
    const said = r.text + JSON.stringify(r.data) + s.w.log.slice(logged).join('\n')
    for (const secret of ['a private line', positionHex(SITE, s.plane), SITE.x.toString(), SITE.y.toString(), SITE.z.toString(), regionKeyAt(SITE, 12, 20).lookupId]) expect(said).not.toContain(secret)
  })

  it('leaves out what it is told to, and asks no relay for a plan drawn alone', async () => {
    const s = await site()
    const arch = s.a.shard(block('old arch', [-9, 0, 0], [-4, 9, 2], RED), SITE) as { id: string }
    await s.a.bag(SITE, 12, [arch as never])
    const gone = await s.w.call('scene', { origin: s.origin, without: [arch.id.slice(0, 12)], ...small })
    expect(pictures(gone.data)[0].shown).toBe(0)
    expect(pictures(gone.data)[0].warnings[0]).toContain('nothing is in view')
    const plan = await s.w.call('scene', { origin: s.origin, placed: false, layout: [{ object: block('plan', [0, 0, 0], [5, 5, 5], BLUE), at: [0, 0, 0] }], ...small })
    expect(pictures(plan.data)[0].seen.map((t) => t.name)).toEqual(['plan'])
    expect(plan.data.wholeRead).toBeNull()
  })

  it('says what is there that it cannot read, and which bags did not open', async () => {
    const s = await site()
    const wrong = regionKeyAt(plus(SITE, 0, 0, 1 << 14), 12, 20)
    await s.a.bag(SITE, 12, [s.a.shard(block('arch', [-9, 0, 0], [-4, 9, 2], RED), SITE), s.a.other(3345, SITE)])
    const b = new Hider(s.w.relays, s.plane)
    await b.bag(SITE, 12, [b.shard(block('sealed', [0, 0, 0], [1, 1, 1], RED), SITE)], { key: wrong.key, lookupId: regionKeyAt(SITE, 12, 20).lookupId })
    const r = await s.w.call('scene', { origin: s.origin, ...small })
    expect(r.isError, r.text).toBe(false)
    expect(r.data.placed).toMatchObject({ drawn: 1, sealed: 1 })
    expect(r.text).toContain('1 gravity well (kind 3345')
    expect(r.text).toContain('1 bag(s) here that did not open')
  })

  it('shows a room behind the agent\'s own door only with doors open', async () => {
    const s = await site()
    const secret = newDoorSecret(), lock = forgeKey('k').itemPubkey
    const key = roomKey(regionKeyAt(SITE, 6, 20).key, hexToBytes(secret))
    const me = new Hider(s.w.relays, s.plane, keyOf(s.w))
    const door = me.chest('the door', lock, roomEntries(secret), SITE, 6) as { id: string }
    await me.bag(SITE, 12, [door as never])
    const room = { key, lookupId: roomLookupId(key) }
    // In a room of 6 no door may lock another of 6.
    await me.bag(SITE, 6, [me.shard(block('treasure', [-4, 0, 0], [4, 8, 4], GREEN), plus(SITE, 0, 0, 5)), me.chest('a false door', lock, roomEntries(newDoorSecret()), plus(SITE, 3, 9, 5), 6)], room)
    // Someone who was given the secret writes in the room too: nobody reads it.
    await s.a.bag(SITE, 6, [s.a.shard(block('graffiti', [6, 0, 0], [9, 8, 4], RED), plus(SITE, 0, 0, 5))], room)
    // As seal_door keeps a door it sealed.
    ;(s.w.agent as unknown as { doors: DoorStore }).doors.add({ doorId: door.id, name: 'the door', lock, at: { x: SITE.x.toString(), y: SITE.y.toString(), z: SITE.z.toString() }, plane: s.plane, height: 6, bagHeight: 12, secret, createdAt: 1 })
    const shut = await s.w.call('scene', { origin: s.origin, ...small }), open = await s.w.call('scene', { origin: s.origin, doors: 'open', ...small })
    expect(pictures(shut.data)[0].seen.map((t) => t.name)).toEqual(['the door'])
    // Shut, no relay is asked about the room: only its owner could.
    const asked = (): number => s.w.relays[0].received.filter((m) => m[0] === 'REQ' && JSON.stringify(m).includes(roomLookupId(key))).length
    const before = asked()
    expect(before).toBeGreaterThan(0)
    await s.w.call('scene', { origin: s.origin, ...small })
    expect(asked()).toBe(before)
    const inside = pictures(open.data)[0].seen.map((t) => t.name)
    expect(inside).toContain('treasure')
    for (const name of ['graffiti', 'a false door']) expect(JSON.stringify(open.data)).not.toContain(name)
    expect(open.text).toContain('1 locked door(s) breaking the rules')
    expect(open.text + JSON.stringify(open.data)).not.toContain(secret)
  })

  it('runs one scene at a time, from before it reads', async () => {
    const s = await site()
    await s.a.bag(SITE, 12, [s.a.shard(block('arch', [-9, 0, 0], [-4, 9, 2], RED), SITE)])
    const reading = (): number => s.w.relays[0].received.filter((m) => m[0] === 'REQ' && JSON.stringify(m).includes(regionKeyAt(SITE, 12, 20).lookupId)).length
    const both = await Promise.all([s.w.call('scene', { origin: s.origin, ...small }), s.w.call('scene', { origin: s.origin, ...small })])
    expect(both.map((r) => r.isError)).toEqual([false, true])
    expect(both[1].text).toContain('A scene is already running, and one runs at a time. Wait for its answer, then ask again.')
    const once = reading()
    // A refusal, like an answer, leaves room for the next.
    expect((await s.w.call('scene', { origin: s.origin, placed: false })).text).toContain('Nothing to draw')
    expect((await s.w.call('scene', { origin: s.origin, ...small })).isError).toBe(false)
    // The one refused asked no relay anything: a call alone asks as much as the two did.
    expect(reading()).toBe(2 * once)
  })

  it('draws no door where a door may not be', async () => {
    const s = await site()
    const lock = forgeKey('k').itemPubkey, holds = roomEntries(newDoorSecret())
    await s.a.bag(SITE, 6, [s.a.chest('gate', lock, holds, SITE, 6), s.a.chest('too big', lock, holds, plus(SITE, 3), 7), s.a.chest('outside', lock, holds, plus(SITE, 0, 0, 200), 4)])
    const r = await s.w.call('scene', { origin: s.origin, ...small })
    expect(pictures(r.data)[0].seen.map((t) => t.name)).toEqual(['gate'])
    expect(r.text).toContain('2 locked door(s) breaking the rules')
  })

  it('reads no more places a minute than a survey may, and draws a plan all the same', async () => {
    const s = await site()
    const plan = { origin: s.origin, layout: [{ object: block('plan', [0, 0, 0], [5, 5, 5], BLUE), at: [0, 0, 0] }], ...small }
    ;(s.w.agent as unknown as { surveysBegun: number[] }).surveysBegun = Array.from({ length: 6 }, () => Date.now())
    expect((await s.w.call('scene', plan)).text).toContain('placed: false')
    expect((await s.w.call('scene', { ...plan, placed: false })).isError).toBe(false)
  })

  it('says when a relay did not answer, and never repeats a coordinate it could not read', async () => {
    const s = await site()
    s.w.relays[0].policy.silent = true
    const r = await s.w.call('scene', { origin: s.origin, layout: [{ object: block('plan', [0, 0, 0], [5, 5, 5], BLUE), at: [0, 0, 0] }], ...small })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain('NOT ALL THAT IS THERE WAS READ')
    const bad = await s.w.call('scene', { origin: { x: `${SITE.x}x`, y: '1', z: '1' } })
    expect(bad.isError).toBe(true)
    expect(bad.text).not.toContain(SITE.x.toString())
    expect((await s.w.call('scene', { origin: s.origin, placed: false })).text).toContain('Nothing to draw')
  })

  it('gives an approach and the whole place when no shots are asked for, at the size it says', async () => {
    const s = await site()
    const r = await s.w.agent.scene({ origin: s.origin as never, placed: false, shape: 'phone', size: 'small', layout: [{ object: block('hall', [-30, 0, 0], [30, 20, 40], RED), at: [0, 0, 0] }] })
    expect(r.images).toHaveLength(2)
    const { width, height } = decode(Buffer.from(r.images![0].data, 'base64'))
    expect([width, height]).toEqual(SCENE_SIZES.phone.small)
    expect((r.data.size as { tokensEach: number }).tokensEach).toBe(imageTokens(SCENE_SIZES.phone.small))
    for (const p of pictures(r.data)) expect(p.seen.map((t) => t.name)).toEqual(['hall'])
  })

  it('answers other tools while a scene draws, and stops at once when the caller does', async () => {
    const s = await site()
    const g = new Gather(ORIGIN, async () => 'not found')
    for (let i = 0; i < 60; i++) await g.planned(model(block(`sheet ${i}`, [-200, -200, 0], [200, 200, 1], i % 5)), [0, 0, 60 - i], `sheet ${i}`, undefined)
    const job: SceneJob = { ...g.out, shots: Array.from({ length: 4 }, () => AHEAD), shape: 'wide', width: 1440, height: 900, time: 0 }
    let done = false
    const stop = new AbortController()
    const drawing = drawInThread(job, stop.signal).then(() => { done = true }, (e: Error) => e.message)
    const r = await s.w.call('budget')
    expect(r.isError).toBe(false)
    expect(done).toBe(false)
    stop.abort()
    expect(await drawing).toBe('the scene was stopped')
  })
})
