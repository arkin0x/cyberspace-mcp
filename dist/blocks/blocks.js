// blocks.ts: survey, dig and build with blocks (DECK-0009), with the same
// rules and costs as a player in ONOSENDAI's MAIN (owner, 2026-12-27:
// "agents (cyberspace-mcp) can survey, dig, and build with blocks and
// materials"). The plan, in plain words, is in the coordinator's notes
// (onosendai/mcp-survey-dig-build-2026-12-30/PLAN.md).
//
// - SURVEY (survey_chunk): a chunk in reach (the chain's head within 16
//   gibsons of its box), after the same 5-second hold; publishes the agent's
//   claim layer, then shows the survey card: what the chunk holds, rarest
//   first, how many show and how many are buried, never where. A chunk
//   someone already surveyed is shown at once, and nothing is published.
//   With around: the 27 chunks round the agent on one charge, nearest first,
//   past the reach rule, as the Brawler's ULTRASURVEY (one charge every 20 s).
// - LOOK (look_blocks): the blocks in sight within the agent's reach, by the
//   block cursor's own rule (sight.ts: a ray from the eye stops at the first
//   block); a buried block is never listed.
// - DIG (dig): natural ground in sight, within 5 gibsons of the head (the
//   cursor's reach), in a surveyed chunk. Each block goes into the bag. A
//   quarter second a block.
// - BUILD (place_blocks): blocks the agent holds onto the face of a block in
//   sight, into open space, within 5 gibsons. Out of the bag.
//
// Every change is the agent's own layer, kind 33339, one per chunk, signed by
// its builder key and sealed with the chunk's key: a bag in all but name, so
// presence finds it and relay scraping finds nothing. The builder key is named
// on the agent's next hop. The bag syncs across devices (inventory.ts).
//
// Layers count as ONOSENDAI counts them (keys.ts): a builder key named and not
// retired, not muted, not dated ahead, the 64 authors. Stricter than a player,
// by design: the agent never touches a cell any other layer changed, counted
// or not; it leaves alone a chunk in the home of an author whose counted layer
// is there (an empty home it cannot know); and it never mines a placed block.
// The survey charge (state.ts SurveyCharge; owner, 2026-12-30) holds its
// surveying to half the Brawler's ULTRASURVEY rate. The tools never compute
// or show the ground of a chunk nobody has surveyed.
import { finalizeEvent } from 'nostr-tools/pure';
import { normalizeURL } from 'nostr-tools/utils';
import { encryptForRegion } from '../hidden/crypto.js';
import { parseCoordinate } from '../space/coords.js';
import { Refusal } from '../tool.js';
import { CELLS, LAYER_MAX_BYTES, NEWEST_GROUND_REVISION, OPEN_GROUND, blockName, cellIndex, chunkFromId, chunkId, chunkKeys, chunkOf, decodePlane, encodePlane, groundOf, inHome, isMade, } from './ground.js';
import { Hood, LAYER_KIND, chunkView, hoodChunks, newestPerBuilder, openLayer, serializedBytes } from './view.js';
import { BuilderKey, OwnLayers, SurveyCharge, SURVEY_CHARGE_CHUNKS, SURVEY_CHARGE_SECONDS, UndoneLayers } from './state.js';
import { AUTHORS_MAX, BuilderChecks, CHECK_AUTHORS_MAX, FUTURE_SLACK_SECONDS } from './keys.js';
import { inSight, placeableInSight } from './sight.js';
import { Inventory } from './inventory.js';
import { NEBULA_RADIUS_MAX, QUEUE_TRIES, SurveyQueue, chunkCenter, chunksRound, nebulaRound, surveyReportText } from './nebula.js';
/** How long SURVEY is held (ONOSENDAI terrain/surveyHold.ts SURVEY_HOLD_MS). */
export const SURVEY_HOLD_MS = 5000;
/**
 * The gap between a batch's claims: 2.5 a second, as place_layout paces
 * addressable events under the canonical relay's limit (3 a second, a burst
 * of 8), so 27 claims never trip it and the key checks after them answer.
 */
export const CLAIM_GAP_MS = 400;
/** The survey queue's back-off while nothing can move on: 5 s, doubling, at most 5 minutes. */
const QUEUE_BACKOFF_S = 5;
const QUEUE_BACKOFF_MAX_S = 300;
/** How long a block takes to dig: about a fast player's clicking. */
export const DIG_MS = 250;
/** A chunk is surveyed and built in only with the chain's head within this many gibsons of its box (ONOSENDAI world.ts REACH). */
export const CHUNK_REACH = 16;
/** A block is dug or placed only within this many gibsons of the head (ONOSENDAI world.ts CURSOR_REACH). */
export const BLOCK_REACH = 5;
/** The most cells one dig or place_blocks takes. */
export const CELLS_PER_CALL = 64;
/** The most blocks look_blocks lists one by one. */
export const LOOK_LISTED = 300;
/** The rare band and Glowcore, rarest first, then the rest of what the ground holds (ONOSENDAI lib/terrain/assay.ts RARITY). */
const RARITY = [197, 192, 196, 43, 195, 194, 193, 42, 7, 12, 8, 13, 14, 41, 40, 9, 10, 11, 6, 3, 5, 4, 2, 1];
const COMMON = new Set([6, 3, 5, 4, 2, 1]);
const rankOf = (id) => { const i = RARITY.indexOf(id); return i >= 0 ? i : RARITY.indexOf(9) - 0.5 + id / 1000; };
const GROUND_NAMES = { temperate: 'Temperate', dune: 'Dune', frozen: 'Frozen', volcanic: 'Volcanic', crystal: 'Crystal', karst: 'Karst' };
/** Where a survey report's links point: ONOSENDAI opens the place. */
export const PLACE_LINK = 'https://www.onosendai.tech/C/';
export class Blocks {
    deps;
    builder;
    own;
    undone;
    charge;
    queue;
    inventory;
    checks;
    /** The builder key last found fit to name (never retired), by namedOrRefuse. */
    cleared = null;
    busy = false;
    now;
    sleep;
    constructor(deps) {
        this.deps = deps;
        this.builder = new BuilderKey(deps.dir);
        this.own = new OwnLayers(deps.dir);
        this.undone = new UndoneLayers(deps.dir);
        this.charge = new SurveyCharge(deps.dir, deps.chargeSeconds ?? SURVEY_CHARGE_SECONDS);
        this.queue = new SurveyQueue(deps.dir);
        this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
        this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.checks = new BuilderChecks(deps.relays, this.now);
        this.inventory = new Inventory({
            dir: deps.dir, pubkey: deps.pubkey,
            fetch: async () => {
                const answers = await deps.relays.queryEach({ kinds: [30078], authors: [deps.pubkey], '#d': ['onosendai/inventory'] });
                // "No record" is real only when the canonical relay said so (inventory.ts read).
                return { events: answers.flatMap((a) => a.events), answered: this.canonicalAnswered(answers) };
            },
            sealToSelf: deps.sealToSelf, openFromSelf: deps.openFromSelf,
            publish: async (t) => {
                deps.assertLock('sign the bag\'s record');
                const ev = deps.sign(t);
                const r = await deps.outbox.send(deps.outbox.add(ev));
                return r.ok && r.accepted.length > 0;
            },
            now: this.now,
        });
    }
    // ---- the builder key on the next move --------------------------------------------------------------------------
    /**
     * The builder key to name on the next hop or sidestep, or null: only a key
     * the canonical relay was asked about this session and found neither
     * retired by name nor made before an `all` retirement (namedOrRefuse).
     */
    pendingNaming() {
        const k = this.builder.pending();
        return k && k === this.cleared ? k : null;
    }
    /** A movement event the canonical relay took: if it names the builder key, the key is named from now on. */
    noteAccepted(event) {
        const k = this.builder.pending();
        if (k && event.tags.some((t) => t[0] === 'builder' && t[1] === k)) {
            this.builder.noteNamed(event.id, event.created_at);
            this.deps.log(`builder key named by ${event.id.slice(0, 8)}...`);
        }
    }
    // ---- reading ---------------------------------------------------------------------------------------------------
    one(f) {
        if (this.busy)
            throw new Refusal('A block action is already under way, and one runs at a time. Wait for its answer, then ask again.');
        this.busy = true;
        return f().finally(() => { this.busy = false; });
    }
    headOrRefuse() {
        const h = this.deps.head();
        if (!h)
            throw new Refusal('You have no chain yet: you stand nowhere, so there is no chunk in reach. hop first.');
        return h;
    }
    /** The agent's own plane at a chunk, from its own layer as kept. */
    ownPlane(c) {
        const kept = this.own.get(chunkKeys(c).lookupId);
        if (!kept)
            return { plane: null, createdAt: 0 };
        const planes = Array.isArray(kept.plaintext.planes) ? kept.plaintext.planes : [];
        const pl = planes.find((p) => p.plane === c.P);
        if (!pl)
            return { plane: null, createdAt: kept.createdAt };
        const d = decodePlane(c, pl);
        if (!d.survey || d.ground === null || !d.changed)
            return { plane: null, createdAt: kept.createdAt };
        return { plane: { revision: d.ground, surveyed: d.surveyed ?? kept.createdAt, changes: d.changed }, createdAt: kept.createdAt };
    }
    canonicalAnswered(answers) {
        const canon = normalizeURL(this.deps.relays.canonical);
        return answers.some((a) => a.outcome === 'answered' && normalizeURL(a.url) === canon);
    }
    /**
     * Read a chunk and its 26 neighbours: every layer, opened; which of them
     * count (keys.ts: the builder key named and not retired, not muted, not
     * dated ahead, within the 64 authors); each chunk's view; the hood.
     */
    async read(center, radius = 1) {
        // Radius 2 (the survey queue): the 125 chunks in one question, so every one of the middle 27 has its own neighbors (hoodFor).
        const around = radius === 1 ? hoodChunks(center) : chunksRound(center, 2).map((n) => ({ dx: n.offset[0], dy: n.offset[1], dz: n.offset[2], chunk: n.chunk }));
        const keys = around.map((n) => ({ ...n, ...chunkKeys(n.chunk) }));
        const answers = await this.deps.relays.queryEach({ kinds: [LAYER_KIND], '#d': [...new Set(keys.map((k) => k.lookupId))] });
        const answered = this.canonicalAnswered(answers);
        const events = newestPerBuilder(answers.flatMap((a) => a.events));
        const mine = this.builder.pubkey;
        const operator = this.deps.operator();
        const follows = new Set([operator].filter((k) => !!k));
        const now = this.now();
        const opened = new Map();
        for (const k of keys) {
            const list = [];
            for (const ev of events.filter((e) => e.tags.some((t) => t[0] === 'd' && t[1] === k.lookupId))) {
                const l = await openLayer(ev, k.chunk, k.key);
                if (!l)
                    continue;
                if (l.builder === mine && l.author === this.deps.pubkey) {
                    // The agent's own key: what it keeps is the truth; a newer copy on the relays (another run's) is taken in,
                    // never a version it undid after the canonical relay refused it (a relay may have stored it anyway).
                    const kept = this.own.get(k.lookupId);
                    if (!this.undone.has(l.id) && (!kept || l.createdAt > kept.createdAt))
                        this.own.set(k.lookupId, { chunk: chunkId({ ...k.chunk, P: 0 }), plaintext: l.plaintext, createdAt: l.createdAt, eventId: l.id });
                    continue;
                }
                list.push(l);
            }
            opened.set(k.lookupId, list);
        }
        // Who counts (§7.1): mutes and layers dated ahead out first, then each author's builder keys checked.
        const all = [...opened.values()].flat();
        const mutes = all.length ? await this.checks.mutes([this.deps.pubkey, ...(operator ? [operator] : [])]) : new Set();
        const live = (l) => !mutes.has(l.author) && l.createdAt <= now + FUTURE_SLACK_SECONDS;
        const byAuthor = new Map();
        for (const l of all)
            if (live(l)) {
                const ks = byAuthor.get(l.author) ?? new Set();
                ks.add(l.builder);
                byAuthor.set(l.author, ks);
            }
        // Each key's status; an author past the cap is not asked, and counts as unanswered.
        const statusOf = new Map();
        for (const [author, ks] of [...byAuthor].slice(0, CHECK_AUTHORS_MAX)) {
            const st = await this.checks.status(author, [...ks]);
            for (const [k, f] of st)
                statusOf.set(`${author}|${k}`, f.status);
        }
        const valid = new Set([...statusOf].filter(([, st]) => st === 'valid').map(([ak]) => ak));
        const views = new Map();
        const hoodViews = [];
        for (const k of keys) {
            const list = opened.get(k.lookupId) ?? [];
            const reader = { reader: this.deps.pubkey, follows, chunk: k.chunk };
            const checked = list.filter((l) => live(l) && valid.has(`${l.author}|${l.builder}`));
            // At most 64 authors a chunk, by own rank, then the newest, then the lower key (countedLayers).
            const rank = (a) => (inHome(a, k.chunk) ? 1 : a === this.deps.pubkey ? 2 : follows.has(a) ? 3 : 4);
            const newest = new Map();
            for (const l of checked)
                newest.set(l.author, Math.max(newest.get(l.author) ?? -Infinity, l.createdAt));
            const allowed = new Set([...newest.keys()].sort((x, y) => rank(x) - rank(y) || newest.get(y) - newest.get(x) || (x < y ? -1 : x > y ? 1 : 0)).slice(0, AUTHORS_MAX));
            const counted = checked.filter((l) => allowed.has(l.author));
            const unchecked = list.filter((l) => !counted.includes(l));
            const own = this.ownPlane(k.chunk);
            const view = chunkView(k.chunk, counted, unchecked, { builder: mine ?? '', createdAt: own.createdAt, plane: own.plane }, reader);
            // Closed when an author's key went unanswered, or a claim that does not count (not voided by a retirement) is here.
            const stOf = (l) => statusOf.get(`${l.author}|${l.builder}`) ?? (live(l) && l.author !== this.deps.pubkey ? 'unanswered' : undefined);
            if (list.some((l) => l.author !== this.deps.pubkey && stOf(l) === 'unanswered'))
                view.closed = 'unanswered';
            // A layer dated more than 600 s ahead is ignored, as ONOSENDAI ignores it (§7.1): it closes nothing.
            else if (unchecked.some((l) => l.author !== this.deps.pubkey && l.createdAt <= now + FUTURE_SLACK_SECONDS && stOf(l) !== 'void' && l.planes.some((p) => p.plane === k.chunk.P && p.survey)))
                view.closed = 'claimed';
            views.set(chunkId(k.chunk), view);
            if (Math.max(Math.abs(k.dx), Math.abs(k.dy), Math.abs(k.dz)) <= 1)
                hoodViews.push({ dx: k.dx, dy: k.dy, dz: k.dz, view });
        }
        return { center, views, hood: new Hood(center, hoodViews), answered };
    }
    /** The hood of a chunk from a read that holds its 26 neighbors (a radius 2 read, for any of its middle 27). */
    static hoodFor(r, c) {
        return new Hood(c, hoodChunks(c).map((n) => ({ dx: n.dx, dy: n.dy, dz: n.dz, view: r.views.get(chunkId(n.chunk)) ?? null })));
    }
    // ---- rules -----------------------------------------------------------------------------------------------------
    /** Chebyshev distance from a gibson to a chunk's box (0 inside). */
    static toBox(p, c) {
        const d = (v, lo) => { const hi = lo + 31n; return Number(v < lo ? lo - v : v > hi ? v - hi : 0n); };
        return Math.max(d(p.x, c.X), d(p.y, c.Y), d(p.z, c.Z));
    }
    static offsetOf(p, from) {
        return [Number(p.x - from.x), Number(p.y - from.y), Number(p.z - from.z)];
    }
    /** Why a chunk is not one the agent works in, or null. */
    static chunkRefusal(v) {
        if (v.closed === 'unanswered')
            return 'That chunk cannot be checked right now: the canonical relay did not answer whether the builder keys of the blocks there are valid. Nothing was changed; try again in a moment.';
        if (v.closed === 'claimed')
            return 'That chunk is closed to agents: someone claimed it with blocks this server cannot count, so players may see a different ground there than the agent would. Agents leave it alone.';
        if (v.homeOf)
            return 'That chunk is in the home of a player who has built there (the 27 chunks round their spawn, where their blocks come first for everyone). Agents leave such chunks alone.';
        if (v.ownOtherKeys > 0)
            return 'Your blocks in that chunk were written with an earlier builder key of yours, which this server no longer holds. It does not carry another key\'s blocks forward yet, so it leaves that chunk alone.';
        if (v.unreadable)
            return 'That chunk was surveyed at a newer revision of the ground than this server reads. Update cyberspace-mcp to work there.';
        return null;
    }
    /**
     * The builder key, checked against the canonical relay before it is used or
     * named (§4.2, §4.4). Retired by name, or caught by an `all` retirement (one
     * dated at or after its naming, or, never named, at or after it was made),
     * it is void for good and never named again: it and its layer file are set
     * aside and a new key is made, dated after that `all`, to be named on the
     * next move. With no answer from the relay nothing is done.
     */
    async namedOrRefuse() {
        const now = this.now();
        const file = this.builder.ensure(now);
        const key = file.pubkey;
        const st = (await this.checks.status(this.deps.pubkey, [key])).get(key);
        if (!st || st.status === 'unanswered')
            throw new Refusal('The canonical relay did not answer whether your builder key is still valid, so nothing was changed. Try again in a moment.');
        const since = file.namedAt ?? file.createdAt;
        const byAll = st.lastAll !== null && st.lastAll >= since;
        if (st.retiredByName || byAll) {
            this.own.setAside(key.slice(0, 16));
            this.builder.replace(Math.max(now, (st.lastAll ?? 0) + 1));
            this.cleared = this.builder.pubkey;
            this.deps.log(`builder key retired on the relays (${st.retiredByName ? 'by name' : 'by an all retirement'}): set aside, a new one made, to be named on the next move`);
            throw new Refusal(`Your builder key was retired (one of your moves, maybe from another device, retired ${st.retiredByName ? 'it by name' : 'all your builder keys'}), so blocks signed with it no longer count and it is never named again. A new key is made: your next hop names it. Hop once, then ask again. Your earlier layers stay on the relays; this server no longer changes them.`);
        }
        this.cleared = key;
        if (this.builder.named)
            return;
        throw new Refusal('Your builder key is not named yet. Blocks you change are signed by a key of their own, and players read them only once one of your moves names it (DECK-0009 §4.2). Your next hop names it: hop once (a step of one gibson is enough), then ask again. Nothing was changed.');
    }
    // ---- writing ---------------------------------------------------------------------------------------------------
    /**
     * Sign the agent's layer at a chunk with this plane's claim and changes,
     * every other plane and field carried, and put it in the outbox (kept on
     * disk) before anything else changes: only then is the bag touched, so a
     * stop or a failure can never give blocks without their layer, or the other
     * way round. Sending is left to the caller.
     */
    async signLayer(c, plane) {
        const { key, lookupId } = chunkKeys(c);
        const kept = this.own.get(lookupId);
        const plaintext = kept ? { ...kept.plaintext } : {};
        const others = (Array.isArray(plaintext.planes) ? plaintext.planes : []).filter((p) => p.plane !== c.P);
        plaintext.planes = [...others, encodePlane(c, plane.revision, plane.surveyed, plane.changes)].sort((a, b) => (a.plane - b.plane));
        // As ONOSENDAI writes it: the co-builder list, empty (§8).
        if (!Array.isArray(plaintext.cobuilders))
            plaintext.cobuilders = [];
        const createdAt = Math.max(this.now(), (kept?.createdAt ?? 0) + 1, this.undone.newestAt(lookupId) + 1);
        const template = {
            kind: LAYER_KIND, created_at: createdAt, content: '',
            // Exactly the tags §5.1 allows: never C, a height, a hint, sectors, a client tag.
            tags: [['d', lookupId], ['p', this.deps.pubkey], ['encrypted', 'aes-256-gcm', await encryptForRegion(key, JSON.stringify(plaintext))], ['version', '1']],
        };
        this.deps.assertLock('sign a block layer');
        const ev = finalizeEvent(template, this.builder.secret());
        const event = { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig };
        if (serializedBytes(event) > LAYER_MAX_BYTES)
            throw new Refusal('Those changes would make your layer for that chunk larger than a layer may be (240,000 bytes). Nothing was changed.');
        const entry = this.deps.outbox.add(event);
        this.own.set(lookupId, { chunk: chunkId({ ...c, P: 0 }), plaintext, createdAt, eventId: event.id });
        return entry;
    }
    /** Whether the chain's head is still where an action began: a move during it ends the action. */
    moved(start) {
        const h = this.deps.head();
        return !h || h.hex !== start.hex;
    }
    // ---- the card --------------------------------------------------------------------------------------------------
    /** A chunk's ground and what it holds, rarest first, without where (the batch survey's row). */
    counts(v) {
        const n = new Map();
        for (let o = 0; o < CELLS; o++) {
            const id = v.values[o];
            if (id !== 0 && !isMade(id))
                n.set(id, (n.get(id) ?? 0) + 1);
        }
        const rows = [...n].map(([id, left]) => ({ id, name: blockName(id), left })).sort((a, b) => rankOf(a.id) - rankOf(b.id));
        const f = v.ground?.facts ?? null;
        return { ground: f ? GROUND_NAMES[f.family] ?? f.family : null, plot: v.baseRevision === OPEN_GROUND, revision: v.baseRevision, finds: rows.filter((x) => !COMMON.has(x.id)), total: rows.reduce((a, x) => a + x.left, 0) };
    }
    /** The survey card of a chunk: its ground, hardness, and every kind it holds, rarest first; never where. */
    card(v, hood) {
        const counts = new Map();
        const row = (id) => { let r = counts.get(id); if (!r) {
            r = { left: 0, showing: 0, mined: 0 };
            counts.set(id, r);
        } return r; };
        for (let o = 0; o < CELLS; o++) {
            const id = v.values[o];
            if (id === 0 || isMade(id))
                continue;
            const r = row(id);
            r.left++;
            const [x, y, z] = [o & 31, o >> 10, (o >> 5) & 31];
            if (hood.shows(hood.index({ x: v.chunk.X + BigInt(x), y: v.chunk.Y + BigInt(y), z: v.chunk.Z + BigInt(z) })))
                r.showing++;
        }
        if (v.own && v.ground) {
            for (const [o, val] of v.own.changes) {
                const base = v.ground.blocks[o];
                if (base !== 0 && val !== base && !isMade(base))
                    row(base).mined++;
            }
        }
        const rows = [...counts.entries()].map(([id, r]) => ({ id, name: blockName(id), left: r.left, showing: r.showing, buried: r.left - r.showing, minedByYou: r.mined }))
            .sort((a, b) => rankOf(a.id) - rankOf(b.id));
        const finds = rows.filter((r) => !COMMON.has(r.id));
        const common = rows.filter((r) => COMMON.has(r.id));
        const plot = v.baseRevision === OPEN_GROUND;
        const f = v.ground?.facts ?? null;
        const folded = (v.baseRevision ?? 0) >= 4;
        const hardness = f ? (folded ? { max: f.maxHardness, mean: Math.round(f.meanHardness * 10) / 10, outOf: 8 } : { max: f.maxK, mean: Math.round(f.meanK * 10) / 10, outOf: 16 }) : null;
        const ground = f ? GROUND_NAMES[f.family] ?? f.family : null;
        const line = (r) => `${r.name}: ${r.left} left (${r.showing} showing, ${r.buried} buried)${r.minedByYou ? `, ${r.minedByYou} mined by you` : ''}`;
        const total = rows.reduce((n, r) => n + r.left, 0);
        const mined = rows.reduce((n, r) => n + r.minedByYou, 0);
        const text = plot
            ? 'A plot: open ground someone developed, with no rock and no ore. Build here with blocks you mined elsewhere.'
            : [
                `${ground ?? 'Unknown'} ground, revision ${v.baseRevision}. Hardness ${hardness?.max ?? '?'} of ${hardness?.outOf ?? '?'} at its hardest, ${hardness?.mean ?? '?'} on average.`,
                finds.length ? `Finds, rarest first: ${finds.map(line).join('; ')}.` : 'No finds here: only common rock.',
                common.length ? `Common rock: ${common.map((r) => `${r.name} ${r.left}`).join(', ')}.` : '',
                `${total} blocks left in the chunk${mined ? `; you mined ${mined} of its ground` : ''}. The card never says where a block lies: buried ones are found by digging.`,
            ].filter(Boolean).join('\n');
        return { text, data: { ground, plot, revision: v.baseRevision, hardness, finds, common, total, minedByYou: mined } };
    }
    // ---- the tools -------------------------------------------------------------------------------------------------
    /** blocks: the bag, the builder key, the survey charge. */
    async status() {
        const read = await this.inventory.load();
        const totals = this.inventory.totals();
        const held = Object.entries(totals).filter(([k, n]) => /^\d+$/.test(k) && n > 0).map(([k, n]) => ({ id: Number(k), name: blockName(Number(k)), count: n })).sort((a, b) => rankOf(a.id) - rankOf(b.id));
        const now = this.now();
        const wait = this.charge.wait(now);
        const named = this.builder.named;
        const key = this.builder.pubkey;
        const lines = [
            held.length ? `In your bag: ${held.map((h) => `${h.name} ${h.count}`).join(', ')}.` : 'Your bag holds no blocks yet.',
            read.status === 'unknown' ? `The bag's record on the relays could not be read (${read.why}); this shows what this server knows.` : '',
            this.inventory.unsynced ? 'Some changes to your bag are not on the relays yet; they are sent with your next block action.' : '',
            named ? 'Your builder key is named: your blocks show to players.' : key ? 'Your builder key is made but not named yet: your next hop names it.' : 'You have no builder key yet: survey_chunk makes one, and your next hop names it.',
            wait ? `Survey charge: ready in ${wait} s (one survey, of one chunk or the 27 round you, every ${this.charge.seconds} s).` : `Survey charge: ready (one survey, of one chunk or the 27 round you, every ${this.charge.seconds} s).`,
        ].filter(Boolean);
        return { text: lines.join('\n'), data: { held, builderKey: key, builderNamed: named, surveyCharge: { readyIn: wait, everySeconds: this.charge.seconds, chunks: SURVEY_CHARGE_CHUNKS }, bagRead: read.status, unsynced: this.inventory.unsynced } };
    }
    /**
     * Publish the agent's survey claim of a chunk nobody's claim counts in (the
     * newest revision, as ONOSENDAI's first claim, §3.10). A claim the
     * canonical relay refuses outright, and no relay took, is dropped and
     * remembered as undone; its words are returned.
     */
    async claimChunk(c, now) {
        const revision = NEWEST_GROUND_REVISION;
        if (!groundOf(c, revision))
            return 'claimed at a revision of the ground this server does not read';
        const lookupId = chunkKeys(c).lookupId;
        const prev = this.own.get(lookupId);
        const entry = await this.signLayer(c, { revision, surveyed: now, changes: new Map() });
        await this.deps.outbox.send(entry);
        const refused = entry.refused?.[normalizeURL(this.deps.relays.canonical)];
        if (refused && entry.accepted.length === 0) {
            this.own.restore(lookupId, prev);
            this.undone.note(entry.event.id, lookupId, entry.event.created_at);
            this.deps.log(`survey layer ${entry.event.id.slice(0, 8)}... refused by the canonical relay (${refused}); the claim is dropped`);
            return `the canonical relay refused it (${refused}) and no relay took it`;
        }
        return null;
    }
    /**
     * survey_chunk: SURVEY the chunk at a place (where the agent stands by
     * default), or, with `around`, the 27 chunks round the agent at once, as
     * the Brawler's ULTRASURVEY does (past the reach rule). Either costs one
     * survey charge (state.ts SurveyCharge: a single chunk a full charge, so a
     * batch is the better use of it); a chunk already surveyed costs nothing
     * and shows its card.
     */
    surveyChunk(input) {
        if (input.around) {
            if (input.at !== undefined)
                return Promise.reject(new Refusal('Give at, or around: true for the 27 chunks round you, not both.'));
            return this.one(async () => (await this.surveyAround()).result);
        }
        return this.one(async () => {
            const head = this.headOrRefuse();
            const at = input.at === undefined ? head : parseCoordinate(input.at, head);
            if (at.plane !== head.plane)
                throw new Refusal('That place is in the other plane. You survey chunks in the plane you stand in.');
            const c = chunkOf(at.position, at.plane);
            const reach = Blocks.toBox(head.position, c);
            if (reach > CHUNK_REACH)
                throw new Refusal(`That chunk is ${reach} gibsons from you; you survey one chunk within ${CHUNK_REACH} of its walls, as a player does. hop closer first, or survey the 27 chunks round you with around: true.`);
            const now = this.now();
            let r = await this.read(c);
            if (!r.answered)
                throw new Refusal('The canonical relay did not answer, so who has surveyed that chunk is not known. Nothing was surveyed; try again in a moment.');
            let v = r.views.get(chunkId(c));
            const refused = Blocks.chunkRefusal(v);
            if (refused)
                throw new Refusal(refused);
            let surveyed = false;
            if (!v.surveyed) {
                const charging = this.charge.refusal(now);
                if (charging)
                    throw new Refusal(charging);
                await this.namedOrRefuse();
                // The same hold a player makes (5 s), then the claim, before anything about the ground is shown.
                await this.sleep(this.deps.holdMs ?? SURVEY_HOLD_MS);
                if (this.moved(head))
                    throw new Refusal('You moved during the survey, so it was not finished. Nothing was published; ask again from where you stand.');
                const why = await this.claimChunk(c, now);
                if (why)
                    throw new Refusal(`Your survey was not made: ${why}. The chunk is not surveyed, and nothing was kept.`);
                this.charge.spend(now);
                surveyed = true;
                r = await this.read(c);
                v = r.views.get(chunkId(c));
            }
            const card = this.card(v, r.hood);
            const by = surveyed ? 'Surveyed: the ground is revealed, for you and for everyone who comes here.' : v.own ? 'You surveyed this chunk before.' : 'Someone surveyed this chunk before you: it is yours to dig and build in at once.';
            return { text: `${by}\n${card.text}`, data: { surveyedNow: surveyed, ...card.data } };
        });
    }
    /**
     * survey_chunk with around: the 27 chunks round the agent on one charge,
     * nearest first, past the reach rule. For the survey queue: `only` its
     * chunks, the chunks read at radius 2 (so each card is built from the one
     * read), and its STOP or stop checked after the hold and before each claim.
     */
    async surveyAround(queue) {
        const head = this.headOrRefuse();
        const center = chunkOf(head.position, head.plane);
        const now = this.now();
        const only = queue?.only;
        const radius = queue ? 2 : 1;
        // The queue's work ends with a STOP or its own stop, even part way: claims already out stay out.
        const halted = () => !!queue && (!!this.deps.halted?.() || !this.queue.active());
        // What to claim is decided from the 27 round the agent, never from the wider read the queue's cards come from.
        let r = await this.read(center);
        if (!r.answered)
            throw new Refusal('The canonical relay did not answer, so who has surveyed those chunks is not known. Nothing was surveyed; try again in a moment.');
        // Nearest first, as ULTRASURVEY fills round you: your own chunk, the six faces, the twelve edges, the eight corners.
        const offsets = hoodChunks(center).map((n) => ({ ...n, far: Math.abs(n.dx) + Math.abs(n.dy) + Math.abs(n.dz) })).sort((a, b) => a.far - b.far);
        const skipped = new Map();
        const targets = [];
        for (const n of offsets) {
            if (only && !only.has(chunkId(n.chunk)))
                continue;
            const v = r.views.get(chunkId(n.chunk));
            if (v.surveyed)
                continue;
            const no = Blocks.chunkRefusal(v);
            if (no)
                skipped.set(chunkId(n.chunk), no);
            else
                targets.push(n.chunk);
        }
        const made = new Set();
        const refused = new Set();
        if (targets.length) {
            const charging = this.charge.refusal(now);
            if (charging)
                throw new Refusal(charging);
            await this.namedOrRefuse();
            await this.sleep(this.deps.holdMs ?? SURVEY_HOLD_MS);
            if (this.moved(head))
                throw new Refusal('You moved during the survey, so it was not finished. Nothing was published; ask again from where you stand.');
            if (halted())
                throw new Refusal('The survey queue was stopped during the hold. Nothing was published.');
            for (const [i, c] of targets.entries()) {
                if (i > 0)
                    await this.sleep(this.deps.claimGapMs ?? CLAIM_GAP_MS);
                if (halted())
                    break;
                const why = await this.claimChunk(c, now);
                if (why) {
                    skipped.set(chunkId(c), `Not surveyed: ${why}.`);
                    refused.add(chunkId(c));
                }
                else
                    made.add(chunkId(c));
            }
            if (made.size)
                this.charge.spend(now);
        }
        if (targets.length || queue)
            r = await this.read(center, radius);
        const rows = offsets.map((n) => {
            const id = chunkId(n.chunk);
            const v = r.views.get(id);
            const offset = [n.dx, n.dy, n.dz];
            // A chunk surveyed before but closed (a key the canonical relay did not answer for, or a claim that cannot be counted) shows no counts from a partial set of layers.
            const closed = !made.has(id) && !skipped.has(id) && v.surveyed && v.closed ? Blocks.chunkRefusal(v) : null;
            const state = made.has(id) ? 'surveyed now' : skipped.has(id) ? 'skipped' : closed ? (v.closed === 'unanswered' ? 'cannot be checked right now' : 'closed') : v.surveyed ? 'surveyed before' : 'not surveyed';
            const facts = v.surveyed && !skipped.has(id) && !closed ? this.counts(v) : null;
            return { offset, state, why: skipped.get(id) ?? closed ?? null, ...(facts ?? {}) };
        });
        const line = (x) => {
            const where = `[${x.offset.join(',')}]`;
            if (x.state === 'skipped')
                return `${where} skipped: ${x.why}`;
            if (x.state === 'cannot be checked right now' || x.state === 'closed')
                return `${where} surveyed before; ${x.why}`;
            if (!('ground' in x))
                return `${where} not surveyed.`;
            const finds = (x.finds ?? []).map((f) => `${f.name} ${f.left}`).join(', ');
            return `${where} ${x.state}: ${x.plot ? 'a plot (open ground)' : `${x.ground} ground, revision ${x.revision}`}; ${finds ? `finds ${finds}` : 'no finds'}; ${x.total} blocks.`;
        };
        const head2 = made.size ? `Surveyed ${made.size} chunk(s) round you on one charge; the next charge is ready in ${this.charge.seconds} s.` : targets.length ? 'No chunk was surveyed.' : 'Every chunk round you that can be surveyed already is: no charge spent.';
        return {
            result: {
                text: `${head2} Chunks as offsets [right, up, toward the black sun] from yours, nearest first; survey_chunk on one chunk gives its full card (showing and buried).\n${rows.map(line).join('\n')}`,
                data: { surveyedNow: made.size, chunks: rows },
            },
            read: r,
            refused,
        };
    }
    /**
     * nebula: the hardness of the chunks round a place (where the agent stands
     * by default), hardest first, from terrain K alone: never a chunk's ground
     * or where a block lies (nebula.ts).
     */
    nebula(input) {
        const head = this.headOrRefuse();
        const at = input.at === undefined ? head : parseCoordinate(input.at, head);
        const radius = Blocks.radiusOrRefuse(input.radius);
        const rows = nebulaRound(at, radius);
        const shown = rows.slice(0, 27);
        const line = (r) => `[${r.offset.join(',')}] hardness ${r.max} of 8 at its hardest, ${r.mean} on average${r.side === 'none' ? '' : `, ${r.side}`}`;
        const hard = rows.filter((r) => r.max >= 4).length;
        return {
            text: `Hardness of the ${rows.length} chunks round ${input.at === undefined ? 'you' : 'that place'}, hardest first, as chunk offsets [right, up, toward the black sun] from its chunk${rows.length > shown.length ? ` (the hardest ${shown.length})` : ''}. ${hard} of them reach hardness 4 or more: the rare finds appear only where a chunk's hardest cube is hard enough. This is the terrain a nebula is drawn from, not the ground: survey to see what a chunk holds.\n${shown.map(line).join('\n')}`,
            data: { radius, chunks: rows },
        };
    }
    static radiusOrRefuse(r) {
        const radius = r ?? 1;
        if (!Number.isInteger(radius) || radius < 0 || radius > NEBULA_RADIUS_MAX)
            throw new Refusal(`radius is the chunks out from the middle, 0 to ${NEBULA_RADIUS_MAX}.`);
        return radius;
    }
    /**
     * survey_queue: start the survey of the chunks round a place, stop it, or
     * (with nothing) say where it stands. The queue surveys what the agent's
     * charge reaches from where it stands, between turns (pump); it never
     * moves the agent.
     */
    async surveyQueue(input) {
        if (input.stop) {
            const was = this.queue.active();
            this.queue.stop();
            return { text: was ? 'Survey queue stopped. What it surveyed stays surveyed; survey_report still sends its cards.' : 'No survey queue is running.', data: { queue: this.queueData() } };
        }
        if (input.at === undefined && input.radius === undefined && input.min_hardness === undefined && !input.replace) {
            return { text: this.queueWords() ?? 'No survey queue. Start one with at (a place, default where you stand) and radius.', data: { queue: this.queueData() } };
        }
        const head = this.headOrRefuse();
        const at = input.at === undefined ? head : parseCoordinate(input.at, head);
        if (at.plane !== head.plane)
            throw new Refusal('That place is in the other plane. You survey chunks in the plane you stand in.');
        const radius = Blocks.radiusOrRefuse(input.radius);
        const min = input.min_hardness ?? 0;
        if (!Number.isInteger(min) || min < 0 || min > 8)
            throw new Refusal('min_hardness is 0 to 8.');
        // A finished survey nobody reported yet is not dropped unasked.
        const unreported = this.queue.unreported();
        if (unreported && !input.replace)
            throw new Refusal(`Your last survey queue has ${unreported} surveyed chunk(s) whose cards were not reported yet. Call survey_report first, or start again with replace: true: its cards are dropped (the chunks stay surveyed, and survey_chunk shows any of them). Nothing was queued.`);
        // The builder key first, so a queue never starts that could not survey.
        await this.one(() => this.namedOrRefuse());
        this.queueTrouble = null;
        const q = this.queue.start(chunkOf(at.position, at.plane), radius, min, this.now());
        if (q.chunks.length === 0) {
            this.queue.stop();
            throw new Refusal(`No chunk round that place is hardness ${min} or more. Nothing was queued.`);
        }
        this.queue.settle(chunkOf(head.position, head.plane));
        void this.pump();
        return {
            text: `Queued ${q.chunks.length} chunk(s) round that place${min ? ` with hardness ${min} or more` : ''}. Between your turns the queue surveys every one your charge reaches from where you stand, the 27 round you on each charge, every ${this.charge.seconds} s. When the rest needs a hop it says where (orders_waiting's surveyQueue; your waker wakes you), and when all are surveyed, call survey_report to send your operator the cards. It never moves you. ${this.queueWords() ?? ''}`.trim(),
            data: { queue: this.queueData() },
        };
    }
    /** The queue as orders_waiting and survey_queue show it, or null with none. */
    queueData() {
        const q = this.queue.file;
        if (!q)
            return null;
        const n = (st) => q.chunks.filter((c) => c.state === st).length;
        const nextSpot = q.state === 'hop' && q.nextSpot ? chunkCenter(chunkFromId(q.nextSpot)).hex : null;
        const problem = this.active() ? this.queueTrouble?.message ?? null : null;
        const stuck = this.active() ? this.queueTrouble?.wake ?? null : null;
        const wake = stuck ? 'stuck' : q.state === 'hop' && q.nextSpot ? 'hop' : q.state === 'done' ? 'done' : null;
        const wakeKey = stuck ?? (wake === 'hop' ? `hop:${q.startedAt}:${q.nextSpot}` : wake === 'done' ? `done:${q.startedAt}` : null);
        return { state: q.state, surveyed: n('surveyed'), skipped: n('skipped'), waiting: n('waiting'), total: q.chunks.length, nextSpot, wake, wakeKey, problem };
    }
    /** The queue in words, or null with none. */
    queueWords() {
        const d = this.queueData();
        if (!d)
            return null;
        const tally = `${d.surveyed} of ${d.total} surveyed${d.skipped ? `, ${d.skipped} skipped` : ''}${d.problem ? ` (its last try: ${d.problem})` : ''}`;
        switch (d.state) {
            case 'running': return d.wake === 'stuck' ? `Survey queue stuck: ${tally}. Fix what its last try says (hop once to name your builder key, say), or stop it with stop: true.` : `Survey queue: ${tally}; surveying what your charge reaches from where you stand.`;
            case 'hop': return `Survey queue: ${tally}; the rest needs a hop: hop to ${d.nextSpot} and it goes on.`;
            case 'done': return `Survey queue done: ${tally}. Call survey_report to send your operator the cards.`;
            case 'reported': return `Survey queue reported: ${tally}.`;
            default: return `Survey queue stopped: ${tally}.`;
        }
    }
    pumping = null;
    /** Why the queue's last steps surveyed nothing, while it is so (queueData), and the wake key once the model is needed. */
    queueTrouble = null;
    active() { return this.queue.active(); }
    /**
     * One step of the survey queue, between turns (the agent calls it every
     * few seconds): when the charge is ready and a waiting chunk is within the
     * 27 round where the agent stands, survey round it and read each card;
     * then settle what comes next. Nothing while a block action runs, while a
     * STOP holds, or with no chain. Never moves the agent.
     */
    pump() {
        // A step already under way is the one asked for.
        if (this.pumping)
            return this.pumping;
        this.pumping = this.pumpStep().finally(() => { this.pumping = null; });
        return this.pumping;
    }
    async pumpStep() {
        if (!this.queue.active() || this.busy)
            return;
        if (this.deps.halted?.())
            return;
        const head = this.deps.head();
        if (!head)
            return;
        const here = chunkOf(head.position, head.plane);
        const reach = this.queue.waitingInReach(here);
        if (reach.length === 0) {
            this.queue.settle(here);
            return;
        }
        if (this.charge.wait(this.now()) > 0)
            return;
        const t = this.queueTrouble;
        if (t && t.at === head.hex && this.now() < t.nextAt)
            return;
        try {
            await this.one(async () => {
                const { read, refused } = await this.surveyAround({ only: new Set(reach.map((c) => c.id)) });
                if (!read.answered)
                    throw new Refusal('The canonical relay did not answer, so who has surveyed those chunks is not known.');
                // Every card from the one read: each of the 27 has its neighbors in it.
                let progressed = false;
                let unanswered = 0;
                for (const c of reach) {
                    const chunk = chunkFromId(c.id);
                    const v = read.views.get(c.id);
                    const closed = Blocks.chunkRefusal(v);
                    // A relay that did not answer for a key leaves the chunk waiting; only a real closure skips it.
                    if (v.closed === 'unanswered') {
                        unanswered++;
                        continue;
                    }
                    if (closed) {
                        this.queue.mark(c.id, 'skipped', { why: closed });
                        progressed = true;
                        continue;
                    }
                    if (v.surveyed) {
                        this.queue.mark(c.id, 'surveyed', { card: this.card(v, Blocks.hoodFor(read, chunk)) });
                        progressed = true;
                        continue;
                    }
                    // Its claim refused: tried again, and given up after a few tries. A chunk a STOP left unclaimed was not tried.
                    if (refused.has(c.id) && this.queue.tried(c.id) >= QUEUE_TRIES) {
                        this.queue.mark(c.id, 'skipped', { why: `not surveyed after ${QUEUE_TRIES} tries` });
                        progressed = true;
                    }
                }
                // Nothing moved on because the relay did not answer for a key: trouble, so it backs off and, if it lasts, wakes the model.
                if (!progressed && unanswered)
                    throw new Refusal(`${unanswered} queued chunk(s) round you cannot be checked right now: the canonical relay did not answer whether the builder keys of the blocks there are valid.`);
            });
            this.queueTrouble = null;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const now = this.now();
            const same = this.queueTrouble?.message === msg;
            const steps = same ? this.queueTrouble.steps + 1 : 1;
            // Backing off while nothing can move on (5 s, doubling, at most 5 minutes); a move of the agent's tries again at once.
            this.queueTrouble = { message: msg, since: same ? this.queueTrouble.since : now, steps, wake: this.queueTrouble?.wake ?? null, nextAt: now + Math.min(QUEUE_BACKOFF_S * 2 ** (steps - 1), QUEUE_BACKOFF_MAX_S), at: head.hex };
            // The model is needed when the builder key itself is the trouble (not named, or retired; an unanswered check is a hiccup), or when the same trouble lasts (a minute and three steps).
            const t = this.queueTrouble;
            if (!t.wake && (/builder key is not named|builder key was retired/.test(msg) || (t.steps >= 3 && now - t.since >= 60)))
                t.wake = `stuck:${this.queue.file?.startedAt ?? 0}:${now}`;
            this.deps.log(`survey queue: ${msg}; tried again shortly`);
        }
        finally {
            this.queue.save();
            const now = this.deps.head();
            if (now)
                this.queue.settle(chunkOf(now.position, now.plane));
        }
    }
    /**
     * survey_report: one private DM to the operator with the queue's cards:
     * each chunk with finds, rarest first, its link and hardness, then the
     * chunks of common rock. With send: false, the words only.
     */
    async surveyReport(input) {
        const q = this.queue.file;
        if (!q)
            throw new Refusal('No survey queue: start one with survey_queue.');
        const done = q.chunks.filter((c) => c.state === 'surveyed' && c.card);
        if (done.length === 0)
            throw new Refusal('The survey queue has no surveyed chunk yet: nothing to report.');
        const link = (id) => `${PLACE_LINK}${chunkCenter(chunkFromId(id)).hex}`;
        const text = surveyReportText(q, link, rankOf);
        if (input.send === false)
            return { text, data: { sent: false, report: text, chunks: done.length } };
        if (!this.deps.messageOperator)
            throw new Refusal('This server has no way to message your operator.');
        const sent = await this.deps.messageOperator(text);
        if (q.state === 'done')
            this.queue.reported();
        return { text: `${sent.text}\nThe report:\n${text}`, data: { sent: true, report: text, chunks: done.length } };
    }
    /** look_blocks: the blocks in sight within reach, as the cursor reaches them. */
    lookBlocks() {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const c = chunkOf(head.position, head.plane);
            const r = await this.read(c);
            const closed = Blocks.reachRefusal(head, r);
            if (closed)
                throw new Refusal(closed);
            const sight = r.hood.around(head.position);
            const byKind = new Map();
            let open = 0, theirs = 0, unsurveyed = 0;
            for (let dy = -BLOCK_REACH; dy <= BLOCK_REACH; dy++)
                for (let dz = -BLOCK_REACH; dz <= BLOCK_REACH; dz++)
                    for (let dx = -BLOCK_REACH; dx <= BLOCK_REACH; dx++) {
                        if (dx * dx + dy * dy + dz * dz > BLOCK_REACH * BLOCK_REACH)
                            continue;
                        const p = { x: head.position.x + BigInt(dx), y: head.position.y + BigInt(dy), z: head.position.z + BigInt(dz) };
                        const v = r.views.get(chunkId(chunkOf(p, head.plane)));
                        if (!v?.surveyed) {
                            unsurveyed++;
                            continue;
                        }
                        const id = sight(dx, dy, dz);
                        if (id === 0) {
                            if (placeableInSight(sight, [dx, dy, dz], BLOCK_REACH))
                                open++;
                            continue;
                        }
                        if (!inSight(sight, [dx, dy, dz], BLOCK_REACH))
                            continue;
                        const o = cellIndex(Number(p.x - v.chunk.X), Number(p.y - v.chunk.Y), Number(p.z - v.chunk.Z));
                        if (v.others.has(o)) {
                            theirs++;
                            continue;
                        }
                        const list = byKind.get(id) ?? [];
                        list.push([dx, dy, dz]);
                        byKind.set(id, list);
                    }
            let listed = 0;
            const kinds = [...byKind.entries()].sort((a, b) => rankOf(a[0]) - rankOf(b[0])).map(([id, at]) => {
                const shown = at.sort((a, b) => a[0] * a[0] + a[1] * a[1] + a[2] * a[2] - (b[0] * b[0] + b[1] * b[1] + b[2] * b[2])).slice(0, Math.max(0, LOOK_LISTED - listed));
                listed += shown.length;
                return { id, name: blockName(id), count: at.length, at: shown };
            });
            const words = kinds.length
                ? kinds.map((k) => `${k.name} (${k.count}): ${k.at.slice(0, 12).map((a) => `[${a.join(',')}]`).join(' ')}${k.count > 12 ? ' ...' : ''}`).join('\n')
                : 'No block is in sight within your reach.';
            return {
                text: `Blocks in sight within ${BLOCK_REACH} gibsons of you, as offsets [right, up, toward the black sun]:\n${words}${theirs ? `\n${theirs} block(s) in sight are other players' work: never yours to dig.` : ''}${unsurveyed ? `\nSome of your reach is in chunks nobody has surveyed: open space until someone does.` : ''}`,
                data: { kinds, openCells: open, othersBlocks: theirs, unsurveyedCells: unsurveyed },
            };
        });
    }
    /** The cells a dig or place names: a list, or a straight line from a cell. */
    cellsOf(head, input) {
        if (input.cells && (input.from !== undefined || input.direction))
            throw new Refusal('Give cells, or from with direction and length, not both.');
        if (input.cells) {
            if (input.cells.length === 0 || input.cells.length > CELLS_PER_CALL)
                throw new Refusal(`Give 1 to ${CELLS_PER_CALL} cells.`);
            return input.cells.map((x) => parseCoordinate(x, head));
        }
        if (input.from === undefined || !input.direction)
            throw new Refusal('Give cells, or from with direction (and length) for a straight line.');
        const d = input.direction;
        const v = [d.dx ?? 0, d.dy ?? 0, d.dz ?? 0];
        if (v.filter((x) => x !== 0).length !== 1 || v.some((x) => ![-1, 0, 1].includes(x)))
            throw new Refusal('direction is one step along one axis: { "dx": 1 } (right), -1 left; dy up or down; dz toward or away from the black sun.');
        const n = input.length ?? 1;
        if (!Number.isInteger(n) || n < 1 || n > 32)
            throw new Refusal('length is 1 to 32 cells.');
        const start = parseCoordinate(input.from, head);
        const out = [];
        for (let i = 0; i < n; i++)
            out.push(parseCoordinate({ dx: Number(start.position.x - head.position.x) + v[0] * i, dy: Number(start.position.y - head.position.y) + v[1] * i, dz: Number(start.position.z - head.position.z) + v[2] * i }, head));
        return out;
    }
    /**
     * Why the agent's reach is closed, or null: a chunk within the cursor's
     * reach that cannot be checked or is claimed by a layer that does not count
     * (sight there could differ from a player's).
     */
    static reachRefusal(head, r) {
        const seen = new Set();
        for (const dx of [-BLOCK_REACH, BLOCK_REACH])
            for (const dy of [-BLOCK_REACH, BLOCK_REACH])
                for (const dz of [-BLOCK_REACH, BLOCK_REACH]) {
                    const id = chunkId(chunkOf({ x: head.position.x + BigInt(dx), y: head.position.y + BigInt(dy), z: head.position.z + BigInt(dz) }, head.plane));
                    if (seen.has(id))
                        continue;
                    seen.add(id);
                    const v = r.views.get(id);
                    if (v?.closed)
                        return Blocks.chunkRefusal(v).replace('That chunk', 'A chunk within your reach');
                }
        return null;
    }
    /** Why a cell is out of the agent's hand, or null: the plane, the reach, the chunk. */
    cellRefusal(head, p, r) {
        if (p.plane !== head.plane)
            return { why: 'it is in the other plane' };
        const [dx, dy, dz] = Blocks.offsetOf(p.position, head.position);
        if (dx * dx + dy * dy + dz * dz > BLOCK_REACH * BLOCK_REACH)
            return { why: `it is past your reach (${BLOCK_REACH} gibsons from where you stand); hop closer, then go on` };
        const g = r.hood.index(p.position);
        const c = chunkOf(p.position, p.plane);
        const v = r.views.get(chunkId(c));
        if (g < 0 || !v)
            return { why: 'it is past your reach' };
        if (!v.surveyed)
            return { why: 'its chunk is not surveyed: survey_chunk first' };
        const no = Blocks.chunkRefusal(v);
        if (no)
            return { why: no.charAt(0).toLowerCase() + no.slice(1, -1) };
        return { v, o: cellIndex(Number(p.position.x - c.X), Number(p.position.y - c.Y), Number(p.position.z - c.Z)), g };
    }
    /** The agent's claim in a chunk it changes: its own, or the base it is shown (someone else surveyed it: yours at once). */
    claimOf(v, now) {
        if (!v.own)
            v.own = { revision: v.baseRevision, surveyed: now, changes: new Map() };
        return v.own;
    }
    /** dig: take blocks in sight, within reach, into the bag. */
    dig(input) {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const cells = this.cellsOf(head, input);
            await this.namedOrRefuse();
            const r = await this.read(chunkOf(head.position, head.plane));
            if (!r.answered)
                throw new Refusal('The canonical relay did not answer, so whose blocks are where is not known. Nothing was dug; try again in a moment.');
            const closed = Blocks.reachRefusal(head, r);
            if (closed)
                throw new Refusal(closed);
            await this.inventory.load();
            const now = this.now();
            const sight = r.hood.around(head.position);
            const dug = [];
            const touched = new Map();
            let stopped = null;
            for (const p of cells) {
                if (this.moved(head))
                    break;
                const at = Blocks.offsetOf(p.position, head.position);
                const cell = this.cellRefusal(head, p, r);
                if ('why' in cell) {
                    stopped = `[${at.join(',')}]: ${cell.why}`;
                    break;
                }
                const { v, o, g } = cell;
                // Sight first, and one answer for what is out of it, block or not: nothing about the dark is told.
                if (!inSight(sight, at, BLOCK_REACH)) {
                    stopped = `[${at.join(',')}]: that cell is out of sight from where you stand. Dig toward it from a block in sight, or move`;
                    break;
                }
                const id = v.values[o];
                if (id === 0) {
                    stopped = `[${at.join(',')}]: there is no block there`;
                    break;
                }
                if (v.others.has(o)) {
                    stopped = `[${at.join(',')}]: that block is another player's work, never yours to take`;
                    break;
                }
                if (v.own?.changes.has(o)) {
                    stopped = `[${at.join(',')}]: that is a block you placed; a placed block is stuck without the Hammer or the Compiler, and you hold neither`;
                    break;
                }
                const claim = this.claimOf(v, now);
                claim.changes.set(o, 0);
                v.values[o] = 0;
                r.hood.setCell(g, 0);
                touched.set(chunkId(v.chunk), v);
                dug.push({ at, id, name: blockName(id), chunk: chunkId(v.chunk) });
                await this.sleep(this.deps.digMs ?? DIG_MS);
            }
            // A move during the dig: from where the agent stands now these cells may be out of reach. Nothing is written.
            if (this.moved(head))
                throw new Refusal('You moved during the dig, so it was stopped and nothing was dug. Ask again from where you stand.');
            const sent = await this.commit(touched, (chunk, back) => { for (const d of dug)
                if (d.chunk === chunk && d.id > 0 && d.id < 255) {
                    if (back)
                        this.inventory.spend(d.id);
                    else
                        this.inventory.add(d.id);
                } });
            const counts = new Map();
            for (const d of dug)
                counts.set(d.name, (counts.get(d.name) ?? 0) + 1);
            const words = dug.length ? `Dug ${dug.length} block(s) into your bag: ${[...counts].map(([n, k]) => `${n} ${k}`).join(', ')}.` : 'Nothing was dug.';
            return {
                text: [words, stopped ? `Stopped at ${stopped}.` : '', sent.words].filter(Boolean).join('\n'),
                data: { dug: dug.map(({ at, id, name }) => ({ at, id, name })), stopped, layers: sent.layers, bagSynced: sent.bagSynced },
            };
        });
    }
    /** place_blocks: blocks from the bag into open space in sight, within reach. */
    placeBlocks(input) {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const id = this.blockId(input.block);
            const cells = this.cellsOf(head, input);
            await this.inventory.load();
            const have = this.inventory.held(id);
            if (have === 0)
                throw new Refusal(`Your bag holds no ${blockName(id)}. dig some first (blocks shows your bag).`);
            await this.namedOrRefuse();
            const r = await this.read(chunkOf(head.position, head.plane));
            if (!r.answered)
                throw new Refusal('The canonical relay did not answer, so whose blocks are where is not known. Nothing was placed; try again in a moment.');
            const closed = Blocks.reachRefusal(head, r);
            if (closed)
                throw new Refusal(closed);
            const now = this.now();
            const sight = r.hood.around(head.position);
            const placed = [];
            const touched = new Map();
            let stopped = null;
            for (const p of cells) {
                if (this.moved(head))
                    break;
                const at = Blocks.offsetOf(p.position, head.position);
                if (placed.length >= have) {
                    stopped = `[${at.join(',')}]: your bag has no more ${blockName(id)}`;
                    break;
                }
                if (at[0] === 0 && at[1] === 0 && at[2] === 0) {
                    stopped = '[0,0,0]: that is where you stand; step back to place it';
                    break;
                }
                const cell = this.cellRefusal(head, p, r);
                if ('why' in cell) {
                    stopped = `[${at.join(',')}]: ${cell.why}`;
                    break;
                }
                const { v, o, g } = cell;
                if (!placeableInSight(sight, at, BLOCK_REACH)) {
                    stopped = `[${at.join(',')}]: you cannot aim there: a block goes onto the face of a block in sight, into open space`;
                    break;
                }
                if (v.others.has(o)) {
                    stopped = `[${at.join(',')}]: another player changed that cell; it is never yours to fill`;
                    break;
                }
                const claim = this.claimOf(v, now);
                const base = v.ground?.blocks[o] ?? 0;
                // Back to the ground's own block is no change (§5.4, writing changes).
                if (base === id)
                    claim.changes.delete(o);
                else
                    claim.changes.set(o, id);
                v.values[o] = id;
                r.hood.setCell(g, id);
                touched.set(chunkId(v.chunk), v);
                placed.push({ at, chunk: chunkId(v.chunk) });
                await this.sleep(this.deps.digMs ?? DIG_MS);
            }
            if (this.moved(head))
                throw new Refusal('You moved while placing, so it was stopped and nothing was placed. Ask again from where you stand.');
            const sent = await this.commit(touched, (chunk, back) => { for (const d of placed)
                if (d.chunk === chunk) {
                    if (back)
                        this.inventory.add(id);
                    else
                        this.inventory.spend(id);
                } });
            const words = placed.length ? `Placed ${placed.length} ${blockName(id)} from your bag.` : 'Nothing was placed.';
            return {
                text: [words, stopped ? `Stopped at ${stopped}.` : '', sent.words].filter(Boolean).join('\n'),
                data: { placed: placed.map(({ at }) => ({ at })), block: { id, name: blockName(id) }, stopped, layers: sent.layers, bagSynced: sent.bagSynced },
            };
        });
    }
    /** A block named by its id or its name. */
    blockId(given) {
        if (typeof given === 'number' && Number.isInteger(given) && given > 0 && given < 255)
            return given;
        if (typeof given === 'string') {
            if (/^\d+$/.test(given))
                return this.blockId(Number(given));
            const want = given.trim().toLowerCase();
            for (let id = 1; id < 255; id++)
                if (blockName(id).toLowerCase() === want)
                    return id;
        }
        throw new Refusal(`No block named ${JSON.stringify(given)}. Name one in your bag (blocks lists them), or give its id.`);
    }
    /**
     * Each chunk changed: its layer signed and in the outbox first, then the
     * bag changed for that chunk's cells (`bag`), so a failure leaves neither
     * without the other. Then the layers are sent and the bag's record written.
     * A layer the canonical relay refuses for good, and no relay took, is
     * undone: the agent's own layer goes back to what it was and the bag change
     * for that chunk is reversed (`bag` with `back`). One the canonical relay
     * refused but another relay took stays as it is, and is logged.
     */
    async commit(touched, bag) {
        const done = [];
        for (const [chunk, v] of touched) {
            const lookupId = chunkKeys(v.chunk).lookupId;
            const prev = this.own.get(lookupId);
            const entry = await this.signLayer(v.chunk, v.own);
            bag(chunk, false);
            done.push({ entry, chunk, lookupId, prev });
        }
        const canon = normalizeURL(this.deps.relays.canonical);
        const layers = [];
        let undone = 0;
        const refusedWhy = [];
        for (const d of done) {
            const r = await this.deps.outbox.send(d.entry);
            const refused = d.entry.refused?.[canon];
            if (refused && d.entry.accepted.length === 0) {
                this.own.restore(d.lookupId, d.prev);
                this.undone.note(d.entry.event.id, d.lookupId, d.entry.event.created_at);
                bag(d.chunk, true);
                undone++;
                refusedWhy.push(refused);
                this.deps.log(`block layer ${d.entry.event.id.slice(0, 8)}... refused by the canonical relay (${refused}); undone, the bag put back`);
            }
            else if (refused) {
                this.deps.log(`block layer ${d.entry.event.id.slice(0, 8)}... refused by the canonical relay (${refused}) but taken by ${d.entry.accepted.length} other relay(s); kept`);
            }
            layers.push({ eventId: d.entry.event.id, accepted: r.ok ? r.accepted.length : 0 });
        }
        const bagged = done.length ? await this.inventory.sync() : { ok: true, why: null };
        const unsent = layers.filter((l) => l.accepted === 0).length - undone;
        const words = [
            undone ? `The canonical relay refused ${undone} layer(s) (${refusedWhy[0]}): those changes were undone and your bag put back as it was.` : '',
            unsent > 0 ? `${unsent} layer(s) are not on a relay yet; the outbox sends them again.` : '',
            bagged.ok ? '' : `Your bag is kept here; its record on the relays was not written: ${bagged.why}.`,
        ].filter(Boolean).join('\n');
        return { words, layers, bagSynced: bagged.ok, undone };
    }
}
//# sourceMappingURL=blocks.js.map