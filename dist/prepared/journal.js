// journal.ts: what a prepared place has on the relays, and the run that is
// changing it, kept in the key's folder so a run that breaks goes on where it
// stopped. Every event of a run is signed and written here before the first is
// sent; going on sends those same events, so nothing is ever placed twice.
//
// One folder per place, <state>/prepared/<hash of the plan's id>/, mode 600.
// It names the place, as the key's own bags do. Nothing in it is published.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryKey } from '../hidden/bags.js';
import { sha256Hex } from './plan.js';
export const PREPARED_DIR = 'prepared';
export class Journal {
    dir;
    kept;
    run;
    /** By event id: sent, and taken by the canonical relay. */
    sent = new Set();
    taken = new Set();
    folder;
    constructor(dir, planId, pubkey) {
        this.dir = dir;
        this.folder = join(PREPARED_DIR, sha256Hex(planId).slice(0, 24));
        this.kept = dir.readJson(this.at('state.json'), null) ?? { version: 1, pubkey, placed: {}, bags: {}, loose: [], plan: null, savedIn: null };
        this.run = dir.readJson(this.at('run.json'), null);
        let marks = '';
        try {
            marks = readFileSync(dir.file(this.at('marks')), 'utf8');
        }
        catch { /* none yet */ }
        for (const line of marks.split('\n')) {
            const [what, id] = line.split(' ');
            if (what === 'sent' && id)
                this.sent.add(id);
            if (what === 'taken' && id)
                this.taken.add(id);
        }
    }
    at(name) { return join(this.folder, name); }
    get pubkey() { return this.kept.pubkey; }
    get placed() { return new Map(Object.entries(this.kept.placed)); }
    get bags() { return this.kept.bags; }
    get loose() { return this.kept.loose; }
    get plan() { return this.kept.plan; }
    get savedIn() { return this.kept.savedIn; }
    isTaken(step) { return this.taken.has(step.event.id); }
    wasSent(step) { return this.sent.has(step.event.id); }
    mark(what, step) {
        this.dir.guard('write the journal of a prepared place');
        appendFileSync(this.dir.file(this.at('marks')), `${what} ${step.event.id}\n`, { mode: 0o600 });
        this[what].add(step.event.id);
    }
    save() { this.dir.writeJson(this.at('state.json'), this.kept); }
    begin(run, savedIn) {
        mkdirSync(this.dir.file(this.folder), { recursive: true, mode: 0o700 });
        this.kept.savedIn ??= savedIn;
        this.save();
        this.dir.writeJson(this.at('run.json'), run);
        this.run = run;
    }
    noteSent(step) { this.mark('sent', step); }
    /** The canonical relay has it: what it changes is so from now on. */
    noteTaken(step) {
        this.apply(step);
        this.save();
        this.mark('taken', step);
    }
    apply(step) {
        const k = this.kept;
        const without = (gone) => k.loose.filter((l) => !gone.some((g) => g.address === l.address));
        if (step.kind === 'object')
            k.loose = [...without([step.loose]), step.loose];
        else if (step.kind === 'deletion')
            k.loose = without(step.loose);
        else {
            for (const [id, p] of Object.entries(step.places)) {
                if (p)
                    k.placed[id] = p;
                // A piece that moved to another bag is there already: only its old place is over.
                else if (k.placed[id]?.lookupId === step.lookupId)
                    delete k.placed[id];
            }
            const named = Object.values(step.places).flatMap((p) => (p?.object ? [p.object] : []));
            k.loose = [...without([...named, ...step.retired]), ...step.retired];
            k.bags[step.lookupId] = { id: step.event.id, createdAt: step.event.created_at, deleted: step.deleted };
        }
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
    close() {
        this.dir.writeJson(this.at('run.json'), null);
        this.run = null;
    }
    /**
     * Give up a run that broke, for another plan to start from what it did.
     * `there` is what the canonical relay holds now, by bag: a bag whose answer
     * was lost counts when it is there. An object that was sent counts as out.
     */
    settle(there) {
        for (const step of this.run?.steps ?? []) {
            if (this.taken.has(step.event.id) || !this.sent.has(step.event.id))
                continue;
            if (step.kind === 'bag' && !step.deleted && there.get(step.lookupId) !== step.event.id)
                continue;
            if (step.kind === 'deletion' || (step.kind === 'bag' && step.deleted && there.get(step.lookupId)))
                continue;
            this.noteTaken(step);
        }
        this.close();
    }
    /** What stands now, as a code: what `down` has to be told, so it takes down what was looked at. */
    standing() {
        return sha256Hex(JSON.stringify([this.kept.pubkey, Object.entries(this.kept.placed).map(([id, p]) => [id, entryKey(p.entry), p.C]).sort(), this.kept.loose.map((l) => l.address).sort()])).slice(0, 16);
    }
}
//# sourceMappingURL=journal.js.map