// gather.ts: what stands at a place, made ready to draw (model.ts): things
// already hidden there, as a bag reader hands them over, and things only
// planned. Everything is moved to offsets from the scene's origin here, so
// past this file nothing knows where in cyberspace it is.
import { fromPayload } from 'sno-core/shards';
import { partMatrix, resolveParts, withAuthor } from 'sno-core/parts';
import { originIsCorner, poseAt } from '../nearby.js';
import { sceneModel } from './model.js';
/** Placed objects one scene draws at most, over everything in it (DECK-0003 1.10). A visitor's screen has a budget of its own. */
const SCENE_MAX_PARTS = 5000;
/** Different objects fetched for them at most. */
const SCENE_MAX_FETCHED = 200;
/** The blue of a message's box and of an item's (ONOSENDAI src/scene/ItemModel.tsx ITEM_BOX_BLUE), in linear light, as the app's own line colours are. */
const BOX_BLUE = [0.0685, 0.366, 1];
/** One line that runs along all twelve edges of a cube. */
const CUBE_PATH = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 0], [0, 0, 1], [1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], [0, 0, 1], [0, 1, 1], [1, 1, 1], [0, 1, 1], [0, 1, 0]];
const BLUE_BOX = {
    mode: 'lines', positions: Float32Array.from(CUBE_PATH.flatMap(([x, y, z]) => [x - 0.5, y - 0.5, z - 0.5])), colors: Float32Array.from(CUBE_PATH.flatMap(() => BOX_BLUE)),
    faces: new Uint32Array(0), faceColors: null, opacity: 0.55, motions: [], solid: false,
};
const offset = (p, from) => [Number(p.x - from.x), Number(p.y - from.y), Number(p.z - from.z)];
export class Gather {
    origin;
    fetch;
    out = { models: [], pieces: [], things: [] };
    notDrawn = { parts: 0, boxes: {}, sounds: 0 };
    numbers = new Map();
    budget = { left: SCENE_MAX_PARTS, models: { left: SCENE_MAX_FETCHED } };
    /** `fetch` answers with the payload a reference names, or null. */
    constructor(origin, fetch) {
        this.origin = origin;
        this.fetch = fetch;
    }
    /** Something already hidden, in the cube of its bag; `opened` draws a door as it is once opened. */
    async hidden(h, opened) {
        const at = offset(h.at, this.origin.position);
        if (h.type === 'audio') {
            this.notDrawn.sounds++;
            return;
        }
        if (h.shard) {
            // Its table counts only under the pubkey of the event it came in.
            await this.shard(withAuthor(h.shard, h.inner.pubkey), at, { name: h.shard.name, position: h.at, height: h.height, planned: false });
            return;
        }
        const door = h.type === 'chest' && h.inner.tags.some((t) => t[0] === 'door');
        const name = h.chest?.name ?? h.key?.name ?? 'message';
        if (h.type === 'chest') {
            const look = lookOf(h.inner.tags, door && opened);
            // A door that wears an open look of nothing is gone from sight once opened.
            if (look) {
                await this.shard(withAuthor(look, h.inner.pubkey), at, { name, position: h.at, height: h.height, planned: false });
                return;
            }
        }
        const what = door ? 'door' : h.type === 'chest' ? 'chest' : h.type === 'key' ? 'item' : 'message';
        this.notDrawn.boxes[what] = (this.notDrawn.boxes[what] ?? 0) + 1;
        const thing = this.out.things.push({ name, planned: false, at }) - 1;
        this.out.pieces.push({ model: this.number(BLUE_BOX, () => BLUE_BOX), thing, at: at.map((v) => v + 0.5), scale: 1, pose: null, links: [], clip: null });
    }
    /** Something planned: `at` may hold parts of a gibson. With a height it is cut as its bag's cube will cut it. */
    async planned(shard, at, name, height) {
        const o = this.origin.position;
        const [x, y, z] = at.map((v) => BigInt(Math.floor(v)));
        await this.shard(shard, at, { name, position: { x: o.x + x, y: o.y + y, z: o.z + z }, height, planned: true });
    }
    async shard(shard, at, as) {
        const corner = originIsCorner(shard);
        const pose = shard.up === true && this.origin.plane === 0 ? poseAt(as.position, shard.spin) : null;
        const thing = this.out.things.push({ name: as.name, planned: as.planned, at }) - 1;
        const stand = at.map((v) => v + (corner ? 0 : 0.5));
        const scale = 2 ** shard.unit;
        let clip = null;
        if (as.height !== undefined) {
            // The bag's cube, grown by half a gibson for an object drawn from its gibson's centre (DECK-0003 1.12).
            const h = BigInt(as.height), grow = corner ? 0 : 0.5;
            const lo = offset({ x: (as.position.x >> h) << h, y: (as.position.y >> h) << h, z: (as.position.z >> h) << h }, this.origin.position);
            clip = { lo: lo.map((v) => v - grow), hi: lo.map((v) => v + 2 ** as.height + grow) };
        }
        const root = this.number(shard, () => sceneModel(shard));
        if (shard.vertices.length > 0)
            this.out.pieces.push({ model: root, thing, at: stand, scale, pose, links: [], clip });
        if (!shard.parts?.length)
            return;
        // What it places: never cut at the cube (ONOSENDAI ShardMesh Placements).
        const walk = (placed, unit, parent, links) => {
            for (const p of placed) {
                if (!p.model) {
                    this.notDrawn.parts++;
                    continue;
                }
                const model = this.number(p.model, () => sceneModel(p.model));
                const chain = [{ matrix: partMatrix(p.part, unit, p.model.unit), parent }, ...links];
                if (p.model.vertices.length > 0)
                    this.out.pieces.push({ model, thing, at: stand, scale, pose, links: chain, clip: null });
                walk(p.children, p.model.unit, model, chain);
            }
        };
        walk(await resolveParts(shard, this.fetch, { budget: this.budget }), shard.unit, root, []);
    }
    number(key, make) {
        let n = this.numbers.get(key);
        if (n === undefined)
            this.numbers.set(key, (n = this.out.models.push(make()) - 1));
        return n;
    }
}
/** The look a chest or a door wears (DECK-0004 3.6), closed or open; null when it names none this server can read, and a player sees the app's own. */
function lookOf(tags, open) {
    const tag = tags.find((t) => t[0] === 'look' && (t[2] === 'open') === open);
    if (!tag)
        return null;
    try {
        return fromPayload(JSON.parse(tag[1]), 'look');
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=gather.js.map