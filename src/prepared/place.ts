// place.ts: a whole prepared place put on the relays from afar, changed, or
// taken down, all from one private plan (plan.ts). Nobody moves, no hop, note
// or cairn is written, and nothing said or logged names the place.
//
// Everything is worked out, checked, signed and kept (journal.ts) before the
// first event leaves. Then one at a time, each taken by the canonical relay
// before the next: the objects, which nobody can find without a bag; the bags,
// small cubes first; a blueprint card's bag last. A run that breaks is run
// again and goes on with the same events.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Plane } from 'cyberspace-core'
import { normalizeURL } from 'nostr-tools/utils'
import { HIDDEN_KIND, OBJECT_KIND, ciphertextOf, entryKey, isReference, type BagEntry, type Hidden } from '../hidden/bags.js'
import type { BagKey } from '../hidden/bagReader.js'
import { decryptForRegion, regionKeyAt } from '../hidden/crypto.js'
import { QuietReader } from '../hidden/quietReader.js'
import { quoted } from '../nearby.js'
import { bytesToHex, isAuthentic, nowSeconds, type NostrEvent } from '../nostr/event.js'
import { RATE_LIMITED, Relays } from '../nostr/relays.js'
import { mergeAnswers } from '../nostr/relayOutcome.js'
import { placeFromHex } from '../space/coords.js'
import { surveyKeys, SURVEY_MIN_DEPTH } from '../space/surveyKeys.js'
import type { StateDir } from '../state/dir.js'
import { unreadEntries, unreadWords } from '../survey.js'
import { Refusal } from '../tool.js'
import { buildBag, deletionOf, inOrder, targetsOf, untouched, type BuiltBag, type Current, type Signer, type Target } from './bags.js'
import { ROOM_HEIGHT } from './gameItems.js'
import { Journal, type Run, type Step } from './journal.js'
import { PIECE_WORDS, countWords, cubeName, fingerprintOf, planText, type PieceType, type Plan } from './plan.js'
import { soundFileRefusal } from './sounds.js'

/** Objects sent a second: under the canonical relay's limit (agent.ts OBJECTS_PER_SECOND). */
export const PER_SECOND = 2.5
const TRIES = 8
const ASK_AT_ONCE = 100
const READ_MS = 120_000
/** Cubes asked about when looking for other people's things. */
const CUBES_ASKED = 4096

/**
 * What waits for the owner's word (2026-12-22): ONOSENDAI makes a player earn
 * each of these and stand within 16 gibsons, and a prepared place does
 * neither. Off until allowed by name on the command line.
 */
export const NEEDS_LEAVE: readonly PieceType[] = ['well', 'aurora', 'card']

export interface PlaceHost {
  signer: Signer
  dir: StateDir
  relays: Relays
  websocketImplementation?: unknown
  fetch: typeof fetch
  say: (line: string) => void
  now?: () => number
  perSecond?: number
}

const bagKeyOf = (t: Target): BagKey => ({ lookupId: t.lookupId, keyHex: bytesToHex(t.key.key), height: t.height, base: { x: String(t.base.x), y: String(t.base.y), z: String(t.base.z) } })
const newer = (a: NostrEvent, b: NostrEvent | undefined): boolean => !b || a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id)

/** The types in a plan that are not allowed yet. */
export function notAllowed(plan: Plan, allowed: ReadonlySet<PieceType>): PieceType[] {
  return NEEDS_LEAVE.filter((t) => !allowed.has(t) && plan.pieces.some((p) => p.body.type === t))
}

/** Every bag at these cubes, read as a stranger reads them: what opened, by entry, and what each bag holds. */
export async function readBack(reader: QuietReader, targets: Iterable<Target>, plan: Plan, author: string): Promise<{ items: Map<string, Hidden>; bags: Map<string, { event: NostrEvent; entries: BagEntry[] }>; whole: boolean }> {
  const items = new Map<string, Hidden>()
  const bags = new Map<string, { event: NostrEvent; entries: BagEntry[] }>()
  await reader.read(new Map([...targets].map((t) => [t.lookupId, bagKeyOf(t)])), plan.anchor.plane, (bag) => {
    if (bag.event.pubkey !== author) return
    bags.set(bag.key.lookupId, { event: bag.event, entries: bag.entries })
    for (const h of bag.items) items.set(h.ref ? entryKey(h.ref) : h.inner.id, h)
  })
  return { items, bags, whole: reader.outcome().whole }
}

export class PreparedPlace {
  private readonly now: () => number
  private nextAt = 0

  constructor(private readonly host: PlaceHost) {
    this.now = host.now ?? nowSeconds
  }

  private get canonical(): string { return normalizeURL(this.host.relays.canonical) }
  private reader(): QuietReader {
    return new QuietReader({ urls: this.host.relays.urls, websocketImplementation: this.host.websocketImplementation, deadlineMs: READ_MS })
  }

  journal(planId: string): Journal {
    const j = new Journal(this.host.dir, planId, this.host.signer.pubkey)
    if (j.pubkey !== this.host.signer.pubkey) throw new Refusal('This place was made with another key than the one in this folder.')
    return j
  }

  // ---- reading ------------------------------------------------------------------

  private async ask(filter: { kinds: number[]; '#d': string[] }): Promise<Map<string, NostrEvent>> {
    const out = new Map<string, NostrEvent>()
    for (let i = 0; i < filter['#d'].length; i += ASK_AT_ONCE) {
      const answers = await this.host.relays.queryEach({ ...filter, authors: [this.host.signer.pubkey], '#d': filter['#d'].slice(i, i + ASK_AT_ONCE) })
      if (!answers.some((a) => a.outcome === 'answered' && normalizeURL(a.url) === this.canonical)) throw new Refusal('The canonical relay did not answer when asked what the key has there, so nothing more was sent. Run it again shortly.')
      for (const e of mergeAnswers(answers)) {
        const d = e.tags.find((t) => t[0] === 'd')?.[1] ?? ''
        if (e.pubkey === this.host.signer.pubkey && isAuthentic(e) && newer(e, out.get(d))) out.set(d, e)
      }
    }
    return out
  }

  /** The key's own bags as the relays hold them now. */
  private async currents(targets: ReadonlyMap<string, Target>, journal: Journal): Promise<Map<string, Current>> {
    const events = await this.ask({ kinds: [HIDDEN_KIND], '#d': [...targets.keys()] })
    const out = new Map<string, Current>()
    for (const [id, t] of targets) {
      const event = events.get(id) ?? null
      if (!event) { out.set(id, { event: null, entries: [] }); continue }
      const last = journal.bags[id]
      // An older copy of a bag we deleted, sent there again by somebody: written over, and nothing of it kept.
      if (last?.deleted && event.created_at <= last.createdAt) { out.set(id, { event, entries: [] }); continue }
      // Writing over an older bag than one the relay took from us would lose what came after.
      if (last && event.created_at < last.createdAt) throw new Refusal('The canonical relay gave back an older copy of a bag than the one it took from this key. Nothing was sent: run it again when it has caught up.')
      const sealed = ciphertextOf(event)
      const plain = sealed && await decryptForRegion(t.key.key, sealed)
      let entries: unknown = null
      try { entries = plain && JSON.parse(plain) } catch { /* said below */ }
      if (!Array.isArray(entries)) throw new Refusal(`The key's h${t.height} bag there does not open, so writing over it could destroy what it holds. Nothing was sent.`)
      out.set(id, { event, entries: entries as BagEntry[] })
    }
    return out
  }

  /** What other people have in the rooms this plan enters for the first time. */
  private async others(plan: Plan, journal: Journal): Promise<{ words: string; code: string } | null> {
    const mine = new Set([...journal.placed.values()].map((p) => p.lookupId))
    const targets = [...targetsOf(plan, new Map()).values()]
    const known = new Set(targets.filter((t) => mine.has(t.lookupId)).map((t) => cubeName(t.base, ROOM_HEIGHT)))
    const keys = new Map<string, BagKey>()
    const looked = new Set<string>()
    for (const t of targets) {
      const room = cubeName(t.base, ROOM_HEIGHT)
      if (known.has(room)) continue
      keys.set(t.lookupId, bagKeyOf(t))
      if (looked.has(room)) continue
      looked.add(room)
      for (const [id, k] of await surveyKeys(t.base, SURVEY_MIN_DEPTH)) keys.set(id, k)
    }
    if (keys.size === 0) return null
    // Smaller bags, where the pieces themselves will stand: the widest cubes first, as many as one read asks about.
    const cubes = new Set<string>()
    for (let height = SURVEY_MIN_DEPTH - 1; height >= 0; height--) {
      for (const p of plan.pieces) {
        const cube = cubeName(p.at, height)
        if (keys.size >= CUBES_ASKED) break
        if (cubes.has(cube) || known.has(cubeName(p.at, ROOM_HEIGHT))) continue
        cubes.add(cube)
        const k = regionKeyAt(p.at, height, height)
        const h = BigInt(height)
        keys.set(k.lookupId, { lookupId: k.lookupId, keyHex: bytesToHex(k.key), height, base: { x: String((p.at.x >> h) << h), y: String((p.at.y >> h) << h), z: String((p.at.z >> h) << h) } })
      }
    }
    const seen: Array<{ height: number; what: string; key: string }> = []
    let more = false
    const reader = this.reader()
    try {
      await reader.read(keys, plan.anchor.plane, (bag) => {
        if (bag.event.pubkey === this.host.signer.pubkey) return
        const height = bag.key.height
        for (const h of bag.items) seen.push({ height, what: { shard: 'shard', message: 'message', key: 'item', chest: 'chest or door', audio: 'sound' }[h.type], key: h.ref ? entryKey(h.ref) : h.inner.id })
        for (const e of unreadEntries(bag)) seen.push({ height, what: unreadWords(e), key: entryKey(e) })
        if (bag.entries.length === 0) seen.push({ height, what: 'bag that does not open', key: bag.event.id })
      })
      const { whole, failed, unasked } = reader.outcome()
      // More than one read takes is still somebody's things: said, and passed like the rest, or a flood would keep a place shut for good.
      if (!whole && failed.length === 0 && unasked === 0) more = true
      else if (!whole) throw new Refusal('It could not be seen whether anybody else has things there: a relay did not answer in full. Nothing was sent. Run it again shortly.')
    } finally {
      reader.close()
    }
    if (seen.length === 0 && !more) return null
    const counts = new Map<string, number>()
    for (const s of seen) { const k = `${s.what}, in an h${s.height} bag`; counts.set(k, (counts.get(k) ?? 0) + 1) }
    const words = [...[...counts].map(([k, n]) => `  ${n} x ${k}`), ...(more ? ['  and more than one read takes'] : [])].join('\n')
    return { words, code: createHash('sha256').update(seen.map((s) => s.key).sort().join()).digest('hex').slice(0, 12) }
  }

  // ---- working it out --------------------------------------------------------------

  private async work(journal: Journal, targets: ReadonlyMap<string, Target>, currents: ReadonlyMap<string, Current>, plane: Plane, down: boolean): Promise<Step[]> {
    const { signer } = this.host
    const now = this.now()
    const placed = journal.placed
    const bags: BuiltBag[] = []
    for (const t of targets.values()) {
      const current = currents.get(t.lookupId)!
      if (untouched(t, current, plane)) continue
      bags.push(await buildBag(t, current, {
        signer, plane, now, relayHint: this.canonical, floor: journal.bags[t.lookupId]?.createdAt ?? 0,
        elsewhere: (id) => { const p = placed.get(id); return p && p.lookupId !== t.lookupId ? p : undefined },
      }))
    }
    const ordered = inOrder(bags, down)
    const steps: Step[] = ordered.flatMap((b) => b.objects.map((o): Step => ({ kind: 'object', event: o.event, loose: b.places.get(o.piece.id)!.object! })))
    for (const b of ordered) steps.push({ kind: 'bag', event: b.event, lookupId: b.target.lookupId, height: b.target.height, over: currents.get(b.target.lookupId)?.event?.id ?? null, deleted: b.deleted, places: Object.fromEntries(b.places), retired: b.retired })
    const gone = [...journal.loose, ...ordered.flatMap((b) => b.retired)]
    for (let i = 0; i < gone.length; i += ASK_AT_ONCE) steps.push({ kind: 'deletion', event: deletionOf(gone.slice(i, i + ASK_AT_ONCE), signer, now), loose: gone.slice(i, i + ASK_AT_ONCE) })
    return steps
  }

  /**
   * The exact events there now, beside the plan, before any of them is
   * written over or deleted: with the plan they came from as one whole file,
   * which `place` puts back.
   */
  private async save(journal: Journal, currents: ReadonlyMap<string, Current>, steps: readonly Step[], beside: string, why: string): Promise<string | null> {
    const touched = new Set(steps.flatMap((s) => (s.kind === 'bag' ? [s.lookupId] : [])))
    const events = [...currents].flatMap(([id, c]) => (touched.has(id) && c.event ? [c.event] : []))
    const named = [...currents].flatMap(([id, c]) => (touched.has(id) ? c.entries.filter(isReference) : [])).map((r) => r[1].split(':')).filter(([kind, who]) => kind === String(OBJECT_KIND) && who === this.host.signer.pubkey).map((x) => x.slice(2).join(':'))
    const objects = [...new Set([...named, ...steps.flatMap((s) => (s.kind === 'deletion' ? s.loose.map((l) => l.address.split(':').slice(2).join(':')) : []))])]
    if (objects.length) events.push(...(await this.ask({ kinds: [OBJECT_KIND], '#d': objects })).values())
    if (events.length === 0) return null
    const stamp = new Date(this.now() * 1000).toISOString().replace(/[:.]/g, '-')
    let folder = join(beside, stamp)
    for (let n = 2; existsSync(folder); n++) folder = join(beside, `${stamp}-${n}`)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const write = (name: string, text: string): void => writeFileSync(join(folder, name), text, { mode: 0o600, flag: 'wx' })
    write('events.json', `${JSON.stringify({ why, events })}\n`)
    if (journal.plan) write('plan.json', journal.plan)
    return folder
  }

  // ---- sending ----------------------------------------------------------------------

  private async send(event: NostrEvent): Promise<void> {
    let reason = ''
    for (let k = 0; k < TRIES; k++) {
      const at = Math.max(Date.now(), this.nextAt)
      this.nextAt = at + 1000 / (this.host.perSecond ?? PER_SECOND)
      if (at > Date.now()) await new Promise((r) => setTimeout(r, at - Date.now()))
      const r = await this.host.relays.publish(event)
      if (r.ok && r.accepted.some((u) => normalizeURL(u) === this.canonical)) return
      reason = r.reasons[this.canonical] ?? (r.ok ? 'no answer' : r.reason)
      if (!RATE_LIMITED.test(reason)) break
      await new Promise((r) => setTimeout(r, 1000 * Math.min(8, k + 1)))
    }
    throw new Refusal(`The canonical relay did not take it: ${quoted(reason, 120)}. What went out stays out, and nothing there names it before its bag does. Run the same command again: it goes on from here with the same events.`)
  }

  /** Send what a run still owes, in order. False when a bag changed since the run was worked out, so it must be worked out again. */
  private async go(journal: Journal): Promise<boolean> {
    const { steps } = journal.run!
    const left = steps.filter((s) => !journal.isTaken(s))
    for (const [i, step] of left.entries()) {
      if (step.kind === 'bag') {
        const now = (await this.ask({ kinds: [HIDDEN_KIND], '#d': [step.lookupId] })).get(step.lookupId)?.id ?? null
        if (now === step.event.id) { journal.noteTaken(step); continue }
        if (now !== step.over && !(step.deleted && now === null)) return false
      }
      journal.noteSent(step)
      await this.send(step.event)
      journal.noteTaken(step)
      if (step.kind === 'bag') this.host.say(`  ${i + 1} of ${left.length}: the h${step.height} bag ${step.deleted ? 'is gone' : 'is out'}`)
      else if (i === left.length - 1 || (i + 1) % 25 === 0) this.host.say(`  ${i + 1} of ${left.length} sent`)
    }
    return true
  }

  /** Work it out, save what is there, and send it; or go on with the run that broke. */
  private async carryOut(kind: Run['kind'], code: string, plan: Plan | null, journal: Journal, beside: string, before?: (steps: readonly Step[]) => Promise<void>): Promise<{ steps: number; saved: string | null; resumed: boolean }> {
    let resumed = false
    let saved: string | null = null
    for (let round = 0; round < 3; round++) {
      if (journal.run && journal.run.kind === kind && journal.run.code === code) {
        const steps = journal.run.steps.length
        const left = journal.run.steps.filter((s) => !journal.isTaken(s)).length
        if (round === 0) { resumed = true; this.host.say(`Going on with the run that stopped: ${left} of ${steps} events left.`) }
        if (await this.go(journal)) { journal.finish(); return { steps, saved, resumed } }
        this.host.say('A bag there changed meanwhile, so the rest is worked out again.')
      }
      if (journal.run) {
        const ids = journal.run.steps.flatMap((s) => (s.kind === 'bag' ? [s.lookupId] : []))
        const there = ids.length ? await this.ask({ kinds: [HIDDEN_KIND], '#d': ids }) : new Map<string, NostrEvent>()
        journal.settle(new Map(ids.map((id) => [id, there.get(id)?.id ?? null])))
      }
      const plane = plan?.anchor.plane ?? planeOf(journal)
      const targets = targetsOf(plan, journal.placed)
      const currents = await this.currents(targets, journal)
      const steps = await this.work(journal, targets, currents, plane, kind === 'down')
      if (steps.length === 0) {
        if (journal.savedIn) journal.standsAs(plan && planText(plan))
        return { steps: 0, saved, resumed }
      }
      await before?.(steps)
      before = undefined
      saved = await this.save(journal, currents, steps, journal.savedIn ?? beside, kind === 'down' ? 'before it was taken down' : 'before it was changed') ?? saved
      journal.begin({ kind, code, steps, plan: plan && planText(plan) }, beside)
      const count = (k: Step['kind']): number => steps.filter((s) => s.kind === k).length
      this.host.say(`Sending ${count('object')} object(s), ${count('bag')} bag(s) and ${count('deletion')} deletion(s), about ${Math.ceil(steps.length / (this.host.perSecond ?? PER_SECOND))} s.`)
    }
    throw new Refusal('The bags there keep changing while this runs: something else is writing with the same key. Stop it, and run this again.')
  }

  // ---- the commands ------------------------------------------------------------------

  /** Place the plan, or change what is placed to match it. */
  async place(plan: Plan, planFile: string, allowed: ReadonlySet<PieceType>, opts: { beside?: string } = {}): Promise<string> {
    const held = notAllowed(plan, allowed)
    if (held.length) throw new Refusal(`Nothing was sent: the plan has ${held.map((t) => PIECE_WORDS[t][1]).join(', ')}, which a player earns in the game. They wait for the owner's word: --allow ${held.map((t) => `${t}s`).join(',')}.`)
    const journal = this.journal(plan.id)
    const code = fingerprintOf(plan, allowed)
    const going = journal.run?.kind === 'place' && journal.run.code === code
    if (!going) {
      const others = await this.others(plan, journal)
      if (others && opts.beside !== others.code) {
        throw new Refusal(`Nothing was sent: somebody else has things there.\n${others.words}\nLook at them first (survey). To place beside them all the same, add --beside ${others.code}. It names what is there now, so anything new stops it again.`)
      }
    }
    const done = await this.carryOut('place', code, plan, journal, besideFolder(planFile), async (steps) => {
      const sending = new Set(steps.flatMap((s) => (s.kind === 'bag' ? Object.keys(s.places) : [])))
      for (const p of plan.pieces) {
        if (p.body.type !== 'sound' || !sending.has(p.id)) continue
        const why = await soundFileRefusal(p.body.sound.file, this.host.fetch)
        if (why) throw new Refusal(`Nothing was sent: piece ${p.n} is a sound, and ${why}.`)
      }
    })
    const back = await this.check(plan, journal)
    const first = done.steps === 0 ? 'Nothing to send: the place is already as the plan has it.' : `Placed: ${countWords(plan.pieces.map((p) => p.body.type))}, in ${targetsOf(plan, new Map()).size} bag(s).`
    return [first, ...(done.saved ? [`What was there before is kept beside the plan, in ${basename(dirname(done.saved))}/${basename(done.saved)}.`] : []), back].join('\n')
  }

  /** Read the place back over connections of its own, as a stranger's app would. */
  async check(plan: Plan, journal: Journal): Promise<string> {
    const reader = this.reader()
    try {
      const { items, bags, whole } = await readBack(reader, targetsOf(plan, new Map()).values(), plan, this.host.signer.pubkey)
      const inBags = new Set([...bags.values()].flatMap((b) => b.entries.map(entryKey)))
      const missing = plan.pieces.filter((p) => {
        const at = journal.placed.get(p.id)
        if (!at) return true
        const key = entryKey(at.entry)
        return p.body.type === 'shard' || p.body.type === 'sound' ? !items.has(key) : !inBags.has(key)
      })
      if (missing.length === 0) return `Read back from the relays: all ${plan.pieces.length} pieces are there and open.`
      return `Read back from the relays: ${missing.length} of ${plan.pieces.length} pieces did not open (piece ${missing.slice(0, 20).map((p) => p.n).join(', ')}${missing.length > 20 ? ', ...' : ''}).${whole ? '' : ' A relay did not answer in full, so look again with status.'}`
    } finally {
      reader.close()
    }
  }

  /** What stands, and the code `down` asks for. Nothing is sent. */
  standing(planId: string): { lines: string[]; code: string; pieces: number } {
    const journal = this.journal(planId)
    const placed = [...journal.placed.values()]
    const bags = new Set(placed.map((p) => p.lookupId)).size
    const lines = [placed.length ? `Placed with this key: ${countWords(placed.map((p) => p.type))}, in ${bags} bag(s).` : 'Nothing of this plan is placed with this key.']
    if (journal.run) lines.push(`A run stopped part way: ${journal.run.steps.filter((s) => !journal.isTaken(s)).length} of ${journal.run.steps.length} events left. Run the same ${journal.run.kind} again to go on.`)
    if (journal.loose.length) lines.push(`${journal.loose.length} object(s) are out that no bag names: the next run deletes them.`)
    return { lines, code: journal.standing(), pieces: placed.length + journal.loose.length + (journal.run ? 1 : 0) }
  }

  /** Take everything of the plan down. */
  async down(planId: string, planFile: string, code: string): Promise<string> {
    const journal = this.journal(planId)
    const going = journal.run?.kind === 'down' && journal.run.code === code
    if (!going && code !== journal.standing()) throw new Refusal('Nothing was taken down: that code is not the one of what stands now. Run down without --confirm to see it.')
    const done = await this.carryOut('down', code, null, journal, besideFolder(planFile))
    if (done.steps === 0) return 'Nothing to take down.'
    return ['Taken down.', ...(done.saved ? [`What was there is kept beside the plan, in ${basename(dirname(done.saved))}/${basename(done.saved)}: place its plan.json to put it back.`] : [])].join('\n')
  }
}

const planeOf = (journal: Journal): Plane => {
  const [first] = journal.placed.values()
  return first ? placeFromHex(first.C).plane : 0
}

/** Where what was there is kept: beside the plan. */
export const besideFolder = (planFile: string): string => join(dirname(resolve(planFile)), `${basename(planFile)}.saved`)
