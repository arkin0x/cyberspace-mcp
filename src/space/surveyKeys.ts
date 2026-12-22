// surveyKeys.ts: the region keys a survey reads a distant place with (survey,
// 2026-12-21): the h12 cube that holds it, every cube inside down to a depth,
// and the thirteen cubes that hold the place itself, as the passive scan has
// them.
//
// Derived straight from the core and handed to the caller, never through
// KeyStore: that store is saved to disk (it would name the place) and keeps
// 4,000 keys, so a few surveys of 594 would push out the agent's own.
//
// A region's number is pair(pair(x, y), z) of its three axis runs' Cantor
// roots (spec 7.2), and the 585 cubes of an h12 cube down to h9 share them:
// 8 runs of h9 on each axis, paired up into 4 of h10, 2 of h11 and 1 of h12.
// So each axis tree is computed once. The thread is given back between
// slices, so other tools answer meanwhile.

import { cantorPair, computeSubtreeCantor, deriveRegionKeys } from 'cyberspace-core'
import { bytesToHex } from '../nostr/event.js'
import type { BagKey } from '../hidden/bagReader.js'
import type { Position } from './coords.js'
import { MAX_COMPUTE_HEIGHT, SCAN_MAX_HEIGHT, SCAN_MIN_HEIGHT } from './regionKeys.js'

/** The smallest cube height a survey may go down to over the whole h12 cube (585 cubes), and the least it can ask (the h12 cube alone). */
export const SURVEY_MIN_DEPTH = 9
export const SURVEY_MAX_DEPTH = SCAN_MAX_HEIGHT
/** How long the thread is held before other work gets a turn, in ms. */
const SLICE_MS = 25

/** One axis: the Cantor root of every aligned run inside the h12 run, by height, in order from the low end. */
function axisRuns(value: bigint, depth: number): Map<number, bigint[]> {
  const base = (value >> BigInt(SCAN_MAX_HEIGHT)) << BigInt(SCAN_MAX_HEIGHT)
  let level = Array.from({ length: 2 ** (SCAN_MAX_HEIGHT - depth) }, (_, i) => computeSubtreeCantor(base + (BigInt(i) << BigInt(depth)), depth, MAX_COMPUTE_HEIGHT))
  const runs = new Map([[depth, level]])
  for (let h = depth + 1; h <= SCAN_MAX_HEIGHT; h++) {
    level = Array.from({ length: level.length / 2 }, (_, i) => cantorPair(level[2 * i], level[2 * i + 1]))
    runs.set(h, level)
  }
  return runs
}

const breathe = (): Promise<void> => new Promise((done) => setImmediate(done))

/**
 * The keys of a survey at `at`, by lookup id, the widest cubes first and the
 * smallest of the whole cube last, so a survey cut short has read the likeliest.
 */
export async function surveyKeys(at: Position, depth: number): Promise<Map<string, BagKey>> {
  const out = new Map<string, BagKey>()
  let since = performance.now()
  const pause = async (): Promise<void> => {
    if (performance.now() - since < SLICE_MS) return
    await breathe()
    since = performance.now()
  }
  const add = (n: bigint, height: number, base: Position): void => {
    const { locationDecryptionKey, lookupIdHex } = deriveRegionKeys(n)
    out.set(lookupIdHex, { lookupId: lookupIdHex, keyHex: bytesToHex(locationDecryptionKey), height, base: { x: base.x.toString(), y: base.y.toString(), z: base.z.toString() } })
  }
  const axes: Array<Map<number, bigint[]>> = []
  for (const v of [at.x, at.y, at.z]) { axes.push(axisRuns(v, depth)); await pause() }
  const wall = (v: bigint, h: number): bigint => (v >> BigInt(h)) << BigInt(h)
  const corner = { x: wall(at.x, SCAN_MAX_HEIGHT), y: wall(at.y, SCAN_MAX_HEIGHT), z: wall(at.z, SCAN_MAX_HEIGHT) }
  const cubesOf = async (h: number): Promise<void> => {
    const [xs, ys, zs] = axes.map((a) => a.get(h)!)
    const side = BigInt(2 ** h)
    for (let i = 0; i < xs.length; i++) {
      for (let j = 0; j < ys.length; j++) {
        const xy = cantorPair(xs[i], ys[j])
        for (let k = 0; k < zs.length; k++) add(cantorPair(xy, zs[k]), h, { x: corner.x + BigInt(i) * side, y: corner.y + BigInt(j) * side, z: corner.z + BigInt(k) * side })
        await pause()
      }
    }
  }
  for (let h = SCAN_MAX_HEIGHT; h > depth; h--) await cubesOf(h)
  // The cubes that hold the place itself, below the depth (and none twice: the rest are in the h12 cube's own).
  for (let h = depth - 1; h >= SCAN_MIN_HEIGHT; h--) {
    const base = { x: wall(at.x, h), y: wall(at.y, h), z: wall(at.z, h) }
    add(cantorPair(cantorPair(computeSubtreeCantor(base.x, h), computeSubtreeCantor(base.y, h)), computeSubtreeCantor(base.z, h)), h, base)
    await pause()
  }
  await cubesOf(depth)
  return out
}
