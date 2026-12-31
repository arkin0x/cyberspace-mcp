// gameItems.ts: the three things a game gives a player to place, as entries
// of a bag (DECK-0010): a gravity well (kind 3345, §8.12), an Aurora (kind
// 3344, §8.8) and a found blueprint card (kind 3343, §7). ONOSENDAI writes
// them in src/lib/gravityWell/wellRules.ts, src/lib/aurora/auroraEntry.ts and
// src/lib/blueprint/format.ts; these write the same tags in the same order.
//
// The DECK holds nobody to having mined the cores or won the stone: a reader
// can't tell. ONOSENDAI does, by what it lets a player place. So nothing here
// decides who may: place.ts keeps each behind a switch that is off.

import type { Plane } from 'cyberspace-core'
import { finalizeEvent } from 'nostr-tools/pure'
import type { BagEntry, Rumor } from '../hidden/bags.js'
import { isReference } from '../hidden/bags.js'
import { HEX_64, isAuthentic, type EventTemplate, type NostrEvent } from '../nostr/event.js'
import { placeFromHex, placeOf, positionHex, sameCube, type Position } from '../space/coords.js'

export const CARD_KIND = 3343
export const AURORA_KIND = 3344
export const WELL_KIND = 3345
/** A blueprint's public record, which a card carries whole. */
export const RECORD_KIND = 33343
/** A room: where a well pulls and an Aurora sets the sky. Its entries stand only in the bag of this height. */
export const ROOM_HEIGHT = 12
export const CORE_STEPS: readonly number[] = [1, 2, 4, 8, 16, 32]
export const STRENGTHS: readonly string[] = ['0.5', '1', '2']
/** The most standing wells a reader applies in one room (§8.12.8). */
export const MAX_WELLS = 64
/** The least time between two changes of a room's wells or Aurora that every reader shows (§8.12.6, §8.8.6). */
export const CHANGE_GAP_S = 60
/** The longest a record may be, as its canonical serialization (§5.2). */
export const RECORD_MAX_BYTES = 98_304

const COLOR = /^#[0-9a-f]{6}$/
const SECONDS = /^(0|[1-9][0-9]*)$/

/** What a well and an Aurora share: where, since when, and whether picked up. */
interface Standing { at: Position; plane: Plane; placed: number; out: boolean }
/** `fromWell`: placed from a Well item, so its entry carries ["from", "well"] and its pick-up returns the Well (§8.12.4). */
export interface Well extends Standing { cores: number; strength: string; fromWell?: boolean }
export interface Aurora extends Standing { color: string }

const standing = (kind: number, s: Standing, own: string[][], createdAt: number, after: string[][] = []): EventTemplate => ({
  kind, created_at: createdAt, content: '',
  tags: [['version', '1'], ['C', positionHex(s.at, s.plane)], ...own, ['placed', String(s.placed)], ...after, ...(s.out ? [['status', 'out']] : []), ['-']],
})

export const wellTemplate = (w: Well, createdAt: number): EventTemplate => standing(WELL_KIND, w, [['cores', String(w.cores)], ['strength', w.strength]], createdAt, w.fromWell ? [['from', 'well']] : [])
export const auroraTemplate = (a: Aurora, createdAt: number): EventTemplate => standing(AURORA_KIND, a, [['color', a.color]], createdAt)

/** A well or an Aurora, signed with its own tags: "A writer writes the tags above and no others" (DECK-0010 §8.8.4, §8.12.4), so signEvent's client tag stays off these two, and only these two. */
export function signStanding(template: EventTemplate, secretKey: Uint8Array): NostrEvent {
  if (template.kind !== WELL_KIND && template.kind !== AURORA_KIND) throw new Error('only a well or an Aurora is signed without the client tag')
  const e = finalizeEvent(template, secretKey)
  return { id: e.id, pubkey: e.pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content, sig: e.sig }
}

/** The bag an entry was found in: what a reader checks it against. */
export interface FoundIn { pubkey: string; createdAt: number; room: Position }

/** The value of the one tag of this name with exactly one value; undefined when there is none; null when malformed. */
function only(tags: readonly string[][], name: string): string | undefined | null {
  const all = tags.filter((t) => t[0] === name)
  if (all.length === 0) return undefined
  return all.length === 1 && all[0].length === 2 ? all[0][1] : null
}

/** What §8.8.7 and §8.12.8 ask of both entries, or null. */
function readStanding(e: BagEntry, kind: number, bag: FoundIn): (Standing & { tags: string[][] }) | null {
  if (isReference(e) || e.kind !== kind || e.pubkey !== bag.pubkey || !isAuthentic(e as NostrEvent)) return null
  const c = only(e.tags, 'C')
  const placed = only(e.tags, 'placed')
  const status = only(e.tags, 'status')
  if (only(e.tags, 'version') !== '1' || !c || !HEX_64.test(c) || !placed || !SECONDS.test(placed) || (status !== undefined && status !== 'out')) return null
  const at = placeFromHex(c)
  if (!sameCube(at, placeOf(bag.room, at.plane), ROOM_HEIGHT)) return null
  if (Number(placed) > e.created_at || e.created_at > bag.createdAt) return null
  return { at: at.position, plane: at.plane, placed: Number(placed), out: status === 'out', tags: e.tags }
}

/** A well as every reader takes it, or null when they ignore the entry. */
export function readWell(e: BagEntry, bag: FoundIn): Well | null {
  const s = readStanding(e, WELL_KIND, bag)
  const cores = s && only(s.tags, 'cores')
  const strength = s && only(s.tags, 'strength')
  if (!s || !cores || !CORE_STEPS.map(String).includes(cores) || !strength || !STRENGTHS.includes(strength)) return null
  // Anything but exactly one ["from", "well"] is a well placed from cores (§8.12.4): a rewrite then writes no from tag.
  const from = only(s.tags, 'from')
  return { at: s.at, plane: s.plane, placed: s.placed, out: s.out, cores: Number(cores), strength, ...(from === 'well' ? { fromWell: true } : {}) }
}

export function readAurora(e: BagEntry, bag: FoundIn): Aurora | null {
  const s = readStanding(e, AURORA_KIND, bag)
  const color = s && only(s.tags, 'color')
  return s && color && COLOR.test(color) ? { at: s.at, plane: s.plane, placed: s.placed, out: s.out, color } : null
}

export const isColor = (c: unknown): c is string => typeof c === 'string' && COLOR.test(c)

/** The same entry marked picked up: never taken out of its bag, or an older copy of the bag could stand it again (§8.8.6). */
export function pickedUp(e: BagEntry, bag: FoundIn, now: number): EventTemplate | null {
  const well = readWell(e, bag)
  if (well) return wellTemplate({ ...well, out: true }, Math.max(now, well.placed))
  const aurora = readAurora(e, bag)
  return aurora ? auroraTemplate({ ...aurora, out: true }, Math.max(now, aurora.placed)) : null
}

// ---- the card ------------------------------------------------------------------

const RECORD_TAGS: Record<string, number> = { d: 2, version: 2, encrypted: 4, title: 2, alt: 2, 'no-broadcast': 1 }

/**
 * A blueprint's record as a card carries it: its canonical serialization
 * (§5.2). Throws in a few words for one every reader drops: its signature,
 * its size, its tags (§5.4, checks 1 to 3) or a sheet that is not JSON. The
 * sheet's own rules (checks 4 to 11) are ONOSENDAI's to check.
 */
export function recordText(raw: unknown): string {
  const e = raw as NostrEvent
  if (!e || typeof e !== 'object' || e.kind !== RECORD_KIND || !Array.isArray(e.tags) || typeof e.content !== 'string') throw new Error(`it is not a blueprint record (kind ${RECORD_KIND})`)
  const { id, pubkey, created_at, kind, tags, content, sig } = e
  const text = JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig })
  if (!isAuthentic(e)) throw new Error("the record's signature does not verify")
  if (Buffer.byteLength(text) > RECORD_MAX_BYTES) throw new Error(`the record is over ${RECORD_MAX_BYTES} bytes`)
  const names = tags.map((t) => t[0])
  if (new Set(names).size !== names.length || tags.some((t) => RECORD_TAGS[t[0]] !== t.length)) throw new Error('the record has a tag that readers refuse')
  const sealed = tags.find((t) => t[0] === 'encrypted')
  if (!HEX_64.test(only(tags, 'd') ?? '') || only(tags, 'version') !== '1' || sealed?.[1] !== 'aes-256-gcm' || sealed[3] !== 'cyberspace:blueprint') throw new Error('the record lacks a tag that readers ask for')
  try { if (!JSON.parse(content)) throw new Error() } catch { throw new Error("the record's sheet is not JSON") }
  return text
}

/** A copy of a card, left at a place (§7.5): the creator's record unchanged, under the placer's own signature. */
export const cardTemplate = (record: string, at: Position, plane: Plane, createdAt: number): EventTemplate => ({
  kind: CARD_KIND, created_at: createdAt, content: record, tags: [['C', positionHex(at, plane)], ['-']],
})

/** Whether a bag's entry is a card its readers show (§7.2). */
export function readsAsCard(e: BagEntry, bag: Pick<FoundIn, 'pubkey'>): boolean {
  if (isReference(e) || e.kind !== CARD_KIND || e.pubkey !== bag.pubkey || !isAuthentic(e as NostrEvent)) return false
  try { return recordText(JSON.parse((e as Rumor).content)) === e.content } catch { return false }
}
