// referenceBatch.ts: fetching the events a bag's reference entries name, in
// batches (spec 7.6 Reading, rule 2; ONOSENDAI lib/references.ts at cb23913c).
//
// A reference is ["a", "<kind>:<pubkey>:<d>", relay, coord], which follows
// its author's edits, or ["e", id, relay, coord], which pins one version.
// Every reference asked for in the same turn of the event loop is fetched
// together: one query per kind for up to REFERENCE_AUTHORS authors and
// REFERENCE_BATCH `d` values, and at most REFERENCE_MATCHES addresses ({"kinds": [k], "authors": [pk, ...], "#d":
// [d, ...]}) and one per set of ids, in chunks of REFERENCE_BATCH. A bag of
// hidden objects, which share a kind and an author, opens with a handful of
// queries rather than one per entry, so a full bag (some 850 references) is
// not 850 round trips; and the bags of many authors opened at once (look,
// find) do not ask one query per author (review of #115). An event matching
// another author's `d` is ignored: each reference takes only its own
// address. At most REFERENCE_QUERIES queries are in flight at once. Each
// filter carries one tag filter at most, which every relay takes (strfry
// allows three).
//
// No cache: a reference may name a newer version next time, and the agent
// reads seldom. Only the configured relays are asked, never a hinted one
// (spec 7.6 References), as before.
/** The most `d` values or ids one query carries: small enough that a relay's own result limit never cuts an answer short. */
export const REFERENCE_BATCH = 100;
/** The most authors one query names. */
export const REFERENCE_AUTHORS = 50;
/**
 * The most addresses one query can match: its authors times its `d` values.
 * Each address is one event on a relay, so an answer has at most this many,
 * under what a relay sends for one query: a full answer never cuts a real
 * reference short (review of #115).
 */
export const REFERENCE_MATCHES = 400;
/** The most reference queries in flight at once, from every bag being opened. */
export const REFERENCE_QUERIES = 4;
const HEX_64 = /^[0-9a-f]{64}$/;
/** The `d` of an `a` reference's address. */
function dOf(ref) {
    return ref[1].split(':').slice(2).join(':');
}
/** The newest event for an address among `found`, as a relay keeps it. */
function newestAt(found, ref) {
    const [kind, pubkey] = ref[1].split(':');
    const d = dOf(ref);
    return found.filter((e) => String(e.kind) === kind && e.pubkey === pubkey && (e.tags.find((t) => t[0] === 'd')?.[1] ?? '') === d)
        .sort((a, b) => b.created_at - a.created_at)[0] ?? null;
}
/** The query a reference joins: for an address, its kind; null for one that names nothing fetchable. */
function groupOf(ref) {
    if (ref[0] === 'e')
        return HEX_64.test(ref[1]) ? 'e' : null;
    const [kind, pubkey] = ref[1].split(':');
    const k = Number(kind);
    if (!Number.isInteger(k) || k < 0 || !HEX_64.test(pubkey ?? ''))
        return null;
    return `a|${k}`;
}
/** An address reference's author. */
const authorOf = (ref) => ref[1].split(':')[1];
/**
 * A resolver that batches: `resolve` is what unbag takes. `query` asks the
 * configured relays and merges their answers; a query that fails answers
 * every reference in it with null.
 */
export class ReferenceBatcher {
    query;
    batch;
    authors;
    concurrent;
    matches;
    pending = new Map();
    scheduled = false;
    active = 0;
    slots = [];
    constructor(query, batch = REFERENCE_BATCH, authors = REFERENCE_AUTHORS, concurrent = REFERENCE_QUERIES, matches = REFERENCE_MATCHES) {
        this.query = query;
        this.batch = batch;
        this.authors = authors;
        this.concurrent = concurrent;
        this.matches = matches;
    }
    /** One query, run when fewer than `concurrent` are in flight. A finished query hands its slot straight to the next waiting one, so no newcomer takes it between. */
    async limited(filter) {
        if (this.active >= this.concurrent)
            await new Promise((go) => this.slots.push(go));
        else
            this.active++;
        try {
            return await this.query(filter);
        }
        finally {
            const next = this.slots.shift();
            if (next)
                next();
            else
                this.active--;
        }
    }
    /** The event a reference names, or null. */
    resolve(ref) {
        const group = groupOf(ref);
        if (!group)
            return Promise.resolve(null);
        return new Promise((done) => {
            const list = this.pending.get(group);
            if (list)
                list.push({ ref, done });
            else
                this.pending.set(group, [{ ref, done }]);
            if (!this.scheduled) {
                this.scheduled = true;
                setTimeout(() => this.flush(), 0);
            }
        });
    }
    flush() {
        this.scheduled = false;
        const groups = this.pending;
        this.pending = new Map();
        for (const [group, waiting] of groups)
            void this.fetchGroup(group, waiting).catch(() => { for (const w of waiting)
                w.done(null); });
    }
    /** The waiting references cut into queries: at most `batch` ids or `d` values, at most `authors` authors, and at most `matches` addresses (authors times `d` values), each. */
    chunks(group, waiting) {
        const out = [];
        let chunk = [];
        const authors = new Set();
        const keys = new Set();
        for (const w of waiting) {
            const key = group === 'e' ? w.ref[1] : dOf(w.ref);
            const author = group === 'e' ? '' : authorOf(w.ref);
            const grows = (keys.has(key) ? 0 : 1);
            const more = group !== 'e' && !authors.has(author) ? 1 : 0;
            const a = authors.size + more;
            const k = keys.size + grows;
            if (chunk.length && (k > this.batch || a > this.authors || (group !== 'e' && a * k > this.matches))) {
                out.push(chunk);
                chunk = [];
                authors.clear();
                keys.clear();
            }
            chunk.push(w);
            keys.add(key);
            if (group !== 'e')
                authors.add(author);
        }
        if (chunk.length)
            out.push(chunk);
        return out;
    }
    async fetchGroup(group, waiting) {
        for (const chunk of this.chunks(group, waiting)) {
            let found = [];
            try {
                if (group === 'e') {
                    found = await this.limited({ ids: [...new Set(chunk.map((w) => w.ref[1]))] });
                }
                else {
                    const [, kind] = group.split('|');
                    found = await this.limited({ kinds: [Number(kind)], authors: [...new Set(chunk.map((w) => authorOf(w.ref)))], '#d': [...new Set(chunk.map((w) => dOf(w.ref)))] });
                }
            }
            catch {
                found = [];
            }
            for (const w of chunk)
                w.done(w.ref[0] === 'e' ? found.find((e) => e.id === w.ref[1]) ?? null : newestAt(found, w.ref));
        }
    }
}
//# sourceMappingURL=referenceBatch.js.map