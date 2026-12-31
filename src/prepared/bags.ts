// bags.ts: what a plan asks of each bag it touches, worked out whole before
// anything is sent: the objects that go out first, the bag as it will be, and
// the events left with nothing naming them. The same code writes a dry run's
// bags and the real ones, so what was checked is what is placed.
//
// A bag is rewritten only when a piece of it changed, and carries every entry
// that is not the plan's forward untouched (spec 7.6).

import { randomBytes } from 'node:crypto'
import type { Plane } from 'cyberspace-core'
import {
  BAG_SAFE_BYTES, HIDDEN_KIND, MAX_REFERENCES_PER_BAG, OBJECT_KIND, bagSettingsOf, bagTemplate, entryKey, isReference, itemLineage, objectTemplateOf, rumorOf,
  shardInnerTemplate, type BagEntry, type BagSettings, type Reference,
} from '../hidden/bags.js'
import { bagMeter, bagSizeRefusal, planFit, referenceFor, signedBytes, utf8Bytes, withReferences, type FitCandidate } from '../hidden/bagFit.js'
import { regionKeyAt, type RegionKey } from '../hidden/crypto.js'
import { signEvent, type EventTemplate, type NostrEvent } from '../nostr/event.js'
import { placeFromHex, positionHex, type Position } from '../space/coords.js'
import { Refusal } from '../tool.js'
import { AURORA_KIND, CHANGE_GAP_S, MAX_WELLS, ROOM_HEIGHT, auroraTemplate, cardTemplate, pickedUp, readAurora, readWell, signStanding, wellTemplate, type FoundIn } from './gameItems.js'
import { bodyHash, cubeName, goesByReference, pieceHash, type Piece, type PieceType, type Plan } from './plan.js'
import { soundTemplate } from './sounds.js'

/** How far ahead of the clock a bag may be dated before readers ignore what is in it (§8.8.7). */
const FUTURE_SLACK_S = 300
/** Says nothing in public of its height, its place, or what it holds. */
const SILENT: BagSettings = { heightTag: false, hint: null, riddle: '', contents: false, money: false }
/** Asks Cyberspace TV and feeds not to show the bag (spec 8.13). */
const NO_BROADCAST = ['no-broadcast']
const NO_BROADCAST_BYTES = JSON.stringify(NO_BROADCAST).length + 1

/** The tags every version of a bag is given anew. */
const WRITTEN_TAGS = new Set(['d', 'encrypted', 'version', 'H', 'h', 'contents', 'client'])

/** A piece as it stands: its entry in its bag. */
export interface PlacedPiece {
  /** Its id in the plan. */
  id: string
  type: PieceType
  /** Its place, 64 hex, and its bag. */
  C: string
  height: number
  lookupId: string
  /** pieceHash and bodyHash of the plan's piece it was made from. */
  hash: string
  body: string
  entry: BagEntry
  /** The object its reference names, sent on its own. */
  object?: Loose
}

/** An event of ours that a bag names, or that none does any more. */
export interface Loose { address: string; id: string }

/** A bag the plan is concerned with. */
export interface Target {
  lookupId: string
  height: number
  key: RegionKey
  base: Position
  want: Piece[]
  was: Map<string, PlacedPiece>
}

/** The bag as the relays hold it. */
export interface Current {
  /** The newest version any of them has. */
  event: NostrEvent | null
  entries: BagEntry[]
  /** The version the canonical relay itself has, by id. */
  first: string | null
  /** The least created_at a new version has to pass: past everything this key is known to have sent there. */
  floor: number
}

/** A bag nobody of this key's has written yet. */
export const NO_BAG: Current = { event: null, entries: [], first: null, floor: 0 }

export interface Signer { sk: Uint8Array; pubkey: string }

export interface BuiltBag {
  target: Target
  /** Its new version, or the request to delete it when nothing is left. */
  event: NostrEvent
  deleted: boolean
  bytes: number
  objects: Array<{ event: NostrEvent; piece: Piece }>
  places: Map<string, PlacedPiece | null>
  /** Objects no bag names once this one is out. */
  retired: Loose[]
  card: boolean
}

/** Which of two versions a relay keeps. */
export const newer = (a: Pick<NostrEvent, 'id' | 'created_at'>, b: Pick<NostrEvent, 'id' | 'created_at'> | undefined): boolean => !b || a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id)

const addressOf = (e: NostrEvent): string => `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`

/** Every bag the plan wants something in, or has something in, by lookup id; with `taken`, those that something was taken out of too. */
export function targetsOf(plan: Plan | null, placed: ReadonlyMap<string, PlacedPiece>, taken: ReadonlyArray<Pick<PlacedPiece, 'C' | 'height'>> = []): Map<string, Target> {
  const out = new Map<string, Target>()
  const byCube = new Map<string, Target>()
  const at = (p: Position, height: number): Target => {
    const cube = cubeName(p, height)
    let t = byCube.get(cube)
    if (!t) {
      const key = regionKeyAt(p, height, height)
      const h = BigInt(height)
      t = { lookupId: key.lookupId, height, key, base: { x: (p.x >> h) << h, y: (p.y >> h) << h, z: (p.z >> h) << h }, want: [], was: new Map() }
      byCube.set(cube, t)
      out.set(t.lookupId, t)
    }
    return t
  }
  for (const p of plan?.pieces ?? []) at(p.at, p.height).want.push(p)
  for (const p of placed.values()) at(placeFromHex(p.C).position, p.height).was.set(p.id, p)
  for (const p of taken) at(placeFromHex(p.C).position, p.height)
  return out
}

/** Whether nothing in this bag has to change. */
export function untouched(t: Target, current: Current, plane: Plane): boolean {
  const have = new Set(current.entries.map(entryKey))
  const want = new Map(t.want.map((p) => [p.id, p]))
  for (const p of t.want) { const was = t.was.get(p.id); if (!was || was.hash !== pieceHash(p, plane) || !have.has(entryKey(was.entry))) return false }
  return [...t.was.keys()].every((id) => want.has(id))
}

/** The tags of a standing entry that a change of strength or colour carries on: which placement it is. */
const placementOf = (e: BagEntry): string => (isReference(e) ? '' : JSON.stringify(['C', 'placed'].map((n) => e.tags.find((t) => t[0] === n)?.[1])))
const isOut = (e: BagEntry): boolean => !isReference(e) && e.tags.some((t) => t[0] === 'status')

/**
 * Where a piece is in its bag, or -1: its very entry, or the one that came of
 * it when the same key moved or changed it in ONOSENDAI or with the tools. A
 * reference is known by its object, an item by its lineage, a well or an
 * Aurora by its placement: another of the key's own in the same room is not it.
 */
export function findPiece(entries: ReadonlyArray<BagEntry | null>, p: PlacedPiece): number {
  const key = entryKey(p.entry)
  const same = entries.findIndex((e) => !!e && entryKey(e) === key)
  if (same >= 0) return same
  const mine = p.entry
  return entries.findIndex((e) => {
    if (!e || isReference(e) !== isReference(mine)) return false
    if (isReference(e) || isReference(mine)) return (e as Reference)[0] === (mine as Reference)[0] && (e as Reference)[1] === (mine as Reference)[1]
    if (e.kind !== mine.kind || e.pubkey !== mine.pubkey) return false
    if (p.type === 'well' || p.type === 'aurora') return !isOut(e) && placementOf(e) === placementOf(mine)
    return itemLineage(e as NostrEvent) === itemLineage(mine as NostrEvent)
  })
}

/** Pieces that something else with the key changed (their entry is another), or took out of their bag. */
export function editedElsewhere(t: Target, current: Current): { changed: PlacedPiece[]; gone: PlacedPiece[] } {
  const have = new Set(current.entries.map(entryKey))
  const other = [...t.was.values()].filter((p) => !have.has(entryKey(p.entry)))
  return { changed: other.filter((p) => findPiece(current.entries, p) >= 0), gone: other.filter((p) => findPiece(current.entries, p) < 0) }
}

export interface BuildOptions {
  signer: Signer
  plane: Plane
  now: number
  /** Where a reference says its object is. */
  relayHint: string
  /** The piece where it stood until now, when that was another bag. */
  elsewhere: (id: string) => PlacedPiece | undefined
}

/** The bag's next version. Throws a Refusal, naming pieces by number, when it cannot be written. */
export async function buildBag(t: Target, current: Current, o: BuildOptions): Promise<BuiltBag> {
  const { signer, plane, now } = o
  const settings = current.event ? bagSettingsOf(current.event, t.height) : SILENT
  const loud = settings.heightTag || !!settings.hint || !!settings.riddle || !!settings.contents || !!settings.money
  // Taking pieces out of such a bag is always possible: it goes on saying what its author had it say.
  if (loud && t.want.length > 0) {
    throw new Refusal(`The key already has an h${t.height} bag at this place that says something about itself in public. A prepared place is silent, so this one is not written there. Turn those off for that bag in ONOSENDAI, or use a key of its own.`)
  }
  const createdAt = Math.max(now, (current.event?.created_at ?? 0) + 1, current.floor + 1)
  if (createdAt > now + FUTURE_SLACK_S) throw new Refusal(`The h${t.height} bag there is dated in the future, so readers would ignore a newer one. Check this machine's clock.`)
  const bag: FoundIn = { pubkey: signer.pubkey, createdAt, room: t.base }
  const entries: Array<BagEntry | null> = [...current.entries]
  const places = new Map<string, PlacedPiece | null>()
  const retired: Loose[] = []
  const wanted = new Map(t.want.map((p) => [p.id, p]))
  /** Where a piece of ours is in the bag now, or -1. */
  const indexOf = (p: PlacedPiece | undefined): number => (p ? findPiece(entries, p) : -1)
  const roomChanged = (): void => {
    const wait = current.event ? current.event.created_at + CHANGE_GAP_S - now : 0
    if (wait > 0) throw new Refusal(`Wells and Auroras of one room change at most once a minute (DECK-0010 §8.12.6). Run it again in ${wait} s.`)
  }

  for (const [id, was] of t.was) {
    const next = wanted.get(id)
    if (next && next.body.type === was.type) continue
    const i = indexOf(was)
    if (i >= 0) {
      const out = pickedUp(entries[i]!, bag, now)
      if (out) { roomChanged(); entries[i] = signStanding(out, signer.sk) } else entries[i] = null
    }
    if (was.object) retired.push(was.object)
    places.set(id, null)
  }

  const fresh: Array<{ piece: Piece; entry: NostrEvent }> = []
  const put = (p: Piece, entry: BagEntry, i: number, object?: Loose): void => {
    if (i >= 0) entries[i] = entry
    else entries.push(entry)
    places.set(p.id, { id: p.id, type: p.body.type, C: positionHex(p.at, plane), height: p.height, lookupId: t.lookupId, hash: pieceHash(p, plane), body: bodyHash(p), entry, ...(object ? { object } : {}) })
  }
  for (const p of t.want) {
    const was = t.was.get(p.id)?.type === p.body.type ? t.was.get(p.id) : undefined
    const i = indexOf(was)
    if (was && i >= 0 && was.hash === pieceHash(p, plane) && entryKey(entries[i]!) === entryKey(was.entry)) continue
    const b = p.body
    if (b.type === 'well') {
      const old = i >= 0 ? readWell(entries[i]!, bag) : null
      // Only its strength: the same placement goes on, and what it was placed from with it. Anything else is a new one, in place of a picked-up entry when there is one (§8.12.9).
      const same = old && !old.out && was!.C === positionHex(p.at, plane) && old.cores === b.cores
      const taken = new Set([...places.values()].flatMap((x) => (x ? [entryKey(x.entry)] : [])))
      const spare = i >= 0 ? i : entries.findIndex((e) => !!e && readWell(e, bag)?.out === true && !taken.has(entryKey(e)))
      roomChanged()
      put(p, signStanding(wellTemplate({ at: p.at, plane, cores: b.cores, strength: b.strength, placed: same ? old.placed : now, fromWell: same ? old.fromWell : false, out: false }, now), signer.sk), spare)
    } else if (b.type === 'aurora') {
      const auroras = entries.flatMap((e, k) => (e && !isReference(e) && e.kind === AURORA_KIND ? [{ k, read: readAurora(e, bag) }] : []))
      if (auroras.some(({ k, read }) => k !== i && read && !read.out)) throw new Refusal(`The key already has an Aurora standing in the room of piece ${p.n}, and has one a room.`)
      const at = i >= 0 ? i : auroras[0]?.k ?? -1
      const old = at >= 0 ? readAurora(entries[at]!, bag) : null
      const same = i >= 0 && old && !old.out && was!.C === positionHex(p.at, plane)
      roomChanged()
      put(p, signStanding(auroraTemplate({ at: p.at, plane, color: b.color, placed: same ? old.placed : now, out: false }, now), signer.sk), at)
    } else if (b.type === 'shard' && was?.object && was.body === bodyHash(p) && i >= 0) {
      // Moved inside its cube: the object says nothing of where it is, so only the reference changes.
      const ref = was.entry as Reference
      put(p, [ref[0], ref[1], ref[2], positionHex(p.at, plane)], i, was.object)
    } else {
      const before = was ?? (o.elsewhere(p.id)?.type === b.type ? o.elsewhere(p.id) : undefined)
      const lineage = before && !isReference(before.entry) ? itemLineage(before.entry as NostrEvent) : null
      const known = (e: EventTemplate): EventTemplate => (lineage ? { ...e, tags: [e.tags[0], ['d', lineage], ...e.tags.slice(1)] } : e)
      let entry: BagEntry
      if (b.type === 'sound') entry = rumorOf(known(soundTemplate(b.sound, p.at, plane, now)), signer.pubkey)
      else if (b.type === 'card') entry = signEvent(known(cardTemplate(b.record, p.at, plane, now)), signer.sk)
      else {
        const inline = signEvent(known({ ...shardInnerTemplate(p.shard!, p.at, plane, now), content: b.payload }), signer.sk)
        fresh.push({ piece: p, entry: inline })
        entry = inline
      }
      if (was?.object) retired.push(was.object)
      put(p, entry, i)
    }
  }

  // Large shards go by reference, then the largest of the rest until the bag fits (bagFit.ts).
  const list = entries.filter((e): e is BagEntry => e !== null)
  const measure = bagMeter(t.lookupId, t.height, SILENT, undefined, createdAt)
  const bytesOf = (es: readonly BagEntry[]): number => measure(es) + NO_BROADCAST_BYTES
  const pieceOf = new Map(fresh.map((f) => [f.entry.id, f.piece]))
  const candidates = fresh.map((f) => referenceFor(f.entry, signer.pubkey, randomBytes(16).toString('hex'), o.relayHint)!)
  const large = new Map<string, FitCandidate>(candidates.filter((c) => goesByReference(pieceOf.get(c.key)!)).map((c) => [c.key, c]))
  const fit = planFit(withReferences(list, large), candidates.filter((c) => !large.has(c.key)), (es) => bagSizeRefusal(bytesOf(es)))
  if (fit.refusal && t.want.length > 0) throw new Refusal(`The h${t.height} bag of piece ${t.want[0]?.n ?? 0} does not hold all that is meant for it: ${bytesOf(withReferences(list, new Map([...large, ...fit.convert])))} of ${BAG_SAFE_BYTES} bytes with every shard by reference. Give some of its pieces another height.`)
  const convert = new Map([...large, ...fit.convert])
  const objects: BuiltBag['objects'] = []
  for (const c of convert.values()) {
    const piece = pieceOf.get(c.key)!
    const event = signEvent(await objectTemplateOf(c.payload, t.key.key, c.d, now), signer.sk)
    if (utf8Bytes(JSON.stringify(event)) > BAG_SAFE_BYTES) throw new Refusal(`Piece ${piece.n} is too large for one event, even on its own.`)
    objects.push({ event, piece })
    const p = places.get(piece.id)!
    places.set(piece.id, { ...p, entry: c.ref, object: { address: addressOf(event), id: event.id } })
  }
  const final = withReferences(list, convert)
  if (final.filter(isReference).length > MAX_REFERENCES_PER_BAG) throw new Refusal(`The h${t.height} bag of piece ${t.want[0]?.n ?? 0} would name more than ${MAX_REFERENCES_PER_BAG} objects, the most ONOSENDAI reads in one. Give some of its pieces another height.`)
  if (t.height === ROOM_HEIGHT && final.filter((e) => readWell(e, bag)?.out === false).length > MAX_WELLS) throw new Refusal(`One room would hold more than ${MAX_WELLS} of the key's gravity wells, the most a player feels.`)

  // The same object under another reference to it, as after a move inside the cube, is still named.
  const named = new Set(final.flatMap((e) => (isReference(e) ? [e[1]] : [])))
  const deleted = final.length === 0
  let event: NostrEvent
  if (deleted) {
    event = signEvent({ kind: 5, created_at: createdAt, content: '', tags: [['a', `${HIDDEN_KIND}:${signer.pubkey}:${t.lookupId}`], ...(current.event ? [['e', current.event.id]] : []), ['k', String(HIDDEN_KIND)]] }, signer.sk)
  } else {
    const template = await bagTemplate(final, t.key.key, t.lookupId, t.height, createdAt, HIDDEN_KIND, loud ? { ...settings, hint: null } : SILENT)
    // A bag that speaks keeps its own hint and the rest of its public tags as they are; a silent one asks not to be broadcast.
    const own = loud ? current.event!.tags.filter((x) => !WRITTEN_TAGS.has(x[0])) : [NO_BROADCAST]
    event = signEvent({ ...template, tags: [...template.tags, ...own] }, signer.sk)
  }
  return {
    target: t, event, deleted, bytes: deleted ? 0 : signedBytes(event), objects, places, retired: retired.filter((l) => !named.has(l.address)),
    card: t.want.some((p) => p.body.type === 'card'),
  }
}

/** A request to delete objects nothing names any more (NIP-09). */
export const deletionOf = (loose: readonly Loose[], signer: Signer, now: number): NostrEvent =>
  signEvent({ kind: 5, created_at: now, content: '', tags: [...loose.flatMap((l) => [['a', l.address], ['e', l.id]]), ['k', String(OBJECT_KIND)]] }, signer.sk)

/**
 * The order bags go out in. What a player finds first is complete: small
 * cubes before the wide ones that hold them, a card's bag after every other.
 * Bags that only lose pieces go last, and taking a place down is the reverse:
 * the card first, then from the widest in.
 */
export function inOrder(bags: readonly BuiltBag[], down: boolean): BuiltBag[] {
  const cards = (b: BuiltBag): boolean => b.card || [...b.target.was.values()].some((p) => p.type === 'card')
  if (down) return [...bags].sort((a, b) => Number(cards(b)) - Number(cards(a)) || b.target.height - a.target.height)
  const losing = (b: BuiltBag): boolean => b.target.want.length === 0
  return [...bags].sort((a, b) => Number(losing(a)) - Number(losing(b)) || Number(a.card) - Number(b.card) || a.target.height - b.target.height)
}
