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
// - LOOK (look_blocks): the blocks that show within the agent's reach, as a
//   player sees their faces; a buried block is never listed.
// - DIG (dig): natural ground that shows, within 5 gibsons of the head (the
//   block cursor's reach), in a surveyed chunk. Each block goes into the bag.
//   A quarter second a block.
// - BUILD (place_blocks): blocks the agent holds into open space it can see
//   within 5 gibsons. Out of the bag.
//
// Every change is the agent's own layer, kind 33339, one per chunk, signed by
// its builder key and sealed with the chunk's key: a bag in all but name, so
// presence finds it and relay scraping finds nothing. The builder key is named
// on the agent's next hop. The bag syncs across devices (inventory.ts).
//
// Stricter than a player, by design: the agent never touches a cell another
// player's layer changed, never builds in another identity's home, and never
// mines a placed block. The pace guard (state.ts Pace) holds it to the pace
// the rare finds are tuned for. The tools never compute or show the ground of
// a chunk nobody has surveyed.
import { finalizeEvent } from 'nostr-tools/pure';
import { encryptForRegion } from '../hidden/crypto.js';
import { parseCoordinate } from '../space/coords.js';
import { Refusal } from '../tool.js';
import { CELLS, LAYER_MAX_BYTES, NEWEST_GROUND_REVISION, OPEN_GROUND, blockName, cellIndex, chunkId, chunkKeys, chunkOf, decodePlane, encodePlane, groundOf, isMade, } from './ground.js';
import { Hood, LAYER_KIND, chunkView, hoodChunks, newestPerBuilder, openLayer, serializedBytes } from './view.js';
import { BuilderKey, DEFAULT_PACE, OwnLayers, Pace } from './state.js';
import { Inventory } from './inventory.js';
/** How long SURVEY is held (ONOSENDAI terrain/surveyHold.ts SURVEY_HOLD_MS). */
export const SURVEY_HOLD_MS = 5000;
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
export class Blocks {
    deps;
    builder;
    own;
    pace;
    inventory;
    busy = false;
    now;
    sleep;
    constructor(deps) {
        this.deps = deps;
        this.builder = new BuilderKey(deps.dir);
        this.own = new OwnLayers(deps.dir);
        this.pace = new Pace(deps.dir, deps.pace ?? DEFAULT_PACE);
        this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
        this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.inventory = new Inventory({
            dir: deps.dir, pubkey: deps.pubkey,
            fetch: async () => {
                const answers = await deps.relays.queryEach({ kinds: [30078], authors: [deps.pubkey], '#d': ['onosendai/inventory'] });
                return { events: answers.flatMap((a) => a.events), answered: answers.some((a) => a.outcome === 'answered') };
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
    /** The builder key to name on the next hop or sidestep, or null. */
    pendingNaming() { return this.builder.pending(); }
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
    /** Read a chunk and its 26 neighbours: every layer, opened; each chunk's view; the hood. */
    async read(center) {
        const around = hoodChunks(center);
        const keys = around.map((n) => ({ ...n, ...chunkKeys(n.chunk) }));
        const answers = await this.deps.relays.queryEach({ kinds: [LAYER_KIND], '#d': [...new Set(keys.map((k) => k.lookupId))] });
        const answered = answers.some((a) => a.outcome === 'answered' && a.url === this.deps.relays.canonical);
        const events = newestPerBuilder(answers.flatMap((a) => a.events));
        const mine = this.builder.pubkey;
        const follows = new Set([this.deps.operator()].filter((k) => !!k));
        const views = new Map();
        const hoodViews = [];
        for (const k of keys) {
            const here = events.filter((e) => e.tags.some((t) => t[0] === 'd' && t[1] === k.lookupId));
            const opened = [];
            for (const ev of here) {
                const l = await openLayer(ev, k.chunk, k.key);
                if (!l)
                    continue;
                if (l.builder === mine && l.author === this.deps.pubkey) {
                    // The agent's own key: what it keeps is the truth; a newer copy on the relays (another run's) is taken in.
                    const kept = this.own.get(k.lookupId);
                    if (!kept || l.createdAt > kept.createdAt)
                        this.own.set(k.lookupId, { chunk: chunkId({ ...k.chunk, P: 0 }), plaintext: l.plaintext, createdAt: l.createdAt, eventId: l.id });
                    continue;
                }
                opened.push(l);
            }
            const own = this.ownPlane(k.chunk);
            const view = chunkView(k.chunk, opened, { builder: mine ?? '', createdAt: own.createdAt, plane: own.plane }, { reader: this.deps.pubkey, follows, chunk: k.chunk });
            views.set(chunkId(k.chunk), view);
            hoodViews.push({ dx: k.dx, dy: k.dy, dz: k.dz, view });
        }
        return { center, views, hood: new Hood(center, hoodViews), answered };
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
        if (v.homeOf)
            return 'That chunk is in another player\'s home (the 27 chunks round their spawn, where their blocks come first for everyone). Agents do not build in other people\'s homes.';
        if (v.ownOtherKeys > 0)
            return 'Your blocks in that chunk were written with an earlier builder key of yours, which this server no longer holds. It does not carry another key\'s blocks forward yet, so it leaves that chunk alone.';
        if (v.unreadable)
            return 'That chunk was surveyed at a newer revision of the ground than this server reads. Update cyberspace-mcp to work there.';
        return null;
    }
    /** The pace key of a chunk: its lookup id and plane (never its coordinate). */
    static paceKey(c) { return `${chunkKeys(c).lookupId}:${c.P}`; }
    namedOrRefuse() {
        if (this.builder.named)
            return;
        this.builder.ensure(this.now());
        throw new Refusal('Your builder key is not named yet. Blocks you change are signed by a key of their own, and players read them only once one of your moves names it (DECK-0009 §4.2). Your next hop names it: hop once (a step of one gibson is enough), then ask again. Nothing was changed.');
    }
    // ---- writing ---------------------------------------------------------------------------------------------------
    /** Publish the agent's layer at a chunk with this plane's claim and changes, every other plane and field carried. */
    async writeLayer(c, plane) {
        const { key, lookupId } = chunkKeys(c);
        const kept = this.own.get(lookupId);
        const plaintext = kept ? { ...kept.plaintext } : {};
        const others = (Array.isArray(plaintext.planes) ? plaintext.planes : []).filter((p) => p.plane !== c.P);
        plaintext.planes = [...others, encodePlane(c, plane.revision, plane.surveyed, plane.changes)].sort((a, b) => (a.plane - b.plane));
        const createdAt = Math.max(this.now(), (kept?.createdAt ?? 0) + 1);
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
        this.own.set(lookupId, { chunk: chunkId({ ...c, P: 0 }), plaintext, createdAt, eventId: event.id });
        const r = await this.deps.outbox.send(this.deps.outbox.add(event));
        return { eventId: event.id, accepted: r.ok ? r.accepted : [] };
    }
    // ---- the card --------------------------------------------------------------------------------------------------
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
    /** blocks: the bag, the builder key, the pace. */
    async status() {
        const read = await this.inventory.load();
        const totals = this.inventory.totals();
        const held = Object.entries(totals).filter(([k, n]) => /^\d+$/.test(k) && n > 0).map(([k, n]) => ({ id: Number(k), name: blockName(Number(k)), count: n })).sort((a, b) => rankOf(a.id) - rankOf(b.id));
        const now = this.now();
        const left = this.pace.left(now);
        const named = this.builder.named;
        const key = this.builder.pubkey;
        const lines = [
            held.length ? `In your bag: ${held.map((h) => `${h.name} ${h.count}`).join(', ')}.` : 'Your bag holds no blocks yet.',
            read.status === 'unknown' ? `The bag's record on the relays could not be read (${read.why}); this shows what this server knows.` : '',
            this.inventory.unsynced ? 'Some changes to your bag are not on the relays yet; they are sent with your next block action.' : '',
            named ? 'Your builder key is named: your blocks show to players.' : key ? 'Your builder key is made but not named yet: your next hop names it.' : 'You have no builder key yet: survey_chunk makes one, and your next hop names it.',
            `Pace: ${left.hour} new chunks left this hour, ${left.day} today (${this.pace.limits.perHour} an hour, ${this.pace.limits.perDay} a day).`,
        ].filter(Boolean);
        return { text: lines.join('\n'), data: { held, builderKey: key, builderNamed: named, pace: { hour: left.hour, day: left.day, perHour: this.pace.limits.perHour, perDay: this.pace.limits.perDay }, bagRead: read.status, unsynced: this.inventory.unsynced } };
    }
    /** survey_chunk: SURVEY the chunk at a place (where the agent stands by default), or show its card if it is surveyed. */
    surveyChunk(input) {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const at = input.at === undefined ? head : parseCoordinate(input.at, head);
            if (at.plane !== head.plane)
                throw new Refusal('That place is in the other plane. You survey chunks in the plane you stand in.');
            const c = chunkOf(at.position, at.plane);
            const reach = Blocks.toBox(head.position, c);
            if (reach > CHUNK_REACH)
                throw new Refusal(`That chunk is ${reach} gibsons from you; you survey within ${CHUNK_REACH} of a chunk's walls, as a player does. hop closer first.`);
            const now = this.now();
            const paced = this.pace.refusal(Blocks.paceKey(c), now);
            if (paced)
                throw new Refusal(paced);
            let r = await this.read(c);
            if (!r.answered)
                throw new Refusal('The canonical relay did not answer, so who has surveyed that chunk is not known. Nothing was surveyed; try again in a moment.');
            let v = r.views.get(chunkId(c));
            const refused = Blocks.chunkRefusal(v);
            if (refused)
                throw new Refusal(refused);
            let surveyed = false;
            if (!v.surveyed) {
                this.namedOrRefuse();
                // The same hold a player makes (5 s), then the claim, before anything about the ground is shown.
                await this.sleep(this.deps.holdMs ?? SURVEY_HOLD_MS);
                // Nobody's claim counts here, so the first claim is the newest revision, as ONOSENDAI's (§3.10).
                const revision = NEWEST_GROUND_REVISION;
                if (!groundOf(c, revision))
                    throw new Refusal('That chunk was claimed at a revision of the ground this server does not read. Nothing was surveyed.');
                await this.writeLayer(c, { revision, surveyed: now, changes: new Map() });
                surveyed = true;
                r = await this.read(c);
                v = r.views.get(chunkId(c));
            }
            this.pace.note(Blocks.paceKey(c), now);
            const card = this.card(v, r.hood);
            const by = surveyed ? 'Surveyed: the ground is revealed, for you and for everyone who comes here.' : v.own ? 'You surveyed this chunk before.' : 'Someone surveyed this chunk before you: it is yours to dig and build in at once.';
            return { text: `${by}\n${card.text}`, data: { surveyedNow: surveyed, ...card.data } };
        });
    }
    /** look_blocks: the blocks that show within reach, as a player sees their faces. */
    lookBlocks() {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const c = chunkOf(head.position, head.plane);
            const r = await this.read(c);
            const byKind = new Map();
            let open = 0, theirs = 0, unsurveyed = 0;
            for (let dy = -BLOCK_REACH; dy <= BLOCK_REACH; dy++)
                for (let dz = -BLOCK_REACH; dz <= BLOCK_REACH; dz++)
                    for (let dx = -BLOCK_REACH; dx <= BLOCK_REACH; dx++) {
                        if (dx * dx + dy * dy + dz * dz > BLOCK_REACH * BLOCK_REACH)
                            continue;
                        const p = { x: head.position.x + BigInt(dx), y: head.position.y + BigInt(dy), z: head.position.z + BigInt(dz) };
                        const g = r.hood.index(p);
                        if (g < 0)
                            continue;
                        const v = r.views.get(chunkId(chunkOf(p, head.plane)));
                        if (!v?.surveyed) {
                            unsurveyed++;
                            continue;
                        }
                        if (r.hood.openReached(g)) {
                            open++;
                            continue;
                        }
                        if (!r.hood.shows(g))
                            continue;
                        const o = cellIndex(Number(p.x - v.chunk.X), Number(p.y - v.chunk.Y), Number(p.z - v.chunk.Z));
                        if (v.others.has(o)) {
                            theirs++;
                            continue;
                        }
                        const id = r.hood.at(g);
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
                : 'No block shows within your reach.';
            return {
                text: `Blocks that show within ${BLOCK_REACH} gibsons of you, as offsets [right, up, toward the black sun]:\n${words}${theirs ? `\n${theirs} showing block(s) are other players' work: never yours to dig.` : ''}${unsurveyed ? `\nSome of your reach is in chunks nobody has surveyed: open space until someone does.` : ''}`,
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
    /** dig: take blocks that show, within reach, into the bag. */
    dig(input) {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const cells = this.cellsOf(head, input);
            this.namedOrRefuse();
            const r = await this.read(chunkOf(head.position, head.plane));
            if (!r.answered)
                throw new Refusal('The canonical relay did not answer, so whose blocks are where is not known. Nothing was dug; try again in a moment.');
            await this.inventory.load();
            const now = this.now();
            const dug = [];
            const touched = new Map();
            let stopped = null;
            for (const p of cells) {
                const at = Blocks.offsetOf(p.position, head.position);
                const cell = this.cellRefusal(head, p, r);
                if ('why' in cell) {
                    stopped = `[${at.join(',')}]: ${cell.why}`;
                    break;
                }
                const { v, o, g } = cell;
                const paced = this.pace.refusal(Blocks.paceKey(v.chunk), now);
                if (paced && !touched.has(chunkId(v.chunk))) {
                    stopped = `[${at.join(',')}]: ${paced}`;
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
                if (!r.hood.shows(g)) {
                    stopped = `[${at.join(',')}]: no face of that block shows; it is buried. Dig toward it from a block that shows`;
                    break;
                }
                this.pace.note(Blocks.paceKey(v.chunk), now);
                const claim = this.claimOf(v, now);
                claim.changes.set(o, 0);
                v.values[o] = 0;
                r.hood.setCell(g, 0);
                touched.set(chunkId(v.chunk), v);
                if (id > 0 && id < 255)
                    this.inventory.add(id);
                dug.push({ at, id, name: blockName(id) });
                await this.sleep(this.deps.digMs ?? DIG_MS);
            }
            const sent = await this.commit(touched);
            const counts = new Map();
            for (const d of dug)
                counts.set(d.name, (counts.get(d.name) ?? 0) + 1);
            const words = dug.length ? `Dug ${dug.length} block(s) into your bag: ${[...counts].map(([n, k]) => `${n} ${k}`).join(', ')}.` : 'Nothing was dug.';
            return {
                text: [words, stopped ? `Stopped at ${stopped}.` : '', sent.words].filter(Boolean).join('\n'),
                data: { dug, stopped, layers: sent.layers, bagSynced: sent.bagSynced },
            };
        });
    }
    /** place_blocks: blocks from the bag into open space the agent can see, within reach. */
    placeBlocks(input) {
        return this.one(async () => {
            const head = this.headOrRefuse();
            const id = this.blockId(input.block);
            const cells = this.cellsOf(head, input);
            this.namedOrRefuse();
            const r = await this.read(chunkOf(head.position, head.plane));
            if (!r.answered)
                throw new Refusal('The canonical relay did not answer, so whose blocks are where is not known. Nothing was placed; try again in a moment.');
            await this.inventory.load();
            const have = this.inventory.held(id);
            if (have === 0)
                throw new Refusal(`Your bag holds no ${blockName(id)}. dig some first (blocks shows your bag).`);
            const now = this.now();
            const placed = [];
            const touched = new Map();
            let stopped = null;
            for (const p of cells) {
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
                const paced = this.pace.refusal(Blocks.paceKey(v.chunk), now);
                if (paced && !touched.has(chunkId(v.chunk))) {
                    stopped = `[${at.join(',')}]: ${paced}`;
                    break;
                }
                if (v.others.has(o)) {
                    stopped = `[${at.join(',')}]: another player changed that cell; it is never yours to fill`;
                    break;
                }
                if (v.values[o] !== 0) {
                    stopped = `[${at.join(',')}]: a block is there already`;
                    break;
                }
                if (!r.hood.openReached(g)) {
                    stopped = `[${at.join(',')}]: that space is sealed off, out of sight; place where you can see open space`;
                    break;
                }
                this.pace.note(Blocks.paceKey(v.chunk), now);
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
                this.inventory.spend(id);
                placed.push({ at });
                await this.sleep(this.deps.digMs ?? DIG_MS);
            }
            const sent = await this.commit(touched);
            const words = placed.length ? `Placed ${placed.length} ${blockName(id)} from your bag.` : 'Nothing was placed.';
            return {
                text: [words, stopped ? `Stopped at ${stopped}.` : '', sent.words].filter(Boolean).join('\n'),
                data: { placed, block: { id, name: blockName(id) }, stopped, layers: sent.layers, bagSynced: sent.bagSynced },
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
    /** Publish one layer version per chunk changed, then the bag. */
    async commit(touched) {
        const layers = [];
        for (const v of touched.values()) {
            const w = await this.writeLayer(v.chunk, v.own);
            layers.push({ eventId: w.eventId, accepted: w.accepted.length });
        }
        const bag = await this.inventory.sync();
        const unsent = layers.filter((l) => l.accepted === 0).length;
        const words = [
            unsent ? `${unsent} layer(s) are not on a relay yet; the outbox sends them again.` : '',
            bag.ok ? '' : `Your bag is kept here; its record on the relays was not written: ${bag.why}.`,
        ].filter(Boolean).join('\n');
        return { words, layers, bagSynced: bag.ok };
    }
}
//# sourceMappingURL=blocks.js.map