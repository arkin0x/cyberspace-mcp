// bags.ts: what a plan asks of each bag it touches, worked out whole before
// anything is sent: the objects that go out first, the bag as it will be, and
// the events left with nothing naming them. The same code writes a dry run's
// bags and the real ones, so what was checked is what is placed.
//
// A bag is rewritten only when a piece of it changed, and carries every entry
// that is not the plan's forward untouched (spec 7.6).
import { randomBytes } from 'node:crypto';
import { BAG_SAFE_BYTES, HIDDEN_KIND, MAX_REFERENCES_PER_BAG, OBJECT_KIND, bagSettingsOf, bagTemplate, entryKey, isReference, itemLineage, objectTemplateOf, rumorOf, shardInnerTemplate, } from '../hidden/bags.js';
import { bagMeter, bagSizeRefusal, planFit, referenceFor, signedBytes, utf8Bytes, withReferences } from '../hidden/bagFit.js';
import { regionKeyAt } from '../hidden/crypto.js';
import { signEvent } from '../nostr/event.js';
import { placeFromHex, positionHex } from '../space/coords.js';
import { Refusal } from '../tool.js';
import { AURORA_KIND, CHANGE_GAP_S, MAX_WELLS, ROOM_HEIGHT, auroraTemplate, cardTemplate, pickedUp, readAurora, readWell, signExact, wellTemplate } from './gameItems.js';
import { bodyHash, cubeName, goesByReference, pieceHash } from './plan.js';
import { soundTemplate } from './sounds.js';
/** How far ahead of the clock a bag may be dated before readers ignore what is in it (§8.8.7). */
const FUTURE_SLACK_S = 300;
/** Says nothing in public of its height, its place, or what it holds. */
const SILENT = { heightTag: false, hint: null, riddle: '', contents: false, money: false };
/** Asks Cyberspace TV and feeds not to show the bag (spec 8.13). */
const NO_BROADCAST = ['no-broadcast'];
const NO_BROADCAST_BYTES = JSON.stringify(NO_BROADCAST).length + 1;
const addressOf = (e) => `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`;
/** Every bag the plan wants something in, or has something in, by lookup id. */
export function targetsOf(plan, placed) {
    const out = new Map();
    const byCube = new Map();
    const at = (p, height) => {
        const cube = cubeName(p, height);
        let t = byCube.get(cube);
        if (!t) {
            const key = regionKeyAt(p, height, height);
            const h = BigInt(height);
            t = { lookupId: key.lookupId, height, key, base: { x: (p.x >> h) << h, y: (p.y >> h) << h, z: (p.z >> h) << h }, want: [], was: new Map() };
            byCube.set(cube, t);
            out.set(t.lookupId, t);
        }
        return t;
    };
    for (const p of plan?.pieces ?? [])
        at(p.at, p.height).want.push(p);
    for (const [id, p] of placed)
        at(placeFromHex(p.C).position, p.height).was.set(id, p);
    return out;
}
/** Whether nothing in this bag has to change. */
export function untouched(t, current, plane) {
    const have = new Set(current.entries.map(entryKey));
    const want = new Map(t.want.map((p) => [p.id, p]));
    for (const p of t.want) {
        const was = t.was.get(p.id);
        if (!was || was.hash !== pieceHash(p, plane) || !have.has(entryKey(was.entry)))
            return false;
    }
    return [...t.was.keys()].every((id) => want.has(id));
}
/** The bag's next version. Throws a Refusal, naming pieces by number, when it cannot be written. */
export async function buildBag(t, current, o) {
    const { signer, plane, now } = o;
    const settings = current.event ? bagSettingsOf(current.event, t.height) : SILENT;
    if (settings.heightTag || settings.hint || settings.riddle || settings.contents || settings.money) {
        throw new Refusal(`The key already has an h${t.height} bag at this place that says something about itself in public. A prepared place is silent, so this one is not added to it: use a key of its own.`);
    }
    const createdAt = Math.max(now, (current.event?.created_at ?? 0) + 1, o.floor + 1);
    if (createdAt > now + FUTURE_SLACK_S)
        throw new Refusal(`The h${t.height} bag there is dated in the future, so readers would ignore a newer one. Check this machine's clock.`);
    const bag = { pubkey: signer.pubkey, createdAt, room: t.base };
    const entries = [...current.entries];
    const where = new Map(current.entries.map((e, i) => [entryKey(e), i]));
    const places = new Map();
    const retired = [];
    const wanted = new Map(t.want.map((p) => [p.id, p]));
    /** Where a piece of ours is in the bag now, or -1. */
    const indexOf = (p) => (p ? where.get(entryKey(p.entry)) ?? -1 : -1);
    const roomChanged = () => {
        const wait = current.event ? current.event.created_at + CHANGE_GAP_S - now : 0;
        if (wait > 0)
            throw new Refusal(`Wells and Auroras of one room change at most once a minute (DECK-0010 §8.12.6). Run it again in ${wait} s.`);
    };
    for (const [id, was] of t.was) {
        const next = wanted.get(id);
        if (next && next.body.type === was.type)
            continue;
        const i = indexOf(was);
        if (i >= 0) {
            const out = pickedUp(entries[i], bag, now);
            if (out) {
                roomChanged();
                entries[i] = signExact(out, signer.sk);
            }
            else
                entries[i] = null;
        }
        if (was.object)
            retired.push(was.object);
        places.set(id, null);
    }
    const fresh = [];
    const put = (p, entry, i, object) => {
        if (i >= 0)
            entries[i] = entry;
        else
            entries.push(entry);
        places.set(p.id, { type: p.body.type, C: positionHex(p.at, plane), height: p.height, lookupId: t.lookupId, hash: pieceHash(p, plane), body: bodyHash(p), entry, ...(object ? { object } : {}) });
    };
    for (const p of t.want) {
        const was = t.was.get(p.id)?.type === p.body.type ? t.was.get(p.id) : undefined;
        const i = indexOf(was);
        if (was && i >= 0 && was.hash === pieceHash(p, plane))
            continue;
        const b = p.body;
        if (b.type === 'well') {
            const old = i >= 0 ? readWell(entries[i], bag) : null;
            // Only its strength: the same placement goes on. Anything else is a new one, in place of a picked-up entry when there is one (§8.12.9).
            const same = old && !old.out && was.C === positionHex(p.at, plane) && old.cores === b.cores;
            const taken = new Set([...places.values()].flatMap((x) => (x ? [entryKey(x.entry)] : [])));
            const spare = i >= 0 ? i : entries.findIndex((e) => !!e && readWell(e, bag)?.out === true && !taken.has(entryKey(e)));
            roomChanged();
            put(p, signExact(wellTemplate({ at: p.at, plane, cores: b.cores, strength: b.strength, placed: same ? old.placed : now, out: false }, now), signer.sk), spare);
        }
        else if (b.type === 'aurora') {
            const at = entries.findIndex((e) => !!e && !isReference(e) && e.kind === AURORA_KIND);
            const old = at >= 0 ? readAurora(entries[at], bag) : null;
            if (at >= 0 && at !== i && old && !old.out)
                throw new Refusal(`The key already has an Aurora standing in the room of piece ${p.n}, and has one a room.`);
            const same = i >= 0 && old && !old.out && was.C === positionHex(p.at, plane);
            roomChanged();
            put(p, signExact(auroraTemplate({ at: p.at, plane, color: b.color, placed: same ? old.placed : now, out: false }, now), signer.sk), at);
        }
        else if (b.type === 'shard' && was?.object && was.body === bodyHash(p) && i >= 0) {
            // Moved inside its cube: the object says nothing of where it is, so only the reference changes.
            const ref = was.entry;
            put(p, [ref[0], ref[1], ref[2], positionHex(p.at, plane)], i, was.object);
        }
        else {
            const before = was ?? (o.elsewhere(p.id)?.type === b.type ? o.elsewhere(p.id) : undefined);
            const lineage = before && !isReference(before.entry) ? itemLineage(before.entry) : null;
            const known = (e) => (lineage ? { ...e, tags: [e.tags[0], ['d', lineage], ...e.tags.slice(1)] } : e);
            let entry;
            if (b.type === 'sound')
                entry = rumorOf(known(soundTemplate(b.sound, p.at, plane, now)), signer.pubkey);
            else if (b.type === 'card')
                entry = signExact(known(cardTemplate(b.record, p.at, plane, now)), signer.sk);
            else {
                const inline = signEvent(known({ ...shardInnerTemplate(p.shard, p.at, plane, now), content: b.payload }), signer.sk);
                fresh.push({ piece: p, entry: inline });
                entry = inline;
            }
            if (was?.object)
                retired.push(was.object);
            put(p, entry, i);
        }
    }
    // Large shards go by reference, then the largest of the rest until the bag fits (bagFit.ts).
    const list = entries.filter((e) => e !== null);
    const measure = bagMeter(t.lookupId, t.height, SILENT, undefined, createdAt);
    const bytesOf = (es) => measure(es) + NO_BROADCAST_BYTES;
    const pieceOf = new Map(fresh.map((f) => [f.entry.id, f.piece]));
    const candidates = fresh.map((f) => referenceFor(f.entry, signer.pubkey, randomBytes(16).toString('hex'), o.relayHint));
    const large = new Map(candidates.filter((c) => goesByReference(pieceOf.get(c.key))).map((c) => [c.key, c]));
    const fit = planFit(withReferences(list, large), candidates.filter((c) => !large.has(c.key)), (es) => bagSizeRefusal(bytesOf(es)));
    if (fit.refusal)
        throw new Refusal(`The h${t.height} bag of piece ${t.want[0]?.n ?? 0} does not hold all that is meant for it: ${bytesOf(withReferences(list, new Map([...large, ...fit.convert])))} of ${BAG_SAFE_BYTES} bytes with every shard by reference. Give some of its pieces another height.`);
    const convert = new Map([...large, ...fit.convert]);
    const objects = [];
    for (const c of convert.values()) {
        const piece = pieceOf.get(c.key);
        const event = signEvent(await objectTemplateOf(c.payload, t.key.key, c.d, now), signer.sk);
        if (utf8Bytes(JSON.stringify(event)) > BAG_SAFE_BYTES)
            throw new Refusal(`Piece ${piece.n} is too large for one event, even on its own.`);
        objects.push({ event, piece });
        const p = places.get(piece.id);
        places.set(piece.id, { ...p, entry: c.ref, object: { address: addressOf(event), id: event.id } });
    }
    const final = withReferences(list, convert);
    if (final.filter(isReference).length > MAX_REFERENCES_PER_BAG)
        throw new Refusal(`The h${t.height} bag of piece ${t.want[0]?.n ?? 0} would name more than ${MAX_REFERENCES_PER_BAG} objects, the most ONOSENDAI reads in one. Give some of its pieces another height.`);
    if (t.height === ROOM_HEIGHT && final.filter((e) => readWell(e, bag)?.out === false).length > MAX_WELLS)
        throw new Refusal(`One room would hold more than ${MAX_WELLS} of the key's gravity wells, the most a player feels.`);
    const deleted = final.length === 0;
    let event;
    if (deleted) {
        event = signEvent({ kind: 5, created_at: createdAt, content: '', tags: [['a', `${HIDDEN_KIND}:${signer.pubkey}:${t.lookupId}`], ...(current.event ? [['e', current.event.id]] : []), ['k', String(HIDDEN_KIND)]] }, signer.sk);
    }
    else {
        const template = await bagTemplate(final, t.key.key, t.lookupId, t.height, createdAt, HIDDEN_KIND, SILENT);
        event = signEvent({ ...template, tags: [...template.tags, NO_BROADCAST] }, signer.sk);
    }
    const mine = new Set([...places.values()].flatMap((x) => (x ? [entryKey(x.entry)] : [])));
    return {
        target: t, event, deleted, bytes: deleted ? 0 : signedBytes(event), entries: final, objects, places, retired,
        carried: final.filter((e) => !mine.has(entryKey(e))).length, card: t.want.some((p) => p.body.type === 'card'),
    };
}
/** A request to delete objects nothing names any more (NIP-09). */
export const deletionOf = (loose, signer, now) => signEvent({ kind: 5, created_at: now, content: '', tags: [...loose.flatMap((l) => [['a', l.address], ['e', l.id]]), ['k', String(OBJECT_KIND)]] }, signer.sk);
/**
 * The order bags go out in. What a player finds first is complete: small
 * cubes before the wide ones that hold them, a card's bag after every other.
 * Bags that only lose pieces go last, and taking a place down is the reverse:
 * the card first, then from the widest in.
 */
export function inOrder(bags, down) {
    const cards = (b) => b.card || [...b.target.was.values()].some((p) => p.type === 'card');
    if (down)
        return [...bags].sort((a, b) => Number(cards(b)) - Number(cards(a)) || b.target.height - a.target.height);
    const losing = (b) => b.target.want.length === 0;
    return [...bags].sort((a, b) => Number(losing(a)) - Number(losing(b)) || Number(a.card) - Number(b.card) || a.target.height - b.target.height);
}
//# sourceMappingURL=bags.js.map