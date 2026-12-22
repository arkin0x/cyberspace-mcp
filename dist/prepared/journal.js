// journal.ts: what a prepared place has on the relays, and the run that is
// changing it, kept in the key's folder so a run that breaks goes on where it
// stopped. Every event of a run is signed and written here before the first is
// sent; going on sends those same events, so nothing is ever placed twice.
//
// A piece is kept by the bag it is in. One that moves to another bag is in
// both until its old bag is written without it, so a run that stops between
// the two still knows of the copy it left behind.
//
// One folder per place, <state>/prepared/<hash of the plan's id>/, mode 600.
// It names the place. Nothing in it is published, and no tool reads it.
// A record that cannot be read is refused, never taken for an empty one.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryKey } from '../hidden/bags.js';
import { positionHex } from '../space/coords.js';
import { Refusal } from '../tool.js';
import { findPiece, newer } from './bags.js';
import { sha256Hex } from './plan.js';
export const PREPARED_DIR = 'prepared';
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isKept = (v) => isObject(v) && v.version === 1 && typeof v.pubkey === 'string' && Array.isArray(v.relays) && isObject(v.placed) && isObject(v.out) && isObject(v.bags) && isObject(v.sent) && isObject(v.unsure) && isObject(v.passed) && isObject(v.left) && Array.isArray(v.loose);
const isRun = (v) => isObject(v) && (v.kind === 'place' || v.kind === 'down') && typeof v.code === 'string' && Array.isArray(v.steps);
const placeKey = (lookupId, id) => `${lookupId}/${id}`;
export class Journal {
    dir;
    kept;
    run;
    /** Whether this key's folder has a record of the place at all. */
    known;
    /** By event id: sent, and taken by the canonical relay. */
    sent = new Set();
    taken = new Set();
    folder;
    /** What the key's folder calls this place: a hash of its id. */
    name;
    /** The last line of the marks was cut short by a stop: the next starts on its own. */
    torn = false;
    constructor(dir, planId, pubkey) {
        this.dir = dir;
        this.name = sha256Hex(planId).slice(0, 24);
        this.folder = join(PREPARED_DIR, this.name);
        const kept = this.read('state.json');
        const run = this.read('run.json');
        const marks = this.text('marks') ?? '';
        if ((kept !== undefined && !isKept(kept)) || (run !== undefined && run !== null && !isRun(run)) || (kept === undefined && (run !== undefined || marks)))
            this.damaged();
        this.known = kept !== undefined;
        this.kept = kept ?? { version: 1, pubkey, relays: [], placed: {}, out: {}, bags: {}, sent: {}, unsure: {}, passed: {}, left: {}, loose: [], plan: null, savedIn: null, behind: false };
        this.run = run ?? null;
        this.torn = marks !== '' && !marks.endsWith('\n');
        for (const line of marks.split('\n')) {
            const [what, id] = line.split(' ');
            if (what === 'sent' && id)
                this.sent.add(id);
            if (what === 'taken' && id)
                this.taken.add(id);
        }
    }
    at(name) { return join(this.folder, name); }
    damaged() {
        throw new Refusal(`The record of this place in the key's folder (${this.folder}) is damaged, so what stands is not known. Nothing was sent. Put that folder back from a backup: without it a second copy could be placed, or the first left behind.`);
    }
    /** A file's text; undefined when there is none. */
    text(name) {
        const path = this.dir.file(this.at(name));
        if (!existsSync(path))
            return undefined;
        try {
            return readFileSync(path, 'utf8');
        }
        catch {
            return this.damaged();
        }
    }
    read(name) {
        const text = this.text(name);
        if (text === undefined)
            return undefined;
        try {
            return JSON.parse(text);
        }
        catch {
            return this.damaged();
        }
    }
    get pubkey() { return this.kept.pubkey; }
    get relays() { return this.kept.relays; }
    get placed() { return new Map(Object.entries(this.kept.placed)); }
    get out() { return Object.values(this.kept.out); }
    get bags() { return this.kept.bags; }
    get sentTo() { return Object.keys(this.kept.sent); }
    get unsure() { return this.kept.unsure; }
    /** Where the unsure bags are, as targetsOf takes them. */
    get unsureAt() {
        return Object.values(this.kept.unsure).map(({ key }) => ({ C: positionHex({ x: BigInt(key.base.x), y: BigInt(key.base.y), z: BigInt(key.base.z) }, 0), height: key.height }));
    }
    get passed() { return this.kept.passed; }
    get left() { return this.kept.left; }
    get loose() { return this.kept.loose; }
    get plan() { return this.kept.plan; }
    get savedIn() { return this.kept.savedIn; }
    get behind() { return this.kept.behind; }
    /** Whether anything of the place may be out. */
    get stands() { return Object.keys(this.kept.placed).length > 0 || Object.keys(this.kept.unsure).length > 0 || this.kept.loose.length > 0 || this.run !== null; }
    /** Whether a bag it wrote is still there, if only with what is never taken out of one. */
    get hasBags() { return Object.values(this.kept.bags).some((b) => !b.deleted); }
    /** Whether something of the place is in this bag, or may be: a well or an Aurora stays in its own, marked picked up. */
    holds(lookupId) {
        return !!this.kept.unsure[lookupId] || Object.values(this.kept.placed).some((p) => p.lookupId === lookupId)
            || (!this.kept.bags[lookupId]?.deleted && this.out.some((p) => p.lookupId === lookupId && (p.type === 'well' || p.type === 'aurora')));
    }
    /** The least created_at a new version of a bag has to pass. */
    floor(lookupId) { return Math.max(this.kept.sent[lookupId] ?? 0, this.kept.bags[lookupId]?.createdAt ?? 0); }
    isTaken(step) { return this.taken.has(step.event.id); }
    wasSent(step) { return this.sent.has(step.event.id); }
    mark(what, step) {
        this.dir.guard('write the journal of a prepared place');
        appendFileSync(this.dir.file(this.at('marks')), `${this.torn ? '\n' : ''}${what} ${step.event.id}\n`, { mode: 0o600 });
        this.torn = false;
        this[what].add(step.event.id);
    }
    save() { this.dir.writeJson(this.at('state.json'), this.kept); }
    begin(run, relays, savedIn) {
        mkdirSync(this.dir.file(this.folder), { recursive: true, mode: 0o700 });
        this.kept.savedIn ??= savedIn;
        // What is taken down may leave a relay out, and the place is still on it.
        if (run.kind === 'place')
            this.kept.relays = [...relays];
        this.save();
        this.dir.writeJson(this.at('run.json'), run);
        this.run = run;
    }
    noteSent(step) {
        if (step.kind === 'bag') {
            const id = step.key.lookupId;
            this.kept.sent[id] = Math.max(this.kept.sent[id] ?? 0, step.event.created_at);
            this.save();
        }
        this.mark('sent', step);
    }
    /** The canonical relay has it: what it changes is so from now on. */
    noteTaken(step, leftOut = []) {
        const k = this.kept;
        if (step.kind === 'object')
            k.loose = [...this.looseWithout([step.loose]), step.loose];
        else if (step.kind === 'deletion') {
            k.loose = this.looseWithout(step.loose);
            for (const url of leftOut)
                k.left[url]?.deletions.push(step.event);
        }
        else {
            const id = step.key.lookupId;
            this.apply(step);
            delete k.unsure[id];
            k.bags[id] = { id: step.event.id, createdAt: step.event.created_at, deleted: step.deleted, ...(step.deleted ? { deletion: step.event } : {}) };
        }
        this.save();
        this.mark('taken', step);
    }
    /** What a bag step changes, once it is so. */
    apply(step) {
        const k = this.kept;
        const id = step.key.lookupId;
        for (const [piece, p] of Object.entries(step.places)) {
            const was = k.placed[placeKey(id, piece)];
            // The version before is out of the bag now, and known if somebody writes it back.
            if (was && !(p && entryKey(was.entry) === entryKey(p.entry)))
                this.takeOut(id, piece);
            if (p) {
                k.placed[placeKey(id, piece)] = p;
                delete k.out[placeKey(id, entryKey(p.entry))];
            }
        }
        const named = Object.values(step.places).flatMap((p) => (p?.object ? [p.object] : []));
        k.loose = [...this.looseWithout([...named, ...step.retired]), ...step.retired];
    }
    /**
     * A bag whose answer was lost, and no relay shows it: it may be there all
     * the same, so what it did counts as done, and the bag is kept whole until
     * a newer version of it, or a request to delete it, is taken.
     */
    doubt(step) {
        this.apply(step);
        const id = step.key.lookupId;
        this.kept.unsure[id] = { event: step.event, key: step.key, over: [...(this.kept.unsure[id]?.over ?? []), ...(step.over ? [step.over] : [])] };
        this.save();
    }
    takeOut(lookupId, piece) {
        const p = this.kept.placed[placeKey(lookupId, piece)];
        if (!p)
            return;
        delete this.kept.placed[placeKey(lookupId, piece)];
        const { entry, ...rest } = p;
        this.kept.out[placeKey(lookupId, entryKey(entry))] = { ...rest, key: entryKey(entry) };
    }
    /** The newest version of a bag as read, whoever wrote it. What was taken out and is in it again stands again: returned. */
    noteSeen(lookupId, bag, entries) {
        const k = this.kept;
        const lost = k.unsure[lookupId];
        if (!(k.bags[lookupId] || lost) || k.bags[lookupId]?.id === bag.id)
            return [];
        k.bags[lookupId] = { id: bag.id, createdAt: bag.created_at, deleted: false };
        // Seen at last, or written over since.
        if (lost && (lost.event.id === bag.id || newer(bag, lost.event)))
            delete k.unsure[lookupId];
        const back = [];
        for (const entry of entries) {
            const o = k.out[placeKey(lookupId, entryKey(entry))];
            if (!o)
                continue;
            const { key, ...rest } = o;
            // Beside a newer version of the same piece it is one too many, under a name no plan has.
            // Its object may be deleted, or about to be: as no plan has it, so it is made anew where it is wanted.
            const p = { ...rest, ...(rest.object ? { hash: '', body: '' } : {}), id: k.placed[placeKey(lookupId, o.id)] ? `${o.id}~${key.slice(0, 16)}` : o.id, entry };
            delete k.out[placeKey(lookupId, key)];
            k.placed[placeKey(lookupId, p.id)] = p;
            back.push(p);
        }
        this.save();
        return back;
    }
    looseWithout(gone) { return this.kept.loose.filter((l) => !gone.some((g) => g.address === l.address)); }
    /**
     * A bag step whose answer was lost, and the bag is neither the one it wrote
     * nor the one before: written again since, over one or the other. What it
     * holds says which pieces are there.
     */
    absorb(step, bag, entries) {
        const k = this.kept;
        const id = step.key.lookupId;
        const there = new Set(entries.map(entryKey));
        const has = (p) => there.has(entryKey(p.entry));
        for (const [piece, p] of Object.entries(step.places)) {
            const key = placeKey(id, piece);
            const was = k.placed[key];
            // The very entry first: the one before it has the same lineage.
            if (p && !(was && has(was) && !has(p)) && findPiece(entries, p) >= 0) {
                k.placed[key] = p;
                if (p.object)
                    k.loose = this.looseWithout([p.object]);
                if (was?.object && was.object.address !== p.object?.address)
                    k.loose = [...this.looseWithout([was.object]), was.object];
            }
            else if (!p && was && findPiece(entries, was) < 0) {
                this.takeOut(id, piece);
                if (was.object)
                    k.loose = [...this.looseWithout([was.object]), was.object];
            }
        }
        if (bag && bag.id !== k.unsure[id]?.event.id && bag.created_at >= (k.bags[id]?.createdAt ?? 0))
            k.bags[id] = { id: bag.id, createdAt: bag.created_at, deleted: false };
        this.save();
    }
    /** A bag of the place's that a request of this key's deleted, sent by something else or with its answer lost. `deletion`: when a relay has it to show. */
    noteGone(lookupId, deletion, at) {
        const { bags, unsure } = this.kept;
        if (!bags[lookupId] && !unsure[lookupId])
            return;
        bags[lookupId] = { id: deletion?.id ?? bags[lookupId]?.id ?? '', createdAt: at, deleted: true, ...(deletion ? { deletion } : {}) };
        if (unsure[lookupId] && unsure[lookupId].event.created_at <= at)
            delete unsure[lookupId];
        this.save();
    }
    /** Go on without a version that no relay has. */
    passOver(lookupId, bagId) {
        this.kept.passed[lookupId] = bagId;
        this.save();
    }
    /** This relay is left out of what is taken down, and keeps what it has: `bags` of the place's. */
    leaveOut(url, bags) {
        if (this.kept.left[url])
            return;
        // What the run that stopped has deleted already may have missed it too.
        const run = this.run?.kind === 'down' ? this.run.steps.filter((s) => this.isTaken(s)) : [];
        this.kept.left[url] = { bags: bags + run.filter((s) => s.kind === 'bag' && s.deleted).length, deletions: run.flatMap((s) => (s.kind === 'deletion' ? [s.event] : [])) };
        this.save();
    }
    /** A relay left out before has everything now. */
    caughtUp(url) {
        if (!this.kept.left[url])
            return;
        delete this.kept.left[url];
        this.save();
    }
    /** Pieces known to be out of their bag by somebody else's hand, and let go. */
    forget(gone) {
        for (const p of gone)
            delete this.kept.placed[placeKey(p.lookupId, p.id)];
        this.save();
    }
    /** The run is done. */
    finish() {
        this.standsAs(this.run?.plan ?? null);
        this.close();
    }
    /** What stands is this plan, whole. */
    standsAs(plan) {
        if (plan === this.kept.plan)
            return;
        this.kept.plan = plan;
        this.save();
    }
    noteBehind(behind) {
        if (behind === this.kept.behind)
            return;
        this.kept.behind = behind;
        this.save();
    }
    /** Done with the run: all it did is in the record. */
    close() {
        this.dir.writeJson(this.at('run.json'), null);
        this.run = null;
    }
    /** What stands now, as a code: what `down` has to be told, so it takes down what was looked at. */
    standing() {
        return sha256Hex(JSON.stringify([this.kept.pubkey, Object.entries(this.kept.placed).map(([id, p]) => [id, entryKey(p.entry), p.C]).sort(), this.kept.loose.map((l) => l.address).sort(), Object.values(this.kept.unsure).map((u) => u.event.id).sort()])).slice(0, 16);
    }
}
//# sourceMappingURL=journal.js.map