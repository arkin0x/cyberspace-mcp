// model.ts: a place to draw, as the drawing thread takes it: each different
// object once, as flat arrays (copying a city of vertex objects to a thread
// would hold the server up longer than drawing it), and where each copy of it
// stands. Everything is measured from the scene's origin, so the numbers stay
// small and no coordinate crosses to the thread.
//
// Two frames. Cyberspace's axes, which an SNO's model and every offset an
// agent gives use: +x right, +y up, +z toward the black sun. And the render
// frame, which ONOSENDAI draws in: the same with z negated (sno-core
// toRender). Names say which; pictures come out the same way round as the app's.

import { animOf, type Motion } from 'sno-core/anim'
import { drawnGlow, drawnPointSize } from 'sno-core/glow'
import type { Pose, V3 } from 'sno-core/pose'
import { TICKS_PER_UNIT, drawnOpacity, type ShardMode, type ShardModel } from 'sno-core/shards'
import { blocks } from '../walkConstrain.js'

/** One object's shape and look. */
export interface SceneModel {
  mode: ShardMode
  /** Corners in model units, render frame, xyz triples. */
  positions: Float32Array
  /** A colour for each corner, 0 to 1, as the palette gives it. */
  colors: Float32Array
  /** Corner numbers, three to a face. */
  faces: Uint32Array
  /** A colour for each face, when the object has them. */
  faceColors: Float32Array | null
  /** 0 to 1. */
  opacity: number
  motions: readonly Motion[]
  /** A point's width in model units; absent for the app's own; 0 for none. */
  pointSize?: number
  glow?: { light: boolean; radius: number; strength: number }
  /** Whether a walker stands on it. */
  solid: boolean
}

/** One copy of a model, standing somewhere. */
export interface ScenePiece {
  /** Its number in `models`. */
  model: number
  /** Which thing it belongs to (SceneThing): an object and everything it places are one thing. */
  thing: number
  /** Its root object's origin, gibsons from the scene's origin, cyberspace axes. */
  at: V3
  /** Gibsons to one of the root's model units. */
  scale: number
  /** The turn that stands the root on the Earth, or null. */
  pose: Pose | null
  /** From this object out to the root: each placement's matrix (sno-core partMatrix) and the model it stands in, whose motion carries it. */
  links: Array<{ matrix: number[]; parent: number }>
  /** The cube it is sealed to, gibsons from the scene's origin, cyberspace axes: nothing outside is drawn. Null for none. */
  clip: { lo: V3; hi: V3 } | null
}

/** What a report calls a thing. */
export interface SceneThing {
  name: string
  /** Planned, or already placed. */
  planned: boolean
  /** Its origin, gibsons from the scene's origin. */
  at: V3
}

export interface SceneModels {
  models: SceneModel[]
  pieces: ScenePiece[]
  things: SceneThing[]
}

/** An object as flat arrays. */
export function sceneModel(s: ShardModel): SceneModel {
  const n = s.vertices.length
  const positions = new Float32Array(n * 3)
  const colors = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const { p, t, c } = s.vertices[i]
    positions[i * 3] = p[0] + (t ? t[0] / TICKS_PER_UNIT : 0)
    positions[i * 3 + 1] = p[1] + (t ? t[1] / TICKS_PER_UNIT : 0)
    positions[i * 3 + 2] = -(p[2] + (t ? t[2] / TICKS_PER_UNIT : 0))
    colors[i * 3] = c[0]
    colors[i * 3 + 1] = c[1]
    colors[i * 3 + 2] = c[2]
  }
  const faces = new Uint32Array(s.faces.length * 3)
  s.faces.forEach((f, i) => faces.set(f, i * 3))
  let faceColors: Float32Array | null = null
  if (s.facecolors && s.facecolors.length === s.faces.length && s.faces.length > 0) {
    faceColors = new Float32Array(s.faces.length * 3)
    s.facecolors.forEach((c, i) => faceColors!.set(c, i * 3))
  }
  const size = drawnPointSize(s)
  const glow = drawnGlow(s)
  return {
    mode: s.mode, positions, colors, faces, faceColors, opacity: drawnOpacity(s), motions: animOf(s), solid: blocks(s),
    ...(size !== undefined ? { pointSize: size / TICKS_PER_UNIT } : {}),
    ...(glow ? { glow: { light: glow.style === 'light', radius: glow.radius / TICKS_PER_UNIT, strength: glow.strength / 100 } } : {}),
  }
}
