// layoutJournal.ts: what one place_layout call sent, kept so a second call of
// the same layout picks up where the first stopped (2026-12-10, review of the
// Cyber City change). A big layout publishes hundreds of hidden objects (kind
// 33331) before its bag, paced under the canonical relay's limit; a call that
// stops part way (a refusal, a STOP, a lost lock, a lost answer) has objects
// out that no bag names yet. Each one is written here, signed, under its
// piece's index, BEFORE it is sent, and marked once a relay took it. Calling
// place_layout again with the same layout:
// - reuses every object a relay took, under the same d (nothing new orphaned);
// - sends again the SAME signed event for one that was signed but not taken
//   (never a new d for the same piece);
// - and, once the bag went out, says the layout is placed instead of placing
//   it twice (a lost answer).
//
// One file per bag and layout: <state>/layouts/<lookup id>-<layout hash>.jsonl,
// mode 600, one JSON line per step, appended (a city's objects come to a few
// megabytes; rewriting the whole file per object would write hundreds). Local
// state only, never published. A layout taken down (none of its pieces left in
// the bag) starts a new generation: its old objects may have been deleted with
// it, so none of them is reused.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
/** The folder of the journals, in the state directory. */
export const LAYOUTS_DIR = 'layouts';
/** sha256, hex. */
export const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
/** The layout's own hash: the cube, the origin and every placement as given (its piece, offset, turn and scale), in order. */
export function layoutHash(input) {
    return sha256Hex(JSON.stringify({
        origin: [input.origin.x.toString(), input.origin.y.toString(), input.origin.z.toString(), input.plane],
        height: input.height,
        placements: input.placements.map((p) => [p.piece, p.at, p.turn, p.scale]),
    }));
}
export class LayoutJournal {
    dir;
    lookupId;
    hash;
    file;
    objects = new Map();
    bagLine = null;
    constructor(dir, lookupId, hash) {
        this.dir = dir;
        this.lookupId = lookupId;
        this.hash = hash;
        this.file = join(LAYOUTS_DIR, `${lookupId.slice(0, 16)}-${hash.slice(0, 16)}.jsonl`);
        this.load();
    }
    load() {
        let text = '';
        try {
            text = readFileSync(this.dir.file(this.file), 'utf8');
        }
        catch {
            return;
        }
        for (const raw of text.split('\n')) {
            if (!raw.trim())
                continue;
            let line;
            try {
                line = JSON.parse(raw);
            }
            catch {
                continue;
            }
            if (line.t === 'reset') {
                this.objects.clear();
                this.bagLine = null;
            }
            else if (line.t === 'object')
                this.objects.set(line.i, { i: line.i, d: line.d, payloadHash: line.payloadHash, event: line.event, accepted: [] });
            else if (line.t === 'accepted') {
                const o = this.objects.get(line.i);
                if (o && o.d === line.d)
                    o.accepted = line.accepted;
            }
            else if (line.t === 'bag')
                this.bagLine = { bagId: line.bagId, createdAt: line.createdAt, keys: line.keys };
        }
    }
    append(line) {
        this.dir.guard(`write ${this.file}`);
        mkdirSync(this.dir.file(LAYOUTS_DIR), { recursive: true, mode: 0o700 });
        appendFileSync(this.dir.file(this.file), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    }
    /** The object kept for a piece, when it seals this payload (a kit changed since is a new object). */
    objectFor(i, payloadHash) {
        const o = this.objects.get(i);
        return o && o.payloadHash === payloadHash ? o : null;
    }
    /** Every object a relay took in this generation. */
    accepted() {
        return [...this.objects.values()].filter((o) => o.accepted.length > 0);
    }
    /** The bag that placed this layout, once it went out. */
    get bag() {
        return this.bagLine;
    }
    /** Kept before it is sent: a signed object for a piece. */
    noteSigned(o) {
        this.append({ t: 'object', i: o.i, d: o.d, payloadHash: o.payloadHash, event: o.event });
        this.objects.set(o.i, { ...o, accepted: [] });
    }
    /** A relay took it. */
    noteAccepted(i, d, accepted) {
        this.append({ t: 'accepted', i, d, accepted });
        const o = this.objects.get(i);
        if (o && o.d === d)
            o.accepted = accepted;
    }
    /** The bag went out (or waits in the outbox). */
    noteBag(bag) {
        this.append({ t: 'bag', ...bag });
        this.bagLine = bag;
    }
    /** A new generation: nothing earlier is reused. */
    reset(why) {
        this.append({ t: 'reset', at: Math.floor(Date.now() / 1000), why });
        this.objects.clear();
        this.bagLine = null;
    }
}
//# sourceMappingURL=layoutJournal.js.map