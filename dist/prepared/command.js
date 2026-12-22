// command.ts: `cyberspace-mcp prepared`, a command for the person at the
// machine and not a tool for an agent, so the place never enters a chat. What
// it prints can be passed on: pieces by number, heights, counts and sizes.
// Anything more is written beside the plan.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { KitLibrary, kitsDirCandidates } from '../kits/library.js';
import { Relays } from '../nostr/relays.js';
import { GuardedWebSocket } from '../nostr/websocket.js';
import { expandHome } from '../serveConfig.js';
import { ForeignKeyError, LockHeldError, LockLostError, StateDir } from '../state/dir.js';
import { Refusal } from '../tool.js';
import { checkPlan } from './check.js';
import { Journal } from './journal.js';
import { NEEDS_LEAVE, PreparedPlace } from './place.js';
import { PlanError, fingerprintOf, readPlan } from './plan.js';
import { sealSound } from './sounds.js';
export const PREPARED_USAGE = `Usage: cyberspace-mcp prepared <command>, a whole place from one private file (docs/prepared-places.md)

  check  <plan> [--state <dir>] [--allow <types>] [--no-pictures]
         Dry run. Sends nothing, needs no key. Prints every bag and the plan's fingerprint.
  place  <plan> --state <dir> --as <npub> --confirm <fingerprint> [--allow <types>] [--beside <code>]
         Places the plan, or changes what is placed to match it. Run it again after a break.
  status <plan> --state <dir>
         What is placed, read back from the relays.
  down   <plan> --state <dir> [--as <npub> --confirm <code>]
         Without --confirm, says what stands and its code. With it, takes it all down.
  seal-sound <file> --type <audio/...>
         Seals a sound on this machine, beside the file. Uploading it is yours to do.

--state names a folder that already holds a key; none is ever made here.
--allow wells,auroras,cards: off until the owner says so. --kits-dir <dir>: where kit pieces are.`;
const VALUED = new Set(['--state', '--as', '--confirm', '--allow', '--beside', '--kits-dir', '--type']);
function parse(argv) {
    const words = [];
    const flags = new Map();
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (VALUED.has(a)) {
            if (argv[i + 1] === undefined)
                throw new Refusal(`${a} needs a value.`);
            flags.set(a, argv[++i]);
        }
        else if (a === '--no-pictures' || a === '--help' || a === '-h')
            flags.set(a, '');
        else if (a.startsWith('-'))
            throw new Refusal(`There is no option ${a}.`);
        else
            words.push(a);
    }
    return { words, flags };
}
function allowedOf(given) {
    const names = new Map(NEEDS_LEAVE.map((t) => [`${t}s`, t]));
    return new Set((given ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
        const t = names.get(s);
        if (!t)
            throw new Refusal(`--allow takes ${[...names.keys()].join(', ')}.`);
        return t;
    }));
}
function keyFolder(given) {
    if (!given)
        throw new Refusal('Say which key\'s folder with --state. There is no default: whose key a place is made with is a choice.');
    const dir = resolve(expandHome(given));
    if (!existsSync(join(dir, 'key')))
        throw new Refusal('That folder holds no key, and none is made here.');
    return dir;
}
/** What the key in a folder has placed of a plan, without opening the key. */
function placedIn(state, planId) {
    return new Journal(StateDir.open(state), planId, '').placed;
}
/** Words that may name the place, kept beside the plan. Returns where, to be said. */
function beside(file, name, text) {
    const folder = `${file}.check`;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, name), `${text}\n`, { mode: 0o600 });
    return `${basename(folder)}/${name}`;
}
/** Run one command. Returns the exit code. */
export async function prepared(argv, io) {
    let file = '';
    try {
        const { words: [verb, given, ...more], flags } = parse(argv);
        if (flags.has('--help') || flags.has('-h') || !verb) {
            io.print(PREPARED_USAGE);
            return verb || flags.size ? 0 : 2;
        }
        if (!given || more.length || !['check', 'place', 'status', 'down', 'seal-sound'].includes(verb)) {
            io.print(PREPARED_USAGE);
            return 2;
        }
        file = resolve(expandHome(given));
        if (verb === 'seal-sound')
            return await seal(file, flags.get('--type'), io);
        const state = verb === 'check' && !flags.has('--state') ? null : keyFolder(flags.get('--state'));
        const kitsDir = flags.get('--kits-dir');
        const kits = new KitLibrary(kitsDirCandidates(state ?? dirname(file), kitsDir ? expandHome(kitsDir) : undefined));
        const allowed = allowedOf(flags.get('--allow'));
        const plan = readPlan(file, kits);
        if (verb === 'check') {
            const r = await checkPlan(plan, file, allowed, kits, state ? placedIn(state, plan.id) : null, { pictures: !flags.has('--no-pictures') });
            r.lines.forEach((l) => io.print(l));
            return r.good ? 0 : 1;
        }
        const dir = StateDir.open(state);
        const held = await dir.lock({ log: () => { } });
        try {
            const sk = dir.loadOrCreateKey();
            const pubkey = getPublicKey(sk);
            const relays = new Relays({ urls: plan.relays, signAuth: async (t) => finalizeEvent(t, sk), websocketImplementation: io.websocketImplementation ?? GuardedWebSocket, log: () => { }, silent: true, beforePublish: () => held.assert('publish') });
            try {
                const place = new PreparedPlace({ signer: { sk, pubkey }, dir, relays, websocketImplementation: io.websocketImplementation, fetch: io.fetch ?? fetch, say: io.print, perSecond: io.perSecond, now: io.now });
                const signing = () => {
                    const as = flags.get('--as');
                    if (as !== npubEncode(pubkey))
                        throw new Refusal(`Nothing was sent: ${as ? '--as is not the key in this folder' : 'say who signs with --as'}. It holds ${npubEncode(pubkey)}.`);
                };
                if (verb === 'status') {
                    place.standing(plan.id).lines.forEach((l) => io.print(l));
                    io.print(await place.check(plan, place.journal(plan.id)));
                }
                else if (verb === 'place') {
                    signing();
                    const confirm = flags.get('--confirm');
                    if (confirm !== fingerprintOf(plan, allowed))
                        throw new Refusal(`Nothing was sent: ${confirm ? 'the plan, its files, its relays or what is allowed changed since that fingerprint' : 'place needs --confirm with the fingerprint that check prints'}. Run check, look, and confirm what it prints.`);
                    io.print(await place.place(plan, file, allowed, { beside: flags.get('--beside') }));
                }
                else {
                    const { lines, code, pieces } = place.standing(plan.id);
                    if (!flags.has('--confirm')) {
                        lines.forEach((l) => io.print(l));
                        if (pieces)
                            io.print(`To take it all down: --as ${npubEncode(pubkey)} --confirm ${code}. What is there is kept beside the plan first.`);
                    }
                    else {
                        signing();
                        io.print(await place.down(plan.id, file, flags.get('--confirm')));
                    }
                }
                return 0;
            }
            finally {
                relays.close();
            }
        }
        finally {
            held.release();
        }
    }
    catch (err) {
        if (err instanceof PlanError) {
            io.print(err.message);
            if (err.details.length) {
                io.print(`What is wrong with each is in ${beside(file, 'problems.txt', err.details.join('\n'))}, beside the plan.`);
            }
            return 1;
        }
        if (err instanceof Refusal || err instanceof LockHeldError || err instanceof LockLostError || err instanceof ForeignKeyError) {
            io.print(err.message);
            return 1;
        }
        // Any other error's own words may name the place.
        const kept = file ? beside(file, 'error.txt', err instanceof Error ? err.stack ?? err.message : String(err)) : null;
        io.print(`It stopped on something unexpected${kept ? `, written in ${kept}, beside the plan` : ''}. If it was sending, run the same command again: it goes on where it stopped.`);
        return 1;
    }
}
async function seal(file, mime, io) {
    if (!mime || !/^audio\/[\w.+-]+$/.test(mime))
        throw new Refusal('Say what the sound is with --type, such as audio/mpeg.');
    if (!existsSync(file))
        throw new Refusal('There is no such file.');
    const { sealed, file: made } = await sealSound(readFileSync(file), mime).catch((err) => { throw new Refusal(`It was not sealed: ${err.message}.`); });
    const folder = dirname(file);
    writeFileSync(join(folder, made.hash), sealed, { mode: 0o600 });
    writeFileSync(`${file}.sound.json`, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 });
    io.print(`Sealed, and nothing was uploaded. Beside it are the sealed file, named by its hash, and ${basename(file)}.sound.json for the plan: put the file's address in its url once it is up. The key in it opens the sound: keep it private.`);
    return 0;
}
//# sourceMappingURL=command.js.map