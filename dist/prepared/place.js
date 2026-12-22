// place.ts: a whole prepared place put on the relays from afar, changed, or
// taken down, all from one private plan (plan.ts). Nobody moves, no hop, note
// or cairn is written, and nothing said or logged names the place.
//
// Everything is worked out, checked, signed and kept (journal.ts) before the
// first event leaves. Then one at a time, each taken by the canonical relay
// before the next: the objects, which nobody can find without a bag; the bags,
// small cubes first; a blueprint card's bag last. A run that breaks is run
// again and goes on with the same events.
//
// Before a bag is written every relay has to answer for it, and an answer is
// held against the newest version this key is known to have sent there. When
// they disagree (nothing where a bag stands, an older version), it stops:
// nothing is ever taken for gone because an answer did not name it.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { normalizeURL } from 'nostr-tools/utils';
import { HIDDEN_KIND, OBJECT_KIND, ciphertextOf, entryKey, isReference } from '../hidden/bags.js';
import { decryptForRegion, regionKeyAt } from '../hidden/crypto.js';
import { QuietReader } from '../hidden/quietReader.js';
import { bytesToHex, hexToBytes, isAuthentic, nowSeconds } from '../nostr/event.js';
import { RATE_LIMITED, Relays } from '../nostr/relays.js';
import { wholeAnswer } from '../nostr/relayOutcome.js';
import { placeFromHex } from '../space/coords.js';
import { KeyStore } from '../space/regionKeys.js';
import { surveyKeys, SURVEY_MIN_DEPTH } from '../space/surveyKeys.js';
import { unreadEntries, unreadWords } from '../survey.js';
import { Refusal } from '../tool.js';
import { NO_BAG, buildBag, deletionOf, editedElsewhere, inOrder, newer, targetsOf, untouched } from './bags.js';
import { ROOM_HEIGHT } from './gameItems.js';
import { Journal } from './journal.js';
import { MAX_PIECE_HEIGHT, PIECE_WORDS, countWords, cubeName, fingerprintOf, pieceHash, planText } from './plan.js';
import { soundFileRefusal } from './sounds.js';
/** Objects sent a second: under the canonical relay's limit (agent.ts OBJECTS_PER_SECOND). */
export const PER_SECOND = 2.5;
const TRIES = 8;
const ASK_AT_ONCE = 50;
const READ_MS = 120_000;
/** More time for a read of many cubes: some 50 are asked about at once. */
const READ_MS_PER_CUBE = 10;
/** Cubes smaller than a survey's asked about when looking for other people's things. */
const CUBES_ASKED = 4096;
/**
 * What waits for the owner's word (2026-12-22): ONOSENDAI makes a player earn
 * each of these and stand within 16 gibsons, and a prepared place does
 * neither. Off until allowed by name on the command line.
 */
export const NEEDS_LEAVE = ['well', 'aurora', 'card'];
const bagKeyOf = (t) => ({ lookupId: t.lookupId, keyHex: bytesToHex(t.key.key), height: t.height, base: { x: String(t.base.x), y: String(t.base.y), z: String(t.base.z) } });
const keysOf = (targets) => new Map([...targets].map((t) => [t.lookupId, bagKeyOf(t)]));
const dOf = (e) => e.tags.find((t) => t[0] === 'd')?.[1] ?? '';
const newestIn = (held, d) => [...held.values()].reduce((best, m) => { const e = m.get(d); return e && newer(e, best ?? undefined) ? e : best; }, null);
/** The types in a plan that are not allowed yet. */
export function notAllowed(plan, allowed) {
    return NEEDS_LEAVE.filter((t) => !allowed.has(t) && plan.pieces.some((p) => p.body.type === t));
}
/** Every bag at these cubes, read as a stranger reads them: what opened, by entry, and what each bag holds. */
export async function readBack(reader, targets, plane, author) {
    const items = new Map();
    const bags = new Map();
    await reader.read(keysOf(targets), plane, (bag) => {
        if (bag.event.pubkey !== author)
            return;
        bags.set(bag.key.lookupId, { event: bag.event, entries: bag.entries });
        for (const h of bag.items)
            items.set(h.ref ? entryKey(h.ref) : h.inner.id, h);
    });
    return { items, bags, whole: reader.outcome().whole };
}
export class PreparedPlace {
    host;
    now;
    keys;
    nextAt = 0;
    /** What the person said to go on in spite of, by its code. */
    agreed = new Set();
    constructor(host) {
        this.host = host;
        this.now = host.now ?? nowSeconds;
        this.keys = new KeyStore(host.dir);
    }
    get canonical() { return normalizeURL(this.host.relays.canonical); }
    get me() { return this.host.signer.pubkey; }
    reader(cubes) {
        return new QuietReader({ urls: this.host.relays.urls, websocketImplementation: this.host.websocketImplementation, deadlineMs: READ_MS + cubes * READ_MS_PER_CUBE });
    }
    journal(planId) {
        const j = new Journal(this.host.dir, planId, this.me);
        if (j.pubkey !== this.me)
            throw new Refusal('This place was made with another key than the one in this folder.');
        return j;
    }
    // ---- reading ------------------------------------------------------------------
    /** Ask every relay for these events of the key's, each on its own. `unsure`: the relays that did not answer in full. */
    async askEach(kind, ds) {
        const held = new Map();
        const unsure = new Set();
        let whole = true;
        for (let i = 0; i < ds.length; i += ASK_AT_ONCE) {
            const answers = await this.host.relays.queryEach({ kinds: [kind], authors: [this.me], '#d': ds.slice(i, i + ASK_AT_ONCE) });
            if (!wholeAnswer(answers, this.canonical))
                whole = false;
            for (const a of answers) {
                if (a.outcome !== 'answered') {
                    unsure.add(a.url);
                    continue;
                }
                const mine = held.get(a.url) ?? new Map();
                held.set(a.url, mine);
                for (const e of a.events)
                    if (e.kind === kind && e.pubkey === this.me && isAuthentic(e) && newer(e, mine.get(dOf(e))))
                        mine.set(dOf(e), e);
            }
        }
        for (const url of unsure)
            held.delete(url);
        return { held, unsure: [...unsure], whole };
    }
    /** The same, when every relay has to answer. */
    async ask(kind, ds) {
        const { held, unsure, whole } = await this.askEach(kind, ds);
        if (!whole)
            throw new Refusal(`Not every relay answered when asked what the key has there (${unsure.join(', ')}), so nothing more was sent. Run it again shortly.`);
        return held;
    }
    /** The newest request by this key to delete one of its bags that a relay holds: the only word that a bag is gone. */
    async deletionOn(lookupId, bagId, since) {
        const address = `${HIDDEN_KIND}:${this.me}:${lookupId}`;
        const answers = [
            ...await this.host.relays.queryEach({ kinds: [5], authors: [this.me], '#a': [address] }),
            ...await this.host.relays.queryEach({ kinds: [5], authors: [this.me], '#e': [bagId] }),
        ];
        let best = null;
        for (const e of answers.flatMap((a) => a.events)) {
            if (e.kind !== 5 || e.pubkey !== this.me || !isAuthentic(e))
                continue;
            const names = e.tags.some((t) => (t[0] === 'e' && t[1] === bagId) || (t[0] === 'a' && t[1] === address && e.created_at >= since));
            if (names && newer(e, best ?? undefined))
                best = e;
        }
        return best;
    }
    /**
     * The newest version of a bag this key is known to have signed, and the
     * newest time it was deleted: by this place's journal, by another place's,
     * and by what the server's own tools keep. `signedOnly`: the tools signed
     * it, and whether a relay ever took it is not known.
     */
    lastKnown(journal, lookupId) {
        const ours = journal.bags[lookupId];
        const tools = this.keys.mine.get(lookupId);
        const apart = this.keys.apart.get(lookupId);
        const live = [
            ...(ours && !ours.deleted ? [{ created_at: ours.createdAt, id: ours.id, signedOnly: false }] : []),
            ...(apart?.bagId ? [{ created_at: apart.at, id: apart.bagId, signedOnly: false }] : []),
            ...(tools?.lastBagId ? [{ created_at: tools.lastAt, id: tools.lastBagId, signedOnly: true }] : []),
        ].filter((v) => v.id !== journal.passed[lookupId]);
        const best = live.reduce((a, b) => (newer(b, a) ? b : a), undefined);
        return { at: best?.created_at ?? -1, id: best?.id ?? '', signedOnly: best?.signedOnly ?? false, deletedAt: Math.max(ours?.deleted ? ours.createdAt : -1, tools?.deletedAt ?? -1, apart?.deletedAt ?? -1) };
    }
    /** Whether a relay holds a request of the key's to delete this bag, newer than the version last known: then the journal has it as gone. */
    async seenGone(journal, lookupId, last) {
        const gone = await this.deletionOn(lookupId, last.id, last.at);
        if (!gone)
            return false;
        const at = Math.max(gone.created_at, last.at);
        this.keys.noteOwnDeletion(lookupId, at, true);
        journal.noteGone(lookupId, gone, at);
        return true;
    }
    /**
     * The key's own bags as the relays hold them now, each opened. It stops
     * when a relay does not answer, when a bag this key is known to have there
     * is missing with no deletion to show for it, and when all that comes back
     * is an older version. `leaving`: a deletion of this bag was sent and its
     * answer lost, so a missing bag is what was asked for. A bag that was sent
     * and is not to be seen is taken as it was sent: it may be there all the
     * same, and what is written over it then takes its place.
     */
    async currents(keys, journal, leaving = false) {
        const held = await this.ask(HIDDEN_KIND, [...keys.keys()]);
        const out = new Map();
        const ahead = [];
        for (const [id, key] of keys) {
            let event = newestIn(held, id);
            const first = held.get(this.canonical)?.get(id)?.id ?? null;
            let last = this.lastKnown(journal, id);
            /** What is known of the bag, from now on without the version only the tools speak of, when that was agreed to. */
            const without = () => {
                const code = shortHash([id, last.id]);
                if (!this.agreed.has(code)) {
                    ahead.push({ code, height: key.height, none: !event });
                    return false;
                }
                journal.passOver(id, last.id);
                last = this.lastKnown(journal, id);
                return true;
            };
            if (!event && !leaving && last.at > last.deletedAt && last.signedOnly && !(await this.seenGone(journal, id, last)) && !without())
                continue;
            if (!event) {
                last = this.lastKnown(journal, id);
                if (!leaving && last.at > last.deletedAt && !(await this.seenGone(journal, id, last)))
                    throw new Refusal(`The relays say there is nothing where this key has an h${key.height} bag, and hold no request to delete it. That may be a wrong answer, and writing there now could destroy what the bag holds. Nothing more was sent. Run it again later.`);
                // Known to be gone by the tools alone: the journal has it so too.
                else if (journal.bags[id] && !journal.bags[id].deleted && last.deletedAt >= journal.bags[id].createdAt)
                    journal.noteGone(id, await this.deletionOn(id, journal.bags[id].id, journal.bags[id].createdAt), last.deletedAt);
            }
            const lost = journal.unsure[id];
            const unseen = !!lost && (event ? lost.over.includes(event.id) : !leaving && !(await this.seenGone(journal, id, { at: lost.event.created_at, id: lost.event.id })));
            if (unseen)
                event = lost.event;
            last = this.lastKnown(journal, id);
            const floor = Math.max(journal.floor(id), this.keys.ownBagFloor(id) - 1, last.deletedAt);
            if (!event) {
                out.set(id, { ...NO_BAG, floor });
                continue;
            }
            // An older copy of a bag that was deleted, sent there again by somebody: written over, and nothing of it kept.
            if (event.created_at <= last.deletedAt) {
                out.set(id, { event, entries: [], first, floor });
                continue;
            }
            // Writing over an older version than one known to have been taken would lose what came after.
            const older = () => last.at > last.deletedAt && event.id !== last.id && !newer(event, { id: last.id, created_at: last.at });
            if (older() && last.signedOnly && !without())
                continue;
            if (older())
                throw new Refusal(`The relays gave back an older version of the key's h${key.height} bag than one a relay is known to have had. Nothing more was sent: run it again when they have caught up.`);
            const sealed = ciphertextOf(event);
            const plain = sealed && await decryptForRegion(hexToBytes(key.keyHex), sealed);
            let entries = null;
            try {
                entries = plain && JSON.parse(plain);
            }
            catch { /* said below */ }
            if (!Array.isArray(entries))
                throw new Refusal(`The key's h${key.height} bag there does not open, so writing over it could destroy what it holds. Nothing more was sent.`);
            if (!unseen)
                journal.noteSeen(id, event, entries);
            out.set(id, { event, entries: entries, first, floor });
        }
        if (ahead.length) {
            const which = (list) => list.map((a) => `h${a.height}`).join(', ');
            const [none, older] = [ahead.filter((a) => a.none), ahead.filter((a) => !a.none)];
            throw new Refusal([
                ...(older.length ? [`The relays gave back an older version of the key's bag (${which(older)}) than the newest the server's own tools signed.`] : []),
                ...(none.length ? [`The server's own tools signed a bag with this key (${which(none)}) that no relay has.`] : []),
                `Nothing more was sent. Whether a relay ever had it is not known. If the relays only have to catch up, run it again later. If it never went out, starting that server sends it. To go on without it, and lose what only it holds, add --edited ${[...this.agreed, ...ahead.map((a) => a.code)].join()}.`,
            ].join('\n'));
        }
        return out;
    }
    /**
     * What other people have where this plan enters for the first time: every
     * cube down to h9 of each piece's room, the smaller cubes that hold a piece,
     * and the wider ones around it.
     */
    async others(plan, journal) {
        const known = new Set([...journal.placed.values()].map((p) => cubeName(placeFromHex(p.C).position, ROOM_HEIGHT)));
        const pieces = plan.pieces.filter((p) => !known.has(cubeName(p.at, ROOM_HEIGHT)));
        if (pieces.length === 0)
            return null;
        const keys = new Map();
        const cubes = new Set();
        const add = (at, height) => {
            const cube = cubeName(at, height);
            if (cubes.has(cube))
                return;
            cubes.add(cube);
            const k = regionKeyAt(at, height, height);
            const h = BigInt(height);
            keys.set(k.lookupId, { lookupId: k.lookupId, keyHex: bytesToHex(k.key), height, base: { x: String((at.x >> h) << h), y: String((at.y >> h) << h), z: String((at.z >> h) << h) } });
        };
        const rooms = new Set();
        for (const p of pieces) {
            for (let height = ROOM_HEIGHT + 1; height <= MAX_PIECE_HEIGHT; height++)
                add(p.at, height);
            const room = cubeName(p.at, ROOM_HEIGHT);
            if (rooms.has(room))
                continue;
            rooms.add(room);
            for (const [id, k] of await surveyKeys(p.at, SURVEY_MIN_DEPTH))
                keys.set(id, k);
        }
        // The bags the plan itself writes, then the other small cubes its pieces stand in: the widest first, as many as are asked about.
        for (const p of pieces)
            add(p.at, p.height);
        const small = cubes.size + CUBES_ASKED;
        for (let height = SURVEY_MIN_DEPTH - 1; height >= 0; height--)
            for (const p of pieces)
                if (cubes.size < small)
                    add(p.at, height);
        const seen = [];
        let more = false;
        const reader = this.reader(keys.size);
        try {
            await reader.read(keys, plan.anchor.plane, (bag) => {
                if (bag.event.pubkey === this.me)
                    return;
                const height = bag.key.height;
                for (const h of bag.items)
                    seen.push({ height, what: { shard: 'shard', message: 'message', key: 'item', chest: 'chest or door', audio: 'sound' }[h.type], key: h.ref ? entryKey(h.ref) : h.inner.id });
                for (const e of unreadEntries(bag))
                    seen.push({ height, what: unreadWords(e), key: entryKey(e) });
                if (bag.entries.length === 0)
                    seen.push({ height, what: 'bag that does not open', key: bag.event.id });
            });
            const { whole, failed, unasked } = reader.outcome();
            // More than one read takes is still somebody's things: said, and passed like the rest, or a flood would keep a place shut for good.
            if (!whole && failed.length === 0 && unasked === 0)
                more = true;
            else if (!whole)
                throw new Refusal('It could not be seen whether anybody else has things there: a relay did not answer in full. Nothing was sent. Run it again shortly.');
        }
        finally {
            reader.close();
        }
        if (seen.length === 0 && !more)
            return null;
        const words = [...tally(seen.map((s) => `${s.what}, in an h${s.height} bag`)), ...(more ? ['  and more than one read takes'] : [])].join('\n');
        return { words, code: shortHash([...seen.map((s) => s.key).sort(), ...(more ? ['more'] : [])]) };
    }
    // ---- working it out --------------------------------------------------------------
    /** Stop when pieces are not as this command left them, unless --edited names exactly that; then let go of those that are not in their bag. */
    agreeEdits(journal, targets, currents) {
        const found = [...targets].map((t) => ({ t, ...editedElsewhere(t, currents.get(t.lookupId)) }));
        const changed = found.flatMap((f) => f.changed);
        const gone = found.flatMap((f) => f.gone);
        if (changed.length + gone.length === 0)
            return;
        const code = shortHash(found.filter((f) => f.changed.length + f.gone.length > 0).map((f) => `${f.t.lookupId}/${currents.get(f.t.lookupId).event?.id ?? ''}`).sort());
        if (!this.agreed.has(code)) {
            const words = (ps) => countWords(ps.map((p) => p.type));
            throw new Refusal([
                'Nothing more was sent: something else with this key has changed the place since.',
                ...(changed.length ? [`  moved or changed in its bag: ${words(changed)}`] : []),
                ...(gone.length ? [`  no longer in its bag: ${words(gone)}`] : []),
                `To go on, add --edited ${[...this.agreed, code].join()}. What was changed is then written over or taken down like the rest.${gone.length ? ' What left its bag is let go: if it was moved to another cube it still stands there, and only the app or the tools can take it down.' : ''}`,
            ].join('\n'));
        }
        if (gone.length === 0)
            return;
        journal.forget(gone);
        for (const f of found)
            for (const p of f.gone)
                f.t.was.delete(p.id);
        this.host.say(`Let go of what is no longer in its bag: ${countWords(gone.map((p) => p.type))}.`);
    }
    async work(journal, targets, currents, plane, down) {
        const { signer } = this.host;
        const now = this.now();
        const placed = [...journal.placed.values()];
        const bags = [];
        for (const t of targets.values()) {
            const current = currents.get(t.lookupId);
            if (untouched(t, current, plane)) {
                // As it should be, but the canonical relay has not got this version: it is sent there again, as it is.
                if (current.event && t.want.length > 0 && current.first !== current.event.id) {
                    bags.push({ target: t, event: current.event, deleted: false, bytes: 0, objects: [], places: new Map(), retired: [], card: t.want.some((p) => p.body.type === 'card') });
                    continue;
                }
                // One whose answer was lost is always written over: only then is it known what is there.
                if (!journal.unsure[t.lookupId])
                    continue;
            }
            bags.push(await buildBag(t, current, { signer, plane, now, relayHint: this.canonical, elsewhere: (id) => placed.find((p) => p.id === id && p.lookupId !== t.lookupId) }));
        }
        const ordered = inOrder(bags, down);
        const steps = ordered.flatMap((b) => b.objects.map((o) => ({ kind: 'object', event: o.event, loose: b.places.get(o.piece.id).object })));
        for (const b of ordered)
            steps.push({ kind: 'bag', event: b.event, key: bagKeyOf(b.target), over: currents.get(b.target.lookupId).event?.id ?? null, deleted: b.deleted, places: Object.fromEntries(b.places), retired: b.retired });
        const gone = [...journal.loose, ...ordered.flatMap((b) => b.retired)];
        for (let i = 0; i < gone.length; i += ASK_AT_ONCE)
            steps.push({ kind: 'deletion', event: deletionOf(gone.slice(i, i + ASK_AT_ONCE), signer, now), loose: gone.slice(i, i + ASK_AT_ONCE) });
        return steps;
    }
    /**
     * The exact events there now, beside the plan, before any of them is
     * written over or deleted: with the plan they came from as one whole file,
     * which `place` puts back.
     */
    async save(journal, currents, steps, beside, why) {
        const touched = new Set(steps.flatMap((s) => (s.kind === 'bag' ? [s.key.lookupId] : [])));
        const events = [...currents].flatMap(([id, c]) => (touched.has(id) && c.event ? [c.event] : []));
        const named = [...currents].flatMap(([id, c]) => (touched.has(id) ? c.entries.filter(isReference) : [])).map((r) => r[1].split(':')).filter(([kind, who]) => kind === String(OBJECT_KIND) && who === this.me).map((x) => x.slice(2).join(':'));
        const objects = [...new Set([...named, ...steps.flatMap((s) => (s.kind === 'deletion' ? s.loose.map((l) => l.address.split(':').slice(2).join(':')) : []))])];
        if (objects.length) {
            const held = await this.ask(OBJECT_KIND, objects);
            events.push(...objects.flatMap((d) => newestIn(held, d) ?? []));
        }
        if (events.length === 0)
            return null;
        const stamp = new Date(this.now() * 1000).toISOString().replace(/[:.]/g, '-');
        let folder = join(beside, stamp);
        for (let n = 2; existsSync(folder); n++)
            folder = join(beside, `${stamp}-${n}`);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const write = (name, text) => writeFileSync(join(folder, name), text, { mode: 0o600, flag: 'wx' });
        write('events.json', `${JSON.stringify({ why, events })}\n`);
        if (journal.plan)
            write('plan.json', journal.plan);
        return folder;
    }
    // ---- sending ----------------------------------------------------------------------
    async pace() {
        const at = Math.max(Date.now(), this.nextAt);
        this.nextAt = at + 1000 / (this.host.perSecond ?? PER_SECOND);
        if (at > Date.now())
            await new Promise((r) => setTimeout(r, at - Date.now()));
    }
    async send(event) {
        let reason = '';
        for (let k = 0; k < TRIES; k++) {
            await this.pace();
            const r = await this.host.relays.publish(event);
            if (r.ok && r.accepted.some((u) => normalizeURL(u) === this.canonical))
                return;
            reason = r.reasons[this.canonical] ?? (r.ok ? 'no answer' : r.reason);
            if (!RATE_LIMITED.test(reason))
                break;
            await new Promise((r) => setTimeout(r, 1000 * Math.min(8, k + 1)));
        }
        throw new Refusal(`The canonical relay did not take an event. What it said is in ${this.host.aside('relay.txt', reason)}. What went out stays out, and nothing there names it before its bag does. Run the same command again: it goes on from here with the same events.`);
    }
    /** The relays the place is on that this run leaves out. */
    leftOut(journal) { return journal.relays.filter((u) => !this.host.relays.urls.includes(u)); }
    /** The canonical relay took a step: into the journal, and a bag's version, no more, into what the server's own tools go by. */
    taken(journal, step) {
        if (step.kind === 'bag') {
            if (step.deleted)
                this.keys.noteOwnDeletion(step.key.lookupId, step.event.created_at, true);
            else
                this.keys.noteApart(step.key.lookupId, step.event.id, step.event.created_at);
        }
        journal.noteTaken(step, this.leftOut(journal));
    }
    /** Send what a run still owes, in order. False when a bag changed since the run was worked out, so it must be worked out again. */
    async go(journal) {
        const { steps } = journal.run;
        const left = steps.filter((s) => !journal.isTaken(s));
        for (const [i, step] of left.entries()) {
            if (step.kind === 'bag') {
                const now = (await this.currents(new Map([[step.key.lookupId, step.key]]), journal, step.deleted && journal.wasSent(step))).get(step.key.lookupId);
                // Only the canonical relay's own copy says that it took it: another relay's says nothing of that.
                if (!step.deleted && now.first === step.event.id) {
                    this.taken(journal, step);
                    continue;
                }
                const id = now.event?.id ?? null;
                const lost = step.deleted && id === null && journal.wasSent(step);
                if (id !== step.over && id !== step.event.id && !lost)
                    return false;
            }
            // Set apart before it goes: from the moment a relay may have it, no tool speaks of it.
            if (step.kind === 'bag')
                this.keys.setApart(step.key.lookupId, journal.name, step.event.created_at);
            journal.noteSent(step);
            await this.send(step.event);
            this.taken(journal, step);
            if (step.kind === 'bag')
                this.host.say(`  ${i + 1} of ${left.length}: the h${step.key.height} bag ${step.deleted ? 'is gone' : 'is out'}`);
            else if (i === left.length - 1 || (i + 1) % 25 === 0)
                this.host.say(`  ${i + 1} of ${left.length} sent`);
        }
        return true;
    }
    /**
     * Give up a run that broke, for another plan to start from what it did. An
     * object that was sent counts as out. A bag whose answer was lost is looked
     * at: it is there, or something newer is, or it is not to be seen, which is
     * no proof that it is not there.
     */
    async settle(journal) {
        const unsure = journal.run.steps.filter((s) => journal.wasSent(s) && !journal.isTaken(s));
        for (const step of unsure) {
            if (step.kind === 'object')
                journal.noteTaken(step);
            if (step.kind !== 'bag')
                continue;
            const now = (await this.currents(new Map([[step.key.lookupId, step.key]]), journal)).get(step.key.lookupId);
            if (!step.deleted && now.first === step.event.id)
                this.taken(journal, step);
            else if (step.deleted || (now.event && !newer(step.event, now.event)))
                journal.absorb(step, now.event, now.entries);
            else if (!now.event || now.event.id === step.over)
                journal.doubt(step);
            // Written by something else over the version before: what that holds is what is known, and ours may still be there.
            else {
                journal.doubt(step);
                journal.absorb(step, now.event, now.entries);
            }
        }
        journal.close();
    }
    /** Work it out, save what is there, and send it; or go on with the run that broke. */
    async carryOut(kind, code, plan, journal, planFile, opts) {
        let saved = null;
        let { before } = opts;
        this.agreed = new Set((opts.edited ?? '').split(',').map((s) => s.trim()).filter(Boolean));
        try {
            for (let round = 0; round < 3; round++) {
                if (journal.run && journal.run.kind === kind && journal.run.code === code) {
                    const steps = journal.run.steps.length;
                    saved = journal.run.saved ?? saved;
                    const left = journal.run.steps.filter((s) => !journal.isTaken(s)).length;
                    if (round === 0)
                        this.host.say(`Going on with the run that stopped: ${left} of ${steps} events left.`);
                    if (await this.go(journal)) {
                        journal.finish();
                        return { steps, saved };
                    }
                    this.host.say('A bag there changed meanwhile, so the rest is worked out again.');
                }
                if (journal.run)
                    await this.settle(journal);
                const plane = plan?.anchor.plane ?? planeOf(journal);
                const read = targetsOf(plan, journal.placed, [...journal.out, ...journal.unsureAt]);
                const currents = await this.currents(keysOf(read.values()), journal);
                // Worked out after the read: what somebody wrote back into a bag stands again.
                const targets = targetsOf(plan, journal.placed, journal.unsureAt);
                this.agreeEdits(journal, targets.values(), currents);
                const steps = await this.work(journal, targets, currents, plane, kind === 'down');
                if (steps.length === 0) {
                    if (journal.savedIn)
                        journal.standsAs(plan && planText(plan));
                    return { steps: 0, saved };
                }
                await before?.(steps);
                before = undefined;
                saved = await this.save(journal, currents, steps, journal.savedIn ?? besideFolder(planFile), kind === 'down' ? 'before it was taken down' : 'before it was changed') ?? saved;
                journal.begin({ kind, code, steps, plan: plan && planText(plan), saved }, this.host.relays.urls, besideFolder(planFile));
                const count = (k) => steps.filter((s) => s.kind === k).length;
                this.host.say(`Sending ${count('object')} object(s), ${count('bag')} bag(s) and ${count('deletion')} deletion(s), about ${Math.ceil(steps.length / (this.host.perSecond ?? PER_SECOND))} s.`);
            }
            throw new Refusal('The bags there keep changing while this runs: something else is writing with the same key. Stop it, and run this again.');
        }
        catch (err) {
            if (saved && err instanceof Refusal)
                throw new Refusal(`${err.message}\n${keptWords(saved, planFile)}`);
            throw err;
        }
    }
    /**
     * Whether every relay the place went to has each of its bags as it is meant
     * to be there now: the newest version, or none once it was deleted. Every
     * bag ever sent is looked at, and one that no relay is known to have taken
     * is never passed over in silence. With `mend`, a relay that is behind is
     * sent what it missed, and looked at again.
     */
    async alike(journal, mend) {
        const ids = [...new Set([...Object.keys(journal.bags), ...journal.sentTo, ...Object.keys(journal.unsure)])];
        if (ids.length === 0)
            return { text: '', good: true };
        // Gone since by the key's own request, as when the tools or the app took down what a bag of the place's still held.
        const there = await this.askEach(HIDDEN_KIND, ids);
        for (const id of ids) {
            const last = journal.bags[id];
            const newest = newestIn(there.held, id);
            if (last && !last.deleted && (!newest || newest.created_at <= last.createdAt) && [...there.held.values()].some((m) => !m.has(id)))
                await this.seenGone(journal, id, { at: last.createdAt, id: last.id });
        }
        /** Relays left out before that did not take what they missed. */
        const keeps = new Set();
        if (mend) {
            for (const url of this.host.relays.urls) {
                for (const e of journal.left[url]?.deletions ?? []) {
                    await this.pace();
                    if (!(await this.host.relays.publishMany([url], e)).ok)
                        keeps.add(url);
                }
            }
        }
        let unknown = 0;
        const look = async () => {
            const { held, unsure } = await this.askEach(HIDDEN_KIND, ids);
            const owed = [];
            unknown = 0;
            for (const id of ids) {
                const last = journal.bags[id];
                if (!last || journal.unsure[id])
                    unknown++;
                if (!last)
                    continue;
                const newest = newestIn(held, id);
                const deleted = last.deleted && !(newest && newest.created_at > last.createdAt);
                if (newest && !deleted && newest.id !== last.id && newest.created_at >= last.createdAt)
                    written.add(id);
                for (const [url, mine] of held) {
                    const has = mine.get(id);
                    if (deleted ? has : !has || has.id !== newest.id || has.created_at < last.createdAt)
                        owed.push({ url, event: deleted ? last.deletion ?? null : newest, stands: !!has });
                }
            }
            return { owed, unsure };
        };
        const written = new Set();
        let found = await look();
        if (mend && found.owed.length > 0) {
            const sent = new Set();
            const said = [];
            for (const { url, event } of found.owed) {
                if (!event || sent.has(`${url} ${event.id}`))
                    continue;
                sent.add(`${url} ${event.id}`);
                await this.pace();
                const r = await this.host.relays.publishMany([url], event);
                if (!r.ok)
                    said.push(`${url}: ${r.reason}`);
            }
            if (said.length)
                this.host.aside('relay.txt', said.join('\n'));
            found = await look();
        }
        const lines = [];
        for (const url of new Set(found.owed.map((o) => o.url))) {
            const its = found.owed.filter((o) => o.url === url);
            const old = its.filter((o) => o.stands).length;
            if (old)
                lines.push(`${url} still serves an old version of ${old} bag(s).`);
            if (its.length > old)
                lines.push(`${url} is missing ${its.length - old} bag(s).`);
        }
        if (unknown)
            lines.push(`${unknown} bag(s) were sent that no relay said it took, so they may be there.`);
        for (const url of keeps)
            lines.push(`${url} did not take a request to delete objects it still has.`);
        for (const url of found.unsure)
            lines.push(`${url} did not answer, so what it still serves is not known.`);
        // Read whole when this run began, so written since; at any other time that is only somebody else's thing in the same bag.
        if (mend && written.size)
            lines.push(`Something else with this key wrote ${written.size} bag(s) again while this ran, so what was taken out may be back.`);
        if (mend) {
            for (const url of this.host.relays.urls)
                if (!lines.some((l) => l.startsWith(url)))
                    journal.caughtUp(url);
            const out = this.leftOut(journal);
            journal.noteBehind(lines.length > 0 || out.length > 0);
            // Nothing of the place is in it any more, on any relay: it is a bag like any other.
            if (lines.length === 0 && out.length === 0)
                for (const id of ids)
                    if (!journal.holds(id))
                        this.keys.leaveApart(id, journal.name);
        }
        return { text: lines.join('\n'), good: lines.length === 0 };
    }
    // ---- the commands ------------------------------------------------------------------
    /** Place the plan, or change what is placed to match it. */
    async place(plan, planFile, allowed, opts = {}) {
        const held = notAllowed(plan, allowed);
        if (held.length)
            throw new Refusal(`Nothing was sent: the plan has ${held.map((t) => PIECE_WORDS[t][1]).join(', ')}, which a player earns in the game. They wait for the owner's word: --allow ${held.map((t) => `${t}s`).join(',')}.`);
        const journal = this.journal(plan.id);
        if ((journal.stands || journal.behind || journal.hasBags) && journal.relays.join() !== this.host.relays.urls.join()) {
            throw new Refusal(`Nothing was sent: this place is on other relays than the plan names now (${journal.relays.join(', ')}). Name those again${journal.stands || journal.behind ? ', or take it down first' : ': bags of it are still there, with wells or Auroras marked picked up or with other things of the key\'s'}.`);
        }
        const code = fingerprintOf(plan, allowed);
        const going = journal.run?.kind === 'place' && journal.run.code === code;
        if (!going) {
            const others = await this.others(plan, journal);
            if (others && opts.beside !== others.code) {
                throw new Refusal(`Nothing was sent: somebody else has things there.\n${others.words}\nLook at them first (survey). To place beside them all the same, add --beside ${others.code}. It names what is there now, so anything new stops it again.`);
            }
        }
        const done = await this.carryOut('place', code, plan, journal, planFile, { edited: opts.edited, before: async (steps) => {
                const sending = new Set(steps.flatMap((s) => (s.kind === 'bag' ? Object.keys(s.places) : [])));
                for (const p of plan.pieces) {
                    if (p.body.type !== 'sound' || !sending.has(p.id))
                        continue;
                    const why = await soundFileRefusal(p.body.sound.file, this.host.fetch);
                    if (why)
                        throw new Refusal(`Nothing was sent: piece ${p.n} is a sound, and ${why}.`);
                }
            } });
        const even = await this.alike(journal, true);
        const back = await this.check(plan, journal);
        const good = even.good && back.good;
        const first = done.steps === 0 ? 'Nothing to send: the place is already as the plan has it.' : `${good ? 'Placed' : 'Sent, but not all as it should be'}: ${countWords(plan.pieces.map((p) => p.body.type))}, in ${targetsOf(plan, new Map()).size} bag(s).`;
        return { text: [first, ...(done.saved ? [keptWords(done.saved, planFile)] : []), back.text, ...(even.good ? [] : [even.text, 'Run the same command again to put that right.'])].join('\n'), good };
    }
    /** Read back what stands over connections of its own, as a stranger's app would. With a plan, also whether it is what the plan has. */
    async check(plan, journal) {
        const placed = [...journal.placed.values()];
        const reader = this.reader(placed.length);
        try {
            const { items, bags, whole } = await readBack(reader, targetsOf(null, journal.placed).values(), planeOf(journal), this.me);
            const inBags = new Set([...bags].flatMap(([id, b]) => b.entries.map((e) => `${id}/${entryKey(e)}`)));
            const shut = placed.filter((p) => (p.type === 'shard' || p.type === 'sound' ? !items.has(entryKey(p.entry)) : !inBags.has(`${p.lookupId}/${entryKey(p.entry)}`)));
            const numbers = new Map(plan?.pieces.map((p) => [p.id, p.n]));
            const which = (ns) => (ns.length ? ` (piece ${ns.slice(0, 20).join(', ')}${ns.length > 20 ? ', ...' : ''})` : '');
            const lines = [shut.length === 0
                    ? `Read back from the relays: all ${placed.length} pieces are there and open.`
                    : `Read back from the relays: ${shut.length} of ${placed.length} pieces did not open${which(shut.flatMap((p) => numbers.get(p.id) ?? []))}.${whole ? '' : ' A relay did not answer in full, so look again with status.'}`];
            const plane = plan?.anchor.plane ?? 0;
            const differ = (plan?.pieces ?? []).filter((p) => !placed.some((q) => q.id === p.id && q.hash === pieceHash(p, plane)));
            const extra = plan ? placed.filter((q) => !plan.pieces.some((p) => p.id === q.id && q.hash === pieceHash(p, plane))).length : 0;
            if (differ.length)
                lines.push(`${differ.length} piece(s) of the plan are not placed as it has them now${which(differ.map((p) => p.n))}.`);
            if (extra)
                lines.push(`${extra} placed piece(s) are not in the plan as it is now.`);
            return { text: lines.join('\n'), good: shut.length === 0 && differ.length === 0 && extra === 0 };
        }
        finally {
            reader.close();
        }
    }
    /** What stands, and the code `down` asks for. Nothing is asked of a relay. */
    standing(planId) {
        const journal = this.journal(planId);
        const placed = [...journal.placed.values()];
        const bags = new Set(placed.map((p) => p.lookupId)).size;
        const lines = [placed.length ? `Placed with this key: ${countWords(placed.map((p) => p.type))}, in ${bags} bag(s).` : 'Nothing of this plan is placed with this key.'];
        if (journal.run)
            lines.push(`A run stopped part way: ${journal.run.steps.filter((s) => !journal.isTaken(s)).length} of ${journal.run.steps.length} events left. Run the same ${journal.run.kind} again to go on.`);
        if (journal.loose.length)
            lines.push(`${journal.loose.length} object(s) are out that no bag names: the next run deletes them.`);
        if (Object.keys(journal.unsure).length)
            lines.push(`${Object.keys(journal.unsure).length} bag(s) were sent that no relay said it took, so they may be there.`);
        for (const url of Object.keys(journal.left))
            lines.push(`Still up on ${url}, which was left out: ${this.leftWords(journal, url)}. Run down again without --without once it answers.`);
        if (journal.behind && !Object.keys(journal.left).length)
            lines.push('Not every bag was as it should be when last looked at: run the last command again to put that right.');
        return { lines, code: journal.standing(), pieces: placed.length + journal.loose.length + (journal.run ? 1 : 0) + Object.keys(journal.unsure).length + (journal.behind ? 1 : 0) };
    }
    leftWords(journal, url) {
        const { bags, deletions } = journal.left[url];
        const objects = deletions.reduce((n, e) => n + e.tags.filter((t) => t[0] === 'e').length, 0);
        return `${bags} bag(s)${objects ? ` and ${objects} object(s)` : ''}`;
    }
    /** What stands, looked at on the relays. Sends nothing. */
    async status(planId, plan) {
        const journal = this.journal(planId);
        const { lines } = this.standing(planId);
        const back = journal.placed.size || plan ? await this.check(journal.placed.size ? plan : null, journal) : null;
        const even = await this.alike(journal, false);
        return { text: [...lines, ...(back && journal.placed.size ? [back.text] : []), ...(even.good ? [] : [even.text])].join('\n'), good: (back?.good ?? true) && even.good && !journal.run && !Object.keys(journal.left).length };
    }
    /** Take everything of the place down, on every relay it is on that the host is connected to. */
    async down(planId, planFile, code, opts = {}) {
        const journal = this.journal(planId);
        const going = journal.run?.kind === 'down' && journal.run.code === code;
        if (!going && code !== journal.standing())
            throw new Refusal('Nothing was taken down: that code is not the one of what stands now. Run down without --confirm to see it.');
        const out = this.leftOut(journal);
        const had = Object.values(journal.bags).filter((b) => !b.deleted).length;
        const leave = async () => { for (const url of out)
            journal.leaveOut(url, had); };
        // Noted before one that stopped goes on or is given up: what it took down already counts, whichever code is confirmed.
        if (journal.run?.kind === 'down')
            await leave();
        const done = await this.carryOut('down', code, null, journal, planFile, { edited: opts.edited, before: leave });
        await leave();
        const even = await this.alike(journal, true);
        const first = !even.good ? 'Not all of it is down.' : out.length ? 'Taken down, on every relay but what was left out.' : done.steps === 0 ? 'Nothing is left to take down, on any relay it went to.' : 'Taken down, on every relay it went to.';
        const { code: next } = this.standing(planId);
        const stays = out.map((url) => `${url} was left out: ${this.leftWords(journal, url)} of this place stay up there, for anyone who reads it. Run down again without --without once it answers.`);
        return { text: [first, ...stays, ...(even.good ? [] : [even.text, `Run it again with --confirm ${next} to put that right.`]), ...(done.saved ? [`${keptWords(done.saved, planFile)} Place its plan.json to put it back.`] : [])].join('\n'), good: even.good && out.length === 0 };
    }
}
const shortHash = (parts) => createHash('sha256').update(parts.join()).digest('hex').slice(0, 12);
/** The same words counted, a line each. */
function tally(words) {
    const counts = new Map();
    for (const w of words)
        counts.set(w, (counts.get(w) ?? 0) + 1);
    return [...counts].map(([w, n]) => `  ${n} x ${w}`);
}
const planeOf = (journal) => {
    const [first] = journal.placed.values();
    return first ? placeFromHex(first.C).plane : 0;
};
/** Where what was there is kept: beside the plan. */
export const besideFolder = (planFile) => join(dirname(resolve(planFile)), `${basename(planFile)}.saved`);
/** Said from the plan's own folder. */
const keptWords = (folder, planFile) => `What was there before is kept in ${relative(dirname(resolve(planFile)), folder)}, beside the plan it was placed from.`;
//# sourceMappingURL=place.js.map