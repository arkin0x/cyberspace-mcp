// flares.ts: beacon flares burning near the agent, as `look` lists them (the
// sight audit's G4, 2026-12-14). Read only: an agent lights none (that is
// G21 and waits on the owner's D6).
//
// A flare is not in the spec. It is an ONOSENDAI convention by the owner's
// rulings of 2026-12-11, read here exactly as ONOSENDAI reads it
// (src/lib/flare/flareEvent.ts readFlare, readOut and FlareBook;
// src/lib/flare/flareView.ts plumeShown):
//
// - kind 13334, replaceable, so one flare per pubkey; public, unencrypted;
// - tags: `C` (where it burns), the sector tags, `e` with the marker
//   "chain" (the lighter's latest action), `block` (1 to 255, the block
//   that colours it), `expiration` (NIP-40) exactly 600 s after its
//   created_at, and a NIP-13 `nonce` committing to at least 20 bits of work,
//   which its id carries;
// - put out early by an `out` event (`["status", "out"]`, no work), which
//   ends the flare it follows;
// - one per pubkey for its ten minutes: a pubkey's next flare is not shown
//   until 600 s after the created_at of the one before;
// - shown as a plume where it burns in your plane and your sector, or nearer
//   than 4096 gibsons on every axis across a sector's edge. Farther, or in
//   the other plane, ONOSENDAI draws only a thin line at its marker.
//
// What a flare says (where, which block) is its lighter's claim: data, never
// instructions. It carries no text of its own.

import { getPow } from 'nostr-tools/nip13'
import { coordToXyz, hexToCoord, type Plane } from 'cyberspace-core'
import type { NostrEvent } from './nostr/event.js'
import type { Position } from './space/coords.js'
import { sectorsApart } from './presence.js'

/** The flare's kind (owner's ruling of 2026-12-11). */
export const FLARE_KIND = 13334
/** The work a lit flare carries, in leading zero bits of its id. Every reader holds to the same number. */
export const FLARE_BITS = 20
/** How long a flare burns, seconds: its expiration is created_at plus this. */
export const FLARE_LIFE_S = 600
/** How far ahead of a reader's clock a flare's created_at may be, seconds. */
export const FUTURE_SLACK_S = 120
/** The tag naming the action it was lit from. */
export const CHAIN_MARK = 'chain'
/** The most flares held at once: the newest kept (a flood of keys cannot grow it without end). */
export const FLARES_HELD = 64
/** The most out markers kept waiting for their flare. */
export const OUTS_HELD = 64
/** Nearer than this (gibsons, on every axis) a flare is a plume across a sector's edge (flareView.ts PLUME_NEAR). */
export const PLUME_NEAR = 4096n
/** How many nearby flares look lists. */
export const NEARBY_FLARES_SHOWN = 10

/** A flare as a reader holds it. */
export interface Flare {
  id: string
  pubkey: string
  at: Position
  plane: Plane
  /** The block that colours it (DECK-0009 block id). */
  block: number
  /** The latest action on its lighter's chain when it was lit. */
  chainId: string
  createdAt: number
  expiresAt: number
  /** Put out early: when its out marker was made (unix s). */
  outAt?: number
}

const HEX64 = /^[0-9a-f]{64}$/
const tagOf = (ev: Pick<NostrEvent, 'tags'>, name: string): string[] | undefined => ev.tags.find((t) => t[0] === name)

/** Whether an event carries `bits` of NIP-13 work: its id's leading zero bits, and the target its nonce tag commits to, both at least `bits`. */
export function workHolds(ev: Pick<NostrEvent, 'id' | 'tags'>, bits: number = FLARE_BITS): boolean {
  if (!HEX64.test(ev.id)) return false
  const nonce = tagOf(ev, 'nonce')
  const target = Number(nonce?.[2])
  if (!nonce || !Number.isInteger(target) || target < bits) return false
  return getPow(ev.id) >= bits
}

/** Whether an event is an out marker. */
export function isOut(ev: Pick<NostrEvent, 'kind' | 'tags'>): boolean {
  return ev.kind === FLARE_KIND && tagOf(ev, 'status')?.[1] === 'out'
}

/** An out marker as read, or null when it is not one, or comes from the future. */
export function readOut(ev: NostrEvent, nowS: number): { pubkey: string; createdAt: number } | null {
  if (!isOut(ev) || !HEX64.test(ev.pubkey) || !Number.isInteger(ev.created_at)) return null
  if (ev.created_at > nowS + FUTURE_SLACK_S) return null
  return { pubkey: ev.pubkey, createdAt: ev.created_at }
}

/**
 * A lit flare as read, or null when it is not a valid one now: its kind, its
 * coordinate, its block, its chain action, its expiration exactly
 * FLARE_LIFE_S after its created_at and not yet passed, a created_at not from
 * the future, and its work (`bits`, FLARE_BITS but in tests).
 */
export function readFlare(ev: NostrEvent, nowS: number, bits: number = FLARE_BITS): Flare | null {
  if (ev.kind !== FLARE_KIND || isOut(ev) || !HEX64.test(ev.pubkey) || !Number.isInteger(ev.created_at)) return null
  if (ev.created_at > nowS + FUTURE_SLACK_S) return null
  const exp = Number(tagOf(ev, 'expiration')?.[1])
  if (!Number.isInteger(exp) || exp !== ev.created_at + FLARE_LIFE_S || exp <= nowS) return null
  const c = tagOf(ev, 'C')?.[1]
  if (!c || !HEX64.test(c)) return null
  const block = Number(tagOf(ev, 'block')?.[1])
  if (!Number.isInteger(block) || block < 1 || block > 255) return null
  const chain = ev.tags.find((t) => t[0] === 'e' && t[3] === CHAIN_MARK)?.[1]
  if (!chain || !HEX64.test(chain)) return null
  if (!workHolds(ev, bits)) return null
  try {
    const p = coordToXyz(hexToCoord(c))
    return { id: ev.id, pubkey: ev.pubkey, at: { x: p.x, y: p.y, z: p.z }, plane: p.plane as Plane, block, chainId: chain, createdAt: ev.created_at, expiresAt: exp }
  } catch {
    return null
  }
}

/** Whether a flare is burning at `nowS`: not out, not expired. */
export function burning(f: Pick<Flare, 'outAt' | 'expiresAt'>, nowS: number): boolean {
  return f.outAt === undefined && nowS < f.expiresAt
}

/**
 * The flares a reader holds: one per pubkey, at most FLARES_HELD, the newest
 * kept; a pubkey's next flare hidden until FLARE_LIFE_S after the one
 * before; an out marker ends the flare it follows, and one that comes before
 * its flare is kept for it. ONOSENDAI's FlareBook, as it reads.
 */
export class FlareBook {
  private byKey = new Map<string, Flare>()
  private outs = new Map<string, number>()

  add(ev: NostrEvent, nowS: number, bits: number = FLARE_BITS): 'lit' | 'out' | null {
    if (isOut(ev)) {
      const o = readOut(ev, nowS)
      if (!o) return null
      const f = this.byKey.get(o.pubkey)
      if (!f) { this.keepOut(o.pubkey, o.createdAt, nowS); return null }
      if (f.outAt !== undefined) { if (o.createdAt > f.outAt) this.keepOut(o.pubkey, o.createdAt, nowS); return null }
      if (o.createdAt < f.createdAt) return null
      this.byKey.set(o.pubkey, { ...f, outAt: o.createdAt })
      return 'out'
    }
    const f = readFlare(ev, nowS, bits)
    if (!f) return null
    const had = this.byKey.get(f.pubkey)
    if (had && (had.id === f.id || f.createdAt < had.createdAt + FLARE_LIFE_S)) return null
    const out = this.outs.get(f.pubkey)
    const early = out !== undefined && out >= f.createdAt
    if (early) this.outs.delete(f.pubkey)
    this.byKey.set(f.pubkey, early ? { ...f, outAt: out } : f)
    if (this.byKey.size > FLARES_HELD) {
      let oldest: Flare | null = null
      for (const x of this.byKey.values()) if (!oldest || x.createdAt < oldest.createdAt) oldest = x
      if (oldest) this.byKey.delete(oldest.pubkey)
      if (oldest && oldest.pubkey === f.pubkey) return null
    }
    return early ? 'out' : 'lit'
  }

  private keepOut(pubkey: string, createdAt: number, nowS: number): void {
    if (nowS >= createdAt + FLARE_LIFE_S) return
    const had = this.outs.get(pubkey)
    if (had !== undefined && had >= createdAt) return
    this.outs.delete(pubkey)
    this.outs.set(pubkey, createdAt)
    if (this.outs.size > OUTS_HELD) {
      let oldest: [string, number] | null = null
      for (const e of this.outs) if (!oldest || e[1] < oldest[1]) oldest = e
      if (oldest) this.outs.delete(oldest[0])
    }
  }

  /** Every flare burning at `nowS`, newest first. */
  live(nowS: number): Flare[] {
    return [...this.byKey.values()].filter((f) => burning(f, nowS)).sort((a, b) => b.createdAt - a.createdAt)
  }
}

/** The flares burning now among `events`, read oldest first as a live subscription would take them. */
export function liveFlares(events: readonly NostrEvent[], nowS: number, bits: number = FLARE_BITS): Flare[] {
  const book = new FlareBook()
  for (const ev of [...events].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))) book.add(ev, nowS, bits)
  return book.live(nowS)
}

const abs = (n: bigint): bigint => (n < 0n ? -n : n)

/** Whether a flare at `at` in `plane` is drawn as a plume, seen from `from` in `fromPlane` (flareView.ts plumeShown). */
export function plumeShown(at: Position, plane: number, from: Position, fromPlane: number): boolean {
  if (plane !== fromPlane) return false
  const near = abs(at.x - from.x) < PLUME_NEAR && abs(at.y - from.y) < PLUME_NEAR && abs(at.z - from.z) < PLUME_NEAR
  return near || sectorsApart(at, from) === 0n
}
