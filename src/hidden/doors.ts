// doors.ts: a locked door and its room (DECK-0004 §3.7), ported from
// ONOSENDAI src/lib/doors.ts (origin/v2 4db7253e) so a door this server
// writes opens in ONOSENDAI exactly as one ONOSENDAI writes.
//
// A door is a chest (kind 3341) with one `["door", "<height>"]` tag and,
// optionally, `look` tags (§3.6): the closed look drawn until its user opens
// it, and the open look after. Its sealed plaintext is one entry,
// `["room", "<door secret, 64 lowercase hex>"]`. What its author hides in
// the room (the aligned region of the door's height that holds its C, in its
// plane) at exactly that height goes into a room bag: an ordinary kind 33330
// keyed by
//
//   room_key       = SHA-256( UTF-8("cyberspace:door") || location_key || door_secret )
//   room_lookup_id = SHA-256( room_key )
//
// signed by the door's signer, with no height, hint, sector or contents tag
// and an empty content.
//
// The door secret is knowledge, as an item is. This server keeps the secrets
// of the doors it sealed in its state directory (keys/doors.json, mode 600, like
// the agent's key and its items), so it can hide more in a room later; it
// never shows one in a tool's answer and never writes one anywhere else. A
// finder learns it only by opening the door, and this server keeps what it
// learned that way beside its own (keys/found-doors.json), with the same care.
// One secret per room: a second door of the same signer, height, region and
// plane reuses it (§3.7.5); a room in the other plane gets a secret of its own.

import { createHash, randomBytes } from 'node:crypto'
import { v2 as nip44 } from 'nostr-tools/nip44'
import { bytesToHex, hexToBytes } from '../nostr/event.js'
import type { BagSettings, ChestItem } from './bags.js'
import type { BagKey } from './bagReader.js'
import type { StateDir } from '../state/dir.js'
import type { Plane } from 'cyberspace-core'
import type { Position } from '../space/coords.js'

/** The domain prefix of a room key (§3.7.2): 15 ASCII bytes. */
export const DOOR_KDF_PREFIX = 'cyberspace:door'

/** The largest look written, in bytes of its payload (ONOSENDAI looks.ts MAX_LOOK_BYTES; §3.6 Size). */
export const MAX_LOOK_BYTES = 16_384

const HEX64 = /^[0-9a-f]{64}$/

/** A room's key: SHA-256 of the prefix, the room region's location key and the door secret (§3.7.2). */
export function roomKey(locationKey: Uint8Array, doorSecret: Uint8Array): Uint8Array {
  if (locationKey.length !== 32 || doorSecret.length !== 32) throw new Error('A room key needs a 32-byte location key and a 32-byte door secret.')
  return new Uint8Array(createHash('sha256').update(Buffer.from(DOOR_KDF_PREFIX, 'utf8')).update(locationKey).update(doorSecret).digest())
}

/** A room bag's `d`: SHA-256 of its key, 64 lowercase hex (§3.7.2). */
export function roomLookupId(key: Uint8Array): string {
  return createHash('sha256').update(key).digest('hex')
}

/** A room bag as published (§3.7.2): no height, no hint, no sector, no contents, an empty content. */
export const ROOM_BAG_SETTINGS: BagSettings = { heightTag: false, hint: null, riddle: '', contents: false, money: false }

/** A new door secret: 32 bytes from the platform's secure source, as hex. One per room (§3.7.5). */
export function newDoorSecret(): string {
  return randomBytes(32).toString('hex')
}

/** A door's plaintext entries (§3.7.1): exactly one room entry. */
export function roomEntries(secretHex: string): unknown[] {
  if (!HEX64.test(secretHex)) throw new Error('A door secret is 64 lowercase hex characters.')
  return [['room', secretHex]]
}

/** The door secret in a door's decrypted plaintext: the first well-formed room entry, or null. */
export function doorSecretOf(plaintext: string): string | null {
  let parsed: unknown
  try { parsed = JSON.parse(plaintext) } catch { return null }
  if (!Array.isArray(parsed)) return null
  for (const e of parsed) if (Array.isArray(e) && e[0] === 'room' && typeof e[1] === 'string' && HEX64.test(e[1])) return e[1]
  return null
}

/**
 * A chest's door height (§3.7.1; ONOSENDAI looks.ts doorHeightOf): the number
 * in its one `door` tag; null when it carries none (an ordinary chest);
 * `malformed` when there is more than one, or its height is not a well-formed
 * height of at least 1.
 */
export function doorHeightOf(tags: readonly (readonly string[])[]): number | null | 'malformed' {
  const doors = tags.filter((t) => Array.isArray(t) && t[0] === 'door')
  if (doors.length === 0) return null
  const h = doors[0][1]
  return doors.length === 1 && typeof h === 'string' && /^[1-9][0-9]{0,2}$/.test(h) ? Number(h) : 'malformed'
}

/** The door secret sealed in a door, read with the secret half of its lock; null when it holds none. Throws on the wrong key, as a chest does. */
export function doorSecretWithKey(door: Pick<ChestItem, 'senderPubkey' | 'payload'>, secretHex: string): string | null {
  return doorSecretOf(nip44.decrypt(door.payload, nip44.utils.getConversationKey(hexToBytes(secretHex), door.senderPubkey)))
}

/**
 * Whether a chest's `door` tag breaks a rule a reader MUST drop it for
 * (§3.7.1; ONOSENDAI doorRefusal and hidden.ts fromInner): a malformed
 * height, one above the bag it was found in, one not below the room it
 * stands in, or a place outside its bag's cube. False for a plain chest.
 */
export function doorMisplaced(tags: readonly (readonly string[])[], at: Position, bag: Pick<BagKey, 'height' | 'base'>, inARoom: boolean): boolean {
  const h = doorHeightOf(tags)
  if (h === null) return false
  if (h === 'malformed' || h > bag.height || (inARoom && h >= bag.height)) return true
  return !inRoom({ x: BigInt(bag.base.x), y: BigInt(bag.base.y), z: BigInt(bag.base.z) }, bag.height, at)
}

/** What a room is opened with: its door's place and height, who signed the door, and the secret read from it. */
export interface OpenedDoor {
  signer: string
  at: Position
  plane: Plane
  height: number
  secret: string
}

/** A room's bag as the reader takes it, and the only author it is read from (§3.7.3). */
export interface RoomBag extends BagKey {
  room: { signer: string; plane: Plane }
}

/** The bag of the room behind an opened door. `locationKey` is the key of the room's region: the cube of the door's height holding the door. */
export function roomBagOf(door: OpenedDoor, locationKey: Uint8Array): RoomBag {
  const key = roomKey(locationKey, hexToBytes(door.secret))
  const base = regionBase(door.at, door.height)
  return {
    lookupId: roomLookupId(key), keyHex: bytesToHex(key), height: door.height,
    base: { x: base.x.toString(), y: base.y.toString(), z: base.z.toString() }, room: { signer: door.signer, plane: door.plane },
  }
}

/** Whether a point is inside the room of a door standing at `door` with height `h` (the same plane is the caller's to check). */
export function inRoom(door: Position, h: number, p: Position): boolean {
  const s = BigInt(h)
  return (p.x >> s) === (door.x >> s) && (p.y >> s) === (door.y >> s) && (p.z >> s) === (door.z >> s)
}

/** The aligned base of the region of height `h` holding a point. */
export function regionBase(at: Position, h: number): Position {
  const s = BigInt(h)
  return { x: (at.x >> s) << s, y: (at.y >> s) << s, z: (at.z >> s) << s }
}

/** A door this server sealed, as doors.json keeps it. The secret never leaves this file. */
export interface OwnDoor {
  doorId: string
  name: string
  lock: string
  at: { x: string; y: string; z: string }
  plane: Plane
  /** The door's height: its room is the region of this height holding `at`. */
  height: number
  /** The height of the bag that holds the door event. */
  bagHeight: number
  secret: string
  createdAt: number
  /** The room bag's lookup id, once something has been hidden in the room (so a move or a removal knows a room bag when it sees one). */
  roomLookupId?: string
}

/** Someone else's door this agent opened, as found-doors.json keeps it. Knowledge, as a held item is: with it the room opens again. */
export interface FoundDoor {
  doorId: string
  signer: string
  at: { x: string; y: string; z: string }
  plane: Plane
  height: number
  secret: string
  openedAt: number
  /** Opened by a look on its way, not by the agent itself (find, open_chest): it makes room for others first. */
  passed?: true
}

interface FoundDoorsFile { version: 1; doors: FoundDoor[] }
const FOUND_DOORS_FILE = 'keys/found-doors.json'
/**
 * The most opened doors kept, and the most of them that a look only passed
 * (as items.json bounds seen items): past either, the longest known of those
 * a look passed go. One the agent opened itself never makes room: with no
 * room left a new door is not kept, and is opened again when it is met.
 */
export const FOUND_DOORS_KEPT = 1000
export const FOUND_DOORS_PASSED = 200

/** The doors of others this agent opened, kept as DoorStore keeps its own (mode 600, never shown). */
export class FoundDoorStore {
  private doors: FoundDoor[]

  constructor(private readonly dir: StateDir) {
    const f = dir.readJson<FoundDoorsFile | null>(FOUND_DOORS_FILE, null)
    this.doors = f?.version === 1 && Array.isArray(f.doors) ? f.doors.filter((d) => HEX64.test(d.secret)) : []
  }

  all(): readonly FoundDoor[] { return this.doors }

  /** One of these doors, by its event id. */
  byId(doorId: string): FoundDoor | null {
    return this.doors.find((d) => d.doorId === doorId) ?? null
  }

  /** Keep a door just opened. The same door read again changes nothing, but one a look had passed is the agent's own find once it opens it itself. `defer`: written by flush, once a bag-opening pass ends. */
  add(door: FoundDoor, defer = false): void {
    const had = this.byId(door.doorId)
    if (had && (!had.passed || door.passed)) return
    const kept = this.doors.filter((d) => d !== had)
    const passed = kept.filter((d) => d.passed)
    if (kept.length >= FOUND_DOORS_KEPT || (door.passed && passed.length >= FOUND_DOORS_PASSED)) {
      if (!passed.length) return
      kept.splice(kept.indexOf(passed[0]), 1)
    }
    const { passed: only, ...rest } = door
    this.doors = [...kept, only ? { ...rest, passed: only } : rest]
    this.dirty = true
    if (!defer) this.flush()
  }

  private dirty = false

  flush(): void {
    if (!this.dirty) return
    this.dirty = false
    this.dir.writeJson(FOUND_DOORS_FILE, { version: 1, doors: this.doors } satisfies FoundDoorsFile)
  }
}

/** A kept door as roomBagOf takes it. */
export function openedDoorOf(d: OwnDoor | FoundDoor, me: string): OpenedDoor {
  return { signer: 'signer' in d ? d.signer : me, at: toPos(d.at), plane: d.plane, height: d.height, secret: d.secret }
}

interface DoorsFile { version: 1; doors: OwnDoor[] }
const DOORS_FILE = 'keys/doors.json'

/** The doors this server sealed, with their secrets, kept in the state directory (mode 600). */
export class DoorStore {
  readonly doors: OwnDoor[]

  constructor(private readonly dir: StateDir) {
    const f = dir.readJson<DoorsFile | null>(DOORS_FILE, null)
    this.doors = f?.version === 1 && Array.isArray(f.doors) ? f.doors.filter((d) => HEX64.test(d.secret)) : []
  }

  /** The room a placement at this point, plane and height falls in: one of this server's doors of exactly that height (§3.7.4), or null. */
  roomAt(at: Position, plane: Plane, height: number): OwnDoor | null {
    return this.doors.find((d) => d.height === height && d.plane === plane && inRoom(toPos(d.at), d.height, at)) ?? null
  }

  /** The secret for a new door here: the room's own when it already has a door of this signer (§3.7.5), else a fresh one. */
  secretFor(at: Position, plane: Plane, height: number): string {
    return this.roomAt(at, plane, height)?.secret ?? newDoorSecret()
  }

  /** Keep a door once its bag is written. */
  add(door: OwnDoor): void {
    this.doors.push(door)
    this.save()
  }

  /** One of these doors, by its event id. */
  byId(id: string): OwnDoor | null {
    return this.doors.find((d) => d.doorId === id) ?? null
  }

  /** The other doors of a door's room: the same signer (all of these are), height, region and plane (§3.7.5). */
  siblings(door: OwnDoor): OwnDoor[] {
    return this.doors.filter((d) => d !== door && d.height === door.height && d.plane === door.plane && inRoom(toPos(door.at), door.height, toPos(d.at)))
  }

  /** Remember a room's bag, on every door of the room. */
  noteRoom(door: OwnDoor, lookupId: string): void {
    let changed = false
    for (const d of [door, ...this.siblings(door)]) if (d.roomLookupId !== lookupId) { d.roomLookupId = lookupId; changed = true }
    if (changed) this.save()
  }

  /** Whether a bag is the room bag of one of these doors. */
  isRoomBag(lookupId: string): boolean {
    return this.doors.some((d) => d.roomLookupId === lookupId)
  }

  /** Forget a door once it is removed. */
  remove(id: string): void {
    const i = this.doors.findIndex((d) => d.doorId === id)
    if (i >= 0) { this.doors.splice(i, 1); this.save() }
  }

  private save(): void {
    this.dir.writeJson(DOORS_FILE, { version: 1, doors: this.doors } satisfies DoorsFile)
  }
}

const toPos = (p: { x: string; y: string; z: string }): Position => ({ x: BigInt(p.x), y: BigInt(p.y), z: BigInt(p.z) })
