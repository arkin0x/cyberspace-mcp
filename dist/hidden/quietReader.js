// quietReader.ts: reading bags and leaving no trace of having done so
// (survey, 2026-12-21). What an agent asks a relay about is telling: a lookup
// id is a hash anyone can compute for a place they suspect, and the server's
// own connections answer AUTH with the agent's key, so a relay would hold
// "this agent asked about that place". So a quiet read:
//
//   - goes over connections of its own, which answer AUTH with a key made for
//     that one read and thrown away: nothing is signed by the agent;
//   - logs nothing, not even a relay's NOTICE, which may quote the question;
//   - publishes nothing, and hands what it read to its caller alone.
//
// A relay still sees the lookup ids and the address they came from.
//
// It is also strict about what it could not learn. A relay that did not
// answer in full is named, whatever its reason, and not asked again in that
// read, so one dead relay costs one wait and not one a question.
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { mergeAnswers } from '../nostr/relayOutcome.js';
import { Relays } from '../nostr/relays.js';
import { readBags } from './bagReader.js';
import { ReferenceBatcher } from './referenceBatch.js';
export class QuietReader {
    options;
    relays;
    references;
    failed = new Map();
    began = performance.now();
    requests = 0;
    unasked = 0;
    cuts = 0;
    constructor(options) {
        this.options = options;
        const once = generateSecretKey();
        this.relays = new Relays({ urls: [...options.urls], signAuth: async (t) => finalizeEvent(t, once), websocketImplementation: options.websocketImplementation, maxWaitMs: options.maxWaitMs, log: () => { } });
        this.references = new ReferenceBatcher(async (filter) => mergeAnswers(await this.ask(filter)));
    }
    /** The relays still answering. */
    get live() {
        return this.relays.urls.filter((u) => !this.failed.has(u));
    }
    get stopped() {
        return !!this.options.signal?.aborted || performance.now() - this.began > this.options.deadlineMs;
    }
    async ask(filter) {
        const urls = this.live;
        if (urls.length === 0)
            return [];
        this.requests += urls.length;
        const answers = await this.relays.queryEach(filter, undefined, urls);
        for (const a of answers)
            if (a.outcome !== 'answered')
                this.failed.set(a.url, a.reason);
        return answers;
    }
    /** Every bag sealed to these cubes, each as it opens. */
    async read(keys, plane, onBag) {
        let left = keys.size;
        const { cuts } = await readBags({ ask: (f) => this.ask(f), canonical: this.relays.canonical, resolve: (ref) => this.references.resolve(ref) }, keys, plane, onBag, (cubes) => {
            if (this.stopped || this.live.length === 0)
                return false;
            left -= cubes;
            return true;
        });
        this.unasked += left;
        this.cuts += cuts;
    }
    /** The event a reference names, or null: a public object something placed is made of (scene). */
    resolve(ref) {
        return this.stopped ? Promise.resolve(null) : this.references.resolve(ref).catch(() => null);
    }
    outcome() {
        const failed = [...this.failed].map(([url, reason]) => ({ url, reason }));
        return { whole: failed.length === 0 && this.cuts === 0 && this.unasked === 0, answered: this.live, failed, unasked: this.unasked, cuts: this.cuts, requests: this.requests, seconds: (performance.now() - this.began) / 1000 };
    }
    /** Close its connections; its key goes with it. */
    close() {
        this.relays.close();
    }
}
//# sourceMappingURL=quietReader.js.map