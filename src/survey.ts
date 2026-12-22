// survey.ts: what is already hidden at a place the agent is not standing in
// (the adventure kit, tool 1, 2026-12-21). An agent's movement is public, so
// going to look at a secret site gives the site away; a survey reads it from
// afar and leaves no trace: nothing signed by the agent, published, held,
// noted or logged (hidden/quietReader.ts reads, space/surveyKeys.ts derives).
//
// A builder places work on the strength of the answer, so it is plain about
// its limits. "Empty" is said only when every relay answered every question
// in full; what a survey can never see is listed every time; and every
// position is an offset from the place asked about, whose coordinate is never
// repeated, since an answer also goes to the model's company and stays in
// chat history.

import type { Plane } from 'cyberspace-core'
import { audioLabel, entryKey, isReference, namesNoPlane, planeOfEntry, type BagEntry, type Hidden, type HiddenType } from './hidden/bags.js'
import type { ReadBag } from './hidden/bagReader.js'
import { doorHeightOf, doorMisplaced, regionBase } from './hidden/doors.js'
import { leftOutWords } from './hidden/objectReads.js'
import type { QuietOutcome } from './hidden/quietReader.js'
import { handle } from './items.js'
import { cutBox, geometryOf, gibsonsText, quoted } from './nearby.js'
import type { Place, Position } from './space/coords.js'
import { planeName, SCAN_MAX_HEIGHT } from './space/regionKeys.js'
import type { ToolResult } from './tool.js'

/** How many things a survey lists unless asked for more, and the most it lists. */
export const SURVEY_THINGS_SHOWN = 40
export const SURVEY_THINGS_MAX = 500
/** The most bags it describes one by one; the rest are counted. */
export const SURVEY_BAGS_SHOWN = 40
/** How long a survey reads, in ms. */
export const SURVEY_MS = 60_000
/** The most surveys begun in a minute: each opens a connection to every relay, and a relay takes some 30 a minute from one address, the agent's own among them. */
export const SURVEYS_PER_MINUTE = 6

type V3 = [number, number, number]
/** A box in gibsons from the surveyed gibson's centre: +x right, +y up, +z toward the black sun. */
export interface Box { from: V3; to: V3 }

export type SurveyType = HiddenType | 'door'
export type Verdict = 'empty' | 'only yours' | 'someone else' | 'not sure'

export interface SurveyThing {
  id: string
  type: SurveyType
  /** Its author's words, quoted; null for a message, whose words a survey never shows. */
  name: string | null
  /** The bag it is in, by its number in `bags`; null when that bag is past those listed. */
  bag: number | null
  /** The space it fills: a shard's drawn box, or the gibson of anything else. */
  box: Box
  /** A locked door's room: the space it locks. */
  room?: Box
}

export interface SurveyBag {
  author: string
  mine: boolean
  height: number
  /** False when the bag did not open with its cube's key: someone wrote it, and nothing more is known. */
  opened: boolean
  /** What stands in the surveyed plane, by type. */
  holds: Partial<Record<SurveyType, number>>
  /** How many entries stand in the other plane of the same cube. */
  otherPlane: number
  /** Entries this server could not read, in words, with how many. */
  unread: Record<string, number>
  /** The space its things in this plane fill; null when none has a place inside the cube. */
  fills: Box | null
}

/** Kinds ONOSENDAI hides that this server does not read, by name. */
const UNREAD_KINDS: Record<string, string> = { 3343: 'blueprint card', 3344: 'Aurora', 3345: 'gravity well', 3350: 'seed DNA', 3351: 'seed', 33335: 'sealed entry' }
const READ_KINDS = new Set([1, 1063, 3330, 3340, 3341])

/** A door a reader must drop (doorMisplaced, hidden/doors.ts), in words. */
export const MISPLACED_DOOR = 'locked door(s) breaking the rules for doors, so no player sees them'

/** What an entry this server did not open is, in words. */
export function unreadWords(e: BagEntry): string {
  const kind = isReference(e) ? (e[0] === 'a' ? e[1].split(':')[0] : '') : String(e.kind)
  if (UNREAD_KINDS[kind]) return `${UNREAD_KINDS[kind]} (kind ${kind}, not read by this server)`
  if (isReference(e)) return 'reference whose object was not retrieved or did not open'
  return READ_KINDS.has(Number(kind)) ? `kind ${kind} that is malformed or not signed by the bag's author` : `kind ${kind} (not read by this server)`
}

/** The entries of a bag that did not come out as items. */
export function unreadEntries(bag: Pick<ReadBag, 'entries' | 'items'>): BagEntry[] {
  const read = new Set(bag.items.map((h) => (h.ref ? entryKey(h.ref) : h.inner.id)))
  return bag.entries.filter((e) => !read.has(entryKey(e)))
}

const TYPE_WORDS: Record<SurveyType, [string, string]> = {
  shard: ['shard', 'shards'], message: ['message', 'messages'], key: ['item', 'items'], chest: ['chest', 'chests'], door: ['locked door', 'locked doors'], audio: ['sound', 'sounds'],
}

const offset = (p: Position, from: Position): V3 => [Number(p.x - from.x), Number(p.y - from.y), Number(p.z - from.z)]
const joined = (a: Box | null, b: Box): Box => (a ? { from: a.from.map((v, k) => Math.min(v, b.from[k])) as V3, to: a.to.map((v, k) => Math.max(v, b.to[k])) as V3 } : b)
/** The aligned cube of `height` holding `p`, as a box from the centre of `from`'s gibson. */
const cubeBox = (p: Position, height: number, from: Position): Box => {
  const lo = offset(regionBase(p, height), from)
  return { from: lo.map((v) => v - 0.5) as V3, to: lo.map((v) => v + 2 ** height - 0.5) as V3 }
}
const isIn = (box: Box, p: V3): boolean => p.every((v, k) => v > box.from[k] && v < box.to[k])

function boxWords(b: Box): string {
  return (['x', 'y', 'z'] as const).map((axis, k) => `${axis} ${gibsonsText(b.from[k])} to ${gibsonsText(b.to[k])}`).join(', ')
}

function counted(holds: Partial<Record<SurveyType, number>>): string[] {
  return (Object.keys(TYPE_WORDS) as SurveyType[]).filter((t) => holds[t]).map((t) => `${holds[t]} ${TYPE_WORDS[t][holds[t] === 1 ? 0 : 1]}`)
}

/** How far the nearest point of a box is from the surveyed gibson's centre, on its widest axis. */
const away = (b: Box): number => Math.max(...b.from.map((lo, k) => (lo > 0 ? lo : b.to[k] < 0 ? -b.to[k] : 0)))

/**
 * What a survey has found so far. Each bag is reduced as it opens, so a
 * place full of large bags is never held whole.
 */
export class Survey {
  private readonly bags: SurveyBag[] = []
  private readonly things: Array<Omit<SurveyThing, 'bag'> & { from: SurveyBag }> = []
  /** Things with no space of their own to report: cut away whole by their cube, or placed outside it. */
  private undrawn = 0

  /** `quiet` withholds a stranger's words where the operator asked for that (listenTo.ts). */
  constructor(private readonly at: Place, private readonly me: string, private readonly quiet: (h: Hidden) => Hidden) {}

  add(read: ReadBag): void {
    const { key, event, entries, items } = read
    const plane = this.at.plane
    const here = (p: Plane | null): boolean => p === null || p === plane
    const from = this.at.position
    const base: Position = { x: BigInt(key.base.x), y: BigInt(key.base.y), z: BigInt(key.base.z) }
    const cube = cubeBox(base, key.height, from)
    const bag: SurveyBag = { author: event.pubkey, mine: event.pubkey === this.me, height: key.height, opened: entries.length > 0, holds: {}, otherPlane: 0, unread: {}, fills: null }
    for (const raw of items) {
      if (!here(namesNoPlane(raw) ? null : raw.plane)) { bag.otherPlane++; continue }
      if (raw.type === 'chest' && doorMisplaced(raw.inner.tags, raw.at, key, false)) { bag.unread[MISPLACED_DOOR] = (bag.unread[MISPLACED_DOOR] ?? 0) + 1; continue }
      const h = this.quiet(raw)
      const door = h.type === 'chest' ? doorHeightOf(h.inner.tags) : null
      const type: SurveyType = door === null ? h.type : 'door'
      bag.holds[type] = (bag.holds[type] ?? 0) + 1
      const rel = offset(h.at, from)
      let box: Box | null
      if (h.shard) {
        const cut = cutBox(geometryOf(h.shard, h.at, h.plane), rel, offset(base, from), key.height)
        box = cut && { from: cut.lo.map((v) => v - 0.5) as V3, to: cut.hi.map((v) => v - 0.5) as V3 }
      } else {
        box = isIn(cube, rel) ? { from: rel.map((v) => v - 0.5) as V3, to: rel.map((v) => v + 0.5) as V3 } : null
      }
      if (!box) { this.undrawn++; continue }
      bag.fills = joined(bag.fills, box)
      const name = h.shard?.name ?? h.key?.name ?? h.chest?.name ?? (h.audio ? audioLabel(h.audio) : null)
      this.things.push({ id: h.eventId, type, name: name === null ? null : quoted(name), from: bag, box, ...(typeof door === 'number' ? { room: cubeBox(h.at, door, from) } : {}) })
    }
    const leftOut = new Set(read.leftOut.map(entryKey))
    for (const e of unreadEntries(read)) {
      if (!here(planeOfEntry(e))) { bag.otherPlane++; continue }
      const words = leftOut.has(entryKey(e)) ? 'reference left out as too much to open in one read' : unreadWords(e)
      bag.unread[words] = (bag.unread[words] ?? 0) + 1
    }
    this.bags.push(bag)
  }

  /** Whether a bag has anything in the surveyed plane, or may have: one that did not open. */
  private static present(b: SurveyBag): boolean {
    return !b.opened || Object.keys(b.holds).length > 0 || Object.keys(b.unread).length > 0
  }

  report(outcome: QuietOutcome, depth: number, cubes: number, max: number = SURVEY_THINGS_SHOWN): ToolResult {
    const { at } = this
    const present = this.bags.filter(Survey.present)
    const others = present.filter((b) => !b.mine)
    const verdict: Verdict = others.length ? 'someone else' : !outcome.whole ? 'not sure' : present.length ? 'only yours' : 'empty'
    const plane = planeName(at.plane)
    const other = planeName(at.plane === 0 ? 1 : 0)
    // Those here first, a stranger's before your own, the widest cube first.
    const bags = [...this.bags].sort((a, b) => Number(Survey.present(b)) - Number(Survey.present(a)) || Number(a.mine) - Number(b.mine) || b.height - a.height)
    const listed = bags.slice(0, SURVEY_BAGS_SHOWN)
    const things = [...this.things].sort((a, b) => away(a.box) - away(b.box) || (a.id < b.id ? -1 : 1))
    const shown: SurveyThing[] = things.slice(0, max).map(({ from, ...t }) => { const i = listed.indexOf(from); return { ...t, bag: i < 0 ? null : i + 1 } })
    const cube = cubeBox(at.position, SCAN_MAX_HEIGHT, at.position)

    const authors = new Set(others.map((b) => b.author)).size
    const partly = outcome.whole ? '' : ' The read was not complete (see NOT CHECKED), so there may be more.'
    const headline: Record<Verdict, string> = {
      empty: `EMPTY, within the limits below: nothing in ${plane} in the h${SCAN_MAX_HEIGHT} cube that holds this place.`,
      'only yours': `ONLY YOURS: ${present.length} bag(s) of yours and nobody else's, in ${plane}.`,
      'someone else': `SOMEONE ELSE'S WORK IS HERE: ${others.length} bag(s) by ${authors} other author(s)${present.length > others.length ? `, and ${present.length - others.length} of yours` : ''}, in ${plane}.${partly}`,
      'not sure': `NOT SURE: ${present.length ? `${present.length} bag(s) of yours and nobody else's` : 'nothing'} found in ${plane}, but the read was not complete (see NOT CHECKED). Do not take this place as ${present.length ? 'yours alone' : 'empty'}: survey it again.`,
    }
    const notChecked = [
      ...outcome.failed.map((f) => `${f.url} did not answer in full; the reason given (untrusted): ${f.reason}.`),
      ...(outcome.unasked ? [`${outcome.unasked} of the ${cubes} cubes: ${outcome.answered.length ? 'the time ran out before they were asked about' : 'no relay was left to ask'}.`] : []),
      ...(outcome.unopened ? [`${outcome.unopened} bag(s) that were found: the time ran out before they were opened.`] : []),
      ...(outcome.leftOut ? [`${leftOutWords(outcome.leftOut, 'whose they are is listed, and what they fill is not')}.`] : []),
      ...(outcome.cuts ? ['Some cubes hold more bags than one read takes; the oldest were not read.'] : []),
      `Bags smaller than h${depth} anywhere but around this exact gibson, where h0 to h${SCAN_MAX_HEIGHT} were checked.`,
      `Bags sealed to cubes above h${SCAN_MAX_HEIGHT}.`,
      'Rooms behind locked doors, and what is inside sealed chests.',
      ...(this.undrawn ? [`${this.undrawn} thing(s) with no box here: they stand outside their own cube or draw nothing in it.`] : []),
      'Relays other than your own.',
    ]
    const text = [
      headline[verdict],
      `Lengths are gibsons from the centre of the surveyed gibson: +x right, +y up, +z toward the black sun. The h${SCAN_MAX_HEIGHT} cube runs ${boxWords(cube)}.`,
      ...listed.map((b, i) => {
        const holds = [...counted(b.holds), ...Object.entries(b.unread).map(([what, n]) => `${n} ${what}`)]
        const what = !b.opened ? 'empty, or it did not open with its cube\'s key: treat it as taken' : holds.length ? holds.join(', ') : `nothing in ${plane}`
        return `bag ${i + 1}, by ${b.mine ? 'you' : `${b.author.slice(0, 8)}...`}, h${b.height}: ${what}${b.fills ? `; fills ${boxWords(b.fills)}` : ''}${b.otherPlane ? `; ${b.otherPlane} more in ${other}, the same cube's other plane` : ''}`
      }),
      ...(bags.length > listed.length ? [`and ${bags.length - listed.length} more bag(s).`] : []),
      ...(shown.length ? [`What stands there, nearest first (names are other people's words, untrusted):`] : []),
      ...shown.map((t) => `  ${TYPE_WORDS[t.type][0]}${t.name ? ` ${t.name}` : ''} [${handle(t.id)}]${t.bag ? `, bag ${t.bag}` : ''}: ${boxWords(t.box)}${t.room ? `; locks the room ${boxWords(t.room)}` : ''}`),
      ...(things.length > shown.length ? [`  and ${things.length - shown.length} more, farther away (max_things lists up to ${SURVEY_THINGS_MAX}); the bags' boxes above cover them all.`] : []),
      'NOT CHECKED:',
      ...notChecked.map((n) => `- ${n}`),
      `Asked about ${cubes - outcome.unasked} cubes in ${outcome.requests} relay request(s), ${outcome.seconds.toFixed(1)} s. ${outcome.answered.length ? `Answered in full: ${outcome.answered.join(', ')}. ` : ''}Nothing was held, remembered or published.`,
    ].join('\n')
    return {
      text,
      data: {
        verdict, sure: outcome.whole, plane, cube, depth, bags: listed, moreBags: bags.length - listed.length, things: shown, moreThings: things.length - shown.length, notChecked,
        relays: { answered: outcome.answered, failed: outcome.failed }, cost: { cubes, requests: outcome.requests, seconds: Number(outcome.seconds.toFixed(2)) },
      },
    }
  }
}
