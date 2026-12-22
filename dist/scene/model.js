// model.ts: a place to draw, as the drawing thread takes it: each different
// object once, as flat arrays (copying a city of vertex objects to a thread
// would hold the server up longer than drawing it), and where each copy of it
// stands. Everything is measured from the scene's origin, so the numbers stay
// small and no coordinate crosses to the thread.
//
// Two frames. Cyberspace's axes, which an SNO's model and every offset an
// agent gives use: +x right, +y up, +z toward the black sun. And the render
// frame, which ONOSENDAI draws in: the same with z negated (sno-core
// toRender). Names say which; pictures come out the same way round as the app's.
import { animOf } from 'sno-core/anim';
import { drawnGlow, drawnPointSize } from 'sno-core/glow';
import { TICKS_PER_UNIT, drawnOpacity } from 'sno-core/shards';
import { blocks } from '../walkConstrain.js';
/** An object as flat arrays. */
export function sceneModel(s) {
    const n = s.vertices.length;
    const positions = new Float32Array(n * 3);
    const colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
        const { p, t, c } = s.vertices[i];
        positions[i * 3] = p[0] + (t ? t[0] / TICKS_PER_UNIT : 0);
        positions[i * 3 + 1] = p[1] + (t ? t[1] / TICKS_PER_UNIT : 0);
        positions[i * 3 + 2] = -(p[2] + (t ? t[2] / TICKS_PER_UNIT : 0));
        colors[i * 3] = c[0];
        colors[i * 3 + 1] = c[1];
        colors[i * 3 + 2] = c[2];
    }
    const faces = new Uint32Array(s.faces.length * 3);
    s.faces.forEach((f, i) => faces.set(f, i * 3));
    let faceColors = null;
    if (s.facecolors && s.facecolors.length === s.faces.length && s.faces.length > 0) {
        faceColors = new Float32Array(s.faces.length * 3);
        s.facecolors.forEach((c, i) => faceColors.set(c, i * 3));
    }
    const size = drawnPointSize(s);
    const glow = drawnGlow(s);
    return {
        mode: s.mode, positions, colors, faces, faceColors, opacity: drawnOpacity(s), motions: animOf(s), solid: blocks(s),
        ...(size !== undefined ? { pointSize: size / TICKS_PER_UNIT } : {}),
        ...(glow ? { glow: { light: glow.style === 'light', radius: glow.radius / TICKS_PER_UNIT, strength: glow.strength / 100 } } : {}),
    };
}
//# sourceMappingURL=model.js.map