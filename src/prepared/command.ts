// command.ts: `cyberspace-mcp prepared`, a command for the person at the
// machine and not a tool for an agent, so the place never enters a chat. What
// it prints can be passed on: pieces by number, heights, counts and sizes.
// Anything more is written beside the plan.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { normalizeURL } from 'nostr-tools/utils'
import { KitLibrary, kitsDirCandidates } from '../kits/library.js'
import { Relays } from '../nostr/relays.js'
import { GuardedWebSocket } from '../nostr/websocket.js'
import { expandHome } from '../serveConfig.js'
import { ForeignKeyError, LockHeldError, LockLostError, StateDir } from '../state/dir.js'
import { Refusal } from '../tool.js'
import type { PlacedPiece } from './bags.js'
import { checkPlan } from './check.js'
import { Journal } from './journal.js'
import { NEEDS_LEAVE, PreparedPlace, type PlaceHost } from './place.js'
import { PlanError, fingerprintOf, readPlan, type PieceType } from './plan.js'
import { sealSound } from './sounds.js'

export const PREPARED_USAGE = `Usage: cyberspace-mcp prepared <command>, a whole place from one private file (docs/prepared-places.md)

  check  <plan> [--state <dir>] [--allow <types>] [--no-pictures]
         Dry run. Sends nothing, needs no key. Prints every bag and the plan's fingerprint.
  place  <plan> --state <dir> --as <npub> --confirm <fingerprint> [--allow <types>] [--beside <code>]
         Places the plan, or changes what is placed to match it. Run it again after a break.
  status <plan or its id> --state <dir>
         What is placed, read back from the relays it went to.
  down   <plan or its id> --state <dir> [--as <npub> --confirm <code>] [--without <relay>]
         Without --confirm, says what stands and its code. With it, takes it all down.
         Only the plan's id is needed: the key's folder has the rest.
         --without leaves out a relay that is dead: what is there stays up until a down without it.
  seal-sound <file> --type <audio/...>
         Seals a sound on this machine, beside the file. Uploading it is yours to do.

--state names a folder that already holds a key; none is ever made here. Not an agent's own folder.
--edited <code>: go on though something else with this key wrote there (place and down print the code).
--allow wells,auroras,cards: off until the owner says so. --kits-dir <dir>: where kit pieces are.`

export interface CommandIo {
  print: (line: string) => void
  fetch?: typeof fetch
  websocketImplementation?: unknown
  /** Tests. */
  perSecond?: number
  now?: () => number
}

const VALUED = new Set(['--state', '--as', '--confirm', '--allow', '--beside', '--edited', '--without', '--kits-dir', '--type'])

function parse(argv: readonly string[]): { words: string[]; flags: Map<string, string> } {
  const words: string[] = []
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (VALUED.has(a)) {
      if (argv[i + 1] === undefined) throw new Refusal(`${a} needs a value.`)
      flags.set(a, argv[++i])
    } else if (a === '--no-pictures' || a === '--help' || a === '-h') flags.set(a, '')
    else if (a.startsWith('-')) throw new Refusal(`There is no option ${a}.`)
    else words.push(a)
  }
  return { words, flags }
}

function allowedOf(given: string | undefined): Set<PieceType> {
  const names = new Map(NEEDS_LEAVE.map((t) => [`${t}s`, t]))
  return new Set((given ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const t = names.get(s)
    if (!t) throw new Refusal(`--allow takes ${[...names.keys()].join(', ')}.`)
    return t
  }))
}

/** Files only a running agent's server writes: the first at every start. */
const SERVER_FILES = [
  'calibration.json', 'chain.json', 'outbox.json', 'chat.json', 'dms.json', 'travel.json', 'roam.json', 'follow.json', 'builds.json', 'holders.json', 'published.json', 'avatars-set.json',
  'approvals.json', 'delete-approvals.json', 'payments.json', 'hosaka-ride.json', 'budget-daily.json', 'wake-work.json', 'wake-status.json', 'update.json',
  'keys/mine.json', 'keys/regions.json', 'keys/bags.json', 'keys/items.json', 'keys/taken.json', 'keys/chests.json', 'keys/doors.json', 'keys/found-doors.json',
]

/** An agent signs, reads and speaks for the key in its folder, so what is meant as a surprise is not placed with it. */
function notAnAgents(dir: string): void {
  if (SERVER_FILES.some((f) => existsSync(join(dir, f)))) {
    throw new Refusal('Nothing was sent: an agent\'s server uses that folder. The agent has the same key, so it could come upon the place and speak of it. Use a key of its own, in a folder no server is started on. What already stands with this key can still be taken down.')
  }
}

function keyFolder(given: string | undefined): string {
  if (!given) throw new Refusal('Say which key\'s folder with --state. There is no default: whose key a place is made with is a choice.')
  const dir = resolve(expandHome(given))
  if (!existsSync(join(dir, 'key'))) throw new Refusal('That folder holds no key, and none is made here.')
  return dir
}

/** What the key in a folder has placed of a plan, without opening the key. */
function placedIn(state: string, planId: string): ReadonlyMap<string, PlacedPiece> {
  return new Journal(StateDir.open(state), planId, '').placed
}

/** The place's id: from its plan, which may be out of date or lack its files, or given in the plan's stead. */
function idOf(file: string, given: string): string {
  if (!existsSync(file)) {
    if (/^[\w.-]{8,64}$/.test(given)) return given
    throw new Refusal('There is no plan file there. The id the plan has does as well.')
  }
  let id: unknown
  try { id = (JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown } | null)?.id } catch { /* said below */ }
  if (typeof id !== 'string') throw new Refusal('No id can be read from that plan. Give the id itself in its stead, or a plan.json kept from before.')
  return id
}

/** Words that may name the place, kept beside the plan. Returns where, to be said. */
function beside(file: string, name: string, text: string): string {
  const folder = `${file}.check`
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, name), `${text}\n`, { mode: 0o600 })
  return `${basename(folder)}/${name}`
}

/** Run one command. Returns the exit code. */
export async function prepared(argv: readonly string[], io: CommandIo): Promise<number> {
  let file = ''
  try {
    const { words: [verb, given, ...more], flags } = parse(argv)
    if (flags.has('--help') || flags.has('-h') || !verb) { io.print(PREPARED_USAGE); return verb || flags.size ? 0 : 2 }
    if (!given || more.length || !['check', 'place', 'status', 'down', 'seal-sound'].includes(verb)) { io.print(PREPARED_USAGE); return 2 }
    file = resolve(expandHome(given))
    if (verb === 'seal-sound') return await seal(file, flags.get('--type'), io)

    const state = verb === 'check' && !flags.has('--state') ? null : keyFolder(flags.get('--state'))
    if (flags.has('--without') && verb !== 'down') throw new Refusal('--without goes with down only.')
    if (state && (verb === 'check' || verb === 'place')) notAnAgents(state)
    if (existsSync(file) && statSync(file).mode & 0o077) io.print('NOTE: others on this machine may be able to read the plan. chmod 600 keeps it to you.')
    if (verb === 'status' || verb === 'down') return await standing(verb, file, idOf(file, given), state!, flags, io)

    const kitsDir = flags.get('--kits-dir')
    const kits = new KitLibrary(kitsDirCandidates(state ?? dirname(file), kitsDir ? expandHome(kitsDir) : undefined))
    const allowed = allowedOf(flags.get('--allow'))
    const plan = readPlan(file, kits)
    if (verb === 'check') {
      const r = await checkPlan(plan, file, allowed, kits, state ? placedIn(state, plan.id) : null, { pictures: !flags.has('--no-pictures') })
      r.lines.forEach((l) => io.print(l))
      return r.good ? 0 : 1
    }
    return await withKey(state!, async ({ dir, sk, pubkey, connect }) => {
      signing(flags, pubkey)
      const confirm = flags.get('--confirm')
      if (confirm !== fingerprintOf(plan, allowed)) throw new Refusal(`Nothing was sent: ${confirm ? 'the plan, its files, its relays or what is allowed changed since that fingerprint' : 'place needs --confirm with the fingerprint that check prints'}. Run check, look, and confirm what it prints.`)
      const place = new PreparedPlace(hostOf(file, io, { dir, sk, pubkey }, connect(plan.relays)))
      const r = await place.place(plan, file, allowed, { beside: flags.get('--beside'), edited: flags.get('--edited') })
      io.print(r.text)
      return r.good ? 0 : 1
    }, io)
  } catch (err) {
    if (err instanceof PlanError) {
      io.print(err.message)
      if (err.details.length) {
        io.print(`What is wrong with each is in ${beside(file, 'problems.txt', err.details.join('\n'))}, beside the plan.`)
      }
      return 1
    }
    if (err instanceof Refusal || err instanceof LockHeldError || err instanceof LockLostError || err instanceof ForeignKeyError) { io.print(err.message); return 1 }
    // Any other error's own words may name the place.
    const kept = file && existsSync(file) ? beside(file, 'error.txt', err instanceof Error ? err.stack ?? err.message : String(err)) : null
    io.print(`It stopped on something unexpected${kept ? `, written in ${kept}, beside the plan` : ''}. If it was sending, run the same command again: it goes on where it stopped.`)
    return 1
  }
}

interface Opened { dir: StateDir; sk: Uint8Array; pubkey: string }

/** Run `fn` with the folder locked and its key open; the relays it connects to are closed after. */
async function withKey(state: string, fn: (o: Opened & { connect: (urls: readonly string[]) => Relays }) => Promise<number>, io: CommandIo): Promise<number> {
  const dir = StateDir.open(state)
  const held = await dir.lock({ log: () => {} })
  let relays: Relays | undefined
  try {
    const sk = dir.loadOrCreateKey()
    const connect = (urls: readonly string[]): Relays => {
      relays = new Relays({
        urls: [...urls],
        signAuth: async (t) => finalizeEvent(t, sk),
        websocketImplementation: io.websocketImplementation ?? GuardedWebSocket, log: () => {}, silent: true, beforePublish: () => held.assert('publish'),
      })
      return relays
    }
    return await fn({ dir, sk, pubkey: getPublicKey(sk), connect })
  } finally {
    relays?.close()
    held.release()
  }
}

function hostOf(file: string, io: CommandIo, { dir, sk, pubkey }: Opened, relays: Relays): PlaceHost {
  return { signer: { sk, pubkey }, dir, relays, websocketImplementation: io.websocketImplementation, fetch: io.fetch ?? fetch, say: io.print, aside: (name, text) => beside(file, name, text), perSecond: io.perSecond, now: io.now }
}

function signing(flags: ReadonlyMap<string, string>, pubkey: string): void {
  const as = flags.get('--as')
  if (as !== npubEncode(pubkey)) throw new Refusal(`Nothing was sent: ${as ? '--as is not the key in this folder' : 'say who signs with --as'}. It holds ${npubEncode(pubkey)}.`)
}

/** The relays a place is on, but for those named: never the first, where every reader looks. */
function relaysBut(relays: readonly string[], given: string | undefined): string[] {
  const url = (r: string): string => { try { return normalizeURL(r) } catch { return r } }
  const out = (given ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(url)
  for (const o of out) {
    if (!relays.some((r) => url(r) === o)) throw new Refusal(`Nothing was sent: this place is not on the relay --without names. It is on ${relays.join(', ')}.`)
    if (url(relays[0]) === o) throw new Refusal('Nothing was sent: --without cannot leave out the first relay, where every reader looks. What is there has to come down first.')
  }
  return relays.filter((r) => !out.includes(url(r)))
}

/** status and down: from what the key's folder has of the place, on the relays it went to, whatever the plan says now. */
async function standing(verb: 'status' | 'down', file: string, id: string, state: string, flags: ReadonlyMap<string, string>, io: CommandIo): Promise<number> {
  return withKey(state, async ({ dir, sk, pubkey, connect }) => {
    const journal = new Journal(dir, id, pubkey)
    if (!journal.known) throw new Refusal('This key\'s folder has no record of that place: it was never placed from here, or with another folder.')
    // Given by its id: what is kept goes beside the plan it was first placed from.
    if (!existsSync(file) && journal.savedIn) file = journal.savedIn.replace(/\.saved$/, '')
    const place = new PreparedPlace(hostOf(file, io, { dir, sk, pubkey }, connect(relaysBut(journal.relays, flags.get('--without')))))
    if (verb === 'down' && flags.has('--confirm')) {
      signing(flags, pubkey)
      const r = await place.down(id, file, flags.get('--confirm')!, { edited: flags.get('--edited') })
      io.print(r.text)
      return r.good ? 0 : 1
    }
    if (verb === 'down') {
      const { lines, code, pieces } = place.standing(id)
      lines.forEach((l) => io.print(l))
      if (pieces) io.print(`To take it all down: --as ${npubEncode(pubkey)} --confirm ${code}. What is there is kept beside the plan first.`)
      return 0
    }
    let plan = null
    // Only to say which pieces differ: a plan that cannot be used any more is no reason not to look.
    try { plan = existsSync(file) ? readPlan(file, new KitLibrary(kitsDirCandidates(state, flags.has('--kits-dir') ? expandHome(flags.get('--kits-dir')!) : undefined))) : null } catch { /* told without it */ }
    const r = await place.status(id, plan)
    io.print(r.text)
    return r.good ? 0 : 1
  }, io)
}

async function seal(file: string, mime: string | undefined, io: CommandIo): Promise<number> {
  if (!mime || !/^audio\/[\w.+-]+$/.test(mime)) throw new Refusal('Say what the sound is with --type, such as audio/mpeg.')
  if (!existsSync(file)) throw new Refusal('There is no such file.')
  const { sealed, file: made } = await sealSound(readFileSync(file), mime).catch((err: Error) => { throw new Refusal(`It was not sealed: ${err.message}.`) })
  const folder = dirname(file)
  writeFileSync(join(folder, made.hash), sealed, { mode: 0o600 })
  writeFileSync(`${file}.sound.json`, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 })
  io.print(`Sealed, and nothing was uploaded. Beside it are the sealed file, named by its hash, and ${basename(file)}.sound.json for the plan: put the file's address in its url once it is up. The key in it opens the sound: keep it private.`)
  return 0
}

