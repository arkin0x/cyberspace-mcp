// plan.ts: a prepared place, read from one private file: where it is, and
// every piece of it with the height of the bag it goes in. The file is the
// secret, so nothing said about it repeats what it holds: a piece is called
// by its number, and what is wrong with one is told in `details`, which the
// command keeps beside the plan and never prints.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Plane } from 'cyberspace-core'
import { toPayload, type ShardModel } from 'sno-core/shards'
import type { V3 } from 'sno-core/pose'
import { REFERENCE_THRESHOLD_BYTES } from '../hidden/bags.js'
import type { KitLibrary } from '../kits/library.js'
import { kitObject, quarters, shiftModel, splitOffset, turnModel } from '../kits/transform.js'
import { cutBox, geometryOf } from '../nearby.js'
import { DEFAULT_RELAYS, normalizeRelay } from '../nostr/relays.js'
import { validateSnoPayload } from '../sno.js'
import type { SceneShotInput } from '../scene/tool.js'
import { AXIS_LIMIT, parseCoordinate, placeOf, positionHex, type CoordinateInput, type Place, type Position } from '../space/coords.js'
import { withAuthoredConstrain } from '../walkConstrain.js'
import { CORE_STEPS, ROOM_HEIGHT, STRENGTHS, isColor, recordText } from './gameItems.js'
import { soundRefusal, type Sound, type SoundFile } from './sounds.js'

export const PLAN_FORMAT = 'cyberspace-prepared-place-1'
/** The widest bag a piece may go in: above it a key costs more than a second (agent.ts MAX_KEY_HEIGHT). */
export const MAX_PIECE_HEIGHT = 16
export const MAX_PIECES = 4096

export const PIECE_TYPES = ['shard', 'sound', 'well', 'aurora', 'card'] as const
export type PieceType = typeof PIECE_TYPES[number]
export const PIECE_WORDS: Record<PieceType, [string, string]> = {
  shard: ['shard', 'shards'], sound: ['sound', 'sounds'], well: ['gravity well', 'gravity wells'], aurora: ['Aurora', 'Auroras'], card: ['blueprint card', 'blueprint cards'],
}

/** What a piece is, whatever its place: written the same way each time, so equal means unchanged. */
export type Body =
  | { type: 'shard'; payload: string }
  | { type: 'sound'; sound: Sound }
  | { type: 'well'; cores: number; strength: string }
  | { type: 'aurora'; color: string }
  | { type: 'card'; record: string }

export interface Piece {
  /** Its own name in the plan, kept from one version to the next. */
  id: string
  /** What an answer calls it: its place in the plan, from 1. */
  n: number
  at: Position
  height: number
  body: Body
  /** A shard as it is drawn. */
  shard?: ShardModel
}

export interface Plan {
  /** What makes two files versions of one place. */
  id: string
  anchor: Place
  /** The canonical relay first. */
  relays: string[]
  pieces: Piece[]
  /** Stops of a playtest, and pictures to draw, as offsets from the anchor. */
  walk: Position[]
  views: Array<SceneShotInput & { origin?: CoordinateInput }>
  /** Pieces that stick out of their cube, by number: the app cuts them at its walls. */
  cut: number[]
}

/** Something wrong with a plan: said without what the plan holds, with the rest for its owner's eyes. */
export class PlanError extends Error {
  constructor(message: string, readonly details: string[] = []) { super(message) }
}

export const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex')

type Raw = Record<string, unknown>
const isObject = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

/** Three offsets from the anchor: whole gibsons, as numbers or decimal strings; a shard's may carry parts of a gibson. */
function offsets(raw: unknown, what: string): Array<number | bigint> {
  if (!Array.isArray(raw) || raw.length !== 3) throw new Error(`${what} is [x, y, z] in gibsons from the anchor`)
  return raw.map((v) => {
    if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER) return Number.isInteger(v) ? BigInt(v) : v
    if (typeof v === 'string' && /^-?\d{1,30}$/.test(v)) return BigInt(v)
    throw new Error(`${what} is [x, y, z] in gibsons from the anchor`)
  })
}

function placed(anchor: Place, d: ReadonlyArray<number | bigint>): Position {
  if (d.some((v) => typeof v !== 'bigint')) throw new Error('at is whole gibsons for all but a shard')
  const [x, y, z] = d as bigint[]
  const at = { x: anchor.position.x + x, y: anchor.position.y + y, z: anchor.position.z + z }
  if ([at.x, at.y, at.z].some((v) => v < 0n || v >= AXIS_LIMIT)) throw new Error('it is outside cyberspace')
  return at
}

const text = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${what} is missing`)
  return v
}
const flag = (v: unknown, what: string): boolean => {
  if (v !== undefined && typeof v !== 'boolean') throw new Error(`${what} is true or false`)
  return v === true
}

class PlanReader {
  constructor(private readonly folder: string, private readonly kits: KitLibrary) {}

  private json(path: unknown, what: string): unknown {
    const file = resolve(this.folder, text(path, what))
    if (!existsSync(file)) throw new Error(`there is no file ${file}`)
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { throw new Error(`${file} is not JSON`) }
  }

  /** The shard and its whole-gibson place: turned, scaled, and what is left of a gibson baked in, as place_layout places a kit piece. */
  private shard(p: Raw, anchor: Place): Pick<Piece, 'at' | 'body' | 'shard'> {
    if ([p.piece, p.file, p.object].filter((v) => v !== undefined).length !== 1) throw new Error('a shard is one of piece (a kit piece), file (its SNO payload) or object (the payload itself)')
    const turn = p.turn as number | undefined
    const scale = p.scale as number | undefined
    let model: ShardModel
    if (p.piece !== undefined) model = kitObject(this.kits, text(p.piece, 'piece'), { turn, scale }).shard
    else {
      const v = validateSnoPayload(p.object ?? this.json(p.file, 'file'))
      if (!v.ok) throw new Error(`its payload is not valid SNO. ${v.errors.slice(0, 5).join(' ')}`)
      model = { ...turnModel(v.shard, quarters(turn)), unit: v.shard.unit + (scale ?? 0) }
      if (!Number.isInteger(model.unit) || model.unit < 0 || model.unit > 84) throw new Error('scale puts its unit outside 0 to 84')
    }
    let at = offsets(p.at, 'at')
    if (at.some((v) => typeof v === 'number')) {
      const { whole, ticks } = splitOffset(at.map(Number) as V3, model.unit)
      model = shiftModel(model, ticks)
      at = whole.map(BigInt)
    }
    const payload = JSON.stringify(toPayload(withAuthoredConstrain(model)))
    // Read back as a reader reads it: what is checked and drawn is what is sent.
    const again = validateSnoPayload(JSON.parse(payload))
    if (!again.ok) throw new Error(`turned and scaled, it is not valid SNO. ${again.errors.slice(0, 5).join(' ')}`)
    return { at: placed(anchor, at), body: { type: 'shard', payload }, shard: again.shard }
  }

  private sound(p: Raw, height: number): Body {
    const f = p.sound ?? this.json(p.file, 'file (or sound)')
    if (!isObject(f)) throw new Error('sound is what seal-sound wrote: url, mime, hash, key and nonce')
    const file: SoundFile = { url: text(f.url, 'url'), mime: text(f.mime, 'mime'), hash: text(f.hash, 'hash'), key: text(f.key, 'key'), nonce: text(f.nonce, 'nonce'), ...(f.originalHash ? { originalHash: text(f.originalHash, 'originalHash') } : {}), ...(typeof f.size === 'number' ? { size: f.size } : {}) }
    if (p.retrigger !== undefined && p.retrigger !== 'once' && p.retrigger !== 'auto') throw new Error('retrigger is "once" or "auto"')
    const sound: Sound = {
      title: text(p.title, 'title'), about: typeof p.about === 'string' ? p.about : '', file, autoplay: flag(p.autoplay, 'autoplay'), loop: flag(p.loop, 'loop'), retrigger: p.retrigger ?? 'once',
      ...(p.fade !== undefined ? { fade: p.fade as number } : {}), ...(p.fadeEnd !== undefined ? { fadeEnd: p.fadeEnd as number } : {}), walkOnly: flag(p.walkOnly, 'walkOnly'),
    }
    const why = soundRefusal(sound, height)
    if (why) throw new Error(why)
    return { type: 'sound', sound }
  }

  piece(p: Raw, n: number, anchor: Place): Piece {
    const id = text(p.id, 'id')
    const room = p.type === 'well' || p.type === 'aurora'
    const height = p.height ?? (room ? ROOM_HEIGHT : undefined)
    if (typeof height !== 'number' || !Number.isInteger(height) || height < 0 || height > MAX_PIECE_HEIGHT) throw new Error(`height is a whole number from 0 to ${MAX_PIECE_HEIGHT}`)
    if (room && height !== ROOM_HEIGHT) throw new Error(`a well or an Aurora counts only in the bag of its h${ROOM_HEIGHT} room: leave height out`)
    if (p.type === 'shard') return { id, n, height, ...this.shard(p, anchor) }
    let body: Body
    if (p.type === 'sound') body = this.sound(p, height)
    else if (p.type === 'well') {
      const strength = String(p.strength ?? '1')
      if (!CORE_STEPS.includes(p.cores as number) || !STRENGTHS.includes(strength)) throw new Error(`a well has cores (${CORE_STEPS.join(', ')}) and strength (${STRENGTHS.join(', ')})`)
      body = { type: 'well', cores: p.cores as number, strength }
    } else if (p.type === 'aurora') {
      if (!isColor(p.color)) throw new Error('an Aurora has a color such as "#3a2fd0", in lowercase')
      body = { type: 'aurora', color: p.color }
    } else if (p.type === 'card') body = { type: 'card', record: recordText(p.record ?? this.json(p.file, 'file (or record)')) }
    else throw new Error(`type is one of ${PIECE_TYPES.join(', ')}`)
    return { id, n, height, at: placed(anchor, offsets(p.at, 'at')), body }
  }
}

/** Whether the app cuts a shard at its cube's walls (DECK-0003 1.12). */
function sticksOut(p: Piece, plane: Plane): boolean {
  const geo = p.shard && geometryOf(p.shard, p.at, plane)
  if (!geo?.box) return false
  const h = BigInt(p.height)
  const base = [p.at.x, p.at.y, p.at.z].map((v) => Number(((v >> h) << h) - v)) as V3
  const cut = cutBox(geo, [0, 0, 0], base, p.height)
  return !cut || [0, 1, 2].some((k) => cut.lo[k] > geo.box!.lo[k] + 1e-6 || cut.hi[k] < geo.box!.hi[k] - 1e-6)
}

/** The plan in this text; its files are found from `folder`. */
export function parsePlan(json: string, folder: string, kits: KitLibrary): Plan {
  let raw: unknown
  try { raw = JSON.parse(json) } catch { throw new PlanError('The plan is not JSON.') }
  if (!isObject(raw) || raw.format !== PLAN_FORMAT) throw new PlanError(`The plan does not say format: "${PLAN_FORMAT}" (docs/prepared-places.md).`)
  if (typeof raw.id !== 'string' || !/^[\w.-]{8,64}$/.test(raw.id)) throw new PlanError('The plan needs an id of its own, 8 to 64 letters, digits, dots or dashes: it is how a later version is known to be the same place.')
  let anchor: Place
  try { anchor = parseCoordinate(raw.anchor as CoordinateInput) } catch { throw new PlanError('The plan\'s anchor is not a coordinate: give 64 hex characters, or { x, y, z, plane }.') }
  if (!Array.isArray(raw.pieces) || raw.pieces.length === 0 || raw.pieces.length > MAX_PIECES) throw new PlanError(`The plan needs pieces, 1 to ${MAX_PIECES} of them.`)
  const relays = (Array.isArray(raw.relays) ? raw.relays : DEFAULT_RELAYS).map((r) => normalizeRelay(String(r)))
  if (relays.length === 0 || relays.some((r) => !r)) throw new PlanError('One of the plan\'s relays is not a wss:// address.')

  const reader = new PlanReader(folder, kits)
  const pieces: Piece[] = []
  const stood = new Map<string, number>()
  const wrong: Array<{ what: string; why: string }> = []
  raw.pieces.forEach((p: unknown, i) => {
    try {
      if (!isObject(p)) throw new Error('it is not an object')
      const piece = reader.piece(p, i + 1, anchor)
      if (pieces.some((q) => q.id === piece.id)) throw new Error('another piece has the same id')
      const same = pieceHash(piece, anchor.plane)
      if (stood.has(same)) throw new Error(`it is the same as piece ${stood.get(same)}, in the same place`)
      stood.set(same, piece.n)
      pieces.push(piece)
    } catch (err) {
      wrong.push({ what: `piece ${i + 1}`, why: err instanceof Error ? err.message : String(err) })
    }
  })
  let walk: Position[] = []
  try { walk = (Array.isArray(raw.walk) ? raw.walk : []).map((w) => placed(anchor, offsets(w, 'a stop'))) } catch (err) { wrong.push({ what: 'walk', why: (err as Error).message }) }
  const views = (Array.isArray(raw.views) ? raw.views : []).filter(isObject) as Plan['views']
  const rooms = new Set<string>()
  for (const p of pieces) {
    if (p.body.type !== 'aurora') continue
    const room = cubeName(p.at, ROOM_HEIGHT)
    if (rooms.has(room)) wrong.push({ what: `piece ${p.n}`, why: 'its room has an Aurora of this plan already, and each player has one a room' })
    rooms.add(room)
  }
  if (wrong.length) throw new PlanError(`The plan cannot be used: ${wrong.slice(0, 20).map((w) => w.what).join(', ')}${wrong.length > 20 ? ` and ${wrong.length - 20} more` : ''}.`, wrong.map((w) => `${w.what}: ${w.why}`))
  return { id: raw.id, anchor, relays: [...new Set(relays as string[])], pieces, walk, views, cut: pieces.filter((p) => sticksOut(p, anchor.plane)).map((p) => p.n) }
}

export function readPlan(path: string, kits: KitLibrary): Plan {
  let json: string
  try { json = readFileSync(path, 'utf8') } catch { throw new PlanError('There is no plan file there.') }
  return parsePlan(json, dirname(resolve(path)), kits)
}

/** A cube, named by its height and its own corner. */
export function cubeName(at: Position, height: number): string {
  const h = BigInt(height)
  return `${height}:${at.x >> h}:${at.y >> h}:${at.z >> h}`
}

/** What a piece is, and what it is and where: equal means unchanged. */
export const bodyHash = (p: Piece): string => sha256Hex(JSON.stringify(p.body))
export const pieceHash = (p: Piece, plane: Plane): string => sha256Hex(JSON.stringify([bodyHash(p), positionHex(p.at, plane), p.height]))
export const goesByReference = (p: Piece): boolean => p.body.type === 'shard' && Buffer.byteLength(p.body.payload) > REFERENCE_THRESHOLD_BYTES

/**
 * The plan's fingerprint: of everything that would be sent and where, the
 * relays, and the switches that are on. A changed file, offset or relay is
 * another fingerprint; the walk and the views are not, since nothing of them
 * is sent.
 */
export function fingerprintOf(plan: Plan, allowed: ReadonlySet<PieceType>): string {
  const pieces = plan.pieces.map((p) => [p.id, pieceHash(p, plan.anchor.plane)]).sort()
  return sha256Hex(JSON.stringify([PLAN_FORMAT, plan.id, plan.relays, [...allowed].sort(), pieces])).slice(0, 16)
}

/** The plan as one file that needs no other: kept with a change, so the place can be put back as it was. */
export function planText(plan: Plan): string {
  const o = plan.anchor.position
  const from = (p: Position): string[] => [p.x - o.x, p.y - o.y, p.z - o.z].map(String)
  const body = (b: Body): Raw => {
    switch (b.type) {
      case 'shard': return { type: b.type, object: JSON.parse(b.payload) as unknown }
      case 'sound': { const { file, ...rest } = b.sound; return { type: b.type, sound: file, ...rest } }
      case 'card': return { type: b.type, record: JSON.parse(b.record) as unknown }
      default: return { ...b }
    }
  }
  return `${JSON.stringify({
    format: PLAN_FORMAT, id: plan.id, anchor: { x: String(o.x), y: String(o.y), z: String(o.z), plane: plan.anchor.plane }, relays: plan.relays,
    pieces: plan.pieces.map((p) => ({ id: p.id, at: from(p.at), height: p.height, ...body(p.body) })), walk: plan.walk.map(from), views: plan.views,
  })}\n`
}

/** Pieces counted by type, in words. */
export function countWords(types: readonly PieceType[]): string {
  return PIECE_TYPES.flatMap((t) => { const n = types.filter((x) => x === t).length; return n ? [`${n} ${PIECE_WORDS[t][n === 1 ? 0 : 1]}`] : [] }).join(', ') || 'nothing'
}

export const placeIn = (plan: Plan, at: Position): Place => placeOf(at, plan.anchor.plane)
