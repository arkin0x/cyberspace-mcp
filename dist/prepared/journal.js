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
// It names the place, as the key's own bags do. Nothing in it is published.
// A record that cannot be read is refused, never taken for an empty one.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryKey } from '../hidden/bags.js';
import { Refusal } from '../tool.js';
import { findPiece } from './bags.js';
import { sha256Hex } from './plan.js';
export const PREPARED_DIR = 'prepared';
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isKept = (v) => isObject(v) && v.version === 1 && typeof v.pubkey === 'string' && Array.isArray(v.relays) && isObject(v.placed) && isObject(v.out) && isObject(v.bags) && isObject(v.sent) && Array.isArray(v.loose);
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
    /** The last line of the marks was cut short by a stop: the next starts on its own. */
    torn = false;
    constructor(dir, planId, pubkey) {
        this.dir = dir;
        this.folder = join(PREPARED_DIR, sha256Hex(planId).slice(0, 24));
        const kept = this.read('state.json');
        const run = this.read('run.json');
        const marks = this.text('marks') ?? '';
        if ((kept !== undefined && !isKept(kept)) || (run !== undefined && run !== null && !isRun(run)) || (kept === undefined && (run !== undefined || marks)))
            this.damaged();
        this.known = kept !== undefined;
        this.kept = kept ?? { version: 1, pubkey, relays: [], placed: {}, out: {}, bags: {}, sent: {}, loose: [], plan: null, savedIn: null, behind: false };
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
    get loose() { return this.kept.loose; }
    get plan() { return this.kept.plan; }
    get savedIn() { return this.kept.savedIn; }
    get behind() { return this.kept.behind; }
    /** Whether anything of the place may be out. */
    get stands() { return Object.keys(this.kept.placed).length > 0 || this.kept.loose.length > 0 || this.run !== null; }
    /** Whether a bag it wrote is still there, if only with what is never taken out of one. */
    get hasBags() { return Object.values(this.kept.bags).some((b) => !b.deleted); }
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
    noteTaken(step) {
        const k = this.kept;
        if (step.kind === 'object')
            k.loose = [...this.looseWithout([step.loose]), step.loose];
        else if (step.kind === 'deletion')
            k.loose = this.looseWithout(step.loose);
        else {
            const id = step.key.lookupId;
            for (const [piece, p] of Object.entries(step.places)) {
                if (p) {
                    k.placed[placeKey(id, piece)] = p;
                    delete k.out[placeKey(id, entryKey(p.entry))];
                }
                else
                    this.takeOut(id, piece);
            }
            const named = Object.values(step.places).flatMap((p) => (p?.object ? [p.object] : []));
            k.loose = [...this.looseWithout([...named, ...step.retired]), ...step.retired];
            k.bags[id] = { id: step.event.id, createdAt: step.event.created_at, deleted: step.deleted, ...(step.deleted ? { deletion: step.event } : {}) };
        }
        this.save();
        this.mark('taken', step);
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
        if (!k.bags[lookupId] || k.bags[lookupId].id === bag.id)
            return [];
        k.bags[lookupId] = { id: bag.id, createdAt: bag.created_at, deleted: false };
        const back = [];
        for (const entry of entries) {
            const o = k.out[placeKey(lookupId, entryKey(entry))];
            if (!o || k.placed[placeKey(lookupId, o.id)])
                continue;
            const { key, ...rest } = o;
            const p = { ...rest, entry };
            delete k.out[placeKey(lookupId, key)];
            k.placed[placeKey(lookupId, o.id)] = p;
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
        if (bag && bag.created_at >= (k.bags[id]?.createdAt ?? 0))
            k.bags[id] = { id: bag.id, createdAt: bag.created_at, deleted: false };
        this.save();
    }
    /** A bag of the place's that a request of this key's deleted, sent by something else or with its answer lost. */
    noteGone(lookupId, deletion, at) {
        if (!this.kept.bags[lookupId])
            return;
        this.kept.bags[lookupId] = { id: deletion.id, createdAt: at, deleted: true, deletion };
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
        return sha256Hex(JSON.stringify([this.kept.pubkey, Object.entries(this.kept.placed).map(([id, p]) => [id, entryKey(p.entry), p.C]).sort(), this.kept.loose.map((l) => l.address).sort()])).slice(0, 16);
    }
}
//# sourceMappingURL=journal.js.map