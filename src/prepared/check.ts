// check.ts: a plan looked at before anything of it is public. Every bag is
// built as it would be sent, signed with a key made for this one look and
// thrown away, and served by a relay inside this process (pretendRelay.ts).
// Then it is read back as the app reads it, walked by the playtest's stranger
// and drawn by scene. Nothing leaves the machine and no key of anyone's is
// opened.
//
// What it prints names no place, piece or word of the plan. The pictures and
// the full words of scene and playtest go into a folder beside the plan.

import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import type { BuildPiece } from '../builds.js'
import { BAG_SAFE_BYTES, entryKey } from '../hidden/bags.js'
import type { DoorStore } from '../hidden/doors.js'
import { QuietReader } from '../hidden/quietReader.js'
import type { KitLibrary } from '../kits/library.js'
import { nowSeconds, type NostrEvent } from '../nostr/event.js'
import { Stranger } from '../playtest.js'
import { objectHandle } from '../render.js'
import { SCENE_SHOTS_MAX, scene, type SceneShotInput } from '../scene/tool.js'
import { parseCoordinate, sameCube } from '../space/coords.js'
import { Refusal } from '../tool.js'
import { NO_BAG, buildBag, inOrder, targetsOf, untouched, type BuiltBag, type PlacedPiece } from './bags.js'
import { readAurora, readWell, readsAsCard } from './gameItems.js'
import { PER_SECOND, notAllowed, readBack } from './place.js'
import { PIECE_WORDS, countWords, fingerprintOf, placeIn, type Piece, type PieceType, type Plan } from './plan.js'
import { pretendRelay } from './pretendRelay.js'

const PRETEND_MS = 120_000
/** Stops a playtest makes by itself when the plan gives no walk. */
const STOPS_MAX = 200

export interface CheckResult {
  lines: string[]
  /** Every piece reads back, and nothing found stands against placing it. */
  good: boolean
  fingerprint: string
  events: NostrEvent[]
}

/** Every bag of the plan as it would first be sent, signed by a key nobody keeps. */
async function build(plan: Plan): Promise<{ bags: BuiltBag[]; pubkey: string }> {
  const sk = generateSecretKey()
  const signer = { sk, pubkey: getPublicKey(sk) }
  const bags: BuiltBag[] = []
  for (const t of targetsOf(plan, new Map()).values()) {
    bags.push(await buildBag(t, NO_BAG, { signer, plane: plan.anchor.plane, now: nowSeconds(), relayHint: plan.relays[0], elsewhere: () => undefined }))
  }
  return { bags: inOrder(bags, false), pubkey: signer.pubkey }
}

const row = (b: BuiltBag, i: number): string => {
  const refs = b.objects.length
  return `  ${i + 1}. h${b.target.height}: ${countWords(b.target.want.map((p) => p.body.type))}; ${b.bytes} of ${BAG_SAFE_BYTES} bytes${refs ? `, with ${refs} shard(s) as objects of their own (${b.objects.reduce((n, o) => n + JSON.stringify(o.event).length, 0)} bytes)` : ''}`
}

/** The dry run. `placed` is what stands already, to say what would change. */
export async function checkPlan(plan: Plan, planFile: string, allowed: ReadonlySet<PieceType>, kits: KitLibrary, placed: ReadonlyMap<string, PlacedPiece> | null, opts: { pictures?: boolean } = {}): Promise<CheckResult> {
  const { bags, pubkey } = await build(plan)
  const events = bags.flatMap((b) => [...b.objects.map((o) => o.event), b.event])
  const lines = [
    `Dry run: nothing was sent, and no key was used but one made for this look and thrown away.`,
    `${plan.pieces.length} pieces (${countWords(plan.pieces.map((p) => p.body.type))}) in ${bags.length} bag(s), ${events.length} events, about ${Math.ceil(events.length / PER_SECOND)} s to send. ${bags.some((b) => b.objects.length) ? 'The objects go out first, then the bags in this order:' : 'The bags go out in this order:'}`,
    ...bags.map(row),
  ]
  let good = true
  const problem = (line: string): void => { good = false; lines.push(`PROBLEM: ${line}`) }
  const numbers = (ps: readonly Piece[] | readonly number[]): string => ps.slice(0, 20).map((p) => (typeof p === 'number' ? p : p.n)).join(', ') + (ps.length > 20 ? ', ...' : '')

  const folder = join(dirname(resolve(planFile)), `${basename(planFile)}.check`)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const keep = (name: string, what: string | Buffer): void => writeFileSync(join(folder, name), what, { mode: 0o600 })
  const report: string[] = []

  const socket = pretendRelay(events)
  const reader = (signal?: AbortSignal): QuietReader => new QuietReader({ urls: plan.relays.slice(0, 1), websocketImplementation: socket, deadlineMs: PRETEND_MS, signal })

  // Read back by the rules a reader holds each kind to.
  const all = reader()
  let back
  try { back = await readBack(all, targetsOf(plan, new Map()).values(), plan.anchor.plane, pubkey) } finally { all.close() }
  const placedNow = new Map(bags.flatMap((b) => [...b.places]))
  const opens = (p: Piece): boolean => {
    const at = placedNow.get(p.id)
    if (!at) return false
    const key = entryKey(at.entry)
    if (p.body.type === 'shard' || p.body.type === 'sound') return back.items.has(key)
    const bag = back.bags.get(at.lookupId)
    const entry = bag?.entries.find((e) => entryKey(e) === key)
    if (!bag || !entry) return false
    const found = { pubkey, createdAt: bag.event.created_at, room: p.at }
    return p.body.type === 'card' ? readsAsCard(entry, found) : p.body.type === 'well' ? readWell(entry, found) !== null : readAurora(entry, found) !== null
  }
  const shut = plan.pieces.filter((p) => !opens(p))
  if (shut.length) problem(`${shut.length} piece(s) do not read back: ${numbers(shut)}.`)
  else lines.push(`Read back from the pretend relay: all ${plan.pieces.length} pieces open.`)
  if (plan.cut.length) lines.push(`NOTE: ${plan.cut.length} shard(s) stick out of their cube, so the app cuts them at its walls: piece ${numbers(plan.cut)}.`)

  // The stranger's walk: the plan's own, or a stop inside the cube of every piece.
  const pieces = plan.pieces.filter((p) => p.body.type === 'shard' || p.body.type === 'sound')
  const stops = plan.walk.map((p) => placeIn(plan, p))
  if (stops.length === 0) for (const p of plan.pieces) {
    const at = placeIn(plan, p.at)
    if (stops.length < STOPS_MAX && !stops.some((s) => sameCube(s, at, p.height))) stops.push(at)
  }
  const stranger = new Stranger(stops[0], { reader, quiet: (h) => h, quietContents: (c) => c }, {
    label: 'the plan', author: pubkey,
    pieces: pieces.map((p): BuildPiece => {
      const at = placedNow.get(p.id)!
      const h = back.items.get(entryKey(at.entry))
      return {
        lookupId: at.lookupId, height: p.height, id: h ? objectHandle(h.eventId) : objectHandle(entryKey(at.entry)), lineage: null, type: p.body.type === 'sound' ? 'audio' : 'shard',
        label: `piece ${p.n}`, at: { x: String(p.at.x), y: String(p.at.y), z: String(p.at.z) }, plane: plan.anchor.plane, placedAt: 0,
      }
    }),
  })
  report.push('PLAYTEST', (await stranger.begin()).text)
  for (const s of stops.slice(1)) report.push((await stranger.go(s)).text)
  const walked = stranger.report()
  report.push(walked.text)
  const never = (walked.data.neverReached as Array<{ label: string }>).map((x) => Number(/\d+/.exec(x.label)?.[0]))
  if (never.length) problem(`playtest: walking ${stops.length} stop(s), a stranger never finds ${never.length} of ${pieces.length} shards and sounds: piece ${numbers(never)}.`)
  else lines.push(`Playtest: a stranger walking ${stops.length} stop(s) finds all ${pieces.length} shards and sounds.${pieces.length < plan.pieces.length ? ' It does not read wells, Auroras or cards: those were checked by their own rules above.' : ''}`)

  if (opts.pictures !== false) {
    const views: Array<{ origin: Plan['anchor']; shots?: SceneShotInput[] }> = []
    for (const { origin, ...shot } of plan.views) {
      let from
      try { from = origin === undefined ? plan.anchor : parseCoordinate(origin, plan.anchor) } catch { throw new Refusal('One of the plan\'s views has an origin that is not a coordinate.') }
      const last = views.at(-1)
      if (last && last.origin.hex === from.hex && last.shots!.length < SCENE_SHOTS_MAX) last.shots!.push(shot)
      else views.push({ origin: from, shots: [shot] })
    }
    if (views.length === 0) views.push({ origin: plan.anchor })
    let n = 0
    let warned = 0
    for (const v of views) {
      const r = await scene({ here: v.origin, target: (c, from) => parseCoordinate(c, from), me: pubkey, quiet: (h) => h, reader: () => reader(), doors: { doors: [] } as unknown as DoorStore, kits }, { shots: v.shots })
      report.push('', 'SCENE', r.text)
      warned += (r.text.match(/WARNING:/g) ?? []).length
      for (const image of r.images ?? []) keep(`picture-${++n}.png`, Buffer.from(image.data, 'base64'))
    }
    lines.push(`Scene: ${n} picture(s) drawn, ${warned ? `${warned} warning(s) to read in the report` : 'no warnings'}. Wells, Auroras and cards are not drawn.`)
  }
  keep('report.txt', `${report.join('\n')}\n`)
  lines.push(`The pictures and the full words are in ${basename(folder)}, beside the plan. They name the place: keep them private.`)

  if (placed) {
    const plane = plan.anchor.plane
    const targets = [...targetsOf(plan, placed).values()]
    const changed = targets.filter((t) => !untouched(t, { ...NO_BAG, entries: [...t.was.values()].map((p) => p.entry) }, plane))
    lines.push(placed.size === 0 ? 'Nothing of this plan is placed with this key yet.' : `Against what this key placed: ${changed.length} of ${targets.length} bag(s) would be written, the others left alone.`)
  }
  const sounds = plan.pieces.filter((p) => p.body.type === 'sound').length
  if (sounds) lines.push(`The ${sounds === 1 ? 'sound\'s file is' : `${sounds} sounds' files are`} not fetched here. Placing fetches each and stops unless it opens.`)
  const held = notAllowed(plan, allowed)
  if (held.length) lines.push(`Placing it will be refused for now: ${held.map((t) => PIECE_WORDS[t][1]).join(', ')} wait for the owner's word (--allow ${held.map((t) => `${t}s`).join(',')}).`)
  const fingerprint = fingerprintOf(plan, allowed)
  if (!good) lines.push('No fingerprint, because of the PROBLEM above. Change the plan and check again.')
  else lines.push(`Fingerprint: ${fingerprint}${allowed.size ? ` (with ${[...allowed].map((t) => PIECE_WORDS[t][1]).join(', ')} allowed)` : ''}`)
  return { lines, good, fingerprint, events }
}
