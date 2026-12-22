// playtest.ts: a stranger with empty pockets walks through what is really on
// the relays (the adventure kit, tool 3, 2026-12-21), to prove an adventure
// can be finished and to name what nobody would reach.
//
// The stranger exists only in memory. It knows what a player standing where
// it stands would know: it reads through a quiet reader (hidden/
// quietReader.ts), so nothing is signed by the agent, published, held or
// logged; it never sees the agent's items, keys or doors; and the build it is
// checked against is looked at only for the report.
//
// It plays by ONOSENDAI's rules, not by what the protocol would allow:
//   - it reads the bags of the thirteen cubes, h0 to h12, around the gibson
//     it stands on (useDiscovery), where it stops, not on the way;
//   - found is not held: an item opens things once it is taken, and nothing
//     opens by itself (useShards addDiscovered, 2026-10-26);
//   - taking anything, and opening a chest or a door, needs it in the same
//     h12 cube, in the same plane (store/onSite.ts, PR #1374). A chest it
//     took is with it, and opens anywhere;
//   - a door found inside a chest opens no room, a misplaced door is dropped,
//     and opening one door of a room opens the others (store/rooms.ts);
//   - besides items, it carries the locks of the regions it stood in and the
//     rooms it opened (DECK-0004 §3.8, lib/keyringLocks.ts).
//
// Places are said as offsets from where it began, never as coordinates: an
// answer goes to the model's company too.

import type { Plane } from 'cyberspace-core'
import type { BuildPiece } from './builds.js'
import { audioLabel, entryKey, isReference, itemLineage, namesNoPlane, planeOfEntry, type ChestItem, type Hidden } from './hidden/bags.js'
import type { BagKey, ReadBag } from './hidden/bagReader.js'
import { openWithSecret, readContents, type ChestEntry } from './hidden/chests.js'
import { regionKeyAt } from './hidden/crypto.js'
import { doorHeightOf, doorMisplaced, doorSecretWithKey, inRoom, regionBase, roomBagOf, type RoomBag } from './hidden/doors.js'
import { lockOf } from './hidden/locks.js'
import { leftOutWords } from './hidden/objectReads.js'
import type { QuietOutcome, QuietReader } from './hidden/quietReader.js'
import { handle } from './items.js'
import { flat, quoted } from './nearby.js'
import { hexToBytes } from './nostr/event.js'
import { objectHandle } from './render.js'
import { distanceBetween, placeOf, sameCube, type Place, type Position } from './space/coords.js'
import { MAX_COMPUTE_HEIGHT, SCAN_MAX_HEIGHT } from './space/regionKeys.js'
import { formatDistance } from './space/units.js'
import { surveyKeys } from './space/surveyKeys.js'
import { unreadEntries, unreadWords, type SurveyType } from './survey.js'
import { Refusal, type ToolResult } from './tool.js'
import { withoutTokens } from './trash.js'

/** Speeds a stretch is timed at, in gibsons a second. */
export const PLAYTEST_SPEEDS = [9, 20, 32] as const
/** The region a player shares with what they take or open (ONOSENDAI onSite.ts ON_SITE_HEIGHT). */
const ON_SITE_HEIGHT = 12
/** The highest door whose room is opened: above it the key is too dear to derive here. */
const MAX_ROOM_HEIGHT = 16
/** How much of a message is said, in characters. */
const MESSAGE_CHARS = 1000
/** What no playtest judges, said in every report. */
const NOT_JUDGED = ['whether walls block the way', 'whether a ship fits', 'whether the clues are fair']
export type PlaytestVerdict = 'finished' | 'not finished' | 'cannot tell' | 'nothing to check'
/** The most lines one list says; the rest are counted. */
const LISTED = 40

/** A thing the stranger has seen. */
interface Found {
  /** As placed and build list it (render.ts objectHandle). */
  id: string
  type: SurveyType
  /** Its author's words, quoted (untrusted). */
  name: string
  text?: string
  signer: string
  /** Its signer is a fact, so a chest vouches for the rumors inside it (chests.ts readContents). */
  vouched: boolean
  lineage: string | null
  at: Position
  plane: Plane
  height: number
  /** Where it is to be had: loose in the world, or inside these opened chests. */
  homes: Array<'loose' | Found>
  key?: { itemPubkey: string; secretHex: string }
  chest?: Pick<ChestItem, 'lockPubkey' | 'senderPubkey' | 'payload' | 'requires'>
  /** A door's height: its room is the cube of this height that holds it. */
  door?: number
  seen: number
  taken?: number
  opened?: number
}

/** Something that opens a lock, and what to call it. */
interface Opener { secretHex: string; words: string }

export interface StrangerDeps {
  /** A reader for one action, ended by the action's own cancel; the stranger closes it. */
  reader: (cancel?: AbortSignal) => QuietReader
  /** Withhold a stranger's words where the operator asked for that (listenTo.ts). */
  quiet: (h: Hidden) => Hidden
  quietContents: (contents: ChestEntry[]) => ChestEntry[]
}

const TYPE_WORDS: Record<SurveyType, string> = { shard: 'shard', message: 'message', key: 'item', chest: 'chest', door: 'locked door', audio: 'sound' }
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
const isChest = (f: Found): boolean => f.type === 'chest' || f.type === 'door'
/** A message as the stranger is told it: on one line, a Cashu token and the key of an NFT claim link blanked, since either is money. */
const spoken = (text: string): string => quoted(withoutTokens(text).text.replace(/(nonfungible\.cash\/claim\/[0-9a-f]+#)[A-Za-z0-9_-]+/gi, '$1[key not shown]'), MESSAGE_CHARS)

export class Stranger {
  private place: Place
  private readonly found = new Map<string, Found>()
  /** What it can open things with, by lock: items it took, regions it stood in, rooms it opened. */
  private readonly openers = new Map<string, Opener>()
  private readonly rooms = new Map<string, RoomBag>()
  private readonly stood: Place[] = []
  private readonly route: string[] = []
  /** Why something may be missing from what it saw. */
  private readonly doubts = new Set<string>()
  /** Things the app may show that this server cannot read, and where. */
  private readonly unread = new Set<string>()

  constructor(private readonly start: Place, private readonly deps: StrangerDeps, private readonly build: { label: string; author: string; pieces: readonly BuildPiece[] } | null) {
    this.place = start
  }

  /**
   * An action that reads: when it is cancelled or fails, the stranger is put
   * back as it was before it, so the same action can be asked for again. The
   * things it knows name each other, so they are copied together.
   */
  private async step<T>(cancel: AbortSignal | undefined, how: () => Promise<T>): Promise<T> {
    const was = structuredClone({ place: this.place, found: this.found, openers: this.openers, rooms: this.rooms, stood: this.stood, route: this.route, doubts: this.doubts, unread: this.unread })
    this.cancel = cancel
    try {
      return await how()
    } catch (err) {
      this.place = was.place
      this.stood.splice(0, this.stood.length, ...was.stood)
      this.route.splice(0, this.route.length, ...was.route)
      for (const k of ['found', 'openers', 'rooms'] as const) { const now = this[k] as Map<string, unknown>; now.clear(); for (const [id, x] of was[k]) now.set(id, x) }
      for (const k of ['doubts', 'unread'] as const) { this[k].clear(); for (const x of was[k]) this[k].add(x) }
      throw err
    } finally {
      this.cancel = undefined
    }
  }
  private cancel: AbortSignal | undefined

  /** Where it stands: what an offset is measured from. */
  get standing(): Place {
    return this.place
  }

  // ---- reading ----------------------------------------------------------------

  /** Stand here: carry the cubes' locks, and read their bags and those of the opened rooms around. */
  private async scan(): Promise<QuietOutcome> {
    const keys = new Map<string, BagKey | RoomBag>(await surveyKeys(this.place.position, SCAN_MAX_HEIGHT))
    // A gibson's own key (h0) is on nobody's keyring (useKeyring hereKeysOf).
    for (const k of keys.values()) if (k.height > 0) this.carry(k, `having stood in its h${k.height} region`)
    for (const [id, room] of this.rooms) if (room.room.plane === this.place.plane && inRoom(basePoint(room), room.height, this.place.position)) keys.set(id, room)
    if (!this.stood.some((p) => p.hex === this.place.hex)) this.stood.push(this.place)
    return this.read(keys)
  }

  private carry(bag: BagKey, words: string): void {
    const lock = lockOf(hexToBytes(bag.keyHex))
    if (lock && !this.openers.has(lock.pubkey)) this.openers.set(lock.pubkey, { secretHex: lock.secretHex, words })
  }

  private async read(keys: ReadonlyMap<string, BagKey | RoomBag>): Promise<QuietOutcome> {
    const reader = this.deps.reader(this.cancel)
    try {
      await reader.read(keys, this.place.plane, (bag) => this.see(bag))
      if (this.cancel?.aborted) throw new Refusal('Cancelled before it was read in full, so it did not happen: the stranger is as it was before.')
      const outcome = reader.outcome()
      for (const f of outcome.failed) this.doubts.add(`${f.url} did not answer in full at step ${this.route.length}: ${f.reason}`)
      if (outcome.cuts || outcome.unasked || outcome.unopened) this.doubts.add(`not every bag was read at step ${this.route.length}: there were too many, or the time ran out`)
      if (outcome.leftOut) this.doubts.add(`at step ${this.route.length}, ${leftOutWords(outcome.leftOut, 'the stranger did not see them')}`)
      return outcome
    } finally {
      reader.close()
    }
  }

  private see(bag: ReadBag): void {
    const room = 'room' in bag.key ? (bag.key as RoomBag).room : null
    // A room is read from its door's signer alone, and holds its door's plane alone (§3.7.2, §3.7.3).
    if (room && bag.event.pubkey !== room.signer) return
    for (const raw of bag.items) {
      if (raw.plane !== this.start.plane && !namesNoPlane(raw)) continue
      if (raw.type === 'chest' && doorMisplaced(raw.inner.tags, raw.at, bag.key, room !== null)) continue
      const h = this.deps.quiet(raw)
      this.file({ body: h, id: h.eventId, signer: h.inner.pubkey, vouched: true, tags: h.inner.tags, lineage: h.ref ? (h.ref[0] === 'a' ? h.ref[1] : null) : itemLineage(h.inner), at: h.at, plane: h.plane, height: h.height, home: 'loose' })
    }
    // What the read left out is a doubt (read, above), not something this server cannot read.
    const leftOut = new Set(bag.leftOut.map(entryKey))
    for (const e of unreadEntries(bag)) if (!leftOut.has(entryKey(e)) && [null, this.start.plane].includes(planeOfEntry(e))) this.unread.add(`${unreadWords(e)}, in a bag of its h${bag.key.height} cube`)
  }

  private file(x: { body: Pick<Hidden, 'type' | 'shard' | 'text' | 'key' | 'chest' | 'audio'>; id: string; signer: string; vouched: boolean; tags: readonly string[][]; lineage: string | null; at: Position; plane: Plane; height: number; home: 'loose' | Found }): void {
    const id = objectHandle(x.id)
    const had = this.found.get(id)
    if (had) {
      if (!had.homes.includes(x.home)) had.homes.push(x.home)
      return
    }
    const b = x.body
    const door = b.type === 'chest' ? doorHeightOf(x.tags) : null
    this.found.set(id, {
      id, type: typeof door === 'number' ? 'door' : b.type, signer: x.signer, vouched: x.vouched, lineage: x.lineage, at: x.at, plane: x.plane, height: x.height, homes: [x.home], seen: this.route.length,
      name: b.type === 'message' ? '' : quoted(b.shard?.name ?? b.key?.name ?? b.chest?.name ?? (b.audio ? audioLabel(b.audio) : '')),
      ...(b.type === 'message' ? { text: spoken(b.text ?? '') } : {}),
      ...(b.key ? { key: { itemPubkey: b.key.itemPubkey, secretHex: b.key.secretHex } } : {}),
      ...(b.chest ? { chest: b.chest } : {}),
      ...(typeof door === 'number' ? { door } : {}),
    })
  }

  // ---- where things are ---------------------------------------------------------

  /** Whether the stranger may take or open this from where it stands. */
  private onSite(f: Found): boolean {
    return f.homes.some((home) => (home === 'loose'
      ? sameCube(this.place, placeOf(f.at, f.plane), ON_SITE_HEIGHT)
      : (home.type === 'chest' && home.taken !== undefined) || this.onSite(home)))
  }

  /** In the app's NEARBY list: the cube it was hidden in holds the stranger (lib/nearby.ts itemNearby). */
  private nearby(f: Found): boolean {
    return f.homes.includes('loose') && sameCube(this.place, placeOf(f.at, f.plane), f.height)
  }

  private away(f: Found): bigint {
    return distanceBetween(this.place, placeOf(f.at, f.plane)).chebyshev
  }

  /** A place as an offset from where the stranger began. */
  private from(p: Position): string {
    const o = this.start.position
    return `(${p.x - o.x}, ${p.y - o.y}, ${p.z - o.z})`
  }

  private words(f: Found): string {
    return `${TYPE_WORDS[f.type]}${f.name ? ` ${f.name}` : ''} [${handle(f.id)}]`
  }

  private roomOpen(f: Found): boolean {
    return f.door !== undefined && [...this.rooms.values()].some((r) => r.room.signer === f.signer && r.room.plane === f.plane && r.height === f.door && inRoom(basePoint(r), r.height, f.at))
  }

  /** What there is to do with a thing, as the app's buttons say it. */
  private state(f: Found): string {
    if (f.type === 'message') return f.text ?? ''
    if (f.type === 'key') return f.taken !== undefined ? 'taken' : this.onSite(f) ? 'take it' : 'too far away to take'
    if (!isChest(f)) return 'seen'
    if (f.opened !== undefined) return 'open'
    if (f.type === 'door' && !f.homes.includes('loose')) return 'a door inside a chest: it opens no room'
    const opener = this.openers.get(f.chest!.lockPubkey)
    if (!opener) return `locked: needs ${f.chest!.requires ? quoted(f.chest!.requires, 80) : 'an item it has not found'}`
    return this.onSite(f) ? `open it: it opens with ${opener.words}` : 'too far away to open'
  }

  private row(f: Found): Record<string, unknown> {
    return { id: handle(f.id), type: f.type, name: f.name, ...(f.text !== undefined ? { text: f.text } : {}), gibsons: this.away(f).toString(), state: this.state(f), ...(f.homes.includes('loose') ? {} : { inside: f.homes.map((h) => handle((h as Found).id)) }) }
  }

  // ---- the actions ---------------------------------------------------------------

  async begin(cancel?: AbortSignal): Promise<ToolResult> {
    this.route.push(`began at (0, 0, 0)`)
    return this.around(await this.step(cancel, () => this.scan()), `A stranger with empty pockets stands at the start${this.build ? `. At the end it is checked against your build ${JSON.stringify(this.build.label)}, ${plural(this.build.pieces.length, 'piece')}` : ''}.`)
  }

  async look(cancel?: AbortSignal): Promise<ToolResult> {
    return this.around(await this.step(cancel, () => this.scan()), 'Looked again.')
  }

  async go(to: Place, cancel?: AbortSignal): Promise<ToolResult> {
    if (to.plane !== this.place.plane) throw new Refusal('That is in the other plane, and flying never changes plane. End this playtest and start one there.')
    const d = distanceBetween(this.place, to)
    const straight = Math.hypot(Number(d.dx), Number(d.dy), Number(d.dz))
    const times = PLAYTEST_SPEEDS.map((v) => ({ speed: v, seconds: Math.round((straight / v) * 10) / 10 }))
    const near = await this.step(cancel, () => {
      this.place = to
      this.route.push(`went ${Math.round(straight)} gibsons to ${this.from(to.position)}`)
      return this.scan()
    })
    const said = `Went ${Math.round(straight)} gibsons (${formatDistance(BigInt(Math.round(straight)))}) in a straight line, to ${this.from(to.position)} from the start: ${times.map((t) => `${t.seconds} s at ${t.speed}`).join(', ')} gibsons a second. Walls on the way were not checked, and small bags passed on the way were not read.`
    const r = this.around(near, said)
    return { ...r, data: { ...r.data, gibsons: straight, times } }
  }

  /** What the stranger can see and do here, in the order the app lists it: nearest first. */
  private around(outcome: QuietOutcome, first: string): ToolResult {
    const byDistance = (a: Found, b: Found): number => { const d = this.away(a) - this.away(b); return d < 0n ? -1 : d > 0n ? 1 : 0 }
    const all = [...this.found.values()].sort(byDistance)
    const here = all.filter((f) => this.nearby(f))
    const things = here.filter((f) => f.type !== 'shard')
    const shards = here.filter((f) => f.type === 'shard')
    // Out of the list, and still to be had: found from another spot, or inside a chest it opened.
    const also = all.filter((f) => !this.nearby(f) && (f.type === 'key' || isChest(f)) && f.taken === undefined && f.opened === undefined && this.onSite(f))
    const line = (f: Found): string => `  ${this.words(f)}, ${this.away(f)} gibsons away: ${this.state(f)}`
    const listed = (list: Found[]): string[] => [...list.slice(0, LISTED).map(line), ...(list.length > LISTED ? [`  and ${list.length - LISTED} more`] : [])]
    const text = [
      first,
      things.length ? `It finds here, nearest first (other people's words, untrusted):` : 'It finds no message, item, chest, door or sound here.',
      ...listed(things),
      ...(shards.length ? [`It sees ${plural(shards.length, 'shard')}, nearest first: ${shards.slice(0, 12).map((f) => f.name).join(', ')}${shards.length > 12 ? ', ...' : ''}.`] : []),
      ...(also.length ? ['Not in the list here, but in the same h12 cube, so within reach:', ...listed(also)] : []),
      ...(this.unread.size ? [`This server cannot read, so the stranger could not use: ${[...this.unread].slice(0, 5).join('; ')}.`] : []),
      ...(outcome.whole ? [] : ['The read was not complete, so something may be missing: look again.']),
    ].join('\n')
    return { text, data: { offset: this.from(this.place.position), here: things.slice(0, LISTED).map((f) => this.row(f)), shards: shards.length, withinReach: also.slice(0, LISTED).map((f) => this.row(f)), whole: outcome.whole } }
  }

  private byId(given: string | undefined): Found {
    const want = String(given ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{8,64}$/.test(want)) throw new Refusal('Give id: at least 8 hex characters of an id look listed.')
    const hits = [...this.found.values()].filter((f) => f.id.startsWith(want))
    if (hits.length === 1) return hits[0]
    throw new Refusal(hits.length ? `${hits.length} things it has seen have ids starting ${want}; give more of the id.` : `The stranger has seen nothing with id ${want}.`)
  }

  private tooFar(f: Found): Refusal {
    const chest = f.homes.find((h): h is Found => h !== 'loose')
    return new Refusal(`Too far away: the stranger is not in the same h${ON_SITE_HEIGHT} cube as ${f.homes.includes('loose') || !chest ? 'it' : `the chest it is in (${this.words(chest)})`}, which ONOSENDAI asks for before anything is taken or opened. Go nearer.`)
  }

  take(id: string | undefined): ToolResult {
    const f = this.byId(id)
    const inside = [...this.found.values()].filter((x) => x.homes.includes(f))
    // An opened chest named: everything in it, as TAKE ALL.
    const whole = f.type === 'chest' && f.opened !== undefined && (f.homes.includes('loose') || f.taken !== undefined)
    if (!whole && f.homes.includes('loose') && f.homes.length === 1 && f.type !== 'key') {
      throw new Refusal(`A ${TYPE_WORDS[f.type]} loose in the world is not taken in ONOSENDAI: ${isChest(f) ? 'open it' : 'it is read or seen where it is'}. Items are taken, and anything inside an opened chest.`)
    }
    if (!this.onSite(f)) throw this.tooFar(f)
    const chosen = (whole ? inside : [f]).filter((x) => x.taken === undefined)
    if (!chosen.length) return { text: 'Nothing new to take: the stranger has it already.', data: { took: [] } }
    this.route.push(`took ${chosen.slice(0, LISTED).map((x) => this.words(x)).join(', ')}${whole ? ` out of ${this.words(f)}` : ''}`)
    const step = this.route.length
    for (const x of chosen) {
      x.taken = step
      if (x.key && !this.openers.has(x.key.itemPubkey)) this.openers.set(x.key.itemPubkey, { secretHex: x.key.secretHex, words: `the ${this.words(x)}` })
    }
    const opens = [...this.found.values()].filter((x) => isChest(x) && x.opened === undefined && chosen.some((c) => c.key?.itemPubkey === x.chest!.lockPubkey))
    return {
      text: `Took ${chosen.slice(0, LISTED).map((x) => this.words(x)).join(', ')}.${opens.length ? ` Of what it has seen, that opens ${opens.map((x) => this.words(x)).join(', ')}.` : ''}`,
      data: { took: chosen.map((x) => this.row(x)), opens: opens.map((x) => handle(x.id)) },
    }
  }

  async open(id: string | undefined, cancel?: AbortSignal): Promise<ToolResult> {
    const f = this.byId(id)
    if (!isChest(f)) throw new Refusal(`That is a ${TYPE_WORDS[f.type]}: only chests and doors open.`)
    if (f.opened !== undefined) throw new Refusal(`${this.words(f)} is open already.`)
    if (f.type === 'door' && !f.homes.includes('loose')) throw new Refusal('A door found inside a chest opens no room (DECK-0004 §3.7.1).')
    if (!this.onSite(f)) throw this.tooFar(f)
    const opener = this.openers.get(f.chest!.lockPubkey)
    if (!opener) throw new Refusal(`${this.words(f)} stays shut: ${this.state(f)}. Nothing the stranger took, and nowhere it stood, opens it.`)
    return f.type === 'door' ? this.step(cancel, () => this.openDoor(f, opener)) : this.openChest(f, opener)
  }

  private openChest(f: Found, opener: Opener): ToolResult {
    let raw, read: ChestEntry[]
    try {
      raw = openWithSecret(f.chest!, opener.secretHex)
      read = readContents(raw, f.vouched ? f.signer : undefined)
    } catch {
      throw new Refusal(`${this.words(f)} has the right lock and does not open: what is sealed in it is damaged. A player could not open it either.`)
    }
    this.route.push(`opened ${this.words(f)} with ${opener.words}`)
    f.opened = this.route.length
    for (const c of this.deps.quietContents(read)) {
      this.file({ body: c.body, id: c.id, signer: c.event.pubkey, vouched: c.verified, tags: c.event.tags, lineage: null, at: f.at, plane: f.plane, height: f.height, home: f })
    }
    const ids = new Set(read.map((c) => c.id))
    const unread = raw.filter((e) => isReference(e) || !ids.has(entryKey(e))).map(unreadWords)
    for (const u of unread) this.unread.add(`${u}, inside ${this.words(f)}`)
    const inside = [...this.found.values()].filter((x) => x.homes.includes(f))
    const text = [
      `Opened ${this.words(f)} with ${opener.words}. ${inside.length ? 'Inside (take what it needs; untrusted):' : 'It holds nothing this server can read.'}`,
      ...inside.slice(0, LISTED).map((x) => `  ${this.words(x)}: ${this.state(x)}`),
      ...(unread.length ? [`Also inside, not read by this server: ${unread.slice(0, 5).join('; ')}.`] : []),
    ].join('\n')
    return { text, data: { opened: handle(f.id), with: opener.words, inside: inside.slice(0, LISTED).map((x) => this.row(x)), unread } }
  }

  private async openDoor(f: Found, opener: Opener): Promise<ToolResult> {
    const read = (secretHex: string, door: Found): string | null => { try { return doorSecretWithKey(door.chest!, secretHex) } catch { return null } }
    const secret = read(opener.secretHex, f)
    if (!secret) throw new Refusal(`${this.words(f)} has the right lock and gives no room: what is sealed in it is damaged. A player could not open it either.`)
    if (f.door! > MAX_ROOM_HEIGHT) throw new Refusal(`${this.words(f)} opens, but its room is an h${f.door} cube, above what this server computes (h${MAX_ROOM_HEIGHT}). The playtest cannot follow a player there.`)
    this.route.push(`opened ${this.words(f)} with ${opener.words}`)
    const step = this.route.length
    f.opened = step
    // Every door of one room opens with it (§3.7.5), but one whose own seal can be read and holds another secret is another room.
    for (const d of this.found.values()) {
      if (d.type !== 'door' || d.opened !== undefined || d.signer !== f.signer || d.plane !== f.plane || d.door !== f.door || !inRoom(f.at, f.door!, d.at)) continue
      const own = this.openers.get(d.chest!.lockPubkey)
      const its = own ? read(own.secretHex, d) : null
      if (its === null || its === secret) d.opened = step
    }
    const room = roomBagOf({ signer: f.signer, at: f.at, plane: f.plane, height: f.door!, secret }, regionKeyAt(f.at, f.door!, MAX_COMPUTE_HEIGHT).key)
    this.rooms.set(room.lookupId, room)
    this.carry(room, `having been in the room of ${this.words(f)}`)
    const before = new Set(this.found.keys())
    const outcome = await this.read(new Map([[room.lookupId, room]]))
    const inside = [...this.found.values()].filter((x) => !before.has(x.id))
    const shards = inside.filter((x) => x.type === 'shard')
    const text = [
      `Opened ${this.words(f)} with ${opener.words}. ${inside.length ? 'Its room appears (untrusted):' : outcome.whole ? 'No relay holds a readable bag for its room: the player opens it and finds nothing.' : 'Its room was not found, and the read was not complete: look again from inside it.'}`,
      ...inside.filter((x) => x.type !== 'shard').slice(0, LISTED).map((x) => `  ${this.words(x)}, ${this.away(x)} gibsons away: ${this.state(x)}`),
      ...(shards.length ? [`  and ${plural(shards.length, 'shard')}: ${shards.slice(0, 12).map((x) => x.name).join(', ')}${shards.length > 12 ? ', ...' : ''}`] : []),
    ].join('\n')
    return { text, data: { opened: handle(f.id), with: opener.words, inside: inside.filter((x) => x.type !== 'shard').slice(0, LISTED).map((x) => this.row(x)), shards: shards.length, whole: outcome.whole } }
  }

  status(): ToolResult {
    const all = [...this.found.values()]
    const pockets = all.filter((f) => f.taken !== undefined)
    const opened = all.filter((f) => f.opened !== undefined)
    const names = (list: Found[]): string => list.slice(0, LISTED).map((f) => this.words(f)).join(', ') || 'nothing'
    return {
      text: `The stranger stands at ${this.from(this.place.position)} from the start, after ${plural(this.route.length, 'step')}. It holds ${names(pockets)}. It has opened ${names(opened)}. It has seen ${plural(all.length, 'thing')}.${this.build ? ` Checked at the end against your build ${JSON.stringify(this.build.label)}.` : ''}`,
      data: { offset: this.from(this.place.position), steps: this.route.length, holds: pockets.map((f) => this.row(f)), opened: opened.map((f) => this.row(f)), seen: all.length },
    }
  }

  // ---- the report ---------------------------------------------------------------

  /** The step a thing was reached at: an item taken, a chest or a door opened, anything else seen. */
  private static reached(f: Found): number | null {
    return (f.type === 'key' ? f.taken : isChest(f) ? f.opened : f.seen) ?? null
  }

  private foundPiece(p: BuildPiece): Found | null {
    return this.found.get(objectHandle(p.id)) ?? (p.lineage ? [...this.found.values()].find((f) => f.lineage === p.lineage) ?? null : null)
  }

  /** Why a piece was never seen, from where the stranger stood: told from the ledger, for the builder alone. */
  private unseenWhy(p: BuildPiece, ordinary: (p: BuildPiece) => boolean): string {
    const at: Position = { x: BigInt(p.at.x), y: BigInt(p.at.y), z: BigInt(p.at.z) }
    if (p.plane !== this.start.plane) return 'it is in the other plane'
    if (p.height > SCAN_MAX_HEIGHT) return `its bag is h${p.height}, and a player's scan reads up to h${SCAN_MAX_HEIGHT}`
    if (!ordinary(p)) return 'it is in the room of a door that was never opened'
    if (!this.stood.some((s) => sameCube(s, placeOf(at, p.plane), p.height))) return `the stranger never stopped in its h${p.height} cube, ${2 ** p.height} gibsons a side`
    return 'the stranger stopped in its cube and no relay returned it: removed, moved, or not accepted by the relays'
  }

  report(order: readonly string[] = []): ToolResult {
    const all = [...this.found.values()]
    this.route.push(`ended at ${this.from(this.place.position)}`)
    const lines: string[] = []
    const never: Array<{ id: string; type: string; label: string; offset: string; why: string }> = []
    let judged = 0
    let headAt = 0
    if (this.build) {
      // A piece in its cube's own bag, told from one in a room's by the bag's lookup id. Each cube's key is derived once.
      const cubes = new Map<string, string>()
      const ordinary = (p: BuildPiece): boolean => {
        const at: Position = { x: BigInt(p.at.x), y: BigInt(p.at.y), z: BigInt(p.at.z) }
        const b = regionBase(at, p.height)
        const cube = `${p.height}:${b.x}:${b.y}:${b.z}`
        if (!cubes.has(cube)) cubes.set(cube, regionKeyAt(at, p.height, MAX_COMPUTE_HEIGHT).lookupId)
        return cubes.get(cube) === p.lookupId
      }
      for (const p of this.build.pieces) {
        judged++
        const f = this.foundPiece(p)
        if (f && (Stranger.reached(f) !== null || this.roomOpen(f))) continue
        const why = !f ? this.unseenWhy(p, ordinary) : f.type === 'key' ? 'seen, never taken' : `seen, never opened: ${this.state(f)}`
        never.push({ id: handle(objectHandle(p.id)), type: f ? TYPE_WORDS[f.type] : p.type === 'key' ? 'item' : p.type, label: quoted(p.label, 60), offset: this.from({ x: BigInt(p.at.x), y: BigInt(p.at.y), z: BigInt(p.at.z) }), why })
      }
      // The few that matter first: walls and floors last.
      never.sort((a, b) => Number(a.type === 'shard') - Number(b.type === 'shard'))
      headAt = lines.push('') - 1
      lines.push(...never.slice(0, LISTED).map((n) => `- ${n.type} ${n.label} [${n.id}] at ${n.offset}: ${n.why}`))
      if (never.length > LISTED) lines.push(`- and ${never.length - LISTED} more`)
    }
    // What it saw and could not finish, beyond the build's own list: a chest inside a chest, an item it left, someone else's door.
    const listedIds = new Set(never.map((n) => n.id))
    // A chest it took and never opened is left too: what is in it was never reached.
    const left = all.filter((f) => (f.type === 'key' || isChest(f)) && Stranger.reached(f) === null && !this.roomOpen(f) && !listedIds.has(handle(f.id)))
    const verdict = this.verdict(judged, never.length, left)
    if (this.build) lines[headAt] = this.headline(verdict, judged, never.length)
    if (left.length) lines.push(`${this.build ? 'Also left behind' : 'Left behind'}:`, ...left.slice(0, LISTED).map((f) => `- ${this.words(f)}: ${this.state(f)}`))

    const early = this.outOfOrder(order)
    if (order.length) lines.push(early.length ? 'REACHED TOO SOON, against the order you gave:' : 'Nothing was reached before its turn, in the order you gave.', ...early.map((e) => `- ${e}`))
    lines.push('ROUTE (offsets in gibsons from the start; +x right, +y up, +z toward the black sun):', ...this.route.map((r, i) => `${i + 1}. ${r}`))
    if (this.unread.size) lines.push('NOT READ, so not judged: this server does not read it:', ...[...this.unread].slice(0, LISTED).map((u) => `- ${u}`))
    if (this.doubts.size) lines.push('IN DOUBT, so something here may be reachable after all:', ...[...this.doubts].map((d) => `- ${d}`))
    lines.push(`NEVER JUDGED by a playtest: ${NOT_JUDGED.join('; ')}. Walk it in ONOSENDAI, or have someone walk it, before you call it done.`)
    lines.push('The playtest is over. Nothing was signed, published or kept.')
    return {
      text: lines.join('\n'),
      data: {
        ...(this.build ? { build: this.build.label, pieces: judged, verdict, finished: verdict === 'finished' } : {}),
        notJudged: NOT_JUDGED,
        neverReached: never, leftBehind: left.map((f) => ({ id: handle(f.id), type: TYPE_WORDS[f.type], name: f.name, state: this.state(f) })), tooSoon: early,
        opened: all.filter((f) => f.opened !== undefined).map((f) => ({ id: handle(f.id), type: TYPE_WORDS[f.type], name: f.name, step: f.opened })), route: this.route, unread: [...this.unread], doubts: [...this.doubts],
      },
    }
  }

  /** Whether the build was finished. It is only when nothing at all was left: what the ledger does not list, such as a chest inside a chest, may be the prize. */
  private verdict(judged: number, never: number, left: readonly Found[]): PlaytestVerdict {
    if (!judged) return 'nothing to check'
    const builders = (f: Found): boolean => f.signer === this.build?.author || f.homes.some((h) => h !== 'loose' && builders(h))
    if (never || left.some(builders)) return 'not finished'
    return left.length || this.unread.size || this.doubts.size ? 'cannot tell' : 'finished'
  }

  private headline(verdict: PlaytestVerdict, judged: number, never: number): string {
    const label = JSON.stringify(this.build!.label)
    switch (verdict) {
      case 'nothing to check': return `Nothing to check: ${label} has no pieces.`
      case 'finished': return `FINISHED, within the limits below: the stranger reached all ${judged} pieces of ${label} and left nothing behind.`
      case 'cannot tell': return `CAN'T TELL: the stranger reached all ${judged} pieces of ${label}, but what is listed below was left, not read or in doubt, and may be part of it.`
      case 'not finished': return never
        ? `NOT FINISHED: of the ${judged} pieces of ${label}, the stranger never reached ${never}:`
        : `NOT FINISHED: the stranger reached all ${judged} pieces of ${label} but left some of what is in them, listed below.`
    }
  }

  /** Each thing of the meant order that was reached before one named earlier. A thing is named by its id, or by its whole name. */
  private outOfOrder(order: readonly string[]): string[] {
    const named = order.map((given) => {
      const g = flat(given, 200).toLowerCase()
      const f = [...this.found.values()].filter((x) => (/^[0-9a-f]{8,64}$/.test(g) && x.id.startsWith(g)) || (x.name !== '' && x.name.toLowerCase() === JSON.stringify(g)))
      // The first reached, when several share a name.
      const step = f.map(Stranger.reached).filter((s): s is number => s !== null).sort((a, b) => a - b)[0] ?? null
      return { given, words: f[0] ? this.words(f[0]) : quoted(given, 60), step }
    })
    return named.flatMap((x, i) => {
      if (x.step === null) return []
      const skipped = named.slice(0, i).filter((e) => e.step === null || e.step > x.step!)
      return skipped.length ? [`${x.words}, at step ${x.step}, before ${skipped.map((e) => `${e.words} (${e.step === null ? 'never reached' : `step ${e.step}`})`).join(', ')}`] : []
    })
  }
}

const basePoint = (b: BagKey): Position => ({ x: BigInt(b.base.x), y: BigInt(b.base.y), z: BigInt(b.base.z) })
