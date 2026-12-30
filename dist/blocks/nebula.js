// nebula.ts: the hardness of the chunks round a place, and the survey queue
// that works through them (owner, 2026-12-30: "I would love to have XOR go
// and survey a nebula for me, especially when I find it").
//
// - HARDNESS: each chunk's 64 cubes of 8 gibsons, by terrain K (the same
//   hashes a move's cost and ONOSENDAI's nebula are drawn from), folded as
//   the survey card shows it: |K - 8|, 0 to 8. A nebula is where it is high:
//   blue where K is low, red where it is high. Nothing here generates or
//   shows a chunk's ground or where a block lies; the rare band can only
//   appear in a chunk whose hardest cube is hard enough, which is why a
//   nebula is good hunting ground.
// - THE QUEUE: the chunks to survey and the spots (chunks to stand in) that
//   cover them, kept in the state directory (blocks-queue.json) so a restart
//   goes on. The queue never moves the agent: the server never moves it on
//   its own. It surveys what the agent's charge reaches from where it
//   stands, then asks the model to hop to the next spot, or to report.
//   Nothing here touches a relay.
import { placeOf } from '../space/coords.js';
import { chunkFromId, chunkId, chunkOf, chunkPlus } from './ground.js';
import * as R from './reference.js';
const AXIS_MASK = R.AXIS_MASK;
/** The most chunks out from the middle the nebula tool and the queue read: 2 is a 5x5x5 of 125 chunks. */
export const NEBULA_RADIUS_MAX = 2;
/** The hardness of a chunk from terrain K at its 64 cubes (never its ground). */
export function chunkHardness(c) {
    let max = -1, sum = 0, extremeK = 8;
    for (let j = 0; j < 4; j++)
        for (let k = 0; k < 4; k++)
            for (let i = 0; i < 4; i++) {
                const K = R.terrainK((c.X + BigInt(8 * i)) & AXIS_MASK, (c.Y + BigInt(8 * j)) & AXIS_MASK, (c.Z + BigInt(8 * k)) & AXIS_MASK, c.P);
                const h = Math.abs(K - 8);
                sum += h;
                // As the generator picks its most extreme cube: the greatest hardness, at equal hardness the higher K.
                if (h > max || (h === max && K > extremeK)) {
                    max = h;
                    extremeK = K;
                }
            }
    return { max, mean: Math.round((sum / 64) * 10) / 10, side: max < 2 ? 'none' : extremeK < 8 ? 'blue' : 'red' };
}
/** The chunks within `radius` of a middle chunk (a cube of them), each with its offset. */
export function chunksRound(middle, radius) {
    const out = [];
    for (let dy = -radius; dy <= radius; dy++)
        for (let dz = -radius; dz <= radius; dz++)
            for (let dx = -radius; dx <= radius; dx++) {
                out.push({ offset: [dx, dy, dz], chunk: chunkPlus(middle, dx, dy, dz) });
            }
    return out;
}
/** The hardness of every chunk round a place, hardest first. */
export function nebulaRound(place, radius) {
    return chunksRound(chunkOf(place.position, place.plane), radius)
        .map((n) => ({ offset: n.offset, ...chunkHardness(n.chunk) }))
        .sort((a, b) => b.max - a.max || b.mean - a.mean);
}
/** Chunks apart on the widest axis, wrapping as the axes do; Infinity across planes. */
export function chunksApart(a, b) {
    if (a.P !== b.P)
        return Infinity;
    const axis = (u, v) => {
        const d = (u - v) & AXIS_MASK;
        const e = (v - u) & AXIS_MASK;
        const m = d < e ? d : e;
        return m > 1n << 40n ? Infinity : Number(m >> 5n);
    };
    return Math.max(axis(a.X, b.X), axis(a.Y, b.Y), axis(a.Z, b.Z));
}
const QUEUE_FILE = 'blocks-queue.json';
/** The survey queue, kept in the state directory. */
export class SurveyQueue {
    dir;
    q;
    constructor(dir) {
        this.dir = dir;
        const raw = dir.readJson(QUEUE_FILE, null);
        this.q = raw && raw.version === 1 && Array.isArray(raw.chunks) ? raw : null;
    }
    get file() { return this.q; }
    /** Whether the queue still has work it can do on its own (it surveys what the charge reaches). */
    active() { return this.q !== null && (this.q.state === 'running' || this.q.state === 'hop'); }
    /** A new queue: the chunks round `middle` at least `minHardness` hard, replacing any old one. */
    start(middle, radius, minHardness, now) {
        const chunks = chunksRound(middle, radius)
            .map((n) => ({ id: chunkId(n.chunk), offset: n.offset, hardness: chunkHardness(n.chunk).max, state: 'waiting' }))
            .filter((c) => c.hardness >= minHardness);
        this.q = { version: 1, middle: chunkId(middle), radius, minHardness, startedAt: now, state: 'running', nextSpot: null, chunks };
        this.save();
        return this.q;
    }
    stop() {
        if (!this.q || !this.active())
            return;
        this.q.state = 'stopped';
        this.save();
    }
    /** The waiting chunks within one chunk of where the agent stands: what one charge round it surveys. */
    waitingInReach(at) {
        return (this.q?.chunks ?? []).filter((c) => c.state === 'waiting' && chunksApart(chunkFromId(c.id), at) <= 1);
    }
    /** Mark a chunk of the queue. */
    mark(id, state, extra = {}) {
        const c = this.q?.chunks.find((x) => x.id === id);
        if (!c)
            return;
        c.state = state;
        if (extra.why !== undefined)
            c.why = extra.why;
        if (extra.card !== undefined)
            c.card = extra.card;
    }
    /**
     * After a pass: done when nothing waits; otherwise the spot to stand in
     * next, the chunk whose 27 hold the most waiting chunks, nearest the agent
     * at a tie.
     */
    settle(at) {
        const q = this.q;
        if (!q || !this.active())
            return;
        const waiting = q.chunks.filter((c) => c.state === 'waiting').map((c) => chunkFromId(c.id));
        if (waiting.length === 0) {
            q.state = 'done';
            q.nextSpot = null;
            this.save();
            return;
        }
        if (waiting.some((c) => chunksApart(c, at) <= 1)) {
            q.state = 'running';
            q.nextSpot = null;
            this.save();
            return;
        }
        let best = null, bestN = -1, bestFar = Infinity;
        for (const spot of chunksRound(chunkFromId(q.middle), q.radius).map((n) => n.chunk)) {
            const n = waiting.filter((c) => chunksApart(c, spot) <= 1).length;
            const far = chunksApart(spot, at);
            if (n > bestN || (n === bestN && far < bestFar)) {
                best = spot;
                bestN = n;
                bestFar = far;
            }
        }
        q.state = 'hop';
        q.nextSpot = best ? chunkId(best) : null;
        this.save();
    }
    reported() {
        if (!this.q)
            return;
        this.q.state = 'reported';
        this.save();
    }
    save() {
        if (this.q)
            this.dir.writeJson(QUEUE_FILE, this.q);
    }
}
/** The center of a chunk, as a place: where a hop to the chunk aims and where a report's link points. */
export function chunkCenter(c) {
    return placeOf({ x: c.X + 16n, y: c.Y + 16n, z: c.Z + 16n }, c.P);
}
//# sourceMappingURL=nebula.js.map