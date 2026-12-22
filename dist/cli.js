// cli.ts: the command, loaded by bin.ts once the Node version is known to be
// new enough. With no subcommand (or `stdio`) it is the stdio MCP
// server it always was: parses the arguments and config.json, starts the
// agent (lock, key, calibration, outbox replay), and serves MCP over stdio.
// stdout is the MCP channel there, so every line of diagnostics goes to
// stderr, and the console's stdout writers are pointed there too, in case a
// library logs. A second server on the same state directory prints the
// lock's message and exits 1.
//
// The subcommands (arkinox, 2026-10-13): `serve` (one long-lived agent over
// HTTP on 127.0.0.1, with its waker), `init` (the first run), `doctor` (what
// is missing), `wake pause|resume|status`, `kits add|list|remove` (the building
// kits on this machine, docs/kits.md), and `prepared` (a whole place from one
// private plan, docs/prepared-places.md).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Agent } from './agent.js';
import { parseArgs, readFileConfig, readWalletFile, retiredCanonicalWarning, settingsFrom, USAGE } from './config.js';
import { createServer, selectTools } from './server.js';
import { LockHeldError } from './state/dir.js';
import { runDoctor } from './doctor.js';
import { runInit } from './init.js';
import { HelpRequested, startServe } from './serve.js';
import { defaultStateDir, expandHome, SERVE_USAGE } from './serveConfig.js';
import { PAUSE_FILE } from './waker.js';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
const log = (line) => { process.stderr.write(`[cyberspace-mcp] ${line}\n`); };
// Nothing but MCP frames may reach stdout.
console.log = (...args) => log(args.map(String).join(' '));
console.info = console.log;
console.debug = console.log;
async function stdio(argv) {
    let args;
    try {
        args = parseArgs(argv);
    }
    catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}\n`);
        process.exit(2);
    }
    if (args.help) {
        process.stderr.write(`${USAGE}\n`);
        process.exit(0);
    }
    // No --state: the same directory init and serve use.
    args.state ??= defaultStateDir();
    let settings;
    try {
        settings = settingsFrom(args, readFileConfig(args.state), readWalletFile(args.state));
    }
    catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}\n`);
        process.exit(2);
    }
    const retired = retiredCanonicalWarning(args, readFileConfig(args.state), settings);
    if (retired)
        log(retired);
    // The tools the server shows (D7): checked before the agent starts, so a misspelled name stops nothing that was running.
    let tools;
    try {
        tools = selectTools(settings.tools, !!settings.operator);
    }
    catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(2);
    }
    let agent;
    try {
        agent = await Agent.start({ ...settings, log });
    }
    catch (err) {
        if (err instanceof LockHeldError) {
            process.stderr.write(`${err.message}\n`);
            process.exit(1);
        }
        throw err;
    }
    log(`agent ${agent.npub} on ${settings.relays.join(', ')} (canonical ${settings.relays[0]}); state in ${settings.stateDir}`);
    const server = createServer(agent, log, {}, { tools });
    const transport = new StdioServerTransport();
    let stopping = false;
    const stop = async (why, code = 0) => {
        if (stopping)
            return;
        stopping = true;
        log(`stopping: ${why}`);
        try {
            await agent.stop();
        }
        catch { /* already down */ }
        try {
            await server.close();
        }
        catch { /* already closed */ }
        process.exit(code);
    };
    // A server that lost its lock stops and exits non-zero, so its supervisor restarts it through the lock (lock.ts).
    agent.onLockLost((reason) => { void stop(`this server lost its lock (${reason})`, 1); });
    process.on('SIGINT', () => { void stop('SIGINT'); });
    process.on('SIGTERM', () => { void stop('SIGTERM'); });
    transport.onclose = () => { void stop('the client closed the connection'); };
    // A client that dies without closing leaves stdin at its end. Stop then, so no orphan keeps the state directory's lock.
    process.stdin.once('end', () => { void stop('stdin ended: the client is gone'); });
    process.stdin.once('close', () => { void stop('stdin closed: the client is gone'); });
    await server.connect(transport);
}
const print = (line) => { process.stdout.write(`${line}\n`); };
async function serve(argv) {
    let serving;
    try {
        serving = await startServe(argv, { log, print, interactive: process.stdout.isTTY === true });
    }
    catch (err) {
        if (err instanceof HelpRequested) {
            print(SERVE_USAGE);
            process.exit(0);
        }
        if (err instanceof LockHeldError) {
            process.stderr.write(`${err.message}\n`);
            process.exit(1);
        }
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(err instanceof Error && /^(--|config\.json|unknown argument|the command)/.test(err.message) ? 2 : 1);
    }
    let stopping = false;
    const stop = async (why, code = 0) => {
        if (stopping)
            return;
        stopping = true;
        log(`stopping: ${why}`);
        try {
            await serving.stop();
        }
        catch (err) {
            log(`stop: ${err instanceof Error ? err.message : String(err)}`);
        }
        process.exit(code);
    };
    // A server that lost its lock stops (the waker and every turn with it) and exits non-zero, so its supervisor restarts it through the lock (lock.ts).
    serving.agent.onLockLost((reason) => { void stop(`this server lost its lock (${reason})`, 1); });
    process.on('SIGINT', () => { void stop('SIGINT'); });
    process.on('SIGTERM', () => { void stop('SIGTERM'); });
    // A long-lived server outlives a library's stray promise: nostr-tools sends
    // an AUTH from a promise nobody awaits, which rejects when that one socket
    // has just closed. Logged, and the agent goes on (arkinox, 2026-10-13).
    process.on('unhandledRejection', (err) => {
        log(`unhandled rejection (the server goes on): ${err instanceof Error ? err.message : String(err)}`);
    });
}
async function init(argv) {
    const tty = process.stdin.isTTY && process.stdout.isTTY;
    const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : null;
    try {
        const code = await runInit(argv, {
            print,
            ask: rl ? async (question, fallback) => (await rl.question(fallback ? `${question}[${fallback}] ` : question)) || fallback || '' : undefined,
        });
        process.exitCode = code;
    }
    catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 2;
    }
    finally {
        rl?.close();
    }
}
async function doctor(argv) {
    try {
        const { code } = await runDoctor(argv, { print });
        process.exit(code);
    }
    catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(2);
    }
}
/** wake pause | resume | status [--state <dir>]: the pause file the waker reads every poll. */
function wake(argv) {
    const [verb, ...rest] = argv;
    let state = defaultStateDir();
    for (let i = 0; i < rest.length; i++)
        if (rest[i] === '--state' && rest[i + 1])
            state = expandHome(rest[++i]);
    const file = join(state, PAUSE_FILE);
    if (verb === 'pause') {
        writeFileSync(file, `paused ${new Date().toISOString()}\n`);
        print(`Waker paused (${file}). A turn under way runs to its end. Resume with: cyberspace-mcp wake resume`);
    }
    else if (verb === 'resume') {
        if (existsSync(file))
            unlinkSync(file);
        print('Waker resumed: it looks again within one poll.');
    }
    else if (verb === 'status') {
        let lock = null;
        try {
            lock = JSON.parse(readFileSync(join(state, 'lock'), 'utf8'));
        }
        catch {
            lock = null;
        }
        print(`${existsSync(file) ? 'paused' : 'not paused'}; ${lock?.pid ? `a server holds ${state} (pid ${lock.pid})` : `no server holds ${state}`}`);
    }
    else {
        process.stderr.write('Usage: cyberspace-mcp wake pause|resume|status [--state <dir>]\n');
        process.exit(2);
    }
}
const KITS_USAGE = `Usage: cyberspace-mcp kits add <kit.zip> | list | remove <kit> [--kits-dir <dir>] [--state <dir>]

A kit is a zip with kit.json (the manifest), the pieces' SNO payloads in
folders, and optionally GUIDE.md (docs/kits.md). add unpacks it into the kits
directory and builds its catalog; list shows what is installed; remove takes
one out. The kits directory: --kits-dir, else kitsDir in <state>/config.json,
else <state>/kits or <state>/../kits, whichever holds kits (else <state>/kits).
Kits are local data: nothing is fetched or published.`;
/** kits add | list | remove: the kits on this machine (src/kits/install.ts). */
async function kits(argv) {
    const { KitError, KitLibrary, kitsDirCandidates } = await import('./kits/library.js');
    const { installKit, listKits, removeKit } = await import('./kits/install.js');
    const words = [];
    let state = defaultStateDir();
    let dir;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--state' && argv[i + 1])
            state = expandHome(argv[++i]);
        else if (argv[i] === '--kits-dir' && argv[i + 1])
            dir = expandHome(argv[++i]);
        else if (argv[i] === '--help' || argv[i] === '-h') {
            print(KITS_USAGE);
            return;
        }
        else
            words.push(argv[i]);
    }
    const file = readFileConfig(state);
    const candidates = kitsDirCandidates(state, dir ?? (typeof file.kitsDir === 'string' && file.kitsDir.trim() ? expandHome(file.kitsDir) : undefined));
    const kitsDir = new KitLibrary(candidates).dir() ?? candidates[0];
    const [verb, arg] = words;
    try {
        if (verb === 'add' && arg) {
            const r = installKit(arg, kitsDir);
            print(`${r.replaced ? 'Replaced' : 'Installed'} ${r.kit} (${r.title}): ${r.pieces} pieces in ${r.dir}${r.guide ? ', with its guide' : ''}${r.briefs ? `, ${r.briefs} briefs` : ''}.${r.skipped.length ? ` Left out ${r.skipped.length}: ${r.skipped.slice(0, 5).map((s) => `${s.id} (${s.why})`).join('; ')}${r.skipped.length > 5 ? '; ...' : ''}.` : ''} Kits are local data: never publish them.`);
        }
        else if (verb === 'list') {
            const all = listKits(kitsDir);
            print(all.length ? all.map((k) => `${k.kit}: ${k.title}, ${k.pieces} pieces${k.guide ? ', guide' : ''}, installed ${k.generated}`).join('\n') : `No kits in ${kitsDir}.`);
        }
        else if (verb === 'remove' && arg) {
            print(`Removed ${removeKit(kitsDir, arg)}.`);
        }
        else {
            process.stderr.write(`${KITS_USAGE}\n`);
            process.exit(2);
        }
    }
    catch (err) {
        process.stderr.write(`${err instanceof KitError ? err.message : err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
    }
}
async function main() {
    const argv = process.argv.slice(2);
    const [first, ...rest] = argv;
    switch (first) {
        case 'serve': return serve(rest);
        case 'init': return init(rest);
        case 'doctor': return doctor(rest);
        case 'wake': return wake(rest);
        case 'kits': return kits(rest);
        case 'prepared': process.exit(await (await import('./prepared/command.js')).prepared(rest, { print }));
        case 'stdio': return stdio(rest);
        default: return stdio(argv);
    }
}
main().catch((err) => {
    process.stderr.write(`cyberspace-mcp failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
});
//# sourceMappingURL=cli.js.map