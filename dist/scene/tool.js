// tool.ts: the scene tool: what to draw, read and gathered, handed to the
// drawing thread, and what an answer says about the pictures.
//
// It draws what is planned as readily as what is placed, so an agent can
// look, change and look again before anything is public. It signs, publishes,
// holds and logs nothing: what is already there is read by the survey's
// reader (hidden/quietReader.ts), which leaves no trace. And no answer names
// the place: an answer goes to the model's company and stays in chat history,
// so every position in one is an offset from the origin the caller gave.
import { Fetched } from 'sno-core/parts';
import { entryKey, namesNoPlane, planeOfEntry } from '../hidden/bags.js';
import { doorHeightOf, doorMisplaced, openedDoorOf, regionBase, roomBagOf } from '../hidden/doors.js';
import { leftOutWords } from '../hidden/objectReads.js';
import { regionKeyAt } from '../hidden/crypto.js';
import { KitError } from '../kits/library.js';
import { kitObject, quarters, turnModel } from '../kits/transform.js';
import { gibsonsText, quoted } from '../nearby.js';
import { isAuthentic } from '../nostr/event.js';
import { objectHandle } from '../render.js';
import { validateSnoPayload } from '../sno.js';
import { distanceBetween } from '../space/coords.js';
import { MAX_COMPUTE_HEIGHT, SCAN_MAX_HEIGHT } from '../space/regionKeys.js';
import { SURVEY_MIN_DEPTH, surveyKeys } from '../space/surveyKeys.js';
import { MISPLACED_DOOR, unreadEntries, unreadWords } from '../survey.js';
import { Refusal } from '../tool.js';
import { withAuthoredConstrain } from '../walkConstrain.js';
import { Gather, SCENE_MAX_SIZE, sizeOf } from './gather.js';
import { EYE_OVER_FEET } from './optics.js';
import { drawInThread } from './thread.js';
/** Pictures one call returns at most. */
export const SCENE_SHOTS_MAX = 4;
/** Planned pieces one call draws at most: as many as place_layout places. */
export const SCENE_LAYOUT_MAX = 1024;
/** How long a scene goes on reading what is already there, in ms. */
export const SCENE_READ_MS = 60_000;
/** How far from the origin a camera may be put, in gibsons: past this a double loses the parts of a gibson, and there is nothing to see. */
const CAMERA_REACH = 2 ** 24;
/** Kinds of thing not read that an answer names, and names in its data. */
const KINDS_NAMED = 8;
const NAMES_LISTED = 50;
/** The pictures' sizes. A model is charged for an image by its area, about width x height / 750 tokens. */
export const SCENE_SIZES = {
    wide: { small: [640, 400], normal: [960, 600], large: [1440, 900] },
    phone: { small: [260, 562], normal: [390, 844], large: [520, 1126] },
};
export const imageTokens = ([w, h]) => Math.round((w * h) / 750);
/** Read a coordinate without ever repeating it: a refusal's words are kept in chat history too. */
function place(host, input, from, what) {
    try {
        return host.target(input, from);
    }
    catch {
        throw new Refusal(`${what} is not a coordinate this server reads. Give 64 hex characters, { x, y, z, plane } as whole numbers, or { dx, dy, dz } from ${what === 'origin' ? 'where you stand' : 'the origin'}.`);
    }
}
/** Where a camera or its aim is, from the origin. */
function fromOrigin(host, input, origin, what) {
    const p = place(host, input, origin, what);
    const d = distanceBetween(origin, p);
    if (!d.samePlane)
        throw new Refusal(`${what} is in the other plane from the origin. A scene shows one plane.`);
    if (d.chebyshev > BigInt(CAMERA_REACH))
        throw new Refusal(`${what} is more than ${CAMERA_REACH} gibsons from the origin. Set origin at the place you want to see, and give ${what} as { dx, dy, dz } from it.`);
    return [Number(d.dx), Number(d.dy), Number(d.dz)];
}
function shotsOf(host, input, origin) {
    if (!input.shots?.length)
        return [{ view: 'eye', approach: true }, { view: 'back' }];
    if (input.shots.length > SCENE_SHOTS_MAX)
        throw new Refusal(`At most ${SCENE_SHOTS_MAX} pictures a call; got ${input.shots.length}.`);
    return input.shots.map((s, i) => {
        const at = `shots[${i}]`;
        const view = s.view ?? 'eye';
        if (view === 'back' && s.from !== undefined)
            throw new Refusal(`${at}: a back view is placed by toward, yaw, pitch and distance, not from.`);
        if (view === 'eye' && s.distance !== undefined)
            throw new Refusal(`${at}: distance goes with view back.`);
        return {
            view, ...(s.from !== undefined ? { from: fromOrigin(host, s.from, origin, `${at}.from`) } : {}), ...(s.toward !== undefined ? { toward: fromOrigin(host, s.toward, origin, `${at}.toward`) } : {}),
            ...(s.yaw !== undefined ? { yaw: s.yaw } : {}), ...(s.pitch !== undefined ? { pitch: s.pitch } : {}), ...(s.distance !== undefined ? { distance: s.distance } : {}),
        };
    });
}
/** The planned pieces, as place and place_layout would place them. */
async function gatherPlanned(host, input, gather) {
    const list = input.layout ?? [];
    if (list.length > SCENE_LAYOUT_MAX)
        throw new Refusal(`At most ${SCENE_LAYOUT_MAX} planned pieces a call; got ${list.length}.`);
    const made = new Map();
    const problems = [];
    for (const [i, p] of list.entries()) {
        try {
            const at = (Array.isArray(p.at) ? p.at : [p.at?.x, p.at?.y, p.at?.z]);
            if (at.length !== 3 || !at.every((n) => typeof n === 'number' && Math.abs(n) <= CAMERA_REACH))
                throw new KitError('at must be [x, y, z] in gibsons from the origin.');
            if ((p.piece === undefined) === (p.object === undefined))
                throw new KitError('give piece (a kit piece) or object (an SNO payload), one of them.');
            const key = p.piece !== undefined ? `${p.piece}|${p.turn ?? 0}|${p.scale ?? 0}` : '';
            let it = made.get(key);
            if (!it) {
                it = p.piece !== undefined ? pieceOf(host.kits, p) : objectOf(p);
                if (key)
                    made.set(key, it);
            }
            await gather.planned(it.shard, at, p.label ?? it.name, input.height);
        }
        catch (err) {
            if (!(err instanceof KitError))
                throw err;
            problems.push(`layout[${i}]: ${err.message}`);
        }
    }
    if (problems.length)
        throw new Refusal(`Not drawn: ${problems.length} planned piece(s) cannot be read.\n${problems.slice(0, 20).join('\n')}${problems.length > 20 ? `\n... and ${problems.length - 20} more.` : ''}`);
    return list.length;
}
function pieceOf(kits, p) {
    const k = kitObject(kits, String(p.piece), { turn: p.turn, scale: p.scale });
    return { shard: withAuthoredConstrain(k.shard), name: k.shard.name };
}
function objectOf(p) {
    let raw = p.object;
    if (typeof raw === 'string') {
        try {
            raw = JSON.parse(raw);
        }
        catch {
            throw new KitError('object is a string that is not JSON; give the SNO payload as an object.');
        }
    }
    const v = validateSnoPayload(raw);
    if (!v.ok)
        throw new KitError(`the payload is not valid SNO. ${v.errors.slice(0, 5).join(' ')}`);
    const unit = v.shard.unit + (p.scale ?? 0);
    if (unit > 84)
        throw new KitError('scale would put its unit past 84.');
    return { shard: withAuthoredConstrain({ ...turnModel(v.shard, quarters(p.turn)), unit }), name: v.shard.name };
}
/** What is already hidden at the origin's cube, but for `without`; and with doors open, the rooms behind the agent's own. */
async function gatherPlaced(host, input, origin, reader, gather) {
    const without = (input.without ?? []).map((id) => id.trim().toLowerCase());
    if (without.some((id) => !/^[0-9a-f]{8,64}$/.test(id)))
        throw new Refusal('without lists ids as survey, find or placed print them: at least 8 hex characters each.');
    const keys = await surveyKeys(origin.position, SURVEY_MIN_DEPTH);
    const cube = regionBase(origin.position, SCAN_MAX_HEIGHT);
    const own = input.doors === 'open' ? host.doors.doors.filter((d) => d.plane === origin.plane && sameBase(regionBase({ x: BigInt(d.at.x), y: BigInt(d.at.y), z: BigInt(d.at.z) }, SCAN_MAX_HEIGHT), cube)) : [];
    for (const d of own) {
        const door = openedDoorOf(d, host.me);
        const room = roomBagOf(door, regionKeyAt(door.at, door.height, MAX_COMPUTE_HEIGHT).key);
        keys.set(room.lookupId, room);
    }
    const opened = new Set(own.map((d) => d.doorId));
    const there = { drawn: 0, left: 0, doors: own.length, tooMuch: 0, sealed: 0, unread: {} };
    const held = new Held();
    const unread = (what) => {
        const key = what in there.unread || Object.keys(there.unread).length < KINDS_NAMED ? what : 'thing of another kind this server does not read';
        there.unread[key] = (there.unread[key] ?? 0) + 1;
    };
    await reader.read(keys, origin.plane, (bag) => {
        // A room is read from its door's signer alone (DECK-0004 3.7.3), as find and playtest read it.
        const room = 'room' in bag.key ? bag.key.room : null;
        if (room && bag.event.pubkey !== room.signer)
            return;
        if (bag.entries.length === 0)
            there.sealed++;
        // Those left out as too much are counted by the reader.
        const leftOut = new Set(bag.leftOut.map(entryKey));
        for (const e of unreadEntries(bag)) {
            if (leftOut.has(entryKey(e)))
                continue;
            const plane = planeOfEntry(e);
            if (plane !== null && plane !== origin.plane)
                continue;
            unread(unreadWords(e));
        }
        for (const h of bag.items) {
            if (!namesNoPlane(h) && h.plane !== origin.plane)
                continue;
            if (h.type === 'chest' && doorMisplaced(h.inner.tags, h.at, bag.key, room !== null)) {
                unread(MISPLACED_DOOR);
                continue;
            }
            const ids = [h.eventId, objectHandle(h.eventId)];
            if (without.some((w) => ids.some((id) => id.startsWith(w)))) {
                there.left++;
                continue;
            }
            held.add(h, bag.event.pubkey === host.me);
        }
    });
    for (const h of held.inOrder()) {
        await gather.hidden(host.quiet(h), doorHeightOf(h.inner.tags) !== null && opened.has(h.eventId));
        there.drawn++;
    }
    there.tooMuch = held.dropped;
    return there;
}
/** What an object weighs while it waits to be drawn: its corners and faces, and those of what it carries. */
function weightOf(s) {
    let n = sizeOf(s);
    for (const o of Object.values(s.objects ?? {}))
        for (const list of [o?.vertices, o?.faces])
            if (Array.isArray(list))
                n += list.length;
    return n;
}
/**
 * The things found, as many as a scene has room for: the agent's own first,
 * then the lightest, so what a stranger made too heavy is what is left out.
 * Copies of an object hold it once and it is counted once, whether a bag
 * names it or holds it again letter for letter; each adds a little for
 * itself and for what it places.
 */
export class Held {
    mine = [];
    others = [];
    objects = new Map();
    weight = 0;
    dropped = 0;
    add(h, mine) {
        const object = this.share(h);
        const it = { h: object ? { ...h, shard: object.shard } : h, object, own: 100 + (h.shard?.parts?.length ?? 0) * 100 };
        if (mine) {
            this.mine.push(it);
            return;
        }
        if (object && object.copies++ === 0)
            this.weight += object.weight;
        this.others.push(it);
        this.weight += it.own;
        if (this.weight > 1.25 * SCENE_MAX_SIZE)
            this.trim();
    }
    static keyOf(h) {
        return h.ref ? h.shard : h.inner.content;
    }
    share(h) {
        if (!h.shard)
            return null;
        const key = Held.keyOf(h);
        let object = this.objects.get(key);
        if (!object)
            this.objects.set(key, (object = { shard: h.shard, weight: weightOf(h.shard), copies: 0 }));
        return object;
    }
    /** The heaviest are last, every copy of one of them together. */
    static sorted(list) {
        return list.sort((a, b) => (a.object?.weight ?? 0) + a.own - (b.object?.weight ?? 0) - b.own);
    }
    trim() {
        Held.sorted(this.others);
        while (this.weight > SCENE_MAX_SIZE) {
            const { h, object, own } = this.others.pop();
            this.weight -= own;
            this.dropped++;
            if (object && --object.copies === 0) {
                this.weight -= object.weight;
                this.objects.delete(Held.keyOf(h));
            }
        }
    }
    inOrder() {
        if (this.weight > SCENE_MAX_SIZE)
            this.trim();
        return [this.mine, this.others].flatMap((list) => Held.sorted(list).map((x) => x.h));
    }
}
const sameBase = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
/** The scene tool. */
export async function scene(host, input, signal) {
    const origin = input.origin === undefined ? host.here : place(host, input.origin, host.here, 'origin');
    const shots = shotsOf(host, input, origin);
    const shape = input.shape ?? 'wide';
    const size = SCENE_SIZES[shape][input.size ?? 'normal'];
    const time = input.time ?? Date.now() / 1000;
    const placed = input.placed ?? true;
    if (!placed && !input.layout?.length)
        throw new Refusal('Nothing to draw: placed is false and layout is empty.');
    if (!placed && (input.without?.length || input.doors === 'open'))
        throw new Refusal('without and doors go with what is already placed: leave placed out.');
    let reader = null;
    const quietly = () => (reader ??= host.reader());
    try {
        // What an object places, by its public address (DECK-0003 1.10). One sealed to a place opens only from its own bag, so it is not drawn.
        let refused = null;
        const gather = new Gather(origin, async (ref) => {
            let asked;
            try {
                asked = quietly();
            }
            catch (err) {
                refused = err;
                return 'not asked';
            }
            const ev = await asked.resolve(ref);
            if (typeof ev === 'string')
                return ev;
            if (!isAuthentic(ev) || ev.tags.some((t) => t[0] === 'encrypted'))
                return 'not found';
            try {
                return new Fetched(JSON.parse(ev.content), ev.pubkey);
            }
            catch {
                return 'not found';
            }
        });
        const planned = await gatherPlanned(host, input, gather);
        if (refused)
            throw refused;
        const there = placed ? await gatherPlaced(host, input, origin, quietly(), gather) : null;
        const read = there ? quietly().outcome() : null;
        const job = { ...gather.out, shots, shape, width: size[0], height: size[1], time };
        const began = performance.now();
        const pictures = await drawInThread(job, signal);
        return report({ job, pictures, planned, there, read, gather, size, seconds: (performance.now() - began) / 1000, doors: input.doors ?? 'shut' });
    }
    catch (err) {
        if (err instanceof Refusal)
            throw err;
        // An error's own words may name the place, and the server logs them.
        throw new Refusal('The scene could not be drawn. Nothing was published or kept. Try again, with fewer pictures or a smaller layout if it happens twice.');
    }
    finally {
        // Assigned inside a closure, which the compiler does not follow.
        ;
        reader?.close();
    }
}
const one = (n) => gibsonsText(Math.round(n * 10) / 10);
const at = (v) => `[${v.map(one).join(', ')}]`;
const percent = (share) => (share >= 0.095 ? `${Math.round(share * 100)}%` : share >= 0.001 ? `${(share * 100).toFixed(1)}%` : 'under 0.1%');
function report({ job, pictures, planned, there, read, gather, size, seconds, doors }) {
    const { things } = job;
    const name = (i) => `${quoted(things[i].name)}${things[i].planned && there ? ' (planned)' : ''}`;
    const names = (list, max = 8) => `${list.slice(0, max).map(name).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;
    const { notDrawn } = gather;
    const views = pictures.map((p) => {
        const warnings = [];
        if (p.shown === 0)
            warnings.push(p.fogged ? `nothing is in view: ${p.fogged} thing(s) this way are lost in the fog, the nearest ${one(p.foggedFrom)} gibsons off` : 'nothing is in view this way');
        if (p.inside.length)
            warnings.push(`the camera is inside ${names(p.inside)}`);
        if (p.tooNear !== undefined)
            warnings.push(`a face is ${one(p.tooNear)} gibsons from the eye; ONOSENDAI pushes a player's eye back from a face that near, so stand elsewhere`);
        for (const f of p.flicker.slice(0, 5))
            warnings.push(f.a === f.b ? `${name(f.a)} has faces of two colours in one plane (${percent(f.share)} of the picture): they will flicker. Move one a little` : `${name(f.a)} and ${name(f.b)} have faces in one plane (${percent(f.share)} of the picture): they will flicker. Move one a little`);
        if (p.flicker.length > 5)
            warnings.push(`${p.flicker.length - 5} more pairs flicker`);
        if (p.partly.length)
            warnings.push(`${names(p.partly)} ${p.partly.length === 1 ? 'is' : 'are'} too heavy to draw whole: what is missing of ${p.partly.length === 1 ? 'it' : 'them'} a player may see`);
        if (p.leftOut)
            warnings.push(`${p.leftOut} thing(s) were left out: too much to draw. A player may see them`);
        if (p.unchecked)
            warnings.push('there are too many faces round the camera to say whether it is inside something');
        if (p.glow && p.glow.drawn < p.glow.wanted)
            warnings.push(`a visitor's screen has room for the glow of ${p.glow.drawn} of the ${p.glow.wanted} glowing points in view, and is drawn so here`);
        return { p, warnings };
    });
    const text = [
        `${pictures.length} picture(s) of ${planned ? `${planned} planned piece(s)` : ''}${planned && there ? ' and ' : ''}${there ? `${there.drawn} thing(s) already placed` : ''}${there?.left ? `, without the ${there.left} you left out` : ''}, as ONOSENDAI shows them on a ${job.shape === 'phone' ? 'phone held upright' : 'laptop'}. Nothing was published. Positions are gibsons from the origin you gave, +x right, +y up, +z toward the black sun; yaw 0 looks toward the black sun and 90 to its right. Names are their authors' words.`,
        ...views.flatMap(({ p, warnings }, i) => [
            `PICTURE ${i + 1}, ${p.view === 'eye' ? `a player's eye at ${at(p.camera)}, ${p.feet.standing ? `standing on what is there at y ${one(p.feet.y)}` : 'nothing underfoot, so floating or in a ship\'s seat'}` : `VIEW pulled back ${one(p.distance)} gibsons, the camera at ${at(p.camera)}`}, yaw ${one(p.yaw)}, pitch ${one(p.pitch)}. ${Math.round(p.across)} degrees across, ${Math.round(p.tall)} tall. The fog begins ${one(p.fog.near)} gibsons off and is black at ${one(p.fog.far)}.`,
            ...warnings.map((w) => `  WARNING: ${w}.`),
            ...(p.shown ? [`  Largest of the ${p.shown} in view, nearest first: ${p.seen.map((s) => `${name(s.thing)} ${percent(s.share)}, ${one(s.distance)} off, at ${Math.round(s.at[0] * 100)}% across ${Math.round(s.at[1] * 100)}% down`).join('; ')}.`] : []),
            ...(p.covered.length ? [`  This way but not to be seen, behind others or too small: ${names(p.covered)}.`] : []),
            ...(p.fogged && p.shown ? [`  Lost in the fog: ${p.fogged}, from ${one(p.foggedFrom)} gibsons.`] : []),
        ]),
        `NOT IN THE PICTURES: ${[
            'terrain, nebulas, Auroras, the black sun, sprites, other players and their names, a ship\'s own cockpit',
            ...Object.entries(notDrawn.boxes).map(([what, n]) => `${n} ${what}(s) as they look (a blue one-gibson box stands for each)`),
            ...(notDrawn.sounds ? [`${notDrawn.sounds} sound(s)`] : []),
            ...(notDrawn.parts ? [`${notDrawn.parts} object(s) placed inside others, not found on your relays`] : []),
            ...(notDrawn.partsNotAsked ? [`${notDrawn.partsNotAsked} object(s) placed inside others that no relay was asked for: the time ran out, or no relay was left`] : []),
            ...(notDrawn.partsUnread ? [`${notDrawn.partsUnread} object(s) placed inside others that this server cannot read or that are nested too deep`] : []),
            ...(notDrawn.partsCut ? [`some of what ${notDrawn.partsCut} object(s) place: more than a scene draws`] : []),
            ...(notDrawn.tooHeavy + (there?.tooMuch ?? 0) ? [`${notDrawn.tooHeavy + (there?.tooMuch ?? 0)} thing(s) too heavy for a scene, the heaviest at the place`] : []),
            ...(there?.sealed ? [`${there.sealed} bag(s) here that did not open with their cube's key`] : []),
            ...Object.entries(there?.unread ?? {}).map(([what, n]) => `${n} ${what}`),
            ...(there ? [`${doors === 'open' ? '' : 'what is behind locked doors (doors: "open" shows the rooms of your own); '}bags outside the h${SCAN_MAX_HEIGHT} cube that holds the origin, and small ones survey would miss`] : ['whatever is already there (placed: false)']),
        ].join('; ')}.`,
        ...(read && !read.whole ? [`NOT ALL THAT IS THERE WAS READ, so something already placed may be missing: ${[
                ...read.failed.map((f) => `${f.url} did not answer in full`), ...(read.unasked ? [`${read.unasked} cubes no relay was asked about`] : []), ...(read.unopened ? [`${read.unopened} bag(s) there was no time to open`] : []),
                ...(read.leftOut ? [leftOutWords(read.leftOut, 'they are not in the pictures')] : []), ...(read.cuts ? ['more bags than one read takes'] : []),
            ].join('; ')}.`] : []),
        `Drawn in ${seconds.toFixed(1)} s${read ? `, after ${read.seconds.toFixed(1)} s of reading` : ''}. Each picture is ${size[0]} by ${size[1]}, about ${imageTokens(size)} tokens.`,
    ].join('\n');
    return {
        text,
        images: pictures.map((p) => ({ data: Buffer.from(p.png.buffer, p.png.byteOffset, p.png.byteLength).toString('base64'), mimeType: 'image/png' })),
        data: {
            planned, placed: there, size: { width: size[0], height: size[1], tokensEach: imageTokens(size) }, time: job.time, wholeRead: read ? read.whole : null, notDrawn,
            pictures: views.map(({ p, warnings }) => ({
                view: p.view, camera: p.camera, yaw: p.yaw, pitch: p.pitch, ...(p.distance !== undefined ? { distance: p.distance } : {}), ...(p.feet ? { feet: p.feet } : {}), degrees: { across: p.across, tall: p.tall }, fog: p.fog, warnings,
                seen: p.seen.map((s) => ({ name: things[s.thing].name, planned: things[s.thing].planned, at: things[s.thing].at, share: s.share, distance: s.distance, across: s.at[0], down: s.at[1] })), shown: p.shown,
                covered: p.covered.slice(0, NAMES_LISTED).map((i) => things[i].name), fogged: p.fogged, leftOut: p.leftOut, partly: p.partly.slice(0, NAMES_LISTED).map((i) => things[i].name), filled: p.filled, faces: p.faces, ...(p.glow ? { glow: p.glow } : {}), ms: Math.round(p.ms), pngBytes: p.png.byteLength,
            })),
            eyeOverFeet: EYE_OVER_FEET, seconds: Number(seconds.toFixed(2)),
        },
    };
}
//# sourceMappingURL=tool.js.map