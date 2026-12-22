// journal.ts: what a prepared place has on the relays, and the run that is
// changing it, kept in the key's folder so a run that breaks goes on where it
// stopped. Every event of a run is signed and written here before the first is
// sent; going on sends those same events, so nothing is ever placed twice.
//
// One folder per place, <state>/prepared/<hash of the plan's id>/, mode 600.
// It names the place, as the key's own bags do. Nothing in it is published.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { entryKey } from '../hidden/bags.js'
import type { NostrEvent } from '../nostr/event.js'
import type { StateDir } from '../state/dir.js'
import type { Loose, PlacedPiece } from './bags.js'
import { sha256Hex } from './plan.js'

export const PREPARED_DIR = 'prepared'

export type Step =
  | { kind: 'object'; event: NostrEvent; loose: Loose }
  | { kind: 'bag'; event: NostrEvent; lookupId: string; height: number; /** The bag it was written over. */ over: string | null; deleted: boolean; places: Record<string, PlacedPiece | null>; retired: Loose[] }
  | { kind: 'deletion'; event: NostrEvent; loose: Loose[] }

export interface Run {
  kind: 'place' | 'down'
  /** The plan's fingerprint, or the code of what is taken down. */
  code: string
  steps: Step[]
  /** The plan as it will stand (planText), or null when nothing will. */
  plan: string | null
}

interface Kept {
  version: 1
  pubkey: string
  placed: Record<string, PlacedPiece>
  /** The newest version of each bag a relay took from us. */
  bags: Record<string, { id: string; createdAt: number; deleted: boolean }>
  /** Objects out that no bag names. */
  loose: Loose[]
  /** The plan the pieces came from, whole. */
  plan: string | null
  /** The folder what was there is saved in: beside the first plan file used. */
  savedIn: string | null
}

export class Journal {
  private kept: Kept
  run: Run | null
  /** By event id: sent, and taken by the canonical relay. */
  private readonly sent = new Set<string>()
  private readonly taken = new Set<string>()
  private readonly folder: string

  constructor(private readonly dir: StateDir, planId: string, pubkey: string) {
    this.folder = join(PREPARED_DIR, sha256Hex(planId).slice(0, 24))
    this.kept = dir.readJson<Kept | null>(this.at('state.json'), null) ?? { version: 1, pubkey, placed: {}, bags: {}, loose: [], plan: null, savedIn: null }
    this.run = dir.readJson<Run | null>(this.at('run.json'), null)
    let marks = ''
    try { marks = readFileSync(dir.file(this.at('marks')), 'utf8') } catch { /* none yet */ }
    for (const line of marks.split('\n')) {
      const [what, id] = line.split(' ')
      if (what === 'sent' && id) this.sent.add(id)
      if (what === 'taken' && id) this.taken.add(id)
    }
  }

  private at(name: string): string { return join(this.folder, name) }

  get pubkey(): string { return this.kept.pubkey }
  get placed(): ReadonlyMap<string, PlacedPiece> { return new Map(Object.entries(this.kept.placed)) }
  get bags(): Readonly<Kept['bags']> { return this.kept.bags }
  get loose(): readonly Loose[] { return this.kept.loose }
  get plan(): string | null { return this.kept.plan }
  get savedIn(): string | null { return this.kept.savedIn }

  isTaken(step: Step): boolean { return this.taken.has(step.event.id) }
  wasSent(step: Step): boolean { return this.sent.has(step.event.id) }

  private mark(what: 'sent' | 'taken', step: Step): void {
    this.dir.guard('write the journal of a prepared place')
    appendFileSync(this.dir.file(this.at('marks')), `${what} ${step.event.id}\n`, { mode: 0o600 })
    this[what].add(step.event.id)
  }

  private save(): void { this.dir.writeJson(this.at('state.json'), this.kept) }

  begin(run: Run, savedIn: string): void {
    mkdirSync(this.dir.file(this.folder), { recursive: true, mode: 0o700 })
    this.kept.savedIn ??= savedIn
    this.save()
    this.dir.writeJson(this.at('run.json'), run)
    this.run = run
  }

  noteSent(step: Step): void { this.mark('sent', step) }

  /** The canonical relay has it: what it changes is so from now on. */
  noteTaken(step: Step): void {
    this.apply(step)
    this.save()
    this.mark('taken', step)
  }

  private apply(step: Step): void {
    const k = this.kept
    const without = (gone: readonly Loose[]): Loose[] => k.loose.filter((l) => !gone.some((g) => g.address === l.address))
    if (step.kind === 'object') k.loose = [...without([step.loose]), step.loose]
    else if (step.kind === 'deletion') k.loose = without(step.loose)
    else {
      for (const [id, p] of Object.entries(step.places)) {
        if (p) k.placed[id] = p
        // A piece that moved to another bag is there already: only its old place is over.
        else if (k.placed[id]?.lookupId === step.lookupId) delete k.placed[id]
      }
      const named = Object.values(step.places).flatMap((p) => (p?.object ? [p.object] : []))
      k.loose = [...without([...named, ...step.retired]), ...step.retired]
      k.bags[step.lookupId] = { id: step.event.id, createdAt: step.event.created_at, deleted: step.deleted }
    }
  }

  /** The run is done. */
  finish(): void {
    this.standsAs(this.run?.plan ?? null)
    this.close()
  }

  /** What stands is this plan, whole. */
  standsAs(plan: string | null): void {
    if (plan === this.kept.plan) return
    this.kept.plan = plan
    this.save()
  }

  private close(): void {
    this.dir.writeJson(this.at('run.json'), null)
    this.run = null
  }

  /**
   * Give up a run that broke, for another plan to start from what it did.
   * `there` is what the canonical relay holds now, by bag: a bag whose answer
   * was lost counts when it is there. An object that was sent counts as out.
   */
  settle(there: ReadonlyMap<string, string | null>): void {
    for (const step of this.run?.steps ?? []) {
      if (this.taken.has(step.event.id) || !this.sent.has(step.event.id)) continue
      if (step.kind === 'bag' && !step.deleted && there.get(step.lookupId) !== step.event.id) continue
      if (step.kind === 'deletion' || (step.kind === 'bag' && step.deleted && there.get(step.lookupId))) continue
      this.noteTaken(step)
    }
    this.close()
  }

  /** What stands now, as a code: what `down` has to be told, so it takes down what was looked at. */
  standing(): string {
    return sha256Hex(JSON.stringify([this.kept.pubkey, Object.entries(this.kept.placed).map(([id, p]) => [id, entryKey(p.entry), p.C]).sort(), this.kept.loose.map((l) => l.address).sort()])).slice(0, 16)
  }
}
