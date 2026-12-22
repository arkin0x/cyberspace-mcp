// draw.ts: a place drawn as a player's screen shows it, on the CPU and with
// nothing but this file: true perspective from an eye or from VIEW pulled
// back, each face at its own colour, the fog, corner dots, points, lines and
// their bloom, glow, see-through objects and moving ones where they are at one
// moment (arkinox, 2026-12-21, for GAMEMASTER: "judging beauty before anyone
// sees it").
//
// Why not a browser: an agent installs this server with npm, often on a small
// machine with no graphics card. ONOSENDAI in a headless browser takes a
// gigabyte and half a minute to show one place, and it would first need the
// place to be public. Why not render.ts's rasterizer: it measures one object,
// square on, with lamps and outlines the world does not have. This one follows
// the world's own shaders instead (optics.ts has their numbers).
//
// How a picture is made, in the app's order:
//   1. objects nearest first; those past the fog or out of frame are dropped;
//   2. solid faces and lines, z-buffered, at twice the picture's size;
//   3. see-through faces, farthest object first, then corner dots and points;
//   4. halved to the picture's size, which smooths the edges;
//   5. halos, then the bloom of lines and dots, then linear light to sRGB.
//
// What stands at a place is mostly other people's, and one object can place
// thousands more. So nothing here grows with the copies of an object: they
// share its arrays, and its corners are moved to the camera in one buffer
// used over and over. And every stage has an allowance (allowance.ts) that
// its innermost loops spend, so a picture takes seconds whatever is in it.
// The double-size frame stands for the player's own screen, and widths the
// app gives in screen pixels are taken at that scale, so a picture is their
// screen made smaller, not a smaller screen.
//
// It runs on a thread (thread.ts). It knows no coordinate and no key.

import { composeRender, motionPose, newPose, phaseAt, type Motion } from 'sno-core/anim'
import { clipMesh, type Box } from 'sno-core/clip'
import type { Pose, V3 } from 'sno-core/pose'
import { encodePng } from '../png.js'
import { Allowance, inTurn } from './allowance.js'
import {
  BACKGROUND, BLOOM, CORNERS_BELOW_PX, CORNER_DISC, CORNER_OPACITY, EYE_FOG, EYE_OVER_FEET, POINT_DISC, POINT_MIN_PX, SCREENS,
  BOX_BELOW_PX, cameraNear, distanceShare, facingShare, fogShare, headlampReach, orbitFog, smoothstep, toSrgbByte, verticalFov, zoomFor, type Disc, type Fog, type Shape,
} from './optics.js'
import type { SceneModel, SceneModels, ScenePiece } from './model.js'

/** What one picture's solid faces and opaque lines may cost, in double-size pixels tried: a few seconds of drawing. */
export const SCENE_MAX_WORK = 350_000_000
/** What a face costs before its pixels: a picture holds a million small ones. render's 100,000 is for one object; a real city of kit pieces has more. */
const FACE_WORK = 250
/** ... and one that is behind the camera. */
const PASSED_WORK = 60
/** The same for see-through objects, and for dots, whose pixels are dearer. */
const GLASS_MAX_WORK = 200_000_000
const DOTS_MAX_WORK = 200_000_000
/** ... and what a pixel costs where two faces meet at one depth. */
const TOGETHER_WORK = 8
const LINE_WORK = 150
const DOT_WORK = 60
const DOT_PIXEL_WORK = 8
/** Halo pixels one picture draws at most, at the picture's size. */
const HALO_MAX_WORK = 40_000_000
/** Glowing points looked at to share the glow out. */
const HALO_MAX_POINTS = 20_000_000
/** The part of a stage one thing gets before all the others have had their turn. */
const THING_SHARE = 1 / 32
/** ... of the see-through ones, whose order shows: heavy enough to wait is rare. */
const GLASS_SHARE = 1 / 8
/** Corners a scene's objects may have between them once cut at their cubes, counted as they are made: each cut one is a shape of its own, and a cut face is up to seven. */
const SCENE_MAX_CUT = 1_500_000
/** Faces cut at a time, between looks at how many corners that made. */
const FACES_CUT = 4096
/** Points measured one by one to find how far turned objects reach; past it, the turned box of the object does. */
const SCENE_MAX_MEASURED = 5_000_000
/** Faces one picture looks at to say whether the camera stands on, in or against something. */
const PROBE_MAX_FACES = 2_000_000
/** Pairs of pieces the flicker check keeps count of. */
const FLICKER_MAX_PAIRS = 20_000
/** How long a job may draw, ms, shared out between its pictures; what is not drawn by then is left out. */
export const SCENE_DRAW_MS = 30_000
/** The frame's faces remember what they belong to in arrays this long, grown as needed. */
const FACES_AT_FIRST = 16_384
/** The frame is drawn this many times the picture's size on each axis. */
const SS = 2
/** How many things a picture's list names. */
const THINGS_NAMED = 14

/** Where to look from. All gibsons from the scene's origin, cyberspace axes. */
export interface Shot {
  view: 'eye' | 'back'
  /** eye: the gibson the player is in. */
  from?: V3
  /** What to look at. back: what VIEW is centred on; default, the middle of everything. */
  toward?: V3
  /** Which way the camera looks, degrees: 0 toward the black sun, 90 to the right of it. */
  yaw?: number
  /** Degrees up. */
  pitch?: number
  /** back: how far the camera stands from what it looks at; default, as far as shows everything. */
  distance?: number
  /** eye, in place of `from`: walking up to the place from the side away from the black sun, far enough off to see it whole. */
  approach?: true
}

export interface SceneJob extends SceneModels {
  shots: Shot[]
  shape: Shape
  /** The picture's size in pixels. */
  width: number
  height: number
  /** Unix seconds: the moment moving objects are drawn at. */
  time: number
  /** Ms to draw for; default SCENE_DRAW_MS. */
  within?: number
}

export interface SeenThing {
  thing: number
  /** Its share of the picture, 0 to 1. */
  share: number
  /** From the camera to its middle, gibsons. */
  distance: number
  /** Where in the picture it is: shares of the way across and down. */
  at: [number, number]
}

export interface Picture {
  png: Uint8Array
  view: 'eye' | 'back'
  /** The camera, gibsons from the scene's origin, cyberspace axes. */
  camera: V3
  yaw: number
  pitch: number
  /** Angles of view, degrees. */
  across: number
  tall: number
  /** Where the fog begins and is black, gibsons from the camera. */
  fog: Fog
  /** back: gibsons to what it looks at. */
  distance?: number
  /** eye: standing on something (its height over the origin), or floating. */
  feet?: { y: number; standing: boolean }
  /** The largest things in view, nearest first. */
  seen: SeenThing[]
  /** How many things show at all. */
  shown: number
  /** Things that would be in frame, but every part is past the fog. */
  fogged: number
  /** How far the nearest of those is, gibsons. */
  foggedFrom?: number
  /** Things in frame and near enough, wholly behind others (or too small to show). */
  covered: number[]
  /** Things none of which is drawn, for the limits. */
  leftOut: number
  /** Things drawn only in part, for the limits. */
  partly: number[]
  /** True when there were too many faces near the camera to say whether it is inside something. */
  unchecked?: true
  /** Points whose glow a visitor's screen will not draw, out of all in view. */
  glow?: { wanted: number; drawn: number }
  /** Things the camera is inside of. */
  inside: number[]
  /** A face this near the eye, gibsons, when one is nearer than a player's eye is ever let. */
  tooNear?: number
  /** Pairs of things with faces in one plane that will flicker there, and how much of the picture they spoil. */
  flicker: Array<{ a: number; b: number; share: number }>
  /** The share of the picture anything covers. */
  filled: number
  faces: number
  ms: number
}

type Mat = number[] | Float64Array

/** c = a b, 4x4, column-major. */
function mul4(a: Mat, b: Mat): number[] {
  const o = new Array<number>(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
  return o
}

/** A pose as a turn in the render frame (ONOSENDAI src/lib/pose.ts renderPose). */
function poseMatrix(p: Pose): number[] {
  const f = [1, 1, -1]
  const m = (j: number, i: number): number => f[j] * p[i * 3 + j] * f[i]
  return [m(0, 0), m(1, 0), m(2, 0), 0, m(0, 1), m(1, 1), m(2, 1), 0, m(0, 2), m(1, 2), m(2, 2), 0, 0, 0, 0, 1]
}

function motionMatrix(motions: readonly Motion[], time: number): number[] | null {
  if (motions.length === 0) return null
  const out = new Array<number>(16)
  composeRender(motions.map((m) => motionPose(m, phaseAt(m, time), newPose())), motions.length, out)
  return out
}

/** Where a piece stands: its model's units to render-frame gibsons. The object's motion comes first, then what places it, then its stand on the Earth (DECK-0003 1.14, 1.10, 1.7). */
function pieceMatrix(piece: ScenePiece, models: readonly SceneModel[], time: number): number[] {
  let m = motionMatrix(models[piece.model].motions, time)
  for (const link of piece.links) {
    m = m ? mul4(link.matrix, m) : link.matrix
    const carried = motionMatrix(models[link.parent].motions, time)
    if (carried) m = mul4(carried, m)
  }
  if (piece.pose) m = m ? mul4(poseMatrix(piece.pose), m) : poseMatrix(piece.pose)
  const k = piece.scale
  const [x, y, z] = piece.at
  const stand = [k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, x, y, -z, 1]
  return m ? mul4(stand, m) : stand
}

/** Corner dots or points, one to a place, saying how many they are in place of (ONOSENDAI src/scene/stackedDots.ts). */
interface Dots { positions: Float32Array; colors: Float32Array; stacks: Float32Array | null }

function stackDots(positions: Float32Array, colors: Float32Array, colorOf: (i: number) => number, order: ArrayLike<number> | null): Dots {
  const n = order ? order.length : positions.length / 3
  const slots = slotsFor(n)
  const first = new Uint32Array(n), stacks = new Float32Array(n), sum = new Float64Array(n * 3)
  let count = 0
  for (let i = 0; i < n; i++) {
    const v = (order ? order[i] : i) * 3
    // + 0: a corner at -0 is at 0.
    const x = positions[v] + 0, y = positions[v + 1] + 0, z = positions[v + 2] + 0
    HASHED[0] = x; HASHED[1] = y; HASHED[2] = z
    let at = mix(mix(HASHED_BITS[0], HASHED_BITS[1]), HASHED_BITS[2]) & (slots.length - 1)
    let s = slots[at]
    while (s >= 0 && (positions[first[s] * 3] !== x || positions[first[s] * 3 + 1] !== y || positions[first[s] * 3 + 2] !== z)) { at = (at + 1) & (slots.length - 1); s = slots[at] }
    if (s < 0) { s = slots[at] = count++; first[s] = v / 3 }
    const c = colorOf(i) * 3
    stacks[s]++
    for (let k = 0; k < 3; k++) sum[s * 3 + k] += colors[c + k]
  }
  const out: Dots = { positions: new Float32Array(count * 3), colors: new Float32Array(count * 3), stacks: stacks.slice(0, count) }
  for (let s = 0; s < count; s++) for (let k = 0; k < 3; k++) { out.positions[s * 3 + k] = positions[first[s] * 3 + k]; out.colors[s * 3 + k] = sum[s * 3 + k] / stacks[s] }
  return out
}

const HASHED = new Float32Array(3), HASHED_BITS = new Int32Array(HASHED.buffer)
/** Odd numbers nobody knows beforehand, so nobody can write an object whose corners all fall in one slot. */
const [ODD_A, ODD_B] = [0, 1].map(() => (Math.random() * 2 ** 32) | 1)
const mix = (a: number, b: number): number => { const h = Math.imul(a ^ (a >>> 15), ODD_A) ^ Math.imul(b ^ (b >>> 13), ODD_B); return h ^ (h >>> 16) }
/** An empty table with room for `n`, a power of two long: -1 is free. */
const slotsFor = (n: number): Int32Array => new Int32Array(2 ** Math.ceil(Math.log2(Math.max(4, n * 2)))).fill(-1)

/** A piece ready to draw: a shape, and the matrix that stands it in the world. */
interface Solid {
  piece: ScenePiece
  model: SceneModel
  matrix: number[]
  positions: Float32Array
  colors: Float32Array
  faces: ArrayLike<number>
  faceColors: Float32Array | null
  /** Its middle and how far it reaches, render-frame gibsons, glow included. */
  centre: V3
  radius: number
  /** The box of its points, render frame. */
  lo: V3
  hi: V3
  /** Whether the app draws it as its box once it is a few pixels across. */
  boxable: boolean
}

const apply = (m: Mat, x: number, y: number, z: number): V3 => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const len = (v: V3): number => Math.hypot(v[0], v[1], v[2])
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
/** Between cyberspace's axes and the render frame: z negated, never -0. */
export const flip = (v: V3): V3 => [v[0], v[1], 0 - v[2]]

interface Bounds { lo: V3; hi: V3 }

/** The box of some points moved by a matrix, or as they are. */
function boxOf(p: Float32Array, m: Mat | null): Bounds | null {
  if (p.length === 0) return null
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = m ? m[k] * p[i] + m[4 + k] * p[i + 1] + m[8 + k] * p[i + 2] + m[12 + k] : p[i + k]
    if (v < lo[k]) lo[k] = v
    if (v > hi[k]) hi[k] = v
  }
  return { lo, hi }
}

const ownBoxes = new WeakMap<Float32Array, Bounds>()
/** The box of a model stood in the world. Its own box turned by quarters is exact, and most are; a model turned otherwise is measured point by point while `left` lasts, and past that its own box turned holds it. */
function boxIn(positions: Float32Array, m: Mat, measured: { left: number }): Bounds | null {
  let own = ownBoxes.get(positions)
  if (!own) {
    const box = boxOf(positions, null)
    if (!box) return null
    ownBoxes.set(positions, (own = box))
  }
  const tiny = 1e-9 * scaleOf(m)
  const square = [0, 1, 2].every((k) => [m[k], m[4 + k], m[8 + k]].filter((v) => Math.abs(v) > tiny).length <= 1)
  if (!square && measured.left >= positions.length / 3) {
    measured.left -= positions.length / 3
    return boxOf(positions, m)
  }
  const { lo, hi } = own
  return boxOf(Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7].flatMap((n) => [n & 4 ? hi[0] : lo[0], n & 2 ? hi[1] : lo[1], n & 1 ? hi[2] : lo[2]])), m)
}

/** Every piece stood in the world at this moment, cut at the cube it is sealed to. Pieces that draw nothing are dropped. `short` gets the things there was no room or time to stand. */
function standAll(job: SceneJob, deadline: number, short: Set<number>): Solid[] {
  const out: Solid[] = []
  const measured = { left: SCENE_MAX_MEASURED }
  let cuts = SCENE_MAX_CUT
  /** How many pieces each thing is: one that places others keeps its own form. */
  const made = new Map<number, number>()
  for (const piece of job.pieces) made.set(piece.thing, (made.get(piece.thing) ?? 0) + 1)
  for (const piece of job.pieces) {
    const model = job.models[piece.model]
    if (model.opacity === 0 && !model.glow) continue
    if (performance.now() > deadline) { short.add(piece.thing); continue }
    let matrix = pieceMatrix(piece, job.models, job.time)
    let { positions, colors, faceColors } = model
    let faces: ArrayLike<number> = model.faces
    let box = boxIn(positions, matrix, measured)
    if (!box) continue
    if (piece.clip) {
      const walls: Box = { min: [piece.clip.lo[0], piece.clip.lo[1], 0 - piece.clip.hi[2]], max: [piece.clip.hi[0], piece.clip.hi[1], 0 - piece.clip.lo[2]] }
      if ([0, 1, 2].some((k) => box!.hi[k] < walls.min[k] || box!.lo[k] > walls.max[k])) continue
      if ([0, 1, 2].some((k) => box!.lo[k] < walls.min[k] || box!.hi[k] > walls.max[k])) {
        // Weighed before it is made: an object that hangs out of its cube is a new shape wherever it stands.
        const corners = model.faces.length || positions.length / 3
        if (corners > cuts) { short.add(piece.thing); continue }
        const cut = cutAt(model, matrix, walls, cuts)
        cuts -= Math.max(corners, cut?.index.length ?? 0)
        if (!cut) { short.add(piece.thing); continue }
        positions = cut.positions; colors = cut.colors; faces = cut.index; faceColors = null; matrix = IDENTITY
        box = boxOf(positions, matrix)
        if (!box) continue
      }
    }
    const { lo, hi } = box
    const glow = model.glow ? model.glow.radius * scaleOf(matrix) : 0
    const own = Math.max(glow, ((model.pointSize ?? 0) / 2) * scaleOf(matrix))
    out.push({ piece, model, matrix, positions, colors, faces, faceColors, lo, hi, centre: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], radius: len(sub(hi, lo)) / 2 + own,
      boxable: model.mode === 'solid' && faces.length > 0 && model.opacity === 1 && !model.glow && model.motions.length === 0 && made.get(piece.thing) === 1 })
  }
  return out
}

/** A model stood in the world and cut to a box: its faces at the walls, or with none, its points inside them. Null when that makes more than `most` corners. */
function cutAt(model: SceneModel, matrix: Mat, walls: Box, most: number): { positions: Float32Array; colors: Float32Array; index: number[] } | null {
  const world = (order: ArrayLike<number> | null, colorOf: (i: number, v: number) => number): { positions: Float32Array; colors: Float32Array } => {
    const n = order ? order.length : model.positions.length / 3
    const positions = new Float32Array(n * 3), colors = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      const v = order ? order[i] : i
      positions.set(apply(matrix, model.positions[v * 3], model.positions[v * 3 + 1], model.positions[v * 3 + 2]), i * 3)
      const c = colorOf(i, v)
      const from = order && model.faceColors ? model.faceColors : model.colors
      for (let k = 0; k < 3; k++) colors[i * 3 + k] = from[c * 3 + k]
    }
    return { positions, colors }
  }
  if (model.faces.length === 0) {
    const { positions, colors } = world(null, (_i, v) => v)
    const keep: number[] = []
    for (let i = 0; i * 3 < positions.length; i++) if ([0, 1, 2].every((k) => positions[i * 3 + k] >= walls.min[k] && positions[i * 3 + k] <= walls.max[k])) keep.push(i)
    const pick = (a: Float32Array): Float32Array => Float32Array.from(keep.flatMap((i) => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]]))
    return { positions: pick(positions), colors: pick(colors), index: [] }
  }
  const parts: Array<{ positions: Float32Array; colors: Float32Array }> = []
  const index: number[] = []
  let made = 0
  for (let from = 0; from < model.faces.length; from += FACES_CUT * 3) {
    const some = model.faces.subarray(from, from + FACES_CUT * 3)
    const cut = clipMesh({ ...world(some, (i, v) => (model.faceColors ? Math.floor((from + i) / 3) : v)), index: Array.from(some, (_, i) => i) }, walls)
    if (index.length + cut.index.length > most) return null
    for (const i of cut.index) index.push(made + i)
    made += cut.positions.length / 3
    parts.push(cut)
  }
  const joined = (of: 'positions' | 'colors'): Float32Array => {
    const out = new Float32Array(made * 3)
    let at = 0
    for (const p of parts) { out.set(p[of], at); at += p[of].length }
    return out
  }
  return { positions: joined('positions'), colors: joined('colors'), index }
}

/** How much longer a unit gets through a matrix that turns, scales evenly and moves. */
function scaleOf(m: Mat): number {
  return Math.hypot(m[0], m[1], m[2])
}

/** The camera of one shot, render frame, gibsons, and what the app would do with it. */
interface Camera {
  view: 'eye' | 'back'
  at: V3
  right: V3
  up: V3
  ahead: V3
  yaw: number
  pitch: number
  /** Tangents of half the angles of view. */
  tanX: number
  tanY: number
  /** Gibsons to a render cell: 2^zoom. */
  cell: number
  /** In cells. */
  near: number
  fog: Fog
  reach: number
  distance?: number
  feet?: { y: number; standing: boolean }
}

function basis(yaw: number, pitch: number): { right: V3; up: V3; ahead: V3 } {
  const y = (yaw * Math.PI) / 180, p = (pitch * Math.PI) / 180
  // Render frame: toward the black sun is -z.
  const ahead: V3 = [Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)]
  const right: V3 = [Math.cos(y), 0, Math.sin(y)]
  return { right, up: cross(right, ahead), ahead }
}

function anglesTo(d: V3): { yaw: number; pitch: number } {
  const flat = Math.hypot(d[0], d[2])
  return { yaw: flat < 1e-9 ? 0 : (Math.atan2(d[0], -d[2]) * 180) / Math.PI, pitch: (Math.atan2(d[1], flat) * 180) / Math.PI }
}

function cameraFor(shot: Shot, solids: readonly Solid[], shape: Shape, probing: Probing): Camera {
  const screen = SCREENS[shape]
  const tanY = Math.tan((verticalFov(screen.width, screen.height) * Math.PI) / 360)
  const tanX = (tanY * screen.width) / screen.height
  const all = boundsOf(solids)
  const middle: V3 = all ? [(all.lo[0] + all.hi[0]) / 2, (all.lo[1] + all.hi[1]) / 2, (all.lo[2] + all.hi[2]) / 2] : [0, 0, 0]
  if (shot.view === 'back') {
    const yaw = shot.yaw ?? 30, pitch = shot.pitch ?? -25
    const b = basis(yaw, pitch)
    const target = shot.toward ? flip(shot.toward) : middle
    let distance = shot.distance
    if (distance === undefined) {
      // As near as holds every corner of the box inside the frame, with a little air.
      distance = 0
      if (all) for (const x of [all.lo[0], all.hi[0]]) for (const y of [all.lo[1], all.hi[1]]) for (const z of [all.lo[2], all.hi[2]]) {
        const p = sub([x, y, z], target)
        const ahead = dot(p, b.ahead)
        distance = Math.max(distance, Math.abs(dot(p, b.right)) / tanX - ahead, Math.abs(dot(p, b.up)) / tanY - ahead)
      }
      distance *= 1.08
    }
    distance = Math.max(2, distance)
    const cell = 2 ** zoomFor(distance)
    const cells = distance / cell
    return { view: 'back', at: [target[0] - b.ahead[0] * distance, target[1] - b.ahead[1] * distance, target[2] - b.ahead[2] * distance], ...b, yaw, pitch, tanX, tanY, cell, near: cameraNear(cells), fog: orbitFog(cells), reach: headlampReach(cells), distance }
  }
  // A walker is a point at the middle of its gibson, drawn standing on a face up to a gibson under it (ONOSENDAI walkFluid.ts groundFluid), and with none, on the gibson's own floor.
  const from = shot.from ?? (shot.approach && all ? approachTo(all, tanX, tanY) : [0, 0, 0])
  const point = flip([from[0] + 0.5, from[1] + 0.5, from[2] + 0.5])
  const ground = groundUnder(point, solids, probing)
  const at: V3 = [point[0], (ground ?? point[1] - 0.5) + EYE_OVER_FEET, point[2]]
  let yaw = shot.yaw ?? 0, pitch = shot.pitch ?? 0
  const target = shot.toward ? flip(shot.toward) : shot.yaw === undefined && shot.pitch === undefined && all && [0, 1, 2].some((k) => at[k] < all.lo[k] || at[k] > all.hi[k]) ? middle : null
  if (target) {
    const a = anglesTo(sub(target, at))
    yaw = shot.yaw ?? a.yaw
    pitch = shot.pitch ?? a.pitch
  }
  return { view: 'eye', at, ...basis(yaw, pitch), yaw, pitch, tanX, tanY, cell: 1, near: cameraNear(0), fog: EYE_FOG, reach: headlampReach(0), feet: { y: at[1] - EYE_OVER_FEET, standing: ground !== null } }
}

/** How far off a player walking up to a place is stood at most: inside the clear air of the fog. */
const APPROACH_MAX = 75

/** The gibson, cyberspace axes, a player comes to a place from: level with its lowest point, in front of the middle of its near side. */
function approachTo(all: { lo: V3; hi: V3 }, tanX: number, tanY: number): V3 {
  const wide = (all.hi[0] - all.lo[0]) / 2, tall = all.hi[1] - all.lo[1]
  const off = Math.min(APPROACH_MAX, Math.max(4, 1.1 * Math.max(wide / tanX, tall / 2 / tanY)))
  return [(all.lo[0] + all.hi[0]) / 2 - 0.5, all.lo[1], 0 - all.hi[2] - off].map(Math.floor) as V3
}

function boundsOf(solids: readonly Solid[]): { lo: V3; hi: V3 } | null {
  if (solids.length === 0) return null
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity]
  for (const s of solids) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], s.lo[k]); hi[k] = Math.max(hi[k], s.hi[k]) }
  return { lo, hi }
}

/** Each face of a piece in the world. */
function eachFace(s: Solid, visit: (a: V3, b: V3, c: V3) => void): void {
  const { faces, positions: p, matrix: m } = s
  const corner = (i: number): V3 => apply(m, p[i * 3], p[i * 3 + 1], p[i * 3 + 2])
  for (let f = 0; f + 2 < faces.length; f += 3) visit(corner(faces[f]), corner(faces[f + 1]), corner(faces[f + 2]))
}

/** The faces a picture's questions about its camera may still look at. */
interface Probing { left: number; short: boolean }

/** The solids to ask about, the lightest first, as far as `probing` lasts. */
function probed(solids: readonly Solid[], probing: Probing, near: (s: Solid) => boolean): Solid[] {
  return solids.filter((s) => s.model.mode === 'solid' && near(s)).sort((a, b) => a.faces.length - b.faces.length).filter((s) => {
    if (s.faces.length / 3 > probing.left) { probing.short = true; return false }
    probing.left -= s.faces.length / 3
    return true
  })
}

/** How far along `dir` a ray from `o` meets a face, and whether it meets the face's back; null for a miss. */
function meets(o: V3, dir: V3, a: V3, b: V3, c: V3): { t: number; back: boolean } | null {
  const e1 = sub(b, a), e2 = sub(c, a), h = cross(dir, e2), det = dot(e1, h)
  if (Math.abs(det) < 1e-12) return null
  const s = sub(o, a), u = dot(s, h) / det
  if (u < 0 || u > 1) return null
  const q = cross(s, e1), v = dot(dir, q) / det
  if (v < 0 || u + v > 1) return null
  const t = dot(e2, q) / det
  // Counter-clockwise from the front (DECK-0003 1.4): a positive determinant is a ray meeting the front.
  return t >= 0 ? { t, back: det < 0 } : null
}

/** A gibson, and a hair for a face exactly that far down: the top of the gibson under a walker's. */
const UNDERFOOT = 1 + 1e-4

/** The height of the highest solid face up to a gibson under a walker's point, or null. */
function groundUnder(p: V3, solids: readonly Solid[], probing: Probing): number | null {
  let best: number | null = null
  for (const s of probed(solids, probing, (s) => s.model.solid && p[0] >= s.lo[0] && p[0] <= s.hi[0] && p[2] >= s.lo[2] && p[2] <= s.hi[2] && s.lo[1] <= p[1] && s.hi[1] >= p[1] - UNDERFOOT)) {
    eachFace(s, (a, b, c) => {
      const hit = meets(p, [0, -1, 0], a, b, c)
      if (hit && hit.t <= UNDERFOOT && (best === null || p[1] - hit.t > best)) best = p[1] - hit.t
    })
  }
  return best
}

/** Rays that run along no wall anyone builds. */
const PROBES: V3[] = [[1, 0.13, 0.07], [-1, 0.11, -0.17], [0.09, 1, 0.12], [-0.14, -1, 0.08], [0.12, -0.07, 1], [-0.08, 0.15, -1]]

/** The things a point is inside of: every way out meets the back of one of their faces first. */
function insideOf(p: V3, solids: readonly Solid[], probing: Probing): number[] {
  const out = new Set<number>()
  for (const s of probed(solids, probing, (s) => s.faces.length >= 12 && [0, 1, 2].every((k) => p[k] >= s.lo[k] && p[k] <= s.hi[k]))) {
    const first = PROBES.map(() => ({ t: Infinity, back: false }))
    eachFace(s, (a, b, c) => PROBES.forEach((dir, i) => { const hit = meets(p, dir, a, b, c); if (hit && hit.t < first[i].t) first[i] = hit }))
    if (first.every((h) => h.back)) out.add(s.piece.thing)
  }
  return [...out]
}

/** How near a camera's near plane must keep to a face for the picture to be one a player can have: ONOSENDAI's EYE_ROOM (walkEyeRig.ts). */
const EYE_ROOM = 0.15

/** The double-size frame one shot is drawn into, in linear light. */
interface Frame {
  W: number
  H: number
  /** One over the depth in cells; 0 where nothing is. */
  iz: Float32Array
  rgb: Float32Array
  /** What the app keeps in alpha: 0 for faces, which do not bloom, more for lines and dots, which do. */
  light: Float32Array
  /** The face each pixel shows, or -1. */
  face: Int32Array
}

let kept: Frame | null = null
/** The frame, cleared; one set for every shot of a job. */
function frameOf(W: number, H: number): Frame {
  if (!kept || kept.W !== W || kept.H !== H) {
    kept = { W, H, iz: new Float32Array(W * H), rgb: new Float32Array(W * H * 3), light: new Float32Array(W * H), face: new Int32Array(W * H) }
    kept.face.fill(-1)
    return kept
  }
  kept.iz.fill(0); kept.rgb.fill(0); kept.light.fill(0); kept.face.fill(-1)
  return kept
}

const SRGB_STEPS = 16384
let srgb: Float32Array | null = null
/** Linear light as the number a screen shows, looked up. */
function byte(x: number): number {
  srgb ??= Float32Array.from({ length: SRGB_STEPS + 1 }, (_, i) => toSrgbByte(i / SRGB_STEPS))
  return srgb[x >= 1 ? SRGB_STEPS : x <= 0 ? 0 : (x * SRGB_STEPS + 0.5) | 0]
}

const SHADES = 4096
/** Two depths nearer than this, in one over cells, are one depth to a player's 24-bit buffer: 1 / (near plane x 2^24). */
const SAME_DEPTH = 1 / (0.05 * 2 ** 24)

/** Draws the faces of one picture. A class so its inner loop reads plain fields and allocates nothing. */
class Painter {
  readonly W: number
  readonly H: number
  readonly fx: number
  readonly fy: number
  /** For each column and row, the part of the ray's length that is its own: (x / depth)^2. */
  private readonly rayX: Float32Array
  private readonly rayY: Float32Array
  /** What a thing's colour is multiplied by, by distance: fog and headlamp. */
  private readonly shades: Float32Array
  private readonly perShade: number
  /** The piece and the normal of each face drawn, for the flicker check and the list of what shows. */
  facePiece = new Uint32Array(FACES_AT_FIRST)
  private normals = new Float32Array(FACES_AT_FIRST * 3)
  private count = 0
  readonly flicker = new Map<number, number>()
  /** Double-size pixels each piece shows that no face id says: see-through faces, lines, dots. */
  readonly extra: Float64Array
  /** What the stage being drawn may still cost; every method adds what it did. Its callers ask between shapes, so the most one can overrun is a shape's own pixels in the frame. */
  work: Allowance

  /** `perDot`: double-size pixels to one of the app's own. */
  constructor(readonly frame: Frame, readonly cam: Camera, private readonly pieces: number, private readonly perDot: number, work: Allowance) {
    this.work = work
    const { W, H } = frame
    this.W = W
    this.H = H
    this.fx = W / 2 / cam.tanX
    this.fy = H / 2 / cam.tanY
    this.rayX = Float32Array.from({ length: W }, (_, i) => ((i + 0.5 - W / 2) / this.fx) ** 2)
    this.rayY = Float32Array.from({ length: H }, (_, i) => ((i + 0.5 - H / 2) / this.fy) ** 2)
    this.perShade = (SHADES - 1) / cam.fog.far
    this.shades = Float32Array.from({ length: SHADES + 1 }, (_, i) => { const d = i / this.perShade; return fogShare(cam.fog, d) * distanceShare(d, cam.reach) })
    this.shades[SHADES] = 0
    this.extra = new Float64Array(pieces)
  }

  shade(distance: number): number {
    const i = distance * this.perShade
    return i >= SHADES ? 0 : this.shades[i | 0]
  }

  /**
   * One flat polygon that is wholly in front of the near plane: `v` holds
   * x, y, depth, r, g, b for each corner, in the camera's frame and cells.
   * `opacity` under 1 blends it over what is there and leaves the depth alone.
   */
  polygon(v: Float64Array, n: number, piece: number, facing: number, normal: V3, opacity: number): void {
    this.work.spent += FACE_WORK
    // Nothing is asked later about which see-through face a pixel shows.
    const id = opacity === 1 ? this.count++ : -1
    if (id >= 0) {
      if (id === this.facePiece.length) {
        const pieces = new Uint32Array(id * 2), normals = new Float32Array(id * 6)
        pieces.set(this.facePiece); normals.set(this.normals)
        this.facePiece = pieces; this.normals = normals
      }
      this.facePiece[id] = piece
      this.normals.set(normal, id * 3)
    }
    for (let k = 1; k + 1 < n; k++) this.triangle(v, 0, k * 6, (k + 1) * 6, id, piece, facing, opacity)
  }

  private triangle(v: Float64Array, a: number, b: number, c: number, id: number, piece: number, facing: number, opacity: number): void {
    const { W, H, fx, fy, rayX, rayY, shades, perShade } = this
    const { iz, rgb, light, face } = this.frame
    const za = 1 / v[a + 2], zb = 1 / v[b + 2], zc = 1 / v[c + 2]
    const xa = W / 2 + v[a] * za * fx, ya = H / 2 - v[a + 1] * za * fy
    const xb = W / 2 + v[b] * zb * fx, yb = H / 2 - v[b + 1] * zb * fy
    const xc = W / 2 + v[c] * zc * fx, yc = H / 2 - v[c + 1] * zc * fy
    const area = (xb - xa) * (yc - ya) - (xc - xa) * (yb - ya)
    if (!(Math.abs(area) > 1e-9)) return
    const top = Math.max(0, Math.ceil(Math.min(ya, yb, yc) - 0.5)), bottom = Math.min(H - 1, Math.floor(Math.max(ya, yb, yc) - 0.5))
    if (top > bottom) return
    let tried = (bottom - top + 1) * 4
    const inv = 1 / area
    // Each corner's weight is linear across the screen: w = wx x + wy y + w0.
    const ax = (yb - yc) * inv, ay = (xc - xb) * inv, a0 = (xb * yc - xc * yb) * inv
    const bx = (yc - ya) * inv, by = (xa - xc) * inv, b0 = (xc * ya - xa * yc) * inv
    const cx = -ax - bx, cy = -ay - by, c0 = 1 - a0 - b0
    const zx = ax * za + bx * zb + cx * zc, zy = ay * za + by * zb + cy * zc, z0 = a0 * za + b0 * zb + c0 * zc
    // Colours over depth, so a gradient runs true in perspective.
    const flat = v[a + 3] === v[b + 3] && v[a + 3] === v[c + 3] && v[a + 4] === v[b + 4] && v[a + 4] === v[c + 4] && v[a + 5] === v[b + 5] && v[a + 5] === v[c + 5]
    const R = v[a + 3], G = v[a + 4], B = v[a + 5]
    // Two pixels in from an edge on every side: where neighbours that only share the edge never both draw.
    const deepA = 2 * Math.hypot(ax, ay), deepB = 2 * Math.hypot(bx, by), deepC = 2 * Math.hypot(cx, cy)
    for (let py = top; py <= bottom; py++) {
      const y = py + 0.5
      const wa = ay * y + a0, wb = by * y + b0, wc = cy * y + c0
      // The run of columns where all three weights are at least 0.
      let from = 0, to = W
      if (ax > 0) from = Math.max(from, -wa / ax); else if (ax < 0) to = Math.min(to, -wa / ax); else if (wa < 0) continue
      if (bx > 0) from = Math.max(from, -wb / bx); else if (bx < 0) to = Math.min(to, -wb / bx); else if (wb < 0) continue
      if (cx > 0) from = Math.max(from, -wc / cx); else if (cx < 0) to = Math.min(to, -wc / cx); else if (wc < 0) continue
      const left = Math.max(0, Math.ceil(from - 0.5)), right = Math.min(W - 1, Math.floor(to - 0.5))
      if (left > right) continue
      // A gradient's pixels take twice as long.
      tried += (right - left + 1) * (flat ? 1 : 2)
      const zRow = zy * y + z0, ry = rayY[py] + 1
      let k = py * W + left
      for (let px = left; px <= right; px++, k++) {
        const x = px + 0.5
        const z = zx * x + zRow
        const nearer = z - iz[k]
        if (nearer <= SAME_DEPTH && iz[k] > 0) {
          // One depth to the player's screen: two faces in one plane there flicker as they move.
          if (nearer >= -SAME_DEPTH && opacity === 1 && face[k] >= 0 && ax * x + wa > deepA && bx * x + wb > deepB && cx * x + wc > deepC) this.together(id, k, facing, z, Math.sqrt(rayX[px] + ry), v, a, b, c, ax * x + wa, bx * x + wb)
          if (nearer <= 0) continue
        }
        const at = (Math.sqrt(rayX[px] + ry) / z) * perShade
        const s = at >= SHADES ? 0 : shades[at | 0] * facing
        let r = R, g = G, bl = B
        if (!flat) {
          const pa = ((ax * x + wa) * za) / z, pb = ((bx * x + wb) * zb) / z, pc = 1 - pa - pb
          r = pa * R + pb * v[b + 3] + pc * v[c + 3]
          g = pa * G + pb * v[b + 4] + pc * v[c + 4]
          bl = pa * B + pb * v[b + 5] + pc * v[c + 5]
        }
        const o = k * 3
        if (opacity === 1) {
          iz[k] = z
          face[k] = id
          light[k] = 0
          rgb[o] = r * s; rgb[o + 1] = g * s; rgb[o + 2] = bl * s
        } else {
          const keep = 1 - opacity
          rgb[o] = r * s * opacity + rgb[o] * keep; rgb[o + 1] = g * s * opacity + rgb[o + 1] * keep; rgb[o + 2] = bl * s * opacity + rgb[o + 2] * keep
          this.extra[piece]++
        }
      }
    }
    this.work.spent += tried
  }

  /** Two faces at one depth in one pixel: counted when they lie in one plane and their colours tell apart. */
  private together(id: number, k: number, facing: number, z: number, ray: number, v: Float64Array, a: number, b: number, c: number, wa: number, wb: number): void {
    this.work.spent += TOGETHER_WORK
    const was = this.frame.face[k]
    const n = this.normals
    if (was === id || Math.abs(n[id * 3] * n[was * 3] + n[id * 3 + 1] * n[was * 3 + 1] + n[id * 3 + 2] * n[was * 3 + 2]) < 0.9999) return
    const s = this.shade(ray / z) * facing
    const wc = 1 - wa - wb
    let apart = 0
    for (let ch = 0; ch < 3; ch++) apart = Math.max(apart, Math.abs(byte((wa * v[a + 3 + ch] + wb * v[b + 3 + ch] + wc * v[c + 3 + ch]) * s) - byte(this.frame.rgb[k * 3 + ch])))
    if (apart < 8) return
    const p = this.facePiece[id], q = this.facePiece[was]
    const key = Math.min(p, q) * this.pieces + Math.max(p, q)
    const had = this.flicker.get(key)
    if (had !== undefined || this.flicker.size < FLICKER_MAX_PAIRS) this.flicker.set(key, (had ?? 0) + 1)
  }

  /** Lay a colour over one pixel as the app's ordinary blend does, light and all: this is what blooms. */
  private over(k: number, r: number, g: number, b: number, a: number): void {
    const { rgb, light } = this.frame
    const o = k * 3, keep = 1 - a
    rgb[o] = r * a + rgb[o] * keep; rgb[o + 1] = g * a + rgb[o + 1] * keep; rgb[o + 2] = b * a + rgb[o + 2] * keep
    light[k] = a + light[k] * keep
  }

  /** A line `width` double-size pixels wide between two corners (x, y, depth, r, g, b), both in front of the near plane. */
  line(v: Float64Array, a: number, b: number, piece: number, width: number, opacity: number): void {
    const { W, H, fx, fy } = this
    const { iz, face } = this.frame
    const za = 1 / v[a + 2], zb = 1 / v[b + 2]
    const xa = W / 2 + v[a] * za * fx, ya = H / 2 - v[a + 1] * za * fy
    const xb = W / 2 + v[b] * zb * fx, yb = H / 2 - v[b + 1] * zb * fy
    const steep = Math.abs(yb - ya) > Math.abs(xb - xa)
    const u0 = steep ? ya : xa, u1 = steep ? yb : xb, s0 = steep ? xa : ya, s1 = steep ? xb : yb
    const long = steep ? H : W, wide = steep ? W : H
    const span = u1 - u0
    this.work.spent += LINE_WORK
    if (Math.abs(span) < 1e-6) return
    const lo = Math.max(0, Math.ceil(Math.min(u0, u1) - 0.5)), hi = Math.min(long - 1, Math.floor(Math.max(u0, u1) - 0.5))
    this.work.spent += Math.max(0, hi - lo + 1) * 4 * (width + 2)
    for (let u = lo; u <= hi; u++) {
      const t = (u + 0.5 - u0) / span
      const s = s0 + (s1 - s0) * t
      if (s < -width || s > wide + width) continue
      const z = za + (zb - za) * t
      const p = (t * zb) / z
      const first = Math.max(0, Math.floor(s - width / 2)), last = Math.min(wide - 1, Math.floor(s + width / 2))
      for (let q = first; q <= last; q++) {
        const cover = Math.min(q + 1, s + width / 2) - Math.max(q, s - width / 2)
        if (cover <= 0) continue
        const px = steep ? q : u, py = steep ? u : q
        const k = py * W + px
        if (z < iz[k] - SAME_DEPTH) continue
        const shade = this.shade(Math.sqrt(this.rayX[px] + this.rayY[py] + 1) / z)
        this.over(k, (v[a + 3] + (v[b + 3] - v[a + 3]) * p) * shade, (v[a + 4] + (v[b + 4] - v[a + 4]) * p) * shade, (v[a + 5] + (v[b + 5] - v[a + 5]) * p) * shade, Math.min(1, cover) * opacity)
        this.extra[piece]++
        if (opacity === 1 && cover > 0.5) { iz[k] = Math.max(z, iz[k]); face[k] = -1 }
      }
    }
  }

  /** A dot `size` double-size pixels across at a point of the camera's frame (pointDisc.ts). `hard`: a large solid point, cut at its rim and written to depth. */
  disc(x: number, y: number, depth: number, r: number, g: number, b: number, size: number, glow: number, opacity: number, stack: number, piece: number, hard: boolean): void {
    const { W, H } = this
    const { iz, face } = this.frame
    const z = 1 / depth
    const cx = W / 2 + x * z * this.fx, cy = H / 2 - y * z * this.fy
    const half = size / 2
    this.work.spent += DOT_WORK
    if (cx + half < 0 || cy + half < 0 || cx - half > W || cy - half > H) return
    const shade = this.shade(Math.hypot(x, y, depth))
    if (shade <= 0) return
    const edge = Math.min(0.5, Math.max(0.04, 2 / Math.max(size / this.perDot, 1)))
    const x0 = Math.max(0, Math.floor(cx - half)), x1 = Math.min(W - 1, Math.floor(cx + half)), y0 = Math.max(0, Math.floor(cy - half)), y1 = Math.min(H - 1, Math.floor(cy + half))
    this.work.spent += (x1 - x0 + 1) * (y1 - y0 + 1) * DOT_PIXEL_WORK
    for (let py = y0; py <= y1; py++) {
      const tall = Math.min(py + 1, cy + half) - Math.max(py, cy - half)
      for (let px = x0; px <= x1; px++) {
        const k = py * W + px
        if (z < iz[k] - SAME_DEPTH) continue
        const d = Math.hypot(px + 0.5 - cx, py + 0.5 - cy) / half
        let a = (1 - smoothstep(1 - edge, 1, d)) * opacity
        if (hard) { if (a < 0.5) continue; a = 1 } else {
          a = 1 - (1 - Math.min(a, 1)) ** Math.min(stack, 64)
          if (a < 0.02) continue
          // A dot smaller than a pixel covers part of it.
          a *= Math.max(0, Math.min(px + 1, cx + half) - Math.max(px, cx - half)) * Math.max(0, tall)
        }
        const lit = (1 + glow * (1 - smoothstep(0, 0.8, d))) * shade
        this.over(k, r * lit, g * lit, b * lit, a)
        this.extra[piece]++
        if (hard) { iz[k] = z; face[k] = -1 }
      }
    }
  }
}

/** The part of a polygon in front of the near plane, into `out`; how many corners it has. */
function clipNear(v: Float64Array, n: number, near: number, out: Float64Array): number {
  let m = 0
  for (let i = 0; i < n; i++) {
    const p = ((i + n - 1) % n) * 6, q = i * 6
    const pin = v[p + 2] >= near, qin = v[q + 2] >= near
    if (pin !== qin) {
      const t = (near - v[p + 2]) / (v[q + 2] - v[p + 2])
      for (let k = 0; k < 6; k++) out[m * 6 + k] = v[p + k] + (v[q + k] - v[p + k]) * t
      m++
    }
    if (qin) { for (let k = 0; k < 6; k++) out[m * 6 + k] = v[q + k]; m++ }
  }
  return m
}

/** One object of glowing points in view, and how many of its halos a visitor's screen draws. */
interface Halos { i: number; solid: Solid; matrix: Mat; radius: number; core: number; count: number; away: number; keep: number }

/** Draws one shot. `solids` is what standAll made. */
function drawShot(shot: Shot, job: SceneJob, solids: readonly Solid[], deadline: number, unstood: ReadonlySet<number>): Picture {
  const t0 = performance.now()
  const probing: Probing = { left: PROBE_MAX_FACES, short: false }
  const cam = cameraFor(shot, solids, job.shape, probing)
  const screen = SCREENS[job.shape]
  const frame = frameOf(job.width * SS, job.height * SS)
  const painter = new Painter(frame, cam, solids.length, (job.width * SS) / screen.width / screen.dots, new Allowance(SCENE_MAX_WORK, deadline))
  /** Double-size pixels to one of the player's CSS pixels. */
  const css = (job.width * SS) / screen.width
  /** ... and to one of the pixels the app itself draws. */
  const perDot = css / screen.dots
  const { right, up, ahead } = cam
  const k = 1 / cam.cell
  /** World gibsons, render frame, to the camera's frame in cells: right, up, ahead. */
  const viewMatrix = [right[0] * k, up[0] * k, ahead[0] * k, 0, right[1] * k, up[1] * k, ahead[1] * k, 0, right[2] * k, up[2] * k, ahead[2] * k, 0, -dot(right, cam.at) * k, -dot(up, cam.at) * k, -dot(ahead, cam.at) * k, 1]
  const slopeX = Math.hypot(1, cam.tanX), slopeY = Math.hypot(1, cam.tanY)

  // 1. What is near enough and in frame, nearest first.
  const near: Array<{ i: number; s: Solid; nearest: number; mid: V3; radius: number }> = []
  const foggedThings = new Map<number, number>()
  const inFrame = new Set<number>()
  solids.forEach((s, i) => {
    const mid = apply(viewMatrix, ...s.centre)
    const radius = s.radius * k
    if (mid[2] < cam.near - radius || Math.abs(mid[0]) - mid[2] * cam.tanX > radius * slopeX || Math.abs(mid[1]) - mid[2] * cam.tanY > radius * slopeY) return
    const nearest = Math.max(0, len(mid) - radius)
    if (nearest >= cam.fog.far) { foggedThings.set(s.piece.thing, Math.min(foggedThings.get(s.piece.thing) ?? Infinity, nearest * cam.cell)); return }
    inFrame.add(s.piece.thing)
    near.push({ i, s, nearest, mid, radius })
  })
  near.sort((a, b) => a.nearest - b.nearest || a.i - b.i)

  const corner = new Float64Array(24), cut = new Float64Array(48)
  let faces = 0
  type Near = (typeof near)[number]
  const thingOf = (e: Near): number => e.s.piece.thing
  /** The things some of which is not drawn. */
  const short = new Set(unstood)

  /** An object's corners in the camera's frame, until the next object's. */
  const viewOf = (s: Solid): Float64Array => {
    const m = mul4(viewMatrix, s.matrix)
    const p = s.positions
    if (viewed.length < p.length) viewed = new Float64Array(p.length)
    const out = viewed
    painter.work.spent += p.length
    for (let i = 0; i < p.length; i += 3) {
      out[i] = m[0] * p[i] + m[4] * p[i + 1] + m[8] * p[i + 2] + m[12]
      out[i + 1] = m[1] * p[i] + m[5] * p[i + 1] + m[9] * p[i + 2] + m[13]
      out[i + 2] = m[2] * p[i] + m[6] * p[i + 1] + m[10] * p[i + 2] + m[14]
    }
    return out
  }
  const put = (slot: number, view: Float64Array, v: number, from: Float32Array, c: number): void => {
    corner[slot * 6] = view[v * 3]; corner[slot * 6 + 1] = view[v * 3 + 1]; corner[slot * 6 + 2] = view[v * 3 + 2]
    corner[slot * 6 + 3] = from[c * 3]; corner[slot * 6 + 4] = from[c * 3 + 1]; corner[slot * 6 + 5] = from[c * 3 + 2]
  }
  /** Draws an object's faces from the `from`th on, as far as the allowance goes: where it stopped, or -1. */
  const drawFaces = (i: number, s: Solid, from: number): number => {
    if (!painter.work.more()) return from
    const view = viewOf(s)
    for (let f = from; f + 2 < s.faces.length; f += 3) {
      if (!painter.work.more()) return f
      const a = s.faces[f], b = s.faces[f + 1], c = s.faces[f + 2]
      const da = view[a * 3 + 2], db = view[b * 3 + 2], dc = view[c * 3 + 2]
      if (da < cam.near && db < cam.near && dc < cam.near) { painter.work.spent += PASSED_WORK; continue }
      faces++
      const e1: V3 = [view[b * 3] - view[a * 3], view[b * 3 + 1] - view[a * 3 + 1], db - da], e2: V3 = [view[c * 3] - view[a * 3], view[c * 3 + 1] - view[a * 3 + 1], dc - da]
      const n = cross(e1, e2)
      const l = len(n)
      if (!(l > 0)) { painter.work.spent += PASSED_WORK; continue }
      n[0] /= l; n[1] /= l; n[2] /= l
      const own = s.faceColors
      put(0, view, a, own ?? s.colors, own ? f / 3 : a); put(1, view, b, own ?? s.colors, own ? f / 3 : b); put(2, view, c, own ?? s.colors, own ? f / 3 : c)
      if (da >= cam.near && db >= cam.near && dc >= cam.near) painter.polygon(corner, 3, i, facingShare(n[2]), n, s.model.opacity)
      else painter.polygon(cut, clipNear(corner, 3, cam.near, cut), i, facingShare(n[2]), n, s.model.opacity)
    }
    return -1
  }

  // 2. Solid faces and lines.
  const perCell = painter.fy
  const lineWidth = perDot
  const drawLines = (i: number, s: Solid, from: number): number => {
    if (!painter.work.more()) return from
    const view = viewOf(s)
    const edges = s.faces.length > 0 ? edgesOf(s, painter.work) : null
    const count = edges ? edges.length / 2 : s.positions.length / 3 - 1
    for (let e = from; e < count; e++) {
      if (!painter.work.more()) return e
      put(0, view, edges ? edges[e * 2] : e, s.colors, edges ? edges[e * 2] : e); put(1, view, edges ? edges[e * 2 + 1] : e + 1, s.colors, edges ? edges[e * 2 + 1] : e + 1)
      const a = corner[2], b = corner[8]
      if (a < cam.near && b < cam.near) { painter.work.spent += PASSED_WORK; continue }
      if (a < cam.near || b < cam.near) {
        const t = (cam.near - a) / (b - a), slot = a < cam.near ? 0 : 6
        for (let c = 0; c < 6; c++) cut[c] = corner[c] + (corner[6 + c] - corner[c]) * t
        for (let c = 0; c < 6; c++) corner[slot + c] = cut[c]
      }
      painter.line(corner, 0, 6, i, lineWidth, s.model.opacity)
    }
    return -1
  }
  const perCssPx = perCell / css
  /** An object's radius on the player's screen. */
  const seenRadius = (e: Near): number => (e.radius * perCssPx) / Math.max(len(e.mid), 1e-3)
  const stage = (total: number): Allowance => (painter.work = new Allowance(total, deadline))
  /** One stage of the picture, a thing's share of it at a time. */
  const drawAll = (list: Near[], share: number, draw: (e: Near, from: number) => number): void => {
    for (const e of inTurn(list, painter.work, share, thingOf, draw)) short.add(thingOf(e))
  }
  const plain = near.filter(({ s }) => s.model.opacity > 0 && s.model.mode !== 'points')
  drawAll(plain.filter(({ s }) => s.model.opacity === 1), THING_SHARE, (e, from) => {
    const { i, s } = e
    if (s.model.mode === 'lines') return drawLines(i, s, from)
    return drawFaces(i, s.boxable && seenRadius(e) < BOX_BELOW_PX ? boxFor(s) : s, from)
  })
  // 3. See-through objects over them, farthest first; then dots, which show over see-through faces.
  stage(GLASS_MAX_WORK)
  drawAll(plain.filter(({ s }) => s.model.opacity < 1).sort((a, b) => len(b.mid) - len(a.mid)), GLASS_SHARE, ({ i, s }, from) => (s.model.mode === 'solid' ? drawFaces(i, s, from) : drawLines(i, s, from)))
  stage(DOTS_MAX_WORK)
  const dotted = near.filter((e) => {
    const { model } = e.s
    if (model.opacity === 0) return false
    // The corners of an object that is not all there would float.
    return model.mode === 'points' ? model.pointSize !== 0 : seenRadius(e) >= CORNERS_BELOW_PX && !short.has(thingOf(e))
  })
  const dotsShort = inTurn(dotted, painter.work, THING_SHARE, thingOf, ({ i, s }, from) => {
    if (!painter.work.more()) return from
    const { model } = s
    const points = model.mode === 'points'
    const { positions: p, colors: c, stacks } = dotsOf(s, points, painter.work)
    const m = mul4(viewMatrix, s.matrix)
    const sized = points && model.pointSize !== undefined
    const disc: Disc = !points ? CORNER_DISC : sized ? { size: model.pointSize! * scaleOf(m), minPx: POINT_MIN_PX, maxPx: screen.glow.pointMaxPx, glow: POINT_DISC.glow } : POINT_DISC
    const opacity = points ? model.opacity : model.opacity * CORNER_OPACITY
    for (let d = from; d * 3 < p.length; d++) {
      if (!painter.work.more()) return d
      const x = p[d * 3], y = p[d * 3 + 1], z = p[d * 3 + 2]
      const depth = m[2] * x + m[6] * y + m[10] * z + m[14]
      if (depth < cam.near) { painter.work.spent += DOT_WORK; continue }
      const size = Math.min(disc.maxPx * css, Math.max(disc.minPx * css, (disc.size * perCell) / depth))
      painter.disc(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], depth, c[d * 3], c[d * 3 + 1], c[d * 3 + 2], size, disc.glow, opacity, stacks ? stacks[d] : 1, i, sized && opacity === 1)
    }
    return -1
  })
  // A solid without a few of its corner dots is whole to anyone looking.
  for (const e of dotsShort) if (e.s.model.mode === 'points') short.add(thingOf(e))

  // What shows, before the frame is halved.
  const share = new Float64Array(solids.length), acrossSum = new Float64Array(solids.length), downSum = new Float64Array(solids.length)
  let filled = 0
  for (let q = 0; q < frame.face.length; q++) {
    if (frame.face[q] >= 0) {
      const i = painter.facePiece[frame.face[q]]
      share[i]++; filled++
      acrossSum[i] += (q % frame.W) / frame.W; downSum[i] += Math.floor(q / frame.W) / frame.H
    } else if (frame.light[q] > 0) filled++
  }
  /** Where a piece shows: the middle of its solid faces' pixels, or of its box when it has none. */
  const placeOn = (i: number, s: Solid, faces: number): [number, number] => {
    if (faces > 0) return [acrossSum[i] / faces, downSum[i] / faces]
    const mid = apply(viewMatrix, ...s.centre)
    const unit = (x: number): number => Math.min(1, Math.max(0, x))
    return mid[2] <= 0 ? [0.5, 0.5] : [unit(0.5 + mid[0] / mid[2] / cam.tanX / 2), unit(0.5 - mid[1] / mid[2] / cam.tanY / 2)]
  }
  const solidFaces = share.slice()

  // 4 and 5.
  const { width, height } = job
  const picture = halve(frame, width, height)
  const glow = drawHalos(picture, frame, cam, viewMatrix, near, job, css / SS, share, deadline, short)
  addBloom(picture, frame, job)
  const png = encodePng(width, height, finish(picture, width, height))

  const inside = insideOf(cam.at, solids, probing), tooNear = nearFace(cam, solids, probing)
  const total = frame.W * frame.H
  const byThing = new Map<number, { share: number; middle: V3; most: number; at: [number, number] }>()
  for (const { i, s } of near) {
    const shown = (share[i] + painter.extra[i]) / total
    if (shown <= 0) continue
    const had = byThing.get(s.piece.thing)
    if (!had) byThing.set(s.piece.thing, { share: shown, middle: s.centre, most: shown, at: placeOn(i, s, solidFaces[i]) })
    else { had.share += shown; if (shown > had.most) { had.most = shown; had.middle = s.centre; had.at = placeOn(i, s, solidFaces[i]) } }
  }
  const seen = [...byThing.entries()].map(([thing, t]) => ({ thing, share: Math.min(1, t.share), distance: len(sub(t.middle, cam.at)), at: t.at }))
    .sort((a, b) => b.share - a.share).slice(0, THINGS_NAMED).sort((a, b) => a.distance - b.distance)
  const fogged = [...foggedThings.entries()].filter(([thing]) => !inFrame.has(thing))
  const flicker = new Map<string, { a: number; b: number; share: number }>()
  for (const [key, count] of painter.flicker) {
    const a = solids[Math.floor(key / solids.length)].piece.thing, b = solids[key % solids.length].piece.thing
    const pair = `${Math.min(a, b)},${Math.max(a, b)}`
    const had = flicker.get(pair)
    if (had) had.share += count / total
    else flicker.set(pair, { a: Math.min(a, b), b: Math.max(a, b), share: count / total })
  }
  return {
    png, view: cam.view, camera: flip(cam.at), yaw: cam.yaw, pitch: cam.pitch, across: (Math.atan(cam.tanX) * 360) / Math.PI, tall: (Math.atan(cam.tanY) * 360) / Math.PI,
    fog: { near: cam.fog.near * cam.cell, far: cam.fog.far * cam.cell }, ...(cam.distance !== undefined ? { distance: cam.distance } : {}), ...(cam.feet ? { feet: cam.feet } : {}),
    seen, shown: byThing.size, fogged: fogged.length, ...(fogged.length ? { foggedFrom: Math.min(...fogged.map(([, d]) => d)) } : {}),
    covered: [...inFrame].filter((t) => !byThing.has(t) && !short.has(t)), leftOut: [...short].filter((t) => !byThing.has(t)).length, partly: [...short].filter((t) => byThing.has(t)), ...(glow ? { glow } : {}),
    inside, ...tooNear, ...(probing.short ? { unchecked: true as const } : {}),
    // A few stray pixels are two edges meeting, not a face anyone would see flicker.
    flicker: [...flicker.values()].filter((p) => p.share * total >= 24).sort((a, b) => b.share - a.share),
    filled: filled / total, faces, ms: performance.now() - t0,
  }
}

/** How near a face is to an eye, when it is nearer than the app lets an eye come. */
function nearFace(cam: Camera, solids: readonly Solid[], probing: Probing): { tooNear?: number } {
  if (cam.view !== 'eye') return {}
  let best = Infinity
  for (const s of probed(solids, probing, (s) => s.model.opacity !== 0 && [0, 1, 2].every((k) => cam.at[k] >= s.lo[k] - EYE_ROOM && cam.at[k] <= s.hi[k] + EYE_ROOM))) {
    eachFace(s, (a, b, c) => { for (const dir of [cam.ahead, ...PROBES]) { const hit = meets(cam.at, dir, a, b, c); if (hit) best = Math.min(best, hit.t * len(dir)) } })
  }
  return best < EYE_ROOM ? { tooNear: best } : {}
}

const boxColors = new WeakMap<SceneModel, V3>()
/** A small solid thing as the app draws it: its box, in the mean colour of its faces by their area (ONOSENDAI src/scene/farCull.ts). */
function boxFor(s: Solid): Solid {
  const { model } = s
  let c = boxColors.get(model)
  if (!c) {
    const { positions: p, faces, faceColors, colors } = model
    const sum = [0, 0, 0]
    let total = 0
    for (let f = 0; f < faces.length; f += 3) {
      const corner = (k: number): V3 => [p[faces[f + k] * 3], p[faces[f + k] * 3 + 1], p[faces[f + k] * 3 + 2]]
      const area = len(cross(sub(corner(1), corner(0)), sub(corner(2), corner(0))))
      total += area
      for (let ch = 0; ch < 3; ch++) sum[ch] += area * (faceColors ? faceColors[f + ch] : (colors[faces[f] * 3 + ch] + colors[faces[f + 1] * 3 + ch] + colors[faces[f + 2] * 3 + ch]) / 3)
    }
    boxColors.set(model, (c = sum.map((v) => v / Math.max(total, 1e-12)) as V3))
  }
  const { lo, hi } = s
  const positions = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7].flatMap((n) => [n & 4 ? hi[0] : lo[0], n & 2 ? hi[1] : lo[1], n & 1 ? hi[2] : lo[2]]))
  const faces = [0, 1, 3, 0, 3, 2, 4, 7, 5, 4, 6, 7, 0, 5, 1, 0, 4, 5, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 7, 3, 1, 5, 7]
  return { ...s, matrix: IDENTITY, positions, colors: Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7].flatMap(() => c!)), faces, faceColors: null }
}

const edgeLists = new WeakMap<object, Uint32Array>()
/** Every edge of an object's faces once, as pairs of corners. */
function edgesOf(s: Solid, work: Allowance): Uint32Array {
  const { faces } = s
  let edges = edgeLists.get(faces as object)
  if (!edges) {
    work.spent += faces.length * 10
    const found = new Uint32Array(faces.length * 2), slots = slotsFor(faces.length)
    let count = 0
    for (let f = 0; f < faces.length; f++) {
      const a = faces[f], b = faces[f % 3 === 2 ? f - 2 : f + 1]
      if (a === b) continue
      const low = Math.min(a, b), high = Math.max(a, b)
      let at = mix(low, high) & (slots.length - 1)
      while (slots[at] >= 0 && (Math.min(found[slots[at] * 2], found[slots[at] * 2 + 1]) !== low || Math.max(found[slots[at] * 2], found[slots[at] * 2 + 1]) !== high)) at = (at + 1) & (slots.length - 1)
      if (slots[at] >= 0) continue
      slots[at] = count
      found[count * 2] = a; found[count * 2 + 1] = b
      count++
    }
    edgeLists.set(faces as object, (edges = found.slice(0, count * 2)))
  }
  return edges
}

const dotLists = new WeakMap<Float32Array, Dots>()
/** An object's dots: its points as written, or the corners of its faces, one to a place. */
function dotsOf(s: Solid, points: boolean, work: Allowance): Dots {
  const { positions, colors, faceColors } = s
  if (points) return { positions, colors, stacks: null }
  let dots = dotLists.get(positions)
  if (!dots) {
    work.spent += (faceColors ? s.faces.length : positions.length / 3) * 30
    dots = faceColors ? stackDots(positions, faceColors, (i) => Math.floor(i / 3), s.faces) : stackDots(positions, colors, (i) => i, null)
    dotLists.set(positions, dots)
  }
  return dots
}

/** The picture in linear light at its own size: colour, and how much of each pixel is anything at all. */
interface Half { rgb: Float32Array; solid: Float32Array }

function halve(frame: Frame, width: number, height: number): Half {
  const rgb = new Float32Array(width * height * 3), solid = new Float32Array(width * height)
  const part = 1 / (SS * SS)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const q = y * width + x
    for (let oy = 0; oy < SS; oy++) for (let ox = 0; ox < SS; ox++) {
      const k = (y * SS + oy) * frame.W + x * SS + ox
      const r = frame.rgb[k * 3], g = frame.rgb[k * 3 + 1], b = frame.rgb[k * 3 + 2]
      rgb[q * 3] += r * part; rgb[q * 3 + 1] += g * part; rgb[q * 3 + 2] += b * part
      // The canvas shows the page behind it wherever nothing drew, and behind a face gone black in the fog (worldBloom.tsx OpaqueTagged).
      solid[q] += (frame.light[k] > 0 ? Math.min(1, frame.light[k]) : Math.max(r, g, b) > 0.0005 ? 1 : 0) * part
    }
  }
  return { rgb, solid }
}

/** The glow round points (glowHalos.ts), at the picture's own size: it is soft. Says how many of the halos in view a visitor's screen has room for. */
function drawHalos(picture: Half, frame: Frame, cam: Camera, viewMatrix: Mat, near: ReadonlyArray<{ i: number; s: Solid; mid: V3 }>, job: SceneJob, css: number, share: Float64Array, deadline: number, short: Set<number>): { wanted: number; drawn: number } | null {
  const { width, height } = job
  const limits = SCREENS[job.shape].glow
  const perCell = height / 2 / cam.tanY
  const largest = limits.largest * height
  const list: Halos[] = []
  const looked = new Allowance(HALO_MAX_POINTS, deadline)
  for (const { s } of inTurn(near.filter((e) => e.s.model.glow), looked, THING_SHARE, (e) => e.s.piece.thing, ({ i, s, mid }) => {
    if (!looked.more()) return 0
    const glow = s.model.glow!
    const m = mul4(viewMatrix, s.matrix)
    const scale = scaleOf(m)
    const p = s.positions
    const count = p.length / 3
    looked.spent += count
    let far = 0
    for (let q = 0; q < p.length; q += 3) {
      const x = m[0] * p[q] + m[4] * p[q + 1] + m[8] * p[q + 2] + m[12] - mid[0], y = m[1] * p[q] + m[5] * p[q + 1] + m[9] * p[q + 2] + m[13] - mid[1], z = m[2] * p[q] + m[6] * p[q + 1] + m[10] * p[q + 2] + m[14] - mid[2]
      far = Math.max(far, x * x + y * y + z * z)
    }
    const reach = Math.sqrt(far)
    const radius = glow.radius * scale
    // Priced as the app prices it (glowBudget.ts spendGlow): by its nearest points, never nearer than a quarter of the way in.
    const edge = Math.max(mid[2] - reach, 1e-4)
    const px = (radius * perCell) / Math.max(edge, mid[2] * 0.25)
    const shown = Math.min(px, largest)
    const area = mid[2] < -reach || (radius * perCell) / edge < limits.smallestPx * css ? 0 : (Math.PI * shown * shown) / (width * height)
    list.push({ i, solid: s, matrix: m, radius, core: s.model.opacity > 0 ? (s.model.pointSize ?? 0) * scale : 0, count, away: len(mid), keep: area })
    return -1
  })) short.add(s.piece.thing)
  if (list.length === 0) return null
  // The nearest object first, by its middle, each taking what is left (allocateGlow).
  list.sort((a, b) => a.away - b.away)
  let halos = limits.halos, screens = limits.screens
  let wanted = 0, given = 0
  for (const h of list) {
    const area = h.keep
    const give = area > 0 ? Math.max(0, Math.min(h.count, halos, limits.each, Math.floor(screens / area))) : 0
    halos -= give
    screens -= give * area
    if (area > 0) wanted += h.count
    given += give
    h.keep = h.count > 0 ? give / h.count : 0
  }
  const noise = haloNoise()
  const flowA = [(job.time * 0.013) % 1, (job.time * 0.007) % 1], flowB = [(job.time * 0.0221) % 1, (job.time * 0.0119) % 1]
  const work = new Allowance(HALO_MAX_WORK, deadline)
  for (const h of inTurn(list.filter((h) => h.keep > 0), work, THING_SHARE, (h) => h.solid.piece.thing, (h, from) => {
    const glow = h.solid.model.glow!
    const m = h.matrix, p = h.solid.positions, colors = h.solid.colors
    for (let i = from; i < h.count; i++) {
      if (!work.more()) return i
      work.spent++
      const px3 = p[i * 3], py3 = p[i * 3 + 1], pz3 = p[i * 3 + 2]
      const x = m[0] * px3 + m[4] * py3 + m[8] * pz3 + m[12], y = m[1] * px3 + m[5] * py3 + m[9] * pz3 + m[13], depth = m[2] * px3 + m[6] * py3 + m[10] * pz3 + m[14]
      if (depth <= cam.near) continue
      const seed = ((i + 1) * 0.6180339887498949) % 1
      const keep = h.keep >= 1 ? 1 : Math.min(1, Math.max(0, (h.keep - seed) * 25))
      const att = perCell / depth
      const px = h.radius * att
      const shown = Math.min(px, largest)
      const away = Math.hypot(x, y, depth)
      const fade = keep * smoothstep(limits.smallestPx * css, 1.5 * limits.smallestPx * css, px) * smoothstep((0.5 * shown) / att, shown / att, away) * fogShare(cam.fog, away)
      if (fade <= 0.001) continue
      const cx = width / 2 + x * att, cy = height / 2 - y * att
      const x0 = Math.max(0, Math.floor(cx - shown)), x1 = Math.min(width - 1, Math.ceil(cx + shown)), y0 = Math.max(0, Math.floor(cy - shown)), y1 = Math.min(height - 1, Math.ceil(cy + shown))
      if (x0 > x1 || y0 > y1) continue
      work.spent += (x1 - x0 + 1) * (y1 - y0 + 1)
      const core = h.core > 0 ? Math.min(limits.pointMaxPx * css, Math.max(POINT_MIN_PX * css, h.core * att)) / 2 : 0
      const hole = core / Math.max(shown, 1e-4)
      const cos = Math.cos(seed * 2 * Math.PI), sin = Math.sin(seed * 2 * Math.PI)
      const r = colors[i * 3], g = colors[i * 3 + 1], b = colors[i * 3 + 2]
      const z = 1 / depth
      for (let py = y0; py <= y1; py++) {
        const v = -(py + 0.5 - cy) / shown
        for (let qx = x0; qx <= x1; qx++) {
          const u = (qx + 0.5 - cx) / shown
          const d2 = u * u + v * v
          if (d2 >= 1) continue
          // How much of the pixel is not behind a face.
          let open = 0
          const k = py * SS * frame.W + qx * SS
          for (let oy = 0; oy < SS; oy++) for (let ox = 0; ox < SS; ox++) if (z >= frame.iz[k + oy * frame.W + ox]) open++
          if (open === 0) continue
          const fall = (Math.exp(-3 * d2) - RIM) / (1 - RIM)
          const qu = cos * u + sin * v, qv = -sin * u + cos * v
          const n = noise(qu * 0.42 + seed * 7.13 + flowA[0], qv * 0.42 + seed * 3.71 + flowA[1]) * 0.65 + noise(qu * 0.97 - seed * 3.71 - flowB[0], qv * 0.97 - seed * 7.13 - flowB[1]) * 0.35
          let a = Math.min(1, fall * (0.7 + 0.3 * 1.7 * smoothstep(0.18, 0.82, n)) * glow.strength * fade)
          if (hole > 0) a *= smoothstep(hole * 0.85, hole * 1.05, Math.sqrt(d2))
          if (a < 0.002) continue
          a *= open / (SS * SS)
          const q = (py * width + qx) * 3
          const left = glow.light ? 1 : 1 - a
          picture.rgb[q] = r * a + picture.rgb[q] * left; picture.rgb[q + 1] = g * a + picture.rgb[q + 1] * left; picture.rgb[q + 2] = b * a + picture.rgb[q + 2] * left
          if (Math.max(r, g, b) * a > 0.0005) picture.solid[q / 3] = 1
          share[h.i] += a
        }
      }
    }
    return -1
  })) short.add(h.solid.piece.thing)
  return { wanted, drawn: given }
}
const RIM = Math.exp(-3)

let noiseTable: Float32Array | null = null
/** The halos' tiling cloud, three octaves, read smoothly between its 128 by 128 points (glowHalos.ts haloNoise). */
function haloNoise(): (u: number, v: number) => number {
  const size = 128
  if (!noiseTable) {
    noiseTable = new Float32Array(size * size)
    const rand = (x: number, y: number, s: number): number => { const h = Math.sin((x % s) * 127.1 + (y % s) * 311.7 + s * 74.7) * 43758.5453; return h - Math.floor(h) }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let v = 0
      for (const [cells, w] of [[8, 0.55], [16, 0.3], [32, 0.15]]) {
        const fx = (x / size) * cells, fy = (y / size) * cells, ix = Math.floor(fx), iy = Math.floor(fy), sx = smoothstep(0, 1, fx - ix), sy = smoothstep(0, 1, fy - iy)
        const a = rand(ix, iy, cells), b = rand(ix + 1, iy, cells), c = rand(ix, iy + 1, cells), d = rand(ix + 1, iy + 1, cells)
        v += w * (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy)
      }
      noiseTable[y * size + x] = v
    }
  }
  const t = noiseTable
  return (u, v) => {
    const x = (u - Math.floor(u)) * size - 0.5, y = (v - Math.floor(v)) * size - 0.5
    const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy
    const x0 = (ix + size) % size, x1 = (ix + 1) % size, y0 = ((iy + size) % size) * size, y1 = ((iy + 1) % size) * size
    return (t[y0 + x0] * (1 - fx) + t[y0 + x1] * fx) * (1 - fy) + (t[y1 + x0] * (1 - fx) + t[y1 + x1] * fx) * fy
  }
}

interface Mip { w: number; h: number; rgb: Float32Array }

/** Read a picture between its pixels; outside it the edge repeats, or with `border` nothing is there. */
function sample(m: Mip, u: number, v: number, border: boolean, out: number[], weight: number): void {
  if (border && (u < 0 || u > 1 || v < 0 || v > 1)) return
  const x = Math.min(m.w - 1, Math.max(0, u * m.w - 0.5)), y = Math.min(m.h - 1, Math.max(0, v * m.h - 0.5))
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(m.w - 1, x0 + 1), y1 = Math.min(m.h - 1, y0 + 1), fx = x - x0, fy = y - y0
  const a = (y0 * m.w + x0) * 3, b = (y0 * m.w + x1) * 3, c = (y1 * m.w + x0) * 3, d = (y1 * m.w + x1) * 3
  for (let k = 0; k < 3; k++) out[k] += weight * ((m.rgb[a + k] * (1 - fx) + m.rgb[b + k] * fx) * (1 - fy) + (m.rgb[c + k] * (1 - fx) + m.rgb[d + k] * fx) * fy)
}

/** Where the two blur passes read, in texels of what they read, and how much each counts (postprocessing's MipmapBlurPass). */
const DOWN: Array<[number, number, number]> = [[-1, 1, 0.125], [1, 1, 0.125], [-1, -1, 0.125], [1, -1, 0.125], [-2, 2, 0.05556], [0, 2, 0.05556], [2, 2, 0.05556], [-2, 0, 0.05556], [2, 0, 0.05556], [-2, -2, 0.05556], [0, -2, 0.05556], [2, -2, 0.05556], [0, 0, 0.05556]]
const UP: Array<[number, number, number]> = [[-1, 1, 0.0625], [0, 1, 0.125], [1, 1, 0.0625], [-1, 0, 0.125], [0, 0, 0.25], [1, 0, 0.125], [-1, -1, 0.0625], [0, -1, 0.125], [1, -1, 0.0625]]

/** The bloom of lines and dots, added to the picture. Faces carry no light, so they never do. Worked at the size of the app's own frame, since it spreads by so many of its pixels. */
function addBloom(picture: Half, frame: Frame, { width, height, shape }: SceneJob): void {
  const { width: across, height: down, dots } = SCREENS[shape]
  const w = Math.round(across * dots), h = Math.round(down * dots)
  // The lit pixels of the frame, each spread over the app's pixels it covers: most pictures have little light in them.
  const lit: Mip = { w, h, rgb: new Float32Array(w * h * 3) }
  const light = new Float32Array(w * h)
  const kx = w / frame.W, ky = h / frame.H
  const spread = (visit: (k: number, q: number, part: number) => void, only: (k: number) => boolean): void => {
    for (let y = 0; y < frame.H; y++) for (let x = 0; x < frame.W; x++) {
      const k = y * frame.W + x
      if (!only(k)) continue
      for (let v = Math.floor(y * ky); v < Math.min(h, (y + 1) * ky); v++) {
        const tall = Math.min(v + 1, (y + 1) * ky) - Math.max(v, y * ky)
        for (let u = Math.floor(x * kx); u < Math.min(w, (x + 1) * kx); u++) { const part = tall * (Math.min(u + 1, (x + 1) * kx) - Math.max(u, x * kx)); if (part > 1e-9) visit(k, v * w + u, part) }
      }
    }
  }
  if (!frame.light.some((l) => l > 0)) return
  spread((k, q, part) => { light[q] += frame.light[k] * part }, (k) => frame.light[k] > 0)
  // A pixel of the app's blooms whole once any light is in it: its faces' share of the colour too.
  spread((k, q, part) => { if (light[q] >= 0.0005) for (let c = 0; c < 3; c++) lit.rgb[q * 3 + c] += frame.rgb[k * 3 + c] * part }, () => true)
  let any = false
  for (let q = 0; q < w * h; q++) {
    const o = q * 3
    if (0.2126 * lit.rgb[o] + 0.7152 * lit.rgb[o + 1] + 0.0722 * lit.rgb[o + 2] > BLOOM.threshold) any = true
    else lit.rgb[o] = lit.rgb[o + 1] = lit.rgb[o + 2] = 0
  }
  if (!any) return
  const pass = (from: Mip, w: number, h: number, taps: typeof DOWN, border: boolean, base?: Mip): Mip => {
    const to: Mip = { w, h, rgb: new Float32Array(w * h * 3) }
    const sum = [0, 0, 0]
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      sum[0] = sum[1] = sum[2] = 0
      const u = (x + 0.5) / w, v = (y + 0.5) / h
      for (const [dx, dy, weight] of taps) sample(from, u + dx / from.w, v + dy / from.h, border, sum, weight)
      const q = (y * w + x) * 3
      for (let c = 0; c < 3; c++) to.rgb[q + c] = base ? base.rgb[q + c] + (sum[c] - base.rgb[q + c]) * BLOOM.radius : sum[c]
    }
    return to
  }
  const downs: Mip[] = []
  for (let i = 0; i < BLOOM.levels; i++) { const last = downs[i - 1] ?? lit; downs.push(pass(last, Math.max(1, Math.round(last.w / 2)), Math.max(1, Math.round(last.h / 2)), DOWN, true)) }
  let up = downs[BLOOM.levels - 1]
  for (let i = BLOOM.levels - 2; i >= 0; i--) up = pass(up, downs[i].w, downs[i].h, UP, false, downs[i])
  const sum = [0, 0, 0]
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    sum[0] = sum[1] = sum[2] = 0
    sample(up, (x + 0.5) / width, (y + 0.5) / height, false, sum, BLOOM.intensity)
    for (let c = 0; c < 3; c++) picture.rgb[(y * width + x) * 3 + c] += sum[c]
  }
}


/** Linear light to the bytes a screen shows, over the page's near-black wherever nothing was drawn. */
function finish(picture: Half, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 3)
  for (let q = 0; q < width * height; q++) {
    const r = byte(picture.rgb[q * 3]), g = byte(picture.rgb[q * 3 + 1]), b = byte(picture.rgb[q * 3 + 2])
    const page = 1 - Math.max(Math.min(1, picture.solid[q]), Math.max(r, g, b) / 255)
    out[q * 3] = Math.min(255, r + BACKGROUND[0] * page + 0.5)
    out[q * 3 + 1] = Math.min(255, g + BACKGROUND[1] * page + 0.5)
    out[q * 3 + 2] = Math.min(255, b + BACKGROUND[2] * page + 0.5)
  }
  return out
}

/** An object's corners in the camera's frame: one buffer, as long as the largest object. */
let viewed = new Float64Array(0)

/** Every shot of a job, one after another. */
export function drawScene(job: SceneJob): Picture[] {
  const began = performance.now(), end = began + (job.within ?? SCENE_DRAW_MS)
  const unstood = new Set<number>()
  const solids = standAll(job, began + (end - began) / 4, unstood)
  try {
    // Each picture has its part of the time that is left.
    return job.shots.map((shot, i) => { const now = performance.now(); return drawShot(shot, job, solids, now + (end - now) / (job.shots.length - i), unstood) })
  } finally {
    viewed = new Float64Array(0)
    kept = null
  }
}
