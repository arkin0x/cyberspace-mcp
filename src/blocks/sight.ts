// sight.ts: which cells the agent can aim at, by the rule of ONOSENDAI's
// block cursor (lib/terrain/raycast.ts raycast and aimTest; scene/
// TerrainLayer.tsx): a ray from the eye walks cell to cell (Amanatides and
// Woo) and stops at the first block, any block but the liquid the eye is in,
// clear blocks included. A cell is in sight when some ray from the eye's cell
// reaches it before any block, within the cursor's reach. A buried block a
// cave far away opens onto is out of sight, as it is for a player.
//
// Cells are offsets from the eye's cell, the eye at its centre.

/** The liquids, walked through and swum in (ONOSENDAI lib/terrain/blocks.ts passable: Tidewater, Magmaflow). */
export const LIQUID_IDS: ReadonlySet<number> = new Set([11, 12])

type BlockAt = (i: number, j: number, k: number) => number

/** Where rays are aimed in a cell: its centre, and on each face toward the eye, its centre and four points near its corners. */
function aimPoints(t: readonly [number, number, number]): Array<[number, number, number]> {
  const pts: Array<[number, number, number]> = [[t[0], t[1], t[2]]]
  const inset = 0.4
  for (let a = 0; a < 3; a++) {
    if (t[a] === 0) continue
    const face = t[a] - Math.sign(t[a]) * 0.5
    const [b, c] = [(a + 1) % 3, (a + 2) % 3]
    for (const [ub, uc] of [[0, 0], [-inset, -inset], [-inset, inset], [inset, -inset], [inset, inset]]) {
      const p: [number, number, number] = [0, 0, 0]
      p[a] = face
      p[b] = t[b] + ub
      p[c] = t[c] + uc
      pts.push(p)
    }
  }
  return pts
}

/**
 * Whether one ray from the eye's centre toward `toward` enters cell `t`
 * before any block stops it, within `max` (the distance at which it enters).
 * The cursor's rule: the eye's own liquid is passed through until open space.
 */
function rayReaches(blockAt: BlockAt, toward: readonly [number, number, number], t: readonly [number, number, number], max: number): boolean {
  const len = Math.hypot(toward[0], toward[1], toward[2])
  if (!(len > 0)) return false
  const d = [toward[0] / len, toward[1] / len, toward[2] / len]
  const p = [0.5, 0.5, 0.5]
  const c = [0, 0, 0]
  const step = [0, 0, 0], tMax = [Infinity, Infinity, Infinity], tDelta = [Infinity, Infinity, Infinity]
  for (let a = 0; a < 3; a++) {
    if (d[a] > 0) { step[a] = 1; tMax[a] = (c[a] + 1 - p[a]) / d[a]; tDelta[a] = 1 / d[a] }
    else if (d[a] < 0) { step[a] = -1; tMax[a] = (p[a] - c[a]) / -d[a]; tDelta[a] = 1 / -d[a] }
  }
  // aimTest: the eye's cell first. A block there (not a liquid) stops every ray at once; a liquid is the eye's own.
  const eyeId = blockAt(0, 0, 0)
  let eye = 0
  let out = true
  if (eyeId !== 0) {
    if (!LIQUID_IDS.has(eyeId)) return false
    eye = eyeId
    out = false
  }
  const steps = Math.ceil(3 * max) + 3
  for (let n = 0; n < steps; n++) {
    const a = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : (tMax[1] < tMax[2] ? 1 : 2)
    const at = tMax[a]
    if (at > max) return false
    c[a] += step[a]
    tMax[a] += tDelta[a]
    const id = blockAt(c[0], c[1], c[2])
    // The eye's own liquid is passed through until open space, never aimed at (aimTest).
    const swum = id !== 0 && !out && id === eye
    if (c[0] === t[0] && c[1] === t[1] && c[2] === t[2] && !swum) return true
    if (id === 0) { out = true; continue }
    if (swum) continue
    return false
  }
  return false
}

/** Whether the cell at offset `t` from the eye's cell is in sight: some ray reaches it before any block, within `max`. */
export function inSight(blockAt: BlockAt, t: readonly [number, number, number], max: number): boolean {
  // The eye's own cell: a block there is what the cursor takes at once; the liquid the eye is in, never.
  if (t[0] === 0 && t[1] === 0 && t[2] === 0) return !LIQUID_IDS.has(blockAt(0, 0, 0))
  for (const p of aimPoints(t)) if (rayReaches(blockAt, p, t, max)) return true
  return false
}

/** The six face neighbours of a cell. */
export const FACES: ReadonlyArray<readonly [number, number, number]> = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]

/**
 * Whether a block can be put in the open cell at offset `t`: the cursor
 * places on the face of a block it aims at, so some ray must reach the cell
 * and go on into a block beside it, within `max`.
 */
export function placeableInSight(blockAt: BlockAt, t: readonly [number, number, number], max: number): boolean {
  if (blockAt(t[0], t[1], t[2]) !== 0) return false
  for (const f of FACES) {
    const n: [number, number, number] = [t[0] + f[0], t[1] + f[1], t[2] + f[2]]
    if (blockAt(n[0], n[1], n[2]) === 0) continue
    // Aim at the face of the neighbour that the open cell touches: through the open cell, into the block.
    const face: [number, number, number] = [t[0] + f[0] * 0.5, t[1] + f[1] * 0.5, t[2] + f[2] * 0.5]
    const pts: Array<[number, number, number]> = [face]
    const axes = [0, 1, 2].filter((a) => f[a] === 0)
    for (const [u, v] of [[-0.4, -0.4], [-0.4, 0.4], [0.4, -0.4], [0.4, 0.4]]) {
      const p: [number, number, number] = [...face]
      p[axes[0]] += u
      p[axes[1]] += v
      pts.push(p)
    }
    for (const p of pts) if (rayReaches(blockAt, p, t, max) && rayReaches(blockAt, p, n, max)) return true
  }
  return false
}
