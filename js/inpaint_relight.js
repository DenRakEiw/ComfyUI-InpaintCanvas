// Generated from scumble-app/scumble renderer/editor/inpaint_relight.js by tools/build_node.py. Do not edit here: edit it in the app repo and build.
// @ts-check
// Inpaint Canvas - relight light model, fit, Kelvin conversion and shading maths (L0a)
// Orthographic height-field lighting from depth maps (PLAN_RELIGHT_BUILD.md sec 4.1).
// Pure ASCII, no DOM at import: runs under plain Node, in Web Workers, and in the renderer.

import { sampleMap, passToMap, rg8View, guideView, SAMPLE_GLSL } from "./inpaint_maps.js";
import { snapField, snapParams, u16At, snapRgb, SNAP_GLSL } from "./inpaint_edges.js";
import { sstep } from "./inpaint_weights.js";
import { registerGLFilter } from "./inpaint_filters_gl.js";
import { bilinearResize } from "./inpaint_depth.js";
import { heightNormals, shadowMarch, boxBlurs, horizonAo } from "./px/kernels.js";
import { CancelledError } from "./inpaint_pool.js";
import { RGB16_GLSL, rgb16Bilinear, rgb16Views } from "./inpaint_surfacefx.js";

/**
 * Whether a relight pass lights the surface maps' own colour (SP6, docs/PLAN_SURFACE_PAINT.md): the layer's `surface`
 * switch on and both maps (shading, residual) present as rgb16. Otherwise the fitted colour of before, unchanged.
 */
export function relightSurfaceOn(params, info) {
    const m = info && info.maps;
    return !!(params && params.surface && m && m.shading && m.residual && m.shading.enc === "rgb16" && m.residual.enc === "rgb16");
}

/**
 * With the surface maps on (SP6) and a normals map in the document, the light's facing comes from MoGe-2's normals
 * instead of the depth map's gradient: the normals map (rgba8, (n + 1) / 2) and the 2 x 2 matrix [a, b, c, d] that takes
 * its vector's x, y (its own frame) into the depth map's (relight works in the depth map's frame): the normals map's
 * frame into the document's, then the document's into the depth map's (both a turn or a mirror, so the inverse is the
 * transpose). MoGe's z points away from the viewer, relight's towards it: z changes sign. Null when not in use.
 */
export function relightNormalsOf(params, info) {
    if (!relightSurfaceOn(params, info)) return null;
    const N = info.maps.normals, D = info.maps.depth;
    if (!N || N.enc !== "rgba8" || !N.data || !D) return null;
    const fr = (map) => {
        const xf = map.xf || [map.w, 0, 0, map.h, 0, 0];
        const la = Math.hypot(xf[0], xf[1]) || 1, lb = Math.hypot(xf[2], xf[3]) || 1;
        return [xf[0] / la, xf[1] / la, xf[2] / lb, xf[3] / lb];   // columns: the map's x and y in the document
    };
    const [nax, nay, nbx, nby] = fr(N), [dax, day, dbx, dby] = fr(D);
    // doc = Fn * v; depth = Fd^T * doc
    const m = [dax * nax + day * nay, dax * nbx + day * nby, dbx * nax + dby * nay, dbx * nbx + dby * nby];
    return { map: N, m };
}

/** A relight normal (towards the viewer) from MoGe-2's packed normal at a pixel: the map's bytes / 255 in, [x, y, z] out. */
export function relightNormalFromMoge(r, g, b, m) {
    const mx = 2 * r - 1, my = 2 * g - 1, mz = 2 * b - 1;
    const x = m[0] * mx + m[1] * my, y = m[2] * mx + m[3] * my, z = -mz;
    const len = Math.hypot(x, y, z);
    return len > 1e-6 ? [x / len, y / len, z / len] : [0, 0, 1];
}

/**
 * The normal relight uses where MoGe-2's normals are on (SP6): MoGe's where its mask (the normals map's A, bilinear) is
 * full, the depth map's (nx, ny, nz) where it is 0 (the sky, where MoGe saw no surface: Wrap keeps the depth's way there
 * too), the two mixed along the mask's soft edge. The shader's u_mnOn branch is the same.
 * @param {number} nx @param {number} ny @param {number} nz the depth map's normal
 * @param {number[]} moge MoGe-2's normal (relightNormalFromMoge)
 * @param {number} a the mask, 0..1
 * @returns {number[]}
 */
export function relightNormalOnMask(nx, ny, nz, moge, a) {
    if (a >= 254.5 / 255) return moge;   // a bilinear sum of 255s can fall a hair under 255
    if (!(a > 0)) return [nx, ny, nz];
    const dl = Math.hypot(nx, ny, nz);
    const d = dl > 1e-5 ? [nx / dl, ny / dl, nz / dl] : [0, 0, 1];
    const x = d[0] + (moge[0] - d[0]) * a, y = d[1] + (moge[1] - d[1]) * a, z = d[2] + (moge[2] - d[2]) * a;
    const len = Math.hypot(x, y, z);
    return len > 1e-6 ? [x / len, y / len, z / len] : [0, 0, 1];
}

// ---- the march on the pool in stripes (K12, docs/PLAN_WASM_BUILD.md section 4.5) ---------------------------------------------

/** The fewest rows a stripe of a march takes (about 45 ms of a point light's full march at 4096 x 2731). */
export const STRIPE_MIN_ROWS = 32;

/**
 * Stripes a march is cut into for each of the pool's workers, when the route relightStripes is not set: 4 x 8 = 32
 * stripes of about 85 rows at 4096 x 2731, each about 100-150 ms, so a mip chain (INTERACTIVE) waits at most one stripe.
 */
export const STRIPES_PER_WORKER = 4;

/**
 * The stripes of a march over `h` rows: `count` contiguous pieces as even as whole rows allow, fewer when they would be
 * under `minRows` rows (one for a map that short), as [row0, rows] in order, covering 0..h once.
 * @param {number} h
 * @param {number} count
 * @param {number} [minRows]
 * @returns {Array<[number, number]>}
 */
export function stripePlan(h, count, minRows = STRIPE_MIN_ROWS) {
    const rows = Math.max(0, Math.floor(h) || 0);
    const n = Math.max(1, Math.min(Math.floor(count) || 1, Math.floor(rows / Math.max(1, minRows)) || 1));
    /** @type {Array<[number, number]>} */
    const plan = [];
    for (let i = 0; i < n; i++) {
        const a = Math.floor((i * rows) / n), b = Math.floor(((i + 1) * rows) / n);
        if (b > a) plan.push([a, b - a]);
    }
    return plan;
}

/**
 * One light's shadow march on the worker pool (`pool`: inpaint_pool.js `WorkerPool`), resolving to its channel (w * h
 * bytes). `args`: the relight_shadow job's fields but the rows (`depth`, `w`, `h`, `scale`, `light`, `radius`, `taps`,
 * `steps`, `bias`, `key`). A depth map on a SharedArrayBuffer is marched in `stripes` stripes (`stripePlan`) into one
 * SharedArrayBuffer `out` that every stripe writes at its own rows (both kernels write at row0 * w), the replies carry
 * only their rows; otherwise (the node's page is not isolated) and with `stripes` 0 or 1 it is one job a light, its reply
 * transferred, as before K12. Every stripe goes in `group` at `priority`; when one fails or answers other rows than it
 * was sent, the march rejects and the rest of its group is cancelled. A group cancelled from outside (a newer march of
 * the channel superseded this one) rejects with the pool's CancelledError (`err.cancelled`).
 * `budget` > 0 (K12b, the full marches): the stripes go through the pool's feed (`feedMarch`), which keeps at most
 * `budget` stripes of all fed marches on the pool at once; a fed march is cancelled with `cancelMarch`, not
 * `pool.cancel` alone. 0 posts every stripe at once (the quick marches; the route relightFeed 0).
 * @param {any} pool
 * @param {any} args
 * @param {{ priority?: number, group?: any, stripes?: number, budget?: number }} [opts]
 * @returns {Promise<Uint8Array>}
 */
export async function marchOnPool(pool, args, { priority = 1, group = null, stripes = 0, budget = 0 } = {}) {
    const { depth, w, h } = args;
    const shared = typeof SharedArrayBuffer === "function" && !!depth && depth.buffer instanceof SharedArrayBuffer;
    if (!shared || !(stripes > 1)) {
        const res = await pool.run("relight_shadow", { ...args, row0: 0, rows: h }, [], { priority, group });
        return new Uint8Array(res.vis);
    }
    const out = new Uint8Array(new SharedArrayBuffer(w * h));
    const plan = stripePlan(h, stripes);
    if (budget > 0) return feedMarch(pool, args, out, plan, { priority, group, budget });
    try {
        const replies = await pool.map(plan.map(([row0, rows]) => ({ op: "relight_shadow", args: { ...args, out, row0, rows } })), { priority, group });
        for (let i = 0; i < plan.length; i++) {
            const r = replies[i];
            if (!r || r.row0 !== plan[i][0] || r.rows !== plan[i][1]) {
                throw new Error(`relight_shadow: stripe ${i} answered rows ${r ? r.row0 : "-"}+${r ? r.rows : "-"}, it was sent ${plan[i][0]}+${plan[i][1]}`);
            }
        }
    } catch (err) {
        if (group !== null && group !== undefined) pool.cancel(group);
        throw err;
    }
    return out;
}

// ---- the marches' feed (K12b, docs/PLAN_WASM_BUILD.md section 7 "Stop 5") -----------------------------------------------------
//
// K12 posted a march's stripes at once, so other NORMAL pool work (a transform's resample rows, a file's read) queued
// behind every stripe of every full march in flight: eight small jobs after a three-light move waited about 1 s. The
// feed of a pool keeps at most `budget` stripes of all fed marches posted at once, first come first served across the
// marches, and posts the next as one answers, in that answer's microtask. The window gives the pool's size + 1: every
// worker busy and one stripe queued, so a worker that frees takes that stripe before any EXPORT work (an upload's
// encode, an export's bands: the classes keep their order, as with every stripe queued), and a NORMAL job posted
// meanwhile waits for two stripes to answer at most, not for the marches. One feed per pool, so marches of every layer
// and every tab of the page share the budget. A stripe carries the fields its march was posted with
// (`pool.defaults()` once a march, as K12's stripes all took them at the march's start). A march cancelled from outside
// (`cancelMarch`: its stripes not posted yet are dropped, the posted ones cancelled in the pool) or failing rejects,
// and its stripes not posted yet are never posted; on a pool that is terminated (`pool.terminated`) or off, every march
// still waiting rejects and nothing more is posted. A running stripe the pool cancelled leaves the feed's count at once
// although its worker still runs it, so right after a supersede the next march's stripes may queue behind it (one
// stripe round, accepted).

/** pool -> its feed: { flying (stripes posted, not answered), limit (the budget), marches (stripes left to post, in order), dropped (stripes never posted: cancelled or failed) } */
const FEEDS = new WeakMap();

function feedOf(pool) {
    let f = FEEDS.get(pool);
    if (!f) FEEDS.set(pool, (f = { flying: 0, limit: 0, marches: [], dropped: 0, posted: 0, peak: 0 }));
    return f;
}

/**
 * The feed's counters for `pool` (tests, the harness): { flying, waiting (stripes not posted yet), marches, posted,
 * dropped, peak (the most stripes posted at once), limit }.
 * @param {any} pool
 */
export function marchFeedStats(pool) {
    const f = FEEDS.get(pool);
    if (!f) return { flying: 0, waiting: 0, marches: 0, posted: 0, dropped: 0, peak: 0, limit: 0 };
    return { flying: f.flying, waiting: f.marches.reduce((a, m) => a + m.plan.length - m.next, 0), marches: f.marches.length, posted: f.posted, dropped: f.dropped, peak: f.peak, limit: f.limit };
}

/** A fed march ends: its stripes not posted yet are dropped (counted), and it rejects with `err` once. */
function feedFail(f, m, err) {
    if (m.over) return;
    m.over = true;
    const i = f.marches.indexOf(m);
    if (i >= 0) f.marches.splice(i, 1);
    f.dropped += m.plan.length - m.next;
    m.next = m.plan.length;
    m.reject(err);
}

function feedPump(pool, f) {
    if (pool.terminated || pool.off) {
        // a pool that is gone (terminate: tests, a harness's fresh pool) or off: the marches still waiting fail here, or
        // their stripes would start new workers on a terminated pool that nothing ever stops
        const err = new Error(pool.terminated ? "pool terminated" : "no worker pool");
        for (const m of f.marches.slice()) feedFail(f, m, err);
        return;
    }
    while (f.marches.length && f.flying < f.limit) {
        const m = f.marches[0];
        const i = m.next++;
        if (m.next >= m.plan.length) f.marches.shift();
        const [row0, rows] = m.plan[i];
        f.flying++;
        f.posted++;
        if (f.flying > f.peak) f.peak = f.flying;
        let p;
        try {
            p = pool.run("relight_shadow", { ...m.fields, ...m.args, out: m.out, row0, rows }, [], { priority: m.priority, group: m.group });
        } catch (err) {
            p = Promise.reject(err);
        }
        p.then((r) => {
            f.flying--;
            if (!m.over) {
                if (!r || r.row0 !== row0 || r.rows !== rows) {
                    feedFail(f, m, new Error(`relight_shadow: stripe ${i} answered rows ${r ? r.row0 : "-"}+${r ? r.rows : "-"}, it was sent ${row0}+${rows}`));
                    if (m.group !== null && m.group !== undefined) pool.cancel(m.group);
                } else if (++m.done === m.plan.length) {
                    m.over = true;
                    m.resolve(m.out);
                }
            }
            feedPump(pool, f);
        }, (err) => {
            f.flying--;
            if (!m.over) {
                feedFail(f, m, err);
                // a stripe that failed: the rest of the march's group goes too (a cancel from outside did that already)
                if (!(err && err.cancelled) && m.group !== null && m.group !== undefined) pool.cancel(m.group);
            }
            feedPump(pool, f);
        });
    }
}

/**
 * One march through the pool's feed (`marchOnPool` with a budget): its `plan`'s stripes into `out`, at most `budget`
 * stripes of all fed marches posted at once.
 * @param {any} pool
 * @param {any} args
 * @param {Uint8Array} out
 * @param {Array<[number, number]>} plan
 * @param {{ priority: number, group: any, budget: number }} opts
 * @returns {Promise<Uint8Array>}
 */
function feedMarch(pool, args, out, plan, { priority, group, budget }) {
    const f = feedOf(pool);
    f.limit = Math.max(1, Math.floor(budget) || 1);
    return new Promise((resolve, reject) => {
        const fields = typeof pool.defaults === "function" ? pool.defaults() : null;
        f.marches.push({ args, out, plan, priority, group, fields, next: 0, done: 0, over: false, resolve, reject });
        feedPump(pool, f);
    });
}

/**
 * Cancels the march of `group` on `pool` (a newer march of the channel supersedes it): its stripes still in the feed are
 * dropped and never posted, the posted ones cancelled in the pool (queued ones never run, a running one's answer is
 * dropped); the march rejects with the pool's CancelledError. Returns the stripes cancelled (dropped + the pool's).
 * @param {any} pool
 * @param {any} group
 * @returns {number}
 */
export function cancelMarch(pool, group) {
    if (group === null || group === undefined) return 0;
    const f = FEEDS.get(pool);
    let n = 0;
    if (f) {
        for (const m of f.marches.slice()) {
            if (m.group !== group) continue;
            n += m.plan.length - m.next;
            feedFail(f, m, new CancelledError(group));
        }
    }
    return n + pool.cancel(group);
}

const DUMMY_NORMALS = { data: new Uint8Array([128, 128, 255, 255]), width: 1, height: 1, channels: 4, linear: true };
const DUMMY_VIS = { data: new Uint8Array([255, 255, 255, 255]), width: 1, height: 1, channels: 4, linear: true };
const DUMMY_RG8 = { data: new Uint8Array([0, 0]), width: 1, height: 1, channels: 2 };
const DUMMY_RGBA8 = { data: new Uint8Array([0, 0, 0, 255]), width: 1, height: 1, channels: 4 };

/**
 * Samples a continuous (x, y) point on a RGBA8 buffer with bilinear interpolation and border clamp.
 * @param {Uint8Array|Uint8ClampedArray} data
 * @param {number} w
 * @param {number} h
 * @param {number} x
 * @param {number} y
 * @returns {[number, number, number, number]}
 */
function sampleRgbaBilinear(data, w, h, x, y) {
    const qx = Math.max(0, Math.min(w - 1, x - 0.5));
    const qy = Math.max(0, Math.min(h - 1, y - 0.5));
    const x0 = Math.floor(qx);
    const y0 = Math.floor(qy);
    const x1 = Math.min(w - 1, x0 + 1);
    const y1 = Math.min(h - 1, y0 + 1);
    const fx = qx - x0;
    const fy = qy - y0;
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;
    const i00 = (y0 * w + x0) * 4;
    const i10 = (y0 * w + x1) * 4;
    const i01 = (y1 * w + x0) * 4;
    const i11 = (y1 * w + x1) * 4;
    return [
        w00 * data[i00] + w10 * data[i10] + w01 * data[i01] + w11 * data[i11],
        w00 * data[i00 + 1] + w10 * data[i10 + 1] + w01 * data[i01 + 1] + w11 * data[i11 + 1],
        w00 * data[i00 + 2] + w10 * data[i10 + 2] + w01 * data[i01 + 2] + w11 * data[i11 + 2],
        w00 * data[i00 + 3] + w10 * data[i10 + 3] + w01 * data[i01 + 3] + w11 * data[i11 + 3],
    ];
}


/**
 * Where the surface maps' light S is too dark to divide by (docs/PLAN_SURFACE_PAINT.md, the hand test of 2026-11-14):
 * the colour (p - R) / S multiplies every bit of noise by 1 / S, 15 to 40 times in a shadow, and S's channels differ
 * there, so a deep shadow came out speckled and falsely coloured. The trust w = smoothstep(lo, hi, luma(S)): at w = 1
 * (S's luma at `hi` or above, so 1 / S stays under about 3, the fitted route's Recover) the surface branch as before; below it S's channels go towards their luma (no false colour)
 * and the result towards the fitted route (surface off), which it is at w = 0.
 */
export const RELIGHT_SURFACE_TRUST = Object.freeze([0.1, 0.35]);

export const LIGHT_MAX = 4;
export const LIGHT_TYPES = Object.freeze(["point", "sun", "spot"]);
/** The relight routes: the in-app filter and the generative ones (the host's relightWhole), as the row's route select lists them. */
export const RELIGHT_ROUTES = Object.freeze(["app", "magnific", "fal-iclight", "fal-bria", "comfycloud", "comfyui"]);

export const KELVIN_PRESETS = Object.freeze([
    Object.freeze({ kelvin: 2700, label: "Tungsten" }),
    Object.freeze({ kelvin: 3200, label: "Halogen" }),
    Object.freeze({ kelvin: 4000, label: "Fluorescent" }),
    Object.freeze({ kelvin: 5500, label: "Daylight" }),
    Object.freeze({ kelvin: 6500, label: "Overcast" }),
    Object.freeze({ kelvin: 8000, label: "Shade" }),
    Object.freeze({ kelvin: 10000, label: "Blue sky" }),
]);

export const SPOT_GOBOS = Object.freeze(["none", "blinds", "window", "leaves", "stripes", "layer"]);

// ---- a gobo from a layer (relight phase 2) ----------------------------------------------------------------------------
// A spot whose gobo is "layer" projects the layer `gobo_layer` names: its pixels with its mask, fitted into a square
// cell of RELIGHT_GOBO_CELL px (the four spots' cells in one 2 x 2 atlas, one texture), as luminance times alpha: white
// and opaque lets the light through, black or transparent stops it (to 5 %, as the patterns). The square spans the
// cone (its inner edge at the cell's middle of each side), its x along the picture's x and its y along the picture's
// y, so a spot aimed straight at the picture shows the layer as it lies on the canvas; outside the square no light.

/** A gobo cell's side in the atlas (the atlas is twice that on each side). */
export const RELIGHT_GOBO_CELL = 512;

/** The atlas value of an RGBA8 pixel: its luminance times its alpha, 0..255 (R = G = B = A). */
export function goboFromRgba(rgba) {
    const out = new Uint8Array(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
        const v = Math.round((0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) * rgba[i + 3] / 255);
        out[i] = v; out[i + 1] = v; out[i + 2] = v; out[i + 3] = v;
    }
    return out;
}

/**
 * A layer gobo's value 0..1 at the spot's square coordinates (x, y in -1..1 across the cone) in cell `cell` of the
 * atlas (`{ data, w, h }`, RGBA8, bilinear at the texel centres as the shader's linear filter); 0 outside the square.
 */
export function goboLayerValue(atlas, cell, x, y) {
    if (!atlas || !atlas.data || !(Math.abs(x) <= 1 && Math.abs(y) <= 1)) return 0;
    const C = RELIGHT_GOBO_CELL;
    const px = Math.max(0.5, Math.min(C - 0.5, (x * 0.5 + 0.5) * C)) + (cell % 2) * C;
    const py = Math.max(0.5, Math.min(C - 0.5, (y * 0.5 + 0.5) * C)) + Math.floor(cell / 2) * C;
    return sampleRgbaBilinear(atlas.data, atlas.w, atlas.h, px, py)[0] / 255;
}

/**
 * The axes a layer gobo lies on, for a spot pointing along the unit `s`: x the picture's x without its part along s
 * (the picture's y for a spot along x), y = x cross s. A spot along -z gives x = (1, 0, 0), y = (0, 1, 0).
 */
export function goboLayerAxes(sx, sy, sz) {
    let ux = 1 - sx * sx, uy = -sx * sy, uz = -sx * sz;
    if (Math.hypot(ux, uy, uz) < 1e-4) { ux = -sy * sx; uy = 1 - sy * sy; uz = -sy * sz; }
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    return [ux, uy, uz, uy * sz - uz * sy, uz * sx - ux * sz, ux * sy - uy * sx];
}

// ---- perspective (relight phase 2) -----------------------------------------------------------------------------------
// With the switch `perspective` and MoGe-2's point map in the document (Image > Surface Maps), relight places every
// pixel and every light in metres in front of a camera, instead of on the depth map's relief seen straight from above:
// a pixel at (u, v) lies at ((u - cx) / F, (v - cy) / F, -1) * Z (x right, y down, z towards the viewer, as the
// normals), F the point map's focal length and (cx, cy) its centre on the picture, and Z from the depth map by the
// line 1 / Z = alpha + beta * far fitted to the point map's own distances. A point, spot or its aim lies on the ray
// through its handle, Close/Far moving it along that ray (-30: 30 % of the way from the surface there to the camera),
// so the handle stays where the light is seen; its Range is in a scale of the scene's size (the picture's width at the
// middle distance). A sun keeps its direction. Gloss looks back at the camera, not straight down. The shadows and the
// Occlusion still come from the depth map's relief (the march stays on the height field).

/** The fewest point-map samples the camera's fit takes. */
export const RELIGHT_CAMERA_MIN = 32;

const CAMERAS = new WeakMap();   // depth map -> { key, cam }

/**
 * The camera relight's perspective works in, from the depth map `D` and MoGe-2's point map `P` (rgb16, meta lo, hi,
 * f): `M` and `o` take a depth-map pixel (mx, my) to ((u - cx) / F, (v - cy) / F), `alpha` and `beta` give 1 / Z from
 * the depth map's far value, `zmax` caps Z (the sky), `S` the scene's size (the Range's unit, metres). Null without
 * the maps, with too few points, or when the fit does not say "farther is farther" (beta >= 0). Cached per depth map.
 */
export function relightCamera(D, P) {
    if (!D || !D.data || !P || !P.data || !P.meta || !(P.meta.f > 0) || !Array.isArray(P.meta.lo) || !Array.isArray(P.meta.hi)) return null;
    const key = `${relightMapKey(D)}|${relightMapKey(P)}|${P.w}x${P.h}|${P.meta.f}`;
    const hit = CAMERAS.get(D);
    if (hit && hit.key === key) return hit.cam;
    const cam = fitCamera(D, P);
    CAMERAS.set(D, { key, cam });
    return cam;
}

function fitCamera(D, P) {
    const pxf = P.xf || [P.w, 0, 0, P.h, 0, 0];
    const z0 = P.meta.lo[2], zs = (P.meta.hi[2] - P.meta.lo[2]) / 65535;
    const step = Math.max(1, Math.floor(Math.max(P.w, P.h) / 64));
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    const zsList = [];
    for (let v = Math.floor(step / 2); v < P.h; v += step) {
        for (let u = Math.floor(step / 2); u < P.w; u += step) {
            const i = (v * P.w + u) * 3;
            if (P.data[i] === 0 && P.data[i + 1] === 0 && P.data[i + 2] === 0) continue;   // a point the mask dropped
            const Z = z0 + P.data[i + 2] * zs;
            if (!(Z > 0)) continue;
            const qu = (u + 0.5) / P.w, qv = (v + 0.5) / P.h;
            const far = sampleMap(D, pxf[0] * qu + pxf[2] * qv + pxf[4], pxf[1] * qu + pxf[3] * qv + pxf[5]);
            const y = 1 / Z;
            n++; sx += far; sy += y; sxx += far * far; sxy += far * y;
            zsList.push(Z);
        }
    }
    if (n < RELIGHT_CAMERA_MIN) return null;
    const den = n * sxx - sx * sx;
    if (!(Math.abs(den) > 1e-12)) return null;
    const beta = (n * sxy - sx * sy) / den, alpha = (sy - beta * sx) / n;
    if (!(beta < 0) || !Number.isFinite(alpha)) return null;
    zsList.sort((a, b) => a - b);
    const zmed = zsList[Math.floor(zsList.length / 2)];
    // the point map's focal length and centre on the picture (packPoints: the principal point at the map's centre)
    const colU = Math.hypot(pxf[0], pxf[1]), colV = Math.hypot(pxf[2], pxf[3]);
    const F = P.meta.f * colU / P.w;
    const cx = pxf[0] * 0.5 + pxf[2] * 0.5 + pxf[4], cy = pxf[1] * 0.5 + pxf[3] * 0.5 + pxf[5];
    // a depth-map pixel to the picture, then to the camera's normalised coordinates
    const dxf = D.xf || [D.w, 0, 0, D.h, 0, 0];
    const M = [dxf[0] / (D.w * F), dxf[2] / (D.h * F), dxf[1] / (D.w * F), dxf[3] / (D.h * F)];
    const o = [(dxf[4] - cx) / F, (dxf[5] - cy) / F];
    return { M, o, alpha, beta, zmax: 4 * P.meta.hi[2], S: zmed * Math.max(colU, colV) / F, F, cx, cy, zmed };
}

/** Z at a depth map's far value (relightCamera's line, capped at zmax). */
export function cameraZ(cam, far) {
    return 1 / Math.max(cam.alpha + cam.beta * far, 1 / cam.zmax);
}

/**
 * A depth-map pixel's place in metres (towards the viewer as +z), at its far value.
 * @returns {[number, number, number]}
 */
export function cameraPoint(cam, mx, my, far) {
    const Z = cameraZ(cam, far);
    return [(cam.M[0] * mx + cam.M[1] * my + cam.o[0]) * Z, (cam.M[2] * mx + cam.M[3] * my + cam.o[1]) * Z, -Z];
}

/** Whether a relight layer lights in perspective: its switch on and a camera from the document's maps. */
export function relightPerspOf(params, info) {
    if (!params || !params.perspective || !info || !info.maps) return null;
    return relightCamera(info.maps.depth, info.maps.points);
}

/**
 * A light in perspective: lightToMap's answer with the position (mx, my, mz = lz), the Range and a spot's aim in
 * metres (a sun keeps its direction). The handle's place on the picture through the depth map's pixel frame.
 */
export function lightToCamera(light, map, cam, params = null) {
    const lm = lightToMap(light, map, params);
    if (light.type === "sun" || !cam) return lm;
    const toPx = (x, y) => {
        if (!map || !map.xf) return [x, y];
        const m = passToMap(map, 1);
        return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    };
    const dist = Number.isFinite(light.dist) ? Number(light.dist) : -30;
    const [hx, hy] = toPx(Number(light.x) || 0, Number(light.y) || 0);
    const Zs = cameraZ(cam, sampleMap(map, light.x, light.y));
    const k = Math.max(0.02, 1 + dist / 100);
    const nx = cam.M[0] * hx + cam.M[1] * hy + cam.o[0], ny = cam.M[2] * hx + cam.M[3] * hy + cam.o[1];
    const ZL = Zs * k;
    const out = { ...lm, mx: nx * ZL, my: ny * ZL, mz: -ZL, lz: -ZL, rangeInMapPixels: (Math.max(1, Number.isFinite(light.range) ? Number(light.range) : 50) / 100) * cam.S };
    if (light.aim && Array.isArray(light.aim)) {
        const [ax, ay] = toPx(Number(light.aim[0]) || 0, Number(light.aim[1]) || 0);
        const Za = cameraZ(cam, sampleMap(map, light.aim[0], light.aim[1]));
        out.aim = [(cam.M[0] * ax + cam.M[1] * ay + cam.o[0]) * Za, (cam.M[2] * ax + cam.M[3] * ay + cam.o[1]) * Za, -Za];
    }
    return out;
}

/**
 * The shader's one texture for the AO map and the gobo atlas (a filter has ten sampler units, relight's maps take the
 * rest): the AO map at the top left, the atlas below it at row `goboY`, each read clamped to its own part. Kept on the
 * layer's cache under the two maps' keys; null when there is neither.
 * @returns {{ data: Uint8Array, w: number, h: number, key: string, goboY: number }|null}
 */
export function relightAux(cache, ao, gobo) {
    if (!ao && !gobo) return null;
    const key = `${ao ? ao.key + "@" + ao.w + "x" + ao.h : "-"}|${gobo ? gobo.key : "-"}`;
    if (cache && cache.aux && cache.aux.key === key) return cache.aux;
    const w = Math.max(ao ? ao.w : 1, gobo ? gobo.w : 1), goboY = ao ? ao.h : 0, h = goboY + (gobo ? gobo.h : 0);
    const data = new Uint8Array(w * h * 4);
    const put = (src, y0) => { for (let y = 0; y < src.h; y++) data.set(src.data.subarray(y * src.w * 4, (y + 1) * src.w * 4), ((y0 + y) * w) * 4); };
    if (ao) put(ao, 0);
    if (gobo) put(gobo, goboY);
    const aux = { data, w, h, key, goboY };
    if (cache) cache.aux = aux;
    return aux;
}

export const LIGHT_PRESETS = Object.freeze([
    Object.freeze({
        id: "studio_portrait",
        label: "Studio portrait",
        description: "Classic 3-point studio lighting with key, fill, and rim",
        lights: [
            Object.freeze({ type: "point", rx: 0.70, ry: 0.35, dist: -35, intensity: 120, color: 4000, diffusion: 35, specular: 25, range: 60 }),
            Object.freeze({ type: "point", rx: 0.30, ry: 0.40, dist: -30, intensity: 45, color: 6500, diffusion: 50, specular: 10, range: 70 }),
            Object.freeze({ type: "point", rx: 0.20, ry: 0.25, dist: 15, intensity: 90, color: 5500, diffusion: 20, specular: 40, range: 50 }),
        ],
    }),
    Object.freeze({
        id: "warm_sunset",
        label: "Warm sunset",
        description: "Warm directional low sun with soft skylight fill",
        lights: [
            Object.freeze({ type: "sun", rx: 0.85, ry: 0.65, dist: -10, intensity: 150, color: 2700, diffusion: 25, specular: 30 }),
            Object.freeze({ type: "point", rx: 0.25, ry: 0.25, dist: -40, intensity: 40, color: 8000, diffusion: 60, specular: 0, range: 80 }),
        ],
    }),
    Object.freeze({
        id: "cyberpunk_neon",
        label: "Cyberpunk neon",
        description: "Vivid opposing magenta and electric cyan neon with purple rim",
        lights: [
            Object.freeze({ type: "point", rx: 0.20, ry: 0.45, dist: -25, intensity: 140, color: "#ff0077", diffusion: 25, specular: 50, range: 55 }),
            Object.freeze({ type: "point", rx: 0.80, ry: 0.45, dist: -25, intensity: 130, color: "#00e5ff", diffusion: 25, specular: 50, range: 55 }),
            Object.freeze({ type: "spot", rx: 0.50, ry: 0.15, dist: 20, intensity: 90, color: "#8b00ff", diffusion: 20, specular: 40, cone: 45, edge: 30, rax: 0.50, ray: 0.50 }),
        ],
    }),
    Object.freeze({
        id: "rembrandt",
        label: "Rembrandt",
        description: "High 45-degree key light creating signature triangle highlight",
        lights: [
            Object.freeze({ type: "spot", rx: 0.75, ry: 0.25, dist: -40, intensity: 135, color: 3200, diffusion: 20, specular: 20, range: 60, cone: 35, edge: 25, rax: 0.45, ray: 0.55 }),
            Object.freeze({ type: "point", rx: 0.25, ry: 0.50, dist: -30, intensity: 30, color: 5500, diffusion: 60, specular: 0, range: 75 }),
        ],
    }),
    Object.freeze({
        id: "soft_window",
        label: "Soft window",
        description: "Large diffuse daylight window with gentle room bounce",
        lights: [
            Object.freeze({ type: "point", rx: 0.15, ry: 0.40, dist: -35, intensity: 110, color: 5500, diffusion: 70, specular: 15, range: 90 }),
            Object.freeze({ type: "point", rx: 0.85, ry: 0.60, dist: -20, intensity: 25, color: 3200, diffusion: 80, specular: 0, range: 80 }),
        ],
    }),
    Object.freeze({
        id: "dramatic_rim",
        label: "Dramatic rim",
        description: "Two powerful kicker/rim lights highlighting subject contours",
        lights: [
            Object.freeze({ type: "point", rx: 0.15, ry: 0.35, dist: 25, intensity: 150, color: 5500, diffusion: 15, specular: 60, range: 45 }),
            Object.freeze({ type: "point", rx: 0.85, ry: 0.35, dist: 25, intensity: 130, color: 4000, diffusion: 15, specular: 50, range: 45 }),
            Object.freeze({ type: "point", rx: 0.50, ry: 0.50, dist: -50, intensity: 20, color: 5500, diffusion: 75, specular: 0, range: 80 }),
        ],
    }),
    Object.freeze({
        id: "golden_hour",
        label: "Golden hour",
        description: "Low golden sun angle with rich warm amber fill",
        lights: [
            Object.freeze({ type: "sun", rx: 0.25, ry: 0.30, dist: -15, intensity: 160, color: 2700, diffusion: 30, specular: 35 }),
            Object.freeze({ type: "point", rx: 0.75, ry: 0.65, dist: -30, intensity: 50, color: 3200, diffusion: 55, specular: 10, range: 70 }),
        ],
    }),
    Object.freeze({
        id: "film_noir",
        label: "Film noir",
        description: "High-contrast focused spotlight with sharp falloff and venetian blinds",
        lights: [
            Object.freeze({ type: "spot", rx: 0.80, ry: 0.20, dist: -45, intensity: 160, color: 3200, diffusion: 10, specular: 30, range: 50, cone: 25, edge: 10, rax: 0.40, ray: 0.55, gobo: "blinds" }),
            Object.freeze({ type: "point", rx: 0.20, ry: 0.70, dist: -20, intensity: 15, color: 6500, diffusion: 50, specular: 0, range: 60 }),
        ],
    }),
]);

/**
 * Instantiates lights from a preset scaled to the document size.
 * @param {string} presetId
 * @param {{ width?: number, height?: number }|null} [size=null]
 * @returns {object[]|null}
 */
export function applyLightPreset(presetId, size = null) {
    const preset = LIGHT_PRESETS.find((p) => p.id === presetId);
    if (!preset) return null;
    const w = size?.width || 1024;
    const h = size?.height || 1024;
    const result = preset.lights.map((tmpl, idx) => {
        const x = Math.round(tmpl.rx * w);
        const y = Math.round(tmpl.ry * h);
        const aim = (tmpl.rax != null && tmpl.ray != null)
            ? [Math.round(tmpl.rax * w), Math.round(tmpl.ray * h)]
            : [x, Math.round(y + 100)];
        return {
            id: `light_${idx + 1}`,
            type: tmpl.type || "point",
            x,
            y,
            dist: tmpl.dist ?? -30,
            intensity: tmpl.intensity ?? 100,
            color: tmpl.color ?? 5500,
            diffusion: tmpl.diffusion ?? 30,
            specular: tmpl.specular ?? 0,
            range: tmpl.range ?? 50,
            on: true,
            cone: tmpl.cone ?? 30,
            edge: tmpl.edge ?? 20,
            gobo: tmpl.gobo ?? "none",
            aim,
        };
    });
    return normalizeLights(result, size);
}

/**
 * Parses a hex colour string into [r, g, b] in 0..1 (sRGB).
 * @param {string} hex
 * @returns {[number, number, number]}
 */
export function hexToRgb(hex) {
    if (typeof hex !== "string") return [1, 1, 1];
    let s = hex.trim();
    if (s.startsWith("#")) s = s.slice(1);
    if (s.length === 3) {
        s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    }
    if (s.length !== 6) return [1, 1, 1];
    const val = parseInt(s, 16);
    if (Number.isNaN(val)) return [1, 1, 1];
    return [((val >> 16) & 255) / 255, ((val >> 8) & 255) / 255, (val & 255) / 255];
}

/**
 * Transfers sRGB channel value in 0..1 to linear light.
 * @param {number} c
 * @returns {number}
 */
export function srgbToLinear(c) {
    const v = Math.max(0, Math.min(1, c));
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * Transfers linear light channel value to sRGB.
 * @param {number} c
 * @returns {number}
 */
export function linearToSrgb(c) {
    const v = Math.max(0, c);
    return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1.0 / 2.4) - 0.055;
}

/**
 * Internal raw Planckian approximation for blackbody radiation (Tanner Helland method).
 * @param {number} kelvin
 * @returns {[number, number, number]}
 */
function rawKelvinLinear(kelvin) {
    const temp = Math.max(1000, Math.min(10000, Number(kelvin) || 5500)) / 100;
    let r, g, b;
    if (temp <= 66) {
        r = 255;
        g = 99.4708025861 * Math.log(temp) - 161.1195681661;
        if (temp <= 19) {
            b = 0;
        } else {
            b = 138.5177312231 * Math.log(temp - 10) - 305.0447927307;
        }
    } else {
        r = 329.698727446 * Math.pow(temp - 60, -0.1332047592);
        g = 288.1221695283 * Math.pow(temp - 60, -0.0755148492);
        b = 255;
    }
    const rNorm = Math.max(0, Math.min(255, r)) / 255;
    const gNorm = Math.max(0, Math.min(255, g)) / 255;
    const bNorm = Math.max(0, Math.min(255, b)) / 255;
    return [srgbToLinear(rNorm), srgbToLinear(gNorm), srgbToLinear(bNorm)];
}

const RAW_5500 = rawKelvinLinear(5500);

/**
 * Converts a Kelvin colour temperature (1000..10000 K) or hex colour string
 * into linear RGB, normalized so luminance (Rec. 709) is exactly 1.0,
 * and 5500 K is neutral white [1.0, 1.0, 1.0].
 * @param {number|string} k - Kelvin number or hex colour string
 * @returns {[number, number, number]} Linear RGB components
 */
export function kelvinToRgb(k) {
    if (typeof k === "string" && k.trim().startsWith("#")) {
        const [sr, sg, sb] = hexToRgb(k);
        const lr = srgbToLinear(sr), lg = srgbToLinear(sg), lb = srgbToLinear(sb);
        const luma = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
        if (luma > 1e-6) return [lr / luma, lg / luma, lb / luma];
        return [0, 0, 0];
    }
    const raw = rawKelvinLinear(typeof k === "number" ? k : Number(k) || 5500);
    const cr = raw[0] / RAW_5500[0];
    const cg = raw[1] / RAW_5500[1];
    const cb = raw[2] / RAW_5500[2];
    const luma = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    if (luma > 1e-6) {
        return [cr / luma, cg / luma, cb / luma];
    }
    return [1, 1, 1];
}

/**
 * Returns an sRGB hex colour string ("#rrggbb") for a light colour
 * (which can be a Kelvin number or a hex string).
 * @param {number|string} color
 * @returns {string}
 */
export function lightColorHex(color) {
    if (typeof color === "string" && color.trim().startsWith("#")) {
        const h = color.trim().toLowerCase();
        if (h.length === 4) {
            return "#" + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
        }
        if (h.length === 7) return h;
    }
    const [lr, lg, lb] = kelvinToRgb(color);
    const sr = Math.max(0, Math.min(255, Math.round(linearToSrgb(lr) * 255)));
    const sg = Math.max(0, Math.min(255, Math.round(linearToSrgb(lg) * 255)));
    const sb = Math.max(0, Math.min(255, Math.round(linearToSrgb(lb) * 255)));
    return "#" + [sr, sg, sb].map((c) => c.toString(16).padStart(2, "0")).join("");
}

/**
 * The relight LoRA's strength in percent (0..100; the routes send it / 100 as strength_model). Unset is 100. A value in
 * (0, 1] is a fraction, stored under the default 1.0 that 77da63f shipped (the slider steps by 5): read as v x 100 %.
 * @param {any} v
 * @returns {number}
 */
export function loraPercent(v) {
    const n = Number(v);
    if (v == null || v === "" || !Number.isFinite(n)) return 100;
    return Math.max(0, Math.min(100, n > 0 && n <= 1 ? n * 100 : n));
}

/**
 * Creates a default light configuration object.
 * @param {number} [i=0]
 * @param {{ width?: number, height?: number }|null} [size=null]
 * @returns {object}
 */
export function defaultLight(i = 0, size = null) {
    const w = size && size.width ? size.width : 1024;
    const h = size && size.height ? size.height : 1024;
    const cx = w * 0.5;
    const cy = h * 0.5;
    const offsets = [
        [0, 0],
        [-w * 0.25, -h * 0.2],
        [w * 0.25, -h * 0.2],
        [0, h * 0.25],
    ];
    const [ox, oy] = offsets[i % offsets.length];
    return {
        id: `light_${i + 1}`,
        type: "point",
        x: Math.round(cx + ox),
        y: Math.round(cy + oy),
        dist: -30,
        intensity: 100,
        color: 5500,
        diffusion: 30,
        specular: 0,
        range: 50,
        on: true,
        cone: 30,
        edge: 20,
        gobo: "none",
        aim: [Math.round(cx + ox), Math.round(cy + oy + 100)],
    };
}

/**
 * Normalizes an array of lights, clamping fields, dropping unknown fields,
 * deduplicating IDs, and capping at LIGHT_MAX (4) entries.
 * Returns an empty array if passed [] or non-array.
 * @param {any[]} list
 * @param {{ width?: number, height?: number }|null} [size=null]
 * @returns {object[]}
 */
export function normalizeLights(list, size = null) {
    if (typeof list === "string") {
        try {
            list = JSON.parse(list);
        } catch (_) {
            list = [];
        }
    }
    if (!Array.isArray(list) || list.length === 0) return [];
    const out = [];
    const count = Math.min(LIGHT_MAX, list.length);
    const seenIds = new Set();

    for (let i = 0; i < count; i++) {
        const item = list[i] || {};
        let id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
        if (!id || seenIds.has(id)) {
            let n = 1;
            while (seenIds.has(`light_${n}`)) n++;
            id = `light_${n}`;
        }
        seenIds.add(id);

        const type = LIGHT_TYPES.includes(item.type) ? item.type : "point";
        const xVal = Number(item.x);
        const yVal = Number(item.y);
        const x = Number.isFinite(xVal) ? Math.max(-50000, Math.min(50000, xVal)) : (size?.width ? size.width * 0.5 : 512);
        const y = Number.isFinite(yVal) ? Math.max(-50000, Math.min(50000, yVal)) : (size?.height ? size.height * 0.5 : 512);
        const distVal = Number(item.dist);
        const dist = Math.max(-100, Math.min(100, Number.isFinite(distVal) ? distVal : -30));
        const intVal = Number(item.intensity);
        const intensity = Math.max(0, Math.min(300, Number.isFinite(intVal) ? intVal : 100));

        let color = 5500;
        if (typeof item.color === "string" && item.color.trim().startsWith("#")) {
            const h = item.color.trim();
            if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(h)) {
                color = h.toLowerCase();
            }
        } else {
            const cNum = Number(item.color);
            if (Number.isFinite(cNum)) {
                color = Math.max(1000, Math.min(10000, Math.round(cNum)));
            }
        }

        const diffVal = Number(item.diffusion);
        const diffusion = Math.max(0, Math.min(100, Number.isFinite(diffVal) ? diffVal : 30));
        const specVal = Number(item.specular);
        const specular = Math.max(0, Math.min(100, Number.isFinite(specVal) ? specVal : 0));
        const rangeVal = Number(item.range);
        const range = Math.max(5, Math.min(500, Number.isFinite(rangeVal) ? rangeVal : 50));
        const on = item.on === false || item.on === "false" || item.on === 0 || item.on === "0" ? false : true;
        const coneVal = Number(item.cone);
        const cone = Math.max(1, Math.min(89, Number.isFinite(coneVal) ? coneVal : 30));
        const edgeVal = Number(item.edge);
        const edge = Math.max(0, Math.min(100, Number.isFinite(edgeVal) ? edgeVal : 20));
        let gobo = (typeof item.gobo === "string" && SPOT_GOBOS.includes(item.gobo)) ? item.gobo : "none";
        // a layer gobo names its layer by id; without one it is no gobo
        const goboLayer = gobo === "layer" && typeof item.gobo_layer === "string" ? item.gobo_layer.trim().slice(0, 200) : "";
        if (gobo === "layer" && !goboLayer) gobo = "none";

        let aim = [Math.round(x), Math.round(y + 100)];
        if (Array.isArray(item.aim) && item.aim.length >= 2) {
            const ax = Number(item.aim[0]);
            const ay = Number(item.aim[1]);
            if (Number.isFinite(ax) && Number.isFinite(ay)) {
                aim = [Math.max(-50000, Math.min(50000, ax)), Math.max(-50000, Math.min(50000, ay))];
            }
        }

        out.push({
            id,
            type,
            x,
            y,
            dist,
            intensity,
            color,
            diffusion,
            specular,
            range,
            on,
            cone,
            edge,
            gobo,
            ...(gobo === "layer" ? { gobo_layer: goboLayer } : {}),
            aim,
        });
    }
    return out;
}

/**
 * Computes a light's 3D position in map pixel coordinates and surface depth under the handle.
 * @param {object} light
 * @param {any} [map=null] - DocMap for depth
 * @param {object} [params=null] - Filter parameters
 * @returns {{ mx: number, my: number, mz: number, lz: number, zSurface: number, scaleZ: number, longSide: number, aim: [number, number, number]|null, rangeInMapPixels: number }}
 */
export function lightToMap(light, map = null, params = null) {
    const longSide = map && map.w > 0 && map.h > 0 ? Math.max(map.w, map.h) : 1024;
    const depthScale = Math.max(5, Math.min(200, Number(params?.depth_scale) || 50));
    const scaleZ = (depthScale / 100.0) * longSide;

    let mx = Number(light.x) || 0;
    let my = Number(light.y) || 0;
    let far01 = 0.5;

    if (map && map.data && map.w > 0 && map.h > 0) {
        if (map.xf) {
            const m = passToMap(map, 1);
            mx = m[0] * light.x + m[2] * light.y + m[4];
            my = m[1] * light.x + m[3] * light.y + m[5];
        }
        far01 = sampleMap(map, light.x, light.y);
    }

    const zSurface = (1.0 - far01) * scaleZ;
    const dist = Number.isFinite(light.dist) ? Number(light.dist) : -30;
    const lz = zSurface - (dist / 100.0) * scaleZ;

    /** @type {[number, number, number]|null} */
    let aimMap = null;
    if (light.aim && Array.isArray(light.aim)) {
        let ax = Number(light.aim[0]) || 0;
        let ay = Number(light.aim[1]) || 0;
        let aimFar01 = 0.5;
        if (map && map.data && map.w > 0 && map.h > 0) {
            if (map.xf) {
                const m = passToMap(map, 1);
                const rawAx = ax, rawAy = ay;
                ax = m[0] * rawAx + m[2] * rawAy + m[4];
                ay = m[1] * rawAx + m[3] * rawAy + m[5];
            }
            aimFar01 = sampleMap(map, light.aim[0], light.aim[1]);
        }
        aimMap = [ax, ay, (1.0 - aimFar01) * scaleZ];
    }

    const rangeVal = Math.max(1, Number.isFinite(light.range) ? Number(light.range) : 50);
    const rangeInMapPixels = (rangeVal / 100.0) * longSide;

    if (light.type === "sun") {
        const cx = map && map.w > 0 ? map.w * 0.5 : (longSide * 0.5);
        const cy = map && map.h > 0 ? map.h * 0.5 : (longSide * 0.5);
        let dirX = mx - cx;
        let dirY = my - cy;
        let dirZ = -(dist / 100.0) * scaleZ;
        // a sun on the map's centre with dist 0 has no direction of its own: straight from the front, the shader's rule
        // (rl_evalLight: a sun vector of length <= 1e-5 is (0, 0, 1)); the CPU twin, the shader and the march read this
        if (!(Math.hypot(dirX, dirY, dirZ) > 1e-5)) { dirX = 0; dirY = 0; dirZ = 1; }
        return {
            mx: dirX,
            my: dirY,
            mz: dirZ,
            lz: dirZ,
            zSurface,
            scaleZ,
            longSide,
            aim: aimMap,
            rangeInMapPixels,
        };
    }

    return {
        mx,
        my,
        mz: lz,
        lz,
        zSurface,
        scaleZ,
        longSide,
        aim: aimMap,
        rangeInMapPixels,
    };
}

/**
 * Solves a 3x3 linear system M * x = V using Gaussian elimination with partial pivoting.
 * @param {number[][]} M - 3x3 matrix
 * @param {number[]} V - 3-element vector
 * @returns {[number, number, number]|null} Solution vector or null if singular
 */
function solve3x3(M, V) {
    const aug = [
        [M[0][0], M[0][1], M[0][2], V[0]],
        [M[1][0], M[1][1], M[1][2], V[1]],
        [M[2][0], M[2][1], M[2][2], V[2]],
    ];
    for (let i = 0; i < 3; i++) {
        let maxR = i;
        for (let k = i + 1; k < 3; k++) {
            if (Math.abs(aug[k][i]) > Math.abs(aug[maxR][i])) maxR = k;
        }
        const tmp = aug[i];
        aug[i] = aug[maxR];
        aug[maxR] = tmp;
        const p = aug[i][i];
        if (Math.abs(p) < 1e-9) return null;
        for (let j = i; j <= 3; j++) aug[i][j] /= p;
        for (let k = 0; k < 3; k++) {
            if (k === i) continue;
            const f = aug[k][i];
            for (let j = i; j <= 3; j++) aug[k][j] -= f * aug[i][j];
        }
    }
    return [aug[0][3], aug[1][3], aug[2][3]];
}

/**
 * Solves for the dominant light direction l0 and ambient/diffuse terms (ka, kd)
 * by least-squares fit against picture luminance and normals over opaque pixels
 * using alternating passes (PLAN_RELIGHT_BUILD.md sec 4.1).
 * S_fit = ka + kd * max(0, n . l0) is normalized so its mean is 1.0.
 *
 * @param {Uint8Array|Uint8ClampedArray} small - Composite RGBA8 bytes (256x256)
 * @param {Uint8Array|Uint8ClampedArray} normalsSmall - Packed RGBA8 normals (256x256)
 * @param {number} [w=256]
 * @param {number} [h=256]
 * @returns {{ l0: [number, number, number], ka: number, kd: number }}
 */
export function fitOriginalLight(small, normalsSmall, w = 256, h = 256) {
    const N = w * h;
    let sumNx = 0, sumNy = 0, sumNz = 0;
    let sumY = 0;
    let count = 0;

    for (let i = 0; i < N; i++) {
        const off = i * 4;
        if (small[off + 3] < 128 || normalsSmall[off + 3] < 128) continue;
        const Y = (0.299 * small[off] + 0.587 * small[off + 1] + 0.114 * small[off + 2]) / 255.0;
        const nx = (normalsSmall[off] - 127.5) / 127.5;
        const ny = (normalsSmall[off + 1] - 127.5) / 127.5;
        const nz = (normalsSmall[off + 2] - 127.5) / 127.5;
        sumNx += Y * nx;
        sumNy += Y * ny;
        sumNz += Y * nz;
        sumY += Y;
        count++;
    }

    if (count === 0) {
        return { l0: [0, 0, 1], ka: 1.0, kd: 0.0 };
    }

    const meanY = sumY / count;
    const lLen = Math.hypot(sumNx, sumNy, sumNz);
    /** @type {[number, number, number]} */
    let l0 = lLen > 1e-6 ? [sumNx / lLen, sumNy / lLen, Math.max(0, sumNz / lLen)] : [0, 0, 1];
    let l0Len = Math.hypot(l0[0], l0[1], l0[2]) || 1;
    l0 = [l0[0] / l0Len, l0[1] / l0Len, l0[2] / l0Len];

    let ka = meanY;
    let kd = 0;

    for (let pass = 0; pass < 3; pass++) {
        // Step A: 2x2 solve for ka >= 0, kd >= 0
        let sC = 0, sC2 = 0, sYC = 0;
        for (let i = 0; i < N; i++) {
            const off = i * 4;
            if (small[off + 3] < 128 || normalsSmall[off + 3] < 128) continue;
            const Y = (0.299 * small[off] + 0.587 * small[off + 1] + 0.114 * small[off + 2]) / 255.0;
            const nx = (normalsSmall[off] - 127.5) / 127.5;
            const ny = (normalsSmall[off + 1] - 127.5) / 127.5;
            const nz = (normalsSmall[off + 2] - 127.5) / 127.5;
            const c = Math.max(0, nx * l0[0] + ny * l0[1] + nz * l0[2]);
            sC += c;
            sC2 += c * c;
            sYC += Y * c;
        }

        const det = count * sC2 - sC * sC;
        const varC = det / (count * count);
        if (varC > 1e-4) {
            ka = (sumY * sC2 - sC * sYC) / det;
            kd = (count * sYC - sC * sumY) / det;
            if (kd < 0) {
                kd = 0;
                ka = meanY;
            } else if (ka < 0) {
                ka = 0;
                kd = sC2 > 0 ? sYC / sC2 : 0;
            }
        } else {
            ka = meanY;
            kd = 0;
        }

        // Step B: solve 3x3 for L over pixels with n . l0 > 0
        const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        const V = [0, 0, 0];
        for (let i = 0; i < N; i++) {
            const off = i * 4;
            if (small[off + 3] < 128 || normalsSmall[off + 3] < 128) continue;
            const Y = (0.299 * small[off] + 0.587 * small[off + 1] + 0.114 * small[off + 2]) / 255.0;
            const nx = (normalsSmall[off] - 127.5) / 127.5;
            const ny = (normalsSmall[off + 1] - 127.5) / 127.5;
            const nz = (normalsSmall[off + 2] - 127.5) / 127.5;
            const dot = nx * l0[0] + ny * l0[1] + nz * l0[2];
            if (dot > 0) {
                const res = Y - ka;
                const n = [nx, ny, nz];
                for (let r = 0; r < 3; r++) {
                    V[r] += res * n[r];
                    for (let c = 0; c < 3; c++) M[r][c] += n[r] * n[c];
                }
            }
        }

        const sol = solve3x3(M, V);
        if (sol) {
            sol[2] = Math.max(0, sol[2]); // light in front of image plane
            const sLen = Math.hypot(sol[0], sol[1], sol[2]);
            if (sLen > 1e-6) {
                l0 = [sol[0] / sLen, sol[1] / sLen, sol[2] / sLen];
            }
        }
    }

    // Final 2x2 solve for ka, kd with converged l0
    let sC = 0, sC2 = 0, sYC = 0;
    for (let i = 0; i < N; i++) {
        const off = i * 4;
        if (small[off + 3] < 128 || normalsSmall[off + 3] < 128) continue;
        const Y = (0.299 * small[off] + 0.587 * small[off + 1] + 0.114 * small[off + 2]) / 255.0;
        const nx = (normalsSmall[off] - 127.5) / 127.5;
        const ny = (normalsSmall[off + 1] - 127.5) / 127.5;
        const nz = (normalsSmall[off + 2] - 127.5) / 127.5;
        const c = Math.max(0, nx * l0[0] + ny * l0[1] + nz * l0[2]);
        sC += c;
        sC2 += c * c;
        sYC += Y * c;
    }
    const det = count * sC2 - sC * sC;
    const varC = det / (count * count);
    if (varC > 1e-4) {
        ka = (sumY * sC2 - sC * sYC) / det;
        kd = (count * sYC - sC * sumY) / det;
        if (kd < 0) {
            kd = 0;
            ka = meanY;
        } else if (ka < 0) {
            ka = 0;
            kd = sC2 > 0 ? sYC / sC2 : 0;
        }
    } else {
        ka = meanY;
        kd = 0;
    }

    const meanFit = ka + kd * (sC / count);
    if (meanFit > 1e-6) {
        ka /= meanFit;
        kd /= meanFit;
    } else {
        ka = 1.0;
        kd = 0.0;
    }

    return { l0, ka, kd };
}

/**
 * The highlight shoulder (linear light): a channel the lights push above the knee rolls off towards white instead of
 * clipping at 1. The knee is 0.8 or the channel's value without the lights (`base`), whichever is higher, so a pixel
 * the lights leave alone, or leave under the knee, keeps its value exactly (the identity at defaults); above the knee
 * the curve leaves with slope 1 and nears 1. The shader's `rl_shoulder` is the same formula.
 * @param {number} base - the channel without the lights: Original light times the picture plus the Ambient fill, 0..1
 * @param {number} x - the channel with them
 * @returns {number}
 */
export function relightShoulder(base, x) {
    const k = Math.max(0.8, base);
    if (!(x > k)) return x;
    const h = 1.0 - k;
    if (h < 1e-6) return k;
    return k + h * (1.0 - Math.exp(-(x - k) / h));
}

/**
 * Evaluates the relight shading formula for a single pixel.
 * Matches WebGL2 shader maths exactly.
 *
 * @param {number[]|Uint8Array} srcRgba - Input pixel [r, g, b, a] in 0..255
 * @param {number[]|Float32Array} normal - Surface normal [nx, ny, nz] (-1..1) or packed bytes
 * @param {[number, number, number]|[number, number]} mapCoord - [mx, my, mz]
 * @param {object[]} lights - Light definitions
 * @param {object} [params=null] - Filter parameters (original, ambient, shadows, recover)
 * @param {{ l0: [number, number, number], ka: number, kd: number }|null} [fit=null]
 * @param {number[]|null} [visValues=null] - Shadow visibility for each light (0..1)
 * @param {{ s: number[], r: number[] }|null} [surf=null] - the surface maps at the pixel (SP6): the light S (times its
 *   sScale) and the reflections R, linear; the colour lit is then A = clamp((p - R) / S) and what stays of the picture
 *   R + original A S, in place of the fitted colour p / S_fit and original p; where S is dark this goes towards the
 *   fitted route by the trust of RELIGHT_SURFACE_TRUST
 * @returns {[number, number, number, number]} Output pixel RGBA in 0..255
 */
export function shadePixel(srcRgba, normal, mapCoord, lights, params = null, fit = null, visValues = null, surf = null, ao = 1, view = null) {
    const sr = Number(srcRgba[0]) / 255.0;
    const sg = Number(srcRgba[1]) / 255.0;
    const sb = Number(srcRgba[2]) / 255.0;
    const sa = Number(srcRgba[3]);

    const origPct = Number.isFinite(params?.original) ? Number(params?.original) : 100;
    const activeLights = (lights || []).filter(l => l && l.on);

    // Identity fast-path when no lights are active and original light is 100%
    if (activeLights.length === 0 && origPct === 100) {
        return [Number(srcRgba[0]), Number(srcRgba[1]), Number(srcRgba[2]), sa];
    }

    // Normal unpack and normalization
    let nx = Number(normal[0]);
    let ny = Number(normal[1]);
    let nz = Number(normal[2]);
    if (nx > 1.0 || ny > 1.0 || nz > 1.0 || nx < -1.0 || ny < -1.0 || nz < -1.0) {
        nx = (nx - 127.5) / 127.5;
        ny = (ny - 127.5) / 127.5;
        nz = (nz - 127.5) / 127.5;
    }
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-6) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
    } else {
        nx = 0;
        ny = 0;
        nz = 1;
    }

    const mx = Number(mapCoord[0]) || 0;
    const my = Number(mapCoord[1]) || 0;
    const mz = Number(mapCoord[2]) || 0;

    // Linear input color
    const pr = srgbToLinear(sr);
    const pg = srgbToLinear(sg);
    const pb = srgbToLinear(sb);

    // Fitted original light S_fit
    const l0 = fit?.l0 || [0, 0, 1];
    const ka = Number.isFinite(fit?.ka) ? Number(fit?.ka) : 1.0;
    const kd = Number.isFinite(fit?.kd) ? Number(fit?.kd) : 0.0;
    const dotL0 = Math.max(0, nx * l0[0] + ny * l0[1] + nz * l0[2]);
    const sFit = Math.max(0.1, ka + kd * dotL0);

    // Shadow recovery gain G = 1 / S_fit clamped by recover
    const recover = Number.isFinite(params?.recover) ? Number(params?.recover) : 3.0;
    let gain = Math.min(recover, 1.0 / sFit);

    // Fade gain to 1.0 in deepest shadow noise
    const pLuma = 0.2126 * pr + 0.7152 * pg + 0.0722 * pb;
    if (pLuma < 0.03) {
        const fade = Math.max(0, Math.min(1, (pLuma - 0.005) / 0.025));
        gain = 1.0 + (gain - 1.0) * fade;
    }

    let fr = pr * gain;
    let fg = pg * gain;
    let fb = pb * gain;
    // what stays of the picture's own light at Original light o: o p, or with the surface maps R + o A S (= p at o = 1)
    let keepR = pr, keepG = pg, keepB = pb;
    // the reflections that stay whole, times the trust (0 without the surface maps)
    let rR = 0, rG = 0, rB = 0;
    if (surf) {
        const sY = 0.2126 * surf.s[0] + 0.7152 * surf.s[1] + 0.0722 * surf.s[2];
        const [t0, t1] = RELIGHT_SURFACE_TRUST;
        const tt = Math.max(0, Math.min(1, (sY - t0) / (t1 - t0)));
        const w = tt * tt * (3 - 2 * tt);
        if (w > 0) {
            const se = [sY + (surf.s[0] - sY) * w, sY + (surf.s[1] - sY) * w, sY + (surf.s[2] - sY) * w];
            const al = (v, c) => { const d = se[c]; const a = d > 1e-4 ? (v - surf.r[c]) / d : 0; return a < 0 ? 0 : a > 1 ? 1 : a; };
            const ar = al(pr, 0), ag = al(pg, 1), ab = al(pb, 2);
            fr += (ar - fr) * w; fg += (ag - fg) * w; fb += (ab - fb) * w;
            keepR = pr + (ar * se[0] - pr) * w; keepG = pg + (ag * se[1] - pg) * w; keepB = pb + (ab * se[2] - pb) * w;
            // the reflections as this pixel's own: p - A S, which is R where A is not clamped and keeps the picture's
            // detail finer than the maps (they are at most 4096 px wide) where it is, so R + o A S is p at o = 1
            rR = (pr - ar * se[0]) * w; rG = (pg - ag * se[1]) * w; rB = (pb - ab * se[2]) * w;
        }
    }

    // Accumulate virtual lights
    let lsumR = 0, lsumG = 0, lsumB = 0;
    const shadowsStrength = (Number.isFinite(params?.shadows) ? Number(params?.shadows) : 60) / 100.0;

    for (let i = 0; i < (lights || []).length; i++) {
        const l = lights[i];
        if (!l || !l.on) continue;

        const rgbLin = l.rgbLin || kelvinToRgb(l.color);
        const intensity = (Number.isFinite(l.intensity) ? Number(l.intensity) : 100) / 100.0;
        const diffusion = (Number.isFinite(l.diffusion) ? Number(l.diffusion) : 30) / 100.0;
        const range = Number.isFinite(l.rangeInMapPixels) ? Number(l.rangeInMapPixels) : Math.max(1, (Number.isFinite(l.range) ? Number(l.range) : 50) / 100.0 * 1024);

        let lx = Number(l.mx ?? l.x) || 0;
        let ly = Number(l.my ?? l.y) || 0;
        let lz = Number.isFinite(l.lz) ? Number(l.lz) : 0;

        let dirX, dirY, dirZ;
        let att = 1.0;

        if (l.type === "sun") {
            dirX = lx;
            dirY = ly;
            dirZ = lz;
            const dLen = Math.hypot(dirX, dirY, dirZ);
            if (dLen > 1e-5) { dirX /= dLen; dirY /= dLen; dirZ /= dLen; } else { dirX = 0; dirY = 0; dirZ = 1; }   // as the shader
            att = 1.0;
        } else {
            const dx = lx - mx;
            const dy = ly - my;
            const dz = lz - mz;
            const dist = Math.hypot(dx, dy, dz);
            if (dist > 1e-6) {
                dirX = dx / dist;
                dirY = dy / dist;
                dirZ = dz / dist;
            } else {
                dirX = 0;
                dirY = 0;
                dirZ = 1;
            }
            att = 1.0 / (1.0 + Math.pow(dist / range, 2));
        }

        // Wrapped Lambert term
        const dotNL = nx * dirX + ny * dirY + nz * dirZ;
        const ndl = Math.max(0.0, (dotNL + diffusion) / (1.0 + diffusion));

        // Specular (gloss) term
        let specTerm = 0.0;
        const specularPct = Number.isFinite(l.specular) ? Number(l.specular) : 0;
        if (specularPct > 0 && dotNL > 0) {
            // towards the viewer: straight up, or back at the camera in perspective (relightPerspOf)
            const hx = dirX + (view ? view[0] : 0);
            const hy = dirY + (view ? view[1] : 0);
            const hz = dirZ + (view ? view[2] : 1.0);
            const hLen = Math.hypot(hx, hy, hz);
            if (hLen > 1e-6) {
                const ndh = Math.max(0.0, (nx * hx + ny * hy + nz * hz) / hLen);
                const specNorm = specularPct / 100.0;
                const power = 16.0 + 48.0 * specNorm;
                specTerm = specNorm * Math.pow(ndh, power);
            }
        }

        // Spot cone and gobo term
        let coneTerm = 1.0;
        let goboTerm = 1.0;
        if (l.type === "spot" && l.aim) {
            const [ax, ay, az] = l.aim;
            const aimDx = ax - lx;
            const aimDy = ay - ly;
            const aimDz = (az || 0) - lz;
            const aimLen = Math.hypot(aimDx, aimDy, aimDz) || 1.0;
            const sDirX = aimDx / aimLen;
            const sDirY = aimDy / aimLen;
            const sDirZ = aimDz / aimLen;

            // Angle between spot direction and ray from light to surface (-dir)
            const cosAngle = -(dirX * sDirX + dirY * sDirY + dirZ * sDirZ);
            const coneAngleRad = ((Number.isFinite(l.cone) ? Number(l.cone) : 30) * Math.PI) / 180.0;
            const cosCone = Math.cos(coneAngleRad);
            const edgeSoftness = (Number.isFinite(l.edge) ? Number(l.edge) : 20) / 100.0;
            const cosOuter = cosCone - edgeSoftness * (1.0 - cosCone);

            if (cosAngle <= cosOuter) {
                coneTerm = 0.0;
            } else if (cosAngle >= cosCone) {
                coneTerm = 1.0;
            } else {
                const t = (cosAngle - cosOuter) / Math.max(1e-6, cosCone - cosOuter);
                coneTerm = t * t * (3.0 - 2.0 * t);
            }

            if (coneTerm > 0.0 && l.gobo === "layer") {
                // a layer gobo (phase 2): only where its atlas cell is made (the layer exists); else no pattern
                const rDirX = -dirX, rDirY = -dirY, rDirZ = -dirZ;
                const zProj = rDirX * sDirX + rDirY * sDirY + rDirZ * sDirZ;
                if (zProj > 1e-4 && l.goboAtlas && Number.isInteger(l.goboCell)) {
                    const sinCone = Math.sqrt(Math.max(0.0, 1.0 - cosCone * cosCone));
                    const invSpan = 1.0 / (zProj * (sinCone / Math.max(1e-4, cosCone)));
                    const ax = goboLayerAxes(sDirX, sDirY, sDirZ);
                    const gx = (rDirX * ax[0] + rDirY * ax[1] + rDirZ * ax[2]) * invSpan;
                    const gy = (rDirX * ax[3] + rDirY * ax[4] + rDirZ * ax[5]) * invSpan;
                    goboTerm = 0.05 + 0.95 * goboLayerValue(l.goboAtlas, l.goboCell, gx, gy);
                }
            } else if (coneTerm > 0.0 && l.gobo && l.gobo !== "none") {
                const rDirX = -dirX, rDirY = -dirY, rDirZ = -dirZ;
                const zProj = rDirX * sDirX + rDirY * sDirY + rDirZ * sDirZ;
                if (zProj > 1e-4) {
                    const up = Math.abs(sDirZ) < 0.99 ? [0, 0, 1] : [0, 1, 0];
                    let ux = up[1] * sDirZ - up[2] * sDirY;
                    let uy = up[2] * sDirX - up[0] * sDirZ;
                    let uz = up[0] * sDirY - up[1] * sDirX;
                    const uLen = Math.hypot(ux, uy, uz) || 1.0;
                    ux /= uLen; uy /= uLen; uz /= uLen;
                    const vx = sDirY * uz - sDirZ * uy;
                    const vy = sDirZ * ux - sDirX * uz;
                    const vz = sDirX * uy - sDirY * ux;

                    const sinCone = Math.sqrt(Math.max(0.0, 1.0 - cosCone * cosCone));
                    const tanCone = sinCone / Math.max(1e-4, cosCone);
                    const invSpan = 1.0 / (zProj * tanCone);
                    const gx = (rDirX * ux + rDirY * uy + rDirZ * uz) * invSpan;
                    const gy = (rDirX * vx + rDirY * vy + rDirZ * vz) * invSpan;

                    if (l.gobo === "blinds") {
                        const s = Math.sin(gy * 16.0);
                        const w = Math.max(0.0, Math.min(1.0, (s + 0.3) / 0.6));
                        goboTerm = 0.05 + 0.95 * (w * w * (3.0 - 2.0 * w));
                    } else if (l.gobo === "window") {
                        const tx = Math.max(0.0, Math.min(1.0, (Math.abs(gx) - 0.08) / 0.04));
                        const ty = Math.max(0.0, Math.min(1.0, (Math.abs(gy) - 0.08) / 0.04));
                        goboTerm = 0.05 + 0.95 * (tx * ty);
                    } else if (l.gobo === "leaves") {
                        const val = Math.sin(gx * 10.0 + Math.sin(gy * 8.0)) * Math.cos(gy * 11.0 + Math.sin(gx * 7.0)) + 0.3 * Math.sin((gx + gy) * 16.0);
                        goboTerm = 0.10 + 0.90 * Math.max(0.0, Math.min(1.0, (val + 0.4) / 0.9));
                    } else if (l.gobo === "stripes") {
                        const s = Math.sin(gx * 18.0);
                        const w = Math.max(0.0, Math.min(1.0, (s + 0.3) / 0.6));
                        goboTerm = 0.05 + 0.95 * (w * w * (3.0 - 2.0 * w));
                    }
                }
            }
        }

        // Shadow visibility
        const vis = visValues && Number.isFinite(visValues[i]) ? Number(visValues[i]) : 1.0;
        const vTerm = 1.0 - shadowsStrength * (1.0 - vis);

        const factor = intensity * (ndl + specTerm) * att * coneTerm * vTerm * goboTerm;
        lsumR += rgbLin[0] * factor;
        lsumG += rgbLin[1] * factor;
        lsumB += rgbLin[2] * factor;
    }

    const o = origPct / 100.0;
    // the Occlusion (phase 2): the added light and the Ambient fill, never the picture's own light (relightAoStrength)
    const aoT = 1.0 - relightAoStrength(params) * (1.0 - (Number.isFinite(ao) ? ao : 1));
    lsumR *= aoT; lsumG *= aoT; lsumB *= aoT;
    const ambient = ((Number.isFinite(params?.ambient) ? Number(params?.ambient) : 15) / 100.0) * aoT;

    if (params?.mode === 1) {
        let lmR = lsumR + ambient;
        let lmG = lsumG + ambient;
        let lmB = lsumB + ambient;
        return [
            Math.max(0, Math.min(255, Math.round(linearToSrgb(lmR) * 255))),
            Math.max(0, Math.min(255, Math.round(linearToSrgb(lmG) * 255))),
            Math.max(0, Math.min(255, Math.round(linearToSrgb(lmB) * 255))),
            255
        ];
    }

    const addedR = fr * ((1.0 - o) * ambient + lsumR);
    const addedG = fg * ((1.0 - o) * ambient + lsumG);
    const addedB = fb * ((1.0 - o) * ambient + lsumB);

    // the knee's base: the picture without the lights (Original light and the Ambient fill that replaces the rest)
    // with the surface maps the reflections R stay whole: base R + o A S
    const fill = (1.0 - o) * ambient;
    const baseR = rR + o * keepR, baseG = rG + o * keepG, baseB = rB + o * keepB;
    const outLinR = relightShoulder(Math.min(1.0, baseR + fr * fill), baseR + addedR);
    const outLinG = relightShoulder(Math.min(1.0, baseG + fg * fill), baseG + addedG);
    const outLinB = relightShoulder(Math.min(1.0, baseB + fb * fill), baseB + addedB);

    const outSrgbR = Math.max(0, Math.min(255, Math.round(linearToSrgb(outLinR) * 255)));
    const outSrgbG = Math.max(0, Math.min(255, Math.round(linearToSrgb(outLinG) * 255)));
    const outSrgbB = Math.max(0, Math.min(255, Math.round(linearToSrgb(outLinB) * 255)));

    return [outSrgbR, outSrgbG, outSrgbB, sa];
}

/**
 * Summarizes the lights as prompt words for generative routes (PLAN_RELIGHT_BUILD.md sec 4.6).
 * @param {object[]} lights
 * @param {{ width?: number, height?: number }|null} [size=null]
 * @returns {{ prompt: string, latent: string, bria: { direction: string, type: string }, words: string }}
 */
export function lightsToWords(lights, size = null) {
    const active = (lights || []).filter(l => l && l.on);
    const w = size?.width || 1024;
    const h = size?.height || 1024;
    const cx = w * 0.5;
    const cy = h * 0.5;

    if (active.length === 0) {
        return {
            prompt: "Relight: natural balanced lighting",
            latent: "None",
            bria: { direction: "front", type: "soft overcast daylight lighting" },
            words: "natural lighting",
        };
    }

    const describeLight = (l) => {
        const dx = l.x - cx;
        const dy = l.y - cy;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);

        let dir = "front";
        if (l.dist > 25) {
            dir = "behind (rim light)";
        } else if (absX > 0.15 * w && absY > 0.15 * h) {
            dir = (dy < 0 ? "upper " : "lower ") + (dx < 0 ? "left" : "right");
        } else if (absX > absY && absX > 0.15 * w) {
            dir = dx < 0 ? "left" : "right";
        } else if (absY > 0.15 * h) {
            dir = dy < 0 ? "above" : "below";
        } else {
            dir = "front";
        }

        let colWord = "white";
        if (typeof l.color === "string" && l.color.startsWith("#")) {
            colWord = "colored";
        } else {
            const k = Number(l.color) || 5500;
            if (k <= 3000) colWord = "warm tungsten";
            else if (k <= 4500) colWord = "warm";
            else if (k <= 6000) colWord = "daylight";
            else if (k <= 7500) colWord = "cool";
            else colWord = "deep cool blue";
        }

        const diffWord = (Number(l.diffusion) || 30) >= 50 ? "soft" : "hard";
        const typeWord = l.type === "sun" ? "sunlight" : (l.type === "spot" ? "spotlight" : "light");
        const prep = (dir === "above" || dir === "below" || dir.startsWith("behind")) ? "from" : "from the";

        return {
            phrase: `a ${diffWord} ${colWord} ${typeWord} ${prep} ${dir}`,
            dir,
        };
    };

    const phrases = active.map(describeLight).map(d => d.phrase);
    const prompt = `Relight: ${phrases.join(", ")}`;

    // ICLight latent enum: Left / Right / Top / Bottom / None
    const firstDx = active[0].x - cx;
    const firstDy = active[0].y - cy;
    let latent = "None";
    if (Math.abs(firstDx) > Math.abs(firstDy) && Math.abs(firstDx) > 0.15 * w) {
        latent = firstDx < 0 ? "Left" : "Right";
    } else if (Math.abs(firstDy) > 0.15 * h) {
        latent = firstDy < 0 ? "Top" : "Bottom";
    }

    // Bria direction enum: front / side / bottom / top-down
    let briaDir = "front";
    if (active[0].dist > 25) {
        briaDir = "side";
    } else if (Math.abs(firstDx) > Math.abs(firstDy) && Math.abs(firstDx) > 0.15 * w) {
        briaDir = "side";
    } else if (firstDy < -0.15 * h) {
        briaDir = "top-down";
    } else if (firstDy > 0.15 * h) {
        briaDir = "bottom";
    }

    const briaType = active[0].type === "sun"
        ? "low-angle sunlight"
        : (active[0].type === "spot" ? "spotlight on subject" : "soft overcast daylight lighting");

    return {
        prompt,
        latent,
        bria: { direction: briaDir, type: briaType },
        words: phrases.join(", "),
    };
}

/**
 * wholeStats provider for the relight filter (PLAN_RELIGHT_BUILD.md sec 4.4).
 * Samples 256x256 composite below the layer and depth normals to compute original light fit.
 *
 * @param {any} small
 * @param {{ width: number, height: number }} size
 * @param {any} ctx
 * @returns {{ fit: { l0: [number, number, number], ka: number, kd: number }, seq: number }}
 */
export function relightStats(small, size, ctx) {
    if (!small) {
        return { fit: { l0: [0, 0, 1], ka: 1.0, kd: 0.0 }, seq: 0 };
    }

    let pxData = null;
    let W = 0, H = 0;
    if (small.data && (small.w || small.width) && (small.h || small.height)) {
        pxData = small.data;
        W = small.w || small.width;
        H = small.h || small.height;
    } else if (small.width && small.height) {
        W = small.width;
        H = small.height;
        let sctx = null;
        if (typeof small.getContext === "function") {
            try { sctx = small.getContext("2d"); } catch (_) {}
        }
        if (sctx && typeof sctx.getImageData === "function") {
            try {
                pxData = sctx.getImageData(0, 0, W, H).data;
            } catch (_) {}
        }
        if (!pxData) {
            try {
                const helper = makeCanvas(W, H);
                const hctx = helper.getContext("2d");
                if (hctx) {
                    hctx.drawImage(small, 0, 0, W, H);
                    pxData = hctx.getImageData(0, 0, W, H).data;
                }
            } catch (_) {}
        }
    }

    if (!pxData || W <= 0 || H <= 0) {
        return { fit: { l0: [0, 0, 1], ka: 1.0, kd: 0.0 }, seq: 0 };
    }

    const depthMap = ctx?.maps?.depth;
    if (!depthMap || !depthMap.data || depthMap.w <= 0 || depthMap.h <= 0) {
        return { fit: { l0: [0, 0, 1], ka: 1.0, kd: 0.0 }, seq: 0 };
    }

    const params = ctx?.params || ctx?.layer?.params || null;
    const depthScale = Math.max(5, Math.min(200, Number(params?.depth_scale) || 50));
    const sigma = Math.max(0, Math.min(10, Number.isFinite(params?.sigma) ? Number(params?.sigma) : 2.0));
    // keyed on the picture below too (F2.6): a picture lit from the other side under the same layer and map is another fit
    const fitKey = `${relightMapKey(depthMap)}_${depthScale}_${sigma}_${W}_${H}_${bytesHash(pxData)}`;
    const rCache = ctx?.layer?._relight;
    if (rCache && rCache._fitKey === fitKey && rCache._fit) {
        return { fit: rCache._fit, seq: rCache._fitSeq || Date.now() };
    }

    const docW = size?.width || W;
    const docH = size?.height || H;
    const depthSmall = new Uint16Array(W * H);
    for (let y = 0; y < H; y++) {
        const docY = ((y + 0.5) / H) * docH;
        for (let x = 0; x < W; x++) {
            const docX = ((x + 0.5) / W) * docW;
            const far01 = sampleMap(depthMap, docX, docY);
            depthSmall[y * W + x] = Math.round(Math.max(0, Math.min(1, far01)) * 65535);
        }
    }

    const longSide = Math.max(W, H);
    const scaleZ = (depthScale / 100.0) * longSide;
    const normalsSmall = heightNormals(depthSmall, W, H, scaleZ, sigma);
    const fit = fitOriginalLight(pxData, normalsSmall, W, H);
    const seq = Date.now();
    if (rCache) {
        rCache._fitKey = fitKey;
        rCache._fit = fit;
        rCache._fitSeq = seq;
    }

    return { fit, seq };
}

/**
 * FNV-1a of a byte array, for a cache key: about a millisecond for the 256 px sample the fit reads.
 *
 * @param {ArrayLike<number>} d
 * @returns {string}
 */
function bytesHash(d) {
    let h = 0x811c9dc5;
    for (let i = 0; i < d.length; i++) {
        h ^= d[i];
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36) + ":" + d.length;
}

function makeCanvas(w, h) {
    if (typeof document !== "undefined" && document.createElement) {
        const c = document.createElement("canvas");
        c.width = Math.max(1, w | 0);
        c.height = Math.max(1, h | 0);
        return c;
    }
    // @ts-ignore
    if (typeof OffscreenCanvas !== "undefined") {
        // @ts-ignore
        return new OffscreenCanvas(Math.max(1, w | 0), Math.max(1, h | 0));
    }
    throw new Error("No canvas implementation available in this environment");
}

function openPixels(src) {
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    if (!octx) throw new Error("Could not get 2d context");
    octx.drawImage(src, 0, 0);
    const img = octx.getImageData(0, 0, W, H);
    return { out, octx, img, px: img.data };
}

function copyCanvas(src) {
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    if (octx) octx.drawImage(src, 0, 0);
    return out;
}

/**
 * Skip predicate for the relight filter.
 *
 * @param {any} p
 * @param {any} info
 * @returns {boolean}
 */
export function relightSkip(p, info) {
    return !(info && info.maps && info.maps.depth) || (p?.mode !== 1 && (!p?.lights || p.lights.every((l) => !l || !l.on)) && (p?.original === undefined || Number(p.original) === 100));
}

/**
 * What a relight layer's shadow maps are computed from on the depth map's side, as one key part: its data and where it
 * lies on the picture (`xf`). A change of the map's meta alone (the Edges snap, `setMapMeta`) keeps the key: the shadow
 * march does not read it. `ensureRelightMaps` keys the maps it makes on it and `pickVis` and the fit read them by it, so
 * the two sides cannot drift apart again (docs/PLAN_RELIGHT_FIXES.md F2.5: one side keyed on `version`, the other on
 * `dataVersion`, and after an Edges change the full map never matched).
 *
 * @param {any} map
 * @returns {string}
 */
export function relightMapKey(map) {
    if (!map) return "none";
    const v = map.dataVersion ?? map.version ?? 0;
    return Array.isArray(map.xf) ? `${v}@${map.xf.join(",")}` : String(v);
}

/**
 * The relief scale a relight layer's maps are made at: its `depth_scale`, 50 when unset.
 *
 * @param {any} params
 * @returns {number}
 */
export function relightDepthScale(params) {
    return Number.isFinite(params?.depth_scale) ? Number(params.depth_scale) : 50;
}

/**
 * The key of one light's channel in a shadow map (`quick`: the quarter-size map of a drag); null for a light that is off,
 * whose channel is all lit.
 *
 * @param {any} light
 * @param {number} depthScale
 * @param {string} mapKey `relightMapKey` of the depth map
 * @param {boolean} quick
 * @returns {string|null}
 */
export function relightVisKey(light, depthScale, mapKey, quick) {
    if (!light || !light.on) return null;
    const l = light;
    return `${l.type}_${l.x}_${l.y}_${l.dist}_${l.diffusion}_${l.range}_${depthScale}_${mapKey}_${quick ? "q" : "f"}`;
}

/**
 * Whether a shadow map was computed for exactly these lights, in all four channels.
 *
 * @param {any} vis
 * @param {any[]} lights
 * @param {number} depthScale
 * @param {string} mapKey
 * @param {boolean} quick
 * @returns {boolean}
 */
export function relightVisCurrent(vis, lights, depthScale, mapKey, quick) {
    if (!vis || !vis.data || !Array.isArray(vis.keys)) return false;
    const list = Array.isArray(lights) ? lights : [];
    for (let i = 0; i < 4; i++) {
        if (vis.keys[i] !== relightVisKey(list[i], depthScale, mapKey, quick)) return false;
    }
    return true;
}

/** The shadow map of a layer whose shadows are at 0: all lit (the shading does not read it then). */
const LIT_VIS = { data: new Uint8Array([255, 255, 255, 255]), w: 1, h: 1, keys: null, seq: 0, lit: true };

// ---- horizon AO (relight phase 2) -------------------------------------------------------------------------------------
// The Occlusion slider (`ao`, 0..100; a layer saved without it reads 0, a new one starts at 50): the added light and the
// Ambient fill are darkened where the height field closes a pixel in (creases, corners, the ground beside an object),
// never the picture's own light, which holds its occlusion already. The map is made at RELIGHT_AO_LONG on its long side
// (the occlusion is soft, and a full 4096 map costs 16 times as much), from the depth map at that size, and read through
// the same edge snap as the shadows, so it stays on its side of a depth edge.

/** The AO map's long side at most. */
export const RELIGHT_AO_LONG = 1024;

/** A relight layer's Occlusion as a fraction (0 when unset: a layer saved before phase 2 keeps its look). */
export function relightAoStrength(params) {
    const v = Number(params?.ao);
    return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) / 100 : 0;
}

/** What the AO map of `map` at relief `depthScale` is made with: its size, the height scale and radius in its pixels. */
export function relightAoArgs(map, depthScale) {
    const long = Math.max(1, map.w, map.h), k = Math.min(1, RELIGHT_AO_LONG / long);
    const w = Math.max(1, Math.round(map.w * k)), h = Math.max(1, Math.round(map.h * k));
    const aoLong = Math.max(w, h);
    return { w, h, scale: (depthScale / 100) * aoLong, radius: Math.max(2, 0.04 * aoLong), dirs: 8, steps: 12 };
}

/** The depth map at the AO map's size (nearest, as the quick march's): the map's own data when it is that size. */
export function relightAoDepth(map, w, h) {
    if (map.w === w && map.h === h) return map.data;
    const dst = new Uint16Array(w * h);
    for (let dy = 0; dy < h; dy++) {
        const sRow = Math.min(map.h - 1, Math.floor(((dy + 0.5) / h) * map.h)) * map.w, dRow = dy * w;
        for (let dx = 0; dx < w; dx++) dst[dRow + dx] = map.data[sRow + Math.min(map.w - 1, Math.floor(((dx + 0.5) / w) * map.w))];
    }
    return dst;
}

/** The key an AO map is made under: the depth map's data and place, and the relief. */
export function relightAoKey(map, depthScale) {
    return `${relightMapKey(map)}:${depthScale}`;
}

/** The kernel's u8 answer as the RGBA8 texture the shader and the CPU twin read (R = G = B = A = the value). */
export function aoToRgba(u8) {
    const out = new Uint8Array(u8.length * 4);
    for (let i = 0; i < u8.length; i++) { const v = u8[i], j = i * 4; out[j] = v; out[j + 1] = v; out[j + 2] = v; out[j + 3] = v; }
    return out;
}

/** The AO map `map` at relief `depthScale` (a pure function of them: what the worker job computes too). */
export function computeRelightAo(map, depthScale) {
    const a = relightAoArgs(map, depthScale);
    const u8 = horizonAo(relightAoDepth(map, a.w, a.h), a.w, a.h, a.scale, a.radius, a.dirs, a.steps);
    return { data: aoToRgba(u8), w: a.w, h: a.h, key: relightAoKey(map, depthScale) };
}

/**
 * The AO map the shading reads: the layer's when made for the depth map and relief as they are; for the view a map made
 * before (the relief slider moved, the new one is on its way) rather than none; null when the layer's Occlusion is 0 or
 * there is none yet (a run's CPU twin then makes it, `applyRelight`).
 */
export function pickAo(cache, info, params, map) {
    if (!(relightAoStrength(params) > 0) || !map) return null;
    const ao = cache && cache.ao && cache.ao.data ? cache.ao : null;
    if (ao && ao.key === relightAoKey(map, relightDepthScale(params))) return ao;
    return info?.forRun ? null : ao;
}

/**
 * The shadow map the shading reads (docs/PLAN_RELIGHT_FIXES.md F2.5). The full map when it was computed for the current
 * lights. A run (`info.forRun`) never reads the quick one: it reads the full map, which its reader waited for
 * (`relightIdle`), even when a light moved during that wait. The view reads the quick map when that one is current, and
 * while neither is the one written last: during a drag the quick map trails the pointer, after it the quick map shows
 * until the full one lands, and a quick map left from an earlier drag is older than the full map made since. A layer
 * with its shadows at 0 reads an all-lit map. Null when the layer has no map yet.
 *
 * @param {any} cache the layer's `_relight`
 * @param {any} info the pass (`forRun`)
 * @param {any} params the layer's parameters
 * @param {any} map the depth map
 * @returns {any}
 */
export function pickVis(cache, info, params, map) {
    const p = params || {};
    if ((Number.isFinite(p.shadows) ? Number(p.shadows) : 60) === 0) return LIT_VIS;
    const lights = Array.isArray(p.lights) ? p.lights : [];
    const ds = relightDepthScale(p), mk = relightMapKey(map);
    const vis = cache?.vis?.data ? cache.vis : null;
    if (relightVisCurrent(vis, lights, ds, mk, false)) return vis;
    if (info?.forRun) return vis;
    const quick = cache?.visQuick?.data ? cache.visQuick : null;
    if (relightVisCurrent(quick, lights, ds, mk, true)) return quick;
    if (vis && quick) return (quick.seq || 0) > (vis.seq || 0) ? quick : vis;
    return vis || quick;
}

/**
 * CPU twin for the relight filter (PLAN_RELIGHT_BUILD.md sec 4.2).
 * Shaded per-pixel with bilinear map sampling and bilateral edge snap.
 *
 * @param {any} src
 * @param {any} params
 * @param {any} info
 * @returns {any}
 */
export function applyRelight(src, params, info = {}) {
    const map = (info && info.maps && info.maps.depth) || null;
    if (!map || !map.data || map.w <= 0 || map.h <= 0) return copyCanvas(src);
    const p = params || {};
    if (relightSkip(p, info)) {
        return copyCanvas(src);
    }

    const { out, octx, img, px } = openPixels(src);
    const W = src.width, H = src.height;
    const scale = info.scale || 1;
    const m = passToMap(map, scale);
    const origin = info.full ? (info.origin || [0, 0]) : [0, 0];
    const snap = (map.guide) ? (snapParams(map.meta?.snap?.strength) || [0, 0]) : [0, 0];
    const [sigmaR, tau] = snap;
    const guide = map.guide || null;

    const depthScale = Number.isFinite(p.depth_scale) ? Number(p.depth_scale) : 50;
    const sigma = Number.isFinite(p.sigma) ? Number(p.sigma) : 2.0;
    const mapLongSide = Math.max(map.w, map.h);
    const scaleZ = (depthScale / 100.0) * mapLongSide;

    const cache = info.relight || info.layer?._relight || null;
    let normalsData = null;
    if (cache && cache.normals && cache.normals.data) {
        normalsData = cache.normals.data;
    } else {
        normalsData = heightNormals(map.data, map.w, map.h, scaleZ, sigma);
    }

    const lightsList = Array.isArray(p.lights) ? p.lights : [];
    let visData = null;
    let visW = map.w;
    let visH = map.h;
    const visObj = pickVis(cache, info, p, map);
    if (visObj && visObj.data) {
        visData = visObj.data;
        visW = visObj.w || map.w;
        visH = visObj.h || map.h;
    } else {
        const vd = new Uint8Array(map.w * map.h * 4);
        vd.fill(255);
        for (let i = 0; i < Math.min(4, lightsList.length); i++) {
            const l = lightsList[i];
            if (!l || !l.on) continue;
            const lm = lightToMap(l, map, { depth_scale: depthScale });
            const lightVec = [lm.mx, lm.my, lm.mz, l.type === "sun" ? 1 : 0];
            const diff = Number.isFinite(l.diffusion) ? Number(l.diffusion) : 30;
            const radius = (diff / 100.0) * (0.05 * mapLongSide);
            const bias = 0.005 * scaleZ;
            const vChan = shadowMarch(map.data, map.w, map.h, scaleZ, lightVec, radius, 4, 32, bias, 0, map.h);
            for (let idx = 0; idx < map.w * map.h; idx++) {
                vd[idx * 4 + i] = vChan[idx];
            }
        }
        visData = vd;
    }

    // the AO map (phase 2): the layer's, else made here once (and kept on the layer, as the worker job would)
    let aoObj = pickAo(cache, info, p, map);
    if (!aoObj && relightAoStrength(p) > 0) {
        aoObj = computeRelightAo(map, relightDepthScale(p));
        if (cache) cache.ao = aoObj;
    }
    const aoData = aoObj ? aoObj.data : null, aoW = aoObj ? aoObj.w : 1, aoH = aoObj ? aoObj.h : 1;
    const scaleAoX = aoW / map.w, scaleAoY = aoH / map.h;

    const fit = (info && (info.wholeStats?.fit || info.stats?.fit || cache?.fit)) || { l0: [0, 0, 1], ka: 1.0, kd: 0.0 };
    const goboAtlas = cache && cache.gobo && cache.gobo.data ? cache.gobo : null;
    const cam = relightPerspOf(p, info);
    const mappedLights = lightsList.map((l, i) => ({
        ...l, ...(cam ? lightToCamera(l, map, cam, { depth_scale: depthScale }) : lightToMap(l, map, { depth_scale: depthScale })), rgbLin: kelvinToRgb(l.color),
        ...(l && l.gobo === "layer" && goboAtlas && goboAtlas.cells && goboAtlas.cells[i] ? { goboAtlas, goboCell: i } : {}),
    }));
    const scaleVisX = visW / map.w;
    const scaleVisY = visH / map.h;
    // SP6: the surface maps at each pixel's centre, as Deep paint samples them (inpaint_surfacefx.js)
    const SM = relightSurfaceOn(p, info) ? info.maps.shading : null, RM = SM ? info.maps.residual : null;
    const sScaleS = SM ? (SM.meta && SM.meta.sScale) || 1 : 1;
    const msS = SM ? passToMap(SM, scale) : null, msR = SM ? passToMap(RM, scale) : null;
    const surf = SM ? { s: [0, 0, 0], r: [0, 0, 0] } : null;
    const mn = relightNormalsOf(p, info), mnM = mn ? passToMap(mn.map, scale) : null;

    for (let y = 0; y < H; y++) {
        const py = origin[1] + y + 0.5;
        const row = y * W;
        for (let x = 0; x < W; x++) {
            const idx = (row + x) * 4;
            const px_x = origin[0] + x + 0.5;
            const mx = m[0] * px_x + m[2] * py + m[4];
            const my = m[1] * px_x + m[3] * py + m[5];

            const sr = px[idx];
            const sg = px[idx + 1];
            const sb = px[idx + 2];
            const sa = px[idx + 3];
            if (sa === 0 && p?.mode !== 1) continue;

            const far = snapField(map, guide, mx, my, sr / 255.0, sg / 255.0, sb / 255.0, sigmaR, tau);
            let nRgba = sampleRgbaBilinear(normalsData, map.w, map.h, mx, my);
            let vRgba = sampleRgbaBilinear(visData, visW, visH, mx * scaleVisX, my * scaleVisY);
            let aoV = aoData ? sampleRgbaBilinear(aoData, aoW, aoH, mx * scaleAoX, my * scaleAoY)[0] : 255;

            if (sigmaR > 0 && guide) {
                const qx = mx - 0.5;
                const qy = my - 0.5;
                const i0x = Math.floor(qx);
                const i0y = Math.floor(qy);

                let lo = 1.0, hi = 0.0;
                for (let j = -1; j <= 2; j++) {
                    for (let i = -1; i <= 2; i++) {
                        const d = u16At(map.data, map.w, map.h, i0x + i, i0y + j);
                        if (d < lo) lo = d;
                        if (d > hi) hi = d;
                    }
                }

                const k = sstep(tau, 2.0 * tau, hi - lo);
                if (k > 0) {
                    const gData = guide.data || guide;
                    const gw = guide.w || map.w;
                    const gh = guide.h || map.h;
                    let sw = 0.0;
                    let sdN0 = 0.0, sdN1 = 0.0, sdN2 = 0.0, sdN3 = 0.0;
                    let sdV0 = 0.0, sdV1 = 0.0, sdV2 = 0.0, sdV3 = 0.0, sdA = 0.0;
                    const inv = 0.5 / (sigmaR * sigmaR);

                    for (let j = -1; j <= 2; j++) {
                        for (let i = -1; i <= 2; i++) {
                            const pX = i0x + i;
                            const pY = i0y + j;
                            const ddx = pX - qx;
                            const ddy = pY - qy;
                            const [gr, gg, gb] = snapRgb(gData, gw, gh, pX, pY);
                            const er = (sr / 255.0) - gr;
                            const eg = (sg / 255.0) - gg;
                            const eb = (sb / 255.0) - gb;
                            const distSpatial2 = ddx * ddx + ddy * ddy;
                            const distColor2 = er * er + eg * eg + eb * eb;
                            const w = Math.exp(-0.5 * distSpatial2) * Math.exp(-distColor2 * inv);
                            sw += w;

                            const clpX = Math.max(0, Math.min(map.w - 1, pX));
                            const clpY = Math.max(0, Math.min(map.h - 1, pY));
                            const offNorm = (clpY * map.w + clpX) * 4;
                            sdN0 += w * normalsData[offNorm];
                            sdN1 += w * normalsData[offNorm + 1];
                            sdN2 += w * normalsData[offNorm + 2];
                            sdN3 += w * normalsData[offNorm + 3];

                            const clpVx = Math.max(0, Math.min(visW - 1, Math.floor(pX * scaleVisX)));
                            const clpVy = Math.max(0, Math.min(visH - 1, Math.floor(pY * scaleVisY)));
                            const offVis = (clpVy * visW + clpVx) * 4;
                            sdV0 += w * visData[offVis];
                            sdV1 += w * visData[offVis + 1];
                            sdV2 += w * visData[offVis + 2];
                            sdV3 += w * visData[offVis + 3];
                            if (aoData) {
                                const clpAx = Math.max(0, Math.min(aoW - 1, Math.floor(pX * scaleAoX)));
                                const clpAy = Math.max(0, Math.min(aoH - 1, Math.floor(pY * scaleAoY)));
                                sdA += w * aoData[(clpAy * aoW + clpAx) * 4];
                            }
                        }
                    }

                    if (sw > 1e-6) {
                        const invSw = 1.0 / sw;
                        nRgba = [
                            nRgba[0] + (sdN0 * invSw - nRgba[0]) * k,
                            nRgba[1] + (sdN1 * invSw - nRgba[1]) * k,
                            nRgba[2] + (sdN2 * invSw - nRgba[2]) * k,
                            nRgba[3] + (sdN3 * invSw - nRgba[3]) * k,
                        ];
                        vRgba = [
                            vRgba[0] + (sdV0 * invSw - vRgba[0]) * k,
                            vRgba[1] + (sdV1 * invSw - vRgba[1]) * k,
                            vRgba[2] + (sdV2 * invSw - vRgba[2]) * k,
                            vRgba[3] + (sdV3 * invSw - vRgba[3]) * k,
                        ];
                        if (aoData) aoV += (sdA * invSw - aoV) * k;
                    }
                }
            }

            let nx = (nRgba[0] - 127.5) / 127.5;
            let ny = (nRgba[1] - 127.5) / 127.5;
            let nz = (nRgba[2] - 127.5) / 127.5;
            if (mn) {
                // MoGe-2's normal at the pixel's centre, bilinear (the shader's linear filter on the same bytes)
                const q = sampleRgbaBilinear(mn.map.data, mn.map.w, mn.map.h, mnM[0] * px_x + mnM[2] * py + mnM[4], mnM[1] * px_x + mnM[3] * py + mnM[5]);
                [nx, ny, nz] = relightNormalOnMask(nx, ny, nz, relightNormalFromMoge(q[0] / 255, q[1] / 255, q[2] / 255, mn.m), q[3] / 255);
            }

            const vVals = [vRgba[0] / 255.0, vRgba[1] / 255.0, vRgba[2] / 255.0, vRgba[3] / 255.0];

            if (surf) {
                rgb16Bilinear(SM.data, SM.w, SM.h, msS[0] * px_x + msS[2] * py + msS[4], msS[1] * px_x + msS[3] * py + msS[5], surf.s);
                rgb16Bilinear(RM.data, RM.w, RM.h, msR[0] * px_x + msR[2] * py + msR[4], msR[1] * px_x + msR[3] * py + msR[5], surf.r);
                surf.s[0] *= sScaleS; surf.s[1] *= sScaleS; surf.s[2] *= sScaleS;
            }
            /** @type {[number, number, number]} */
            let pos = [mx, my, (1.0 - far) * scaleZ];
            let view = null;
            if (cam) {
                pos = cameraPoint(cam, mx, my, far);
                const vl = Math.hypot(pos[0], pos[1], pos[2]) || 1;
                view = [-pos[0] / vl, -pos[1] / vl, -pos[2] / vl];
            }
            const outRgba = shadePixel([sr, sg, sb, sa], [nx, ny, nz], pos, mappedLights, p, fit, vVals, surf, aoV / 255.0, view);
            px[idx] = outRgba[0];
            px[idx + 1] = outRgba[1];
            px[idx + 2] = outRgba[2];
            px[idx + 3] = outRgba[3];
        }
    }
    octx.putImageData(img, 0, 0);
    return out;
}

const RELIGHT_GLSL = `
#define RELIGHT_GOBO_CELL ${RELIGHT_GOBO_CELL}
float w_sstep(float a, float b, float x) {
    if (b <= a) return x >= b ? 1.0 : 0.0;
    float t = clamp((x - a) / (b - a), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

${SAMPLE_GLSL}
${SNAP_GLSL}
${RGB16_GLSL}

float rl_srgbToLinear(float c) {
    c = clamp(c, 0.0, 1.0);
    return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}
vec3 rl_srgbToLinear(vec3 c) {
    return vec3(rl_srgbToLinear(c.r), rl_srgbToLinear(c.g), rl_srgbToLinear(c.b));
}
float rl_linearToSrgb(float c) {
    c = clamp(c, 0.0, 1.0);
    return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}
vec3 rl_linearToSrgb(vec3 c) {
    return vec3(rl_linearToSrgb(c.r), rl_linearToSrgb(c.g), rl_linearToSrgb(c.b));
}
vec3 rl_view = vec3(0.0, 0.0, 1.0);   // towards the viewer: straight up, or back at the camera in perspective
float rl_shoulder(float base, float x) {
    float k = max(0.8, base);
    if (!(x > k)) return x;
    float h = 1.0 - k;
    if (h < 1e-6) return k;
    return k + h * (1.0 - exp(-(x - k) / h));
}

vec3 rl_evalLight(
    vec4 l_pos,
    vec4 l_col,
    vec4 l_cone,
    float l_edge,
    float kind,
    float l_mask,
    float l_spec,
    float gobo_type,
    float vis,
    vec3 normal,
    vec3 mpos
) {
    if (l_col.r <= 0.0 && l_col.g <= 0.0 && l_col.b <= 0.0) return vec3(0.0);

    vec3 dir;
    float att = 1.0;
    if (kind > 0.5 && kind < 1.5) {
        float lLen = length(l_pos.xyz);
        dir = lLen > 1e-5 ? l_pos.xyz / lLen : vec3(0.0, 0.0, 1.0);
    } else {
        vec3 d = l_pos.xyz - mpos;
        float dist = length(d);
        if (dist > 1e-6) dir = d / dist; else dir = vec3(0.0, 0.0, 1.0);
        float r = max(1e-6, l_pos.w);   // in metres in perspective
        att = 1.0 / (1.0 + (dist * dist) / (r * r));
    }

    float diff = l_col.w;
    float dotNL = dot(normal, dir);
    float ndl = max(0.0, (dotNL + diff) / (1.0 + diff));

    float specTerm = 0.0;
    if (l_spec > 0.0 && dotNL > 0.0) {
        vec3 h = normalize(dir + rl_view);
        float ndh = max(0.0, dot(normal, h));
        float power = 16.0 + 48.0 * l_spec;
        specTerm = l_spec * pow(ndh, power);
    }

    float coneTerm = 1.0;
    float goboTerm = 1.0;
    if (kind > 1.5) {
        vec3 sDir = l_cone.xyz;
        float sLen = length(sDir);
        if (sLen > 1e-5) sDir /= sLen; else sDir = vec3(0.0, 0.0, -1.0);
        float cosAngle = -dot(dir, sDir);
        float cosCone = l_cone.w;
        float cosOuter = l_edge;
        if (cosAngle <= cosOuter) {
            coneTerm = 0.0;
        } else if (cosAngle >= cosCone) {
            coneTerm = 1.0;
        } else {
            float t = clamp((cosAngle - cosOuter) / max(1e-6, cosCone - cosOuter), 0.0, 1.0);
            coneTerm = t * t * (3.0 - 2.0 * t);
        }

        if (coneTerm > 0.0 && gobo_type > 0.5) {
            vec3 rDir = -dir;
            float zProj = dot(rDir, sDir);
            if (zProj > 1e-4) {
                vec3 up = abs(sDir.z) < 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
                vec3 uAxis = normalize(cross(up, sDir));
                vec3 vAxis = cross(sDir, uAxis);
                float sinCone = sqrt(max(0.0, 1.0 - cosCone * cosCone));
                float tanCone = sinCone / max(1e-4, cosCone);
                float invSpan = 1.0 / (zProj * tanCone);
                float gx = dot(rDir, uAxis) * invSpan;
                float gy = dot(rDir, vAxis) * invSpan;

                if (gobo_type > 4.5) {
                    // a layer gobo (phase 2): the picture's axes (goboLayerAxes), the cell gobo_type - 5 of the atlas
                    vec3 uL = vec3(1.0, 0.0, 0.0) - sDir * sDir.x;
                    if (length(uL) < 1e-4) uL = vec3(0.0, 1.0, 0.0) - sDir * sDir.y;
                    uL = normalize(uL);
                    vec3 vL = cross(uL, sDir);
                    vec2 g = vec2(dot(rDir, uL), dot(rDir, vL)) * invSpan;
                    float val = 0.0;
                    if (abs(g.x) <= 1.0 && abs(g.y) <= 1.0) {
                        float cell = gobo_type - 5.0;
                        float C = float(RELIGHT_GOBO_CELL);
                        vec2 pc = clamp((g * 0.5 + 0.5) * C, vec2(0.5), vec2(C - 0.5)) + vec2(mod(cell, 2.0), floor(cell / 2.0)) * C;
                        val = texture(u_aux, (pc + vec2(0.0, u_auxAo.w)) / vec2(textureSize(u_aux, 0))).r;
                    }
                    goboTerm = 0.05 + 0.95 * val;
                } else if (gobo_type < 1.5) {
                    float s = sin(gy * 16.0);
                    float w = clamp((s + 0.3) / 0.6, 0.0, 1.0);
                    goboTerm = 0.05 + 0.95 * (w * w * (3.0 - 2.0 * w));
                } else if (gobo_type < 2.5) {
                    float tx = clamp((abs(gx) - 0.08) / 0.04, 0.0, 1.0);
                    float ty = clamp((abs(gy) - 0.08) / 0.04, 0.0, 1.0);
                    goboTerm = 0.05 + 0.95 * (tx * ty);
                } else if (gobo_type < 3.5) {
                    float val = sin(gx * 10.0 + sin(gy * 8.0)) * cos(gy * 11.0 + sin(gx * 7.0)) + 0.3 * sin((gx + gy) * 16.0);
                    goboTerm = 0.10 + 0.90 * clamp((val + 0.4) / 0.9, 0.0, 1.0);
                } else {
                    float s = sin(gx * 18.0);
                    float w = clamp((s + 0.3) / 0.6, 0.0, 1.0);
                    goboTerm = 0.05 + 0.95 * (w * w * (3.0 - 2.0 * w));
                }
            }
        }
    }

    float vTerm = 1.0 - l_mask * (1.0 - vis);
    return l_col.rgb * ((ndl + specTerm) * att * coneTerm * vTerm * goboTerm);
}

vec4 shade(vec4 c, vec2 uv) {
    vec2 pp = pictureUv(uv) * u_pictureSize;
    vec2 mpx = vec2(dot(u_m0.xy, pp) + u_m1.x, dot(u_m0.zw, pp) + u_m1.y);

    float far = snapField(u_map, u_guide, mpx, c.rgb, u_snap);

    vec3 normal = vec3(0.0, 0.0, 1.0);
    vec4 vis = vec4(1.0);

    ivec2 normSize = textureSize(u_normals, 0);
    ivec2 visSize = textureSize(u_vis, 0);
    ivec2 aoSize = ivec2(u_auxAo.xy);   // 0 x 0 without an AO map (relightAux: its part of u_aux)
    float ao = 1.0;

    if (normSize.x > 1 && normSize.y > 1) {
        vec2 suv_map = mpx / vec2(normSize);
        vec4 nTex = texture(u_normals, suv_map);
        vec2 suv_vis = suv_map;
        vec4 vTex = visSize.x > 1 ? texture(u_vis, suv_vis) : vec4(1.0);
        float aTex = aoSize.x > 0 ? texture(u_aux, clamp(suv_map * vec2(aoSize), vec2(0.5), vec2(aoSize) - 0.5) / vec2(textureSize(u_aux, 0))).r : 1.0;

        if (u_snap.x > 0.0) {
            vec2 q = mpx - 0.5;
            ivec2 i0 = ivec2(floor(q));
            float lo = 1.0, hi = 0.0;
            for (int j = -1; j <= 2; j++) {
                for (int i = -1; i <= 2; i++) {
                    float d = u16At(u_map, i0 + ivec2(i, j));
                    lo = min(lo, d);
                    hi = max(hi, d);
                }
            }
            float k = w_sstep(u_snap.y, 2.0 * u_snap.y, hi - lo);
            if (k > 0.0) {
                float sw = 0.0;
                vec4 sdN = vec4(0.0);
                vec4 sdV = vec4(0.0);
                float sdA = 0.0;
                float inv = 0.5 / (u_snap.x * u_snap.x);
                for (int j = -1; j <= 2; j++) {
                    for (int i = -1; i <= 2; i++) {
                        ivec2 p = i0 + ivec2(i, j);
                        vec2 dd = vec2(p) - q;
                        vec3 e = c.rgb - snapRgb(u_guide, p);
                        float w = exp(-0.5 * dot(dd, dd)) * exp(-dot(e, e) * inv);
                        sw += w;
                        ivec2 clpN = clamp(p, ivec2(0), normSize - 1);
                        ivec2 clpV = clamp(ivec2(floor(vec2(p) * (vec2(visSize) / vec2(normSize)))), ivec2(0), visSize - 1);
                        sdN += w * texelFetch(u_normals, clpN, 0);
                        sdV += w * texelFetch(u_vis, clpV, 0);
                        if (aoSize.x > 0) {
                            ivec2 clpA = clamp(ivec2(floor(vec2(p) * (vec2(aoSize) / vec2(normSize)))), ivec2(0), aoSize - 1);
                            sdA += w * texelFetch(u_aux, clpA, 0).r;
                        }
                    }
                }
                if (sw > 1e-6) {
                    nTex = mix(nTex, sdN / sw, k);
                    vTex = mix(vTex, sdV / sw, k);
                    if (aoSize.x > 0) aTex = mix(aTex, sdA / sw, k);
                }
            }
        }

        vec3 nRaw = (nTex.xyz - 0.5) * 2.0;
        float nLen = length(nRaw);
        normal = nLen > 1e-5 ? nRaw / nLen : vec3(0.0, 0.0, 1.0);
        vis = vTex;
        ao = aTex;
    }
    if (u_mnOn == 1) {
        // MoGe-2's normal (SP6): its frame into the depth map's, z towards the viewer
        vec2 mq = vec2(dot(u_mn0.xy, pp) + u_mn1.x, dot(u_mn0.zw, pp) + u_mn1.y);
        vec4 mt = texture(u_mn, mq / vec2(textureSize(u_mn, 0)));
        vec3 m3 = mt.xyz * 2.0 - 1.0;
        vec3 rn = vec3(u_mnF.x * m3.x + u_mnF.y * m3.y, u_mnF.z * m3.x + u_mnF.w * m3.y, -m3.z);
        float rl = length(rn);
        vec3 mg = rl > 1e-6 ? rn / rl : vec3(0.0, 0.0, 1.0);
        // its mask (A): MoGe's normal where full, the depth map's where 0 (the sky), mixed on the edge (relightNormalOnMask)
        if (mt.a >= 254.5 / 255.0) normal = mg;
        else if (mt.a > 0.0) {
            vec3 bn = mix(normal, mg, mt.a);
            float bl = length(bn);
            normal = bl > 1e-6 ? bn / bl : vec3(0.0, 0.0, 1.0);
        }
    }

    vec3 mpos = vec3(mpx.x, mpx.y, (1.0 - far) * u_depth_scale);
    rl_view = vec3(0.0, 0.0, 1.0);
    if (u_cam2.y > 0.5) {
        // perspective (cameraPoint): Z from the fitted line, the pixel's ray through the camera's normalised coordinates
        float Z = 1.0 / max(u_cam1.z + u_cam1.w * far, u_cam2.x);
        mpos = vec3((dot(u_cam0.xy, mpx) + u_cam1.x) * Z, (dot(u_cam0.zw, mpx) + u_cam1.y) * Z, -Z);
        rl_view = normalize(-mpos);
    }

    vec3 pLin = rl_srgbToLinear(c.rgb);

    vec3 l0 = u_fit.xyz;
    float ka = u_fit.w;
    float kd = u_kd;
    float dotL0 = max(0.0, dot(normal, l0));
    float sFit = max(0.1, ka + kd * dotL0);

    float gain = min(u_recover, 1.0 / sFit);
    float pLuma = dot(pLin, vec3(0.2126, 0.7152, 0.0722));
    if (pLuma < 0.03) {
        float fade = clamp((pLuma - 0.005) / 0.025, 0.0, 1.0);
        gain = 1.0 + (gain - 1.0) * fade;
    }
    vec3 fLin = pLin * gain;
    // SP6: with the surface maps the colour lit is A = clamp((p - R) / S) and what stays of the picture R + o A S
    vec3 sS = vec3(1.0), sR = vec3(0.0);
    if (u_surf == 1) {
        sS = rgb16Bilinear(u_s1, u_s2, vec2(dot(u_ms0.xy, pp) + u_ms1.x, dot(u_ms0.zw, pp) + u_ms1.y)) * u_sScale;
        sR = rgb16Bilinear(u_r1, u_r2, vec2(dot(u_mr0.xy, pp) + u_mr1.x, dot(u_mr0.zw, pp) + u_mr1.y));
    }
    vec3 keepLin = u_original * pLin;
    if (u_surf == 1) {
        // RELIGHT_SURFACE_TRUST: a dark S goes towards its luma and the result towards the fitted route
        float sY = dot(sS, vec3(0.2126, 0.7152, 0.0722));
        float w = smoothstep(u_trust.x, u_trust.y, sY);
        vec3 se = mix(vec3(sY), sS, w);
        vec3 a = clamp(vec3(se.r > 1e-4 ? (pLin.r - sR.r) / se.r : 0.0, se.g > 1e-4 ? (pLin.g - sR.g) / se.g : 0.0, se.b > 1e-4 ? (pLin.b - sR.b) / se.b : 0.0), 0.0, 1.0);
        fLin = mix(fLin, a, w);
        keepLin = w * (pLin - a * se) + u_original * mix(pLin, a * se, w);   // p - A S: R with the picture's fine detail
    }

    vec3 lsum = vec3(0.0);
    lsum += rl_evalLight(u_l0_pos, u_l0_col, u_l0_cone, u_l0_edge, u_lkind.x, u_lmask.x, u_lspec.x, u_lgobo.x, vis.r, normal, mpos);
    lsum += rl_evalLight(u_l1_pos, u_l1_col, u_l1_cone, u_l1_edge, u_lkind.y, u_lmask.y, u_lspec.y, u_lgobo.y, vis.g, normal, mpos);
    lsum += rl_evalLight(u_l2_pos, u_l2_col, u_l2_cone, u_l2_edge, u_lkind.z, u_lmask.z, u_lspec.z, u_lgobo.z, vis.b, normal, mpos);
    lsum += rl_evalLight(u_l3_pos, u_l3_col, u_l3_cone, u_l3_edge, u_lkind.w, u_lmask.w, u_lspec.w, u_lgobo.w, vis.a, normal, mpos);

    // the Occlusion (phase 2): the added light and the Ambient fill (shadePixel's aoT)
    float aoT = 1.0 - u_auxAo.z * (1.0 - ao);
    lsum *= aoT;
    float amb = u_ambient * aoT;

    if (u_mode == 1) {
        vec3 lm = lsum + vec3(amb);
        return vec4(rl_linearToSrgb(lm), 1.0);
    }

    vec3 added = fLin * (vec3((1.0 - u_original) * amb) + lsum);
    vec3 outLin = keepLin + added;
    vec3 baseLin = min(vec3(1.0), keepLin + fLin * ((1.0 - u_original) * amb));
    outLin = vec3(rl_shoulder(baseLin.r, outLin.r), rl_shoulder(baseLin.g, outLin.g), rl_shoulder(baseLin.b, outLin.b));

    return vec4(rl_linearToSrgb(outLin), c.a);
}
`;

let relightRegistered = false;

export function registerRelightGL() {
    if (relightRegistered) return;
    registerGLFilter("relight", {
        uniforms: {
            u_map: "sampler2D",
            u_guide: "sampler2D",
            u_m0: "vec4",
            u_m1: "vec2",
            u_snap: "vec2",
            u_normals: "sampler2D",
            u_vis: "sampler2D",
            u_aux: "sampler2D",
            u_auxAo: "vec4",
            u_cam0: "vec4",
            u_cam1: "vec4",
            u_cam2: "vec2",
            u_fit: "vec4",
            u_kd: "float",
            u_l0_pos: "vec4",
            u_l1_pos: "vec4",
            u_l2_pos: "vec4",
            u_l3_pos: "vec4",
            u_l0_col: "vec4",
            u_l1_col: "vec4",
            u_l2_col: "vec4",
            u_l3_col: "vec4",
            u_l0_cone: "vec4",
            u_l1_cone: "vec4",
            u_l2_cone: "vec4",
            u_l3_cone: "vec4",
            u_l0_edge: "float",
            u_l1_edge: "float",
            u_l2_edge: "float",
            u_l3_edge: "float",
            u_lkind: "vec4",
            u_lmask: "vec4",
            u_lspec: "vec4",
            u_lgobo: "vec4",
            u_original: "float",
            u_ambient: "float",
            u_recover: "float",
            u_depth_scale: "float",
            u_mode: "int",
            u_surf: "int",
            u_s1: "sampler2D", u_s2: "sampler2D", u_r1: "sampler2D", u_r2: "sampler2D",
            u_ms0: "vec4", u_ms1: "vec2", u_mr0: "vec4", u_mr1: "vec2", u_sScale: "float", u_trust: "vec2",
            u_mnOn: "int", u_mn: "sampler2D", u_mn0: "vec4", u_mn1: "vec2", u_mnF: "vec4",
        },
        code: RELIGHT_GLSL,
        values: (params, info) => {
            const map = (info && info.maps && info.maps.depth) || null;
            const scale = (info && info.scale) || 1;
            const m = map ? passToMap(map, scale) : [1, 0, 0, 1, 0, 0];
            const snap = (map && map.guide) ? (snapParams(map.meta?.snap?.strength) || [0, 0]) : [0, 0];
            const p = params || {};
            const cache = info.relight || info.layer?._relight || null;

            const normalsSampler = (cache && cache.normals && cache.normals.data) ? {
                data: cache.normals.data,
                width: cache.normals.w,
                height: cache.normals.h,
                channels: 4,
                linear: true,
                static: true,
                key: "relight:n:" + (cache.normals.key || cache.key || 0),
            } : DUMMY_NORMALS;

            const lightsList = Array.isArray(p.lights) ? p.lights : [];
            const depthScale = Number.isFinite(p.depth_scale) ? Number(p.depth_scale) : 50;
            const visObj = pickVis(cache, info, p, map);
            const isQuick = visObj === cache?.visQuick;
            // `seq` in the key: a channel written in place under the keys it had (a trailing march) is uploaded again
            const visSampler = (visObj && visObj.data) ? {
                data: visObj.data,
                width: visObj.w,
                height: visObj.h,
                channels: 4,
                linear: true,
                static: true,
                key: visObj.lit ? "relight:lit" : (isQuick ? "relight:vq:" : "relight:v:") + (visObj.seq || 0) + ":" + (visObj.keys ? visObj.keys.join("_") : ""),
            } : DUMMY_VIS;

            const aoObj = pickAo(cache, info, p, map);

            const fit = (info && (info.wholeStats?.fit || info.stats?.fit || cache?.fit)) || { l0: [0, 0, 1], ka: 1.0, kd: 0.0 };
            const depthScaleMap = (depthScale / 100.0) * (map ? Math.max(map.w, map.h) : 1024);
            const lPositions = [];
            const lColors = [];
            const lCones = [];
            const lEdges = [];
            const lKinds = [0, 0, 0, 0];
            const lMasks = [0, 0, 0, 0];
            const lSpecs = [0, 0, 0, 0];
            const lGobos = [0, 0, 0, 0];
            const GOBOS = { none: 0, blinds: 1, window: 2, leaves: 3, stripes: 4 };
            // a layer gobo is 5 + its cell, where the atlas holds the cell; else no pattern
            const goboAtlas = cache && cache.gobo && cache.gobo.data ? cache.gobo : null;
            const aux = relightAux(cache, aoObj, goboAtlas);
            const cam = relightPerspOf(p, info);

            for (let i = 0; i < 4; i++) {
                const l = lightsList[i];
                if (l && l.on) {
                    const lm = cam ? lightToCamera(l, map, cam, { depth_scale: depthScale }) : lightToMap(l, map, { depth_scale: depthScale });
                    const lx = lm.mx, ly = lm.my, lz = lm.mz;
                    const rInMap = lm.rangeInMapPixels;
                    lPositions.push([lx, ly, lz, rInMap]);

                    const rgbLin = kelvinToRgb(l.color);
                    const intensity = (Number.isFinite(l.intensity) ? Number(l.intensity) : 100) / 100.0;
                    const diffusion = (Number.isFinite(l.diffusion) ? Number(l.diffusion) : 30) / 100.0;
                    lColors.push([rgbLin[0] * intensity, rgbLin[1] * intensity, rgbLin[2] * intensity, diffusion]);

                    if (l.type === "spot" && lm.aim) {
                        const aimDx = lm.aim[0] - lx;
                        const aimDy = lm.aim[1] - ly;
                        const aimDz = (lm.aim[2] || 0) - lz;
                        const aimLen = Math.hypot(aimDx, aimDy, aimDz) || 1.0;
                        const sDir = [aimDx / aimLen, aimDy / aimLen, aimDz / aimLen];
                        const coneRad = ((Number.isFinite(l.cone) ? Number(l.cone) : 30) * Math.PI) / 180.0;
                        const cosCone = Math.cos(coneRad);
                        const edgeSoftness = (Number.isFinite(l.edge) ? Number(l.edge) : 20) / 100.0;
                        const cosOuter = cosCone - edgeSoftness * (1.0 - cosCone);
                        lCones.push([sDir[0], sDir[1], sDir[2], cosCone]);
                        lEdges.push(cosOuter);
                    } else {
                        lCones.push([0, 0, 1, 1]);
                        lEdges.push(0);
                    }

                    lKinds[i] = l.type === "sun" ? 1.0 : (l.type === "spot" ? 2.0 : 0.0);
                    const shadowsStrength = (Number.isFinite(p.shadows) ? Number(p.shadows) : 60) / 100.0;
                    lMasks[i] = shadowsStrength;
                    lSpecs[i] = (Number.isFinite(l.specular) ? Number(l.specular) : 0) / 100.0;
                    lGobos[i] = l.gobo === "layer" ? (goboAtlas && goboAtlas.cells && goboAtlas.cells[i] ? 5 + i : 0) : (GOBOS[l.gobo] || 0);
                } else {
                    lPositions.push([0, 0, 0, 1]);
                    lColors.push([0, 0, 0, 0]);
                    lCones.push([0, 0, 1, 1]);
                    lEdges.push(0);
                    lKinds[i] = 0;
                    lMasks[i] = 0;
                    lSpecs[i] = 0;
                    lGobos[i] = 0;
                }
            }

            const origPct = Number.isFinite(p.original) ? Number(p.original) : 100;
            const ambientPct = Number.isFinite(p.ambient) ? Number(p.ambient) : 15;
            const recoverVal = Number.isFinite(p.recover) ? Number(p.recover) : 3.0;
            // SP6: the surface maps as Deep paint hands them over (two RGBA8 textures per rgb16 map)
            const surfOn = relightSurfaceOn(p, info);
            const SM = surfOn ? info.maps.shading : null, RM = surfOn ? info.maps.residual : null;
            const sv = surfOn ? rgb16Views(SM) : null, rv = surfOn ? rgb16Views(RM) : null;
            const msS = surfOn ? passToMap(SM, scale) : [1, 0, 0, 1, 0, 0], msR = surfOn ? passToMap(RM, scale) : [1, 0, 0, 1, 0, 0];
            const mn = relightNormalsOf(p, info), mnM = mn ? passToMap(mn.map, scale) : [1, 0, 0, 1, 0, 0];

            return {
                u_map: map ? rg8View(map) : DUMMY_RG8,
                u_guide: (map && map.guide) ? guideView(map) : DUMMY_RGBA8,
                u_m0: [m[0], m[2], m[1], m[3]],
                u_m1: [m[4], m[5]],
                u_snap: snap,
                u_normals: normalsSampler,
                u_vis: visSampler,
                u_aux: aux ? { data: aux.data, width: aux.w, height: aux.h, channels: 4, linear: true, static: true, key: "relight:aux:" + aux.key } : DUMMY_VIS,
                u_auxAo: [aoObj ? aoObj.w : 0, aoObj ? aoObj.h : 0, aoObj ? relightAoStrength(p) : 0, aux ? aux.goboY : 0],
                u_cam0: cam ? cam.M : [0, 0, 0, 0],
                u_cam1: cam ? [cam.o[0], cam.o[1], cam.alpha, cam.beta] : [0, 0, 0, 0],
                u_cam2: cam ? [1 / cam.zmax, 1] : [0, 0],
                u_fit: [fit.l0[0], fit.l0[1], fit.l0[2], fit.ka],
                u_kd: fit.kd,
                u_l0_pos: lPositions[0],
                u_l1_pos: lPositions[1],
                u_l2_pos: lPositions[2],
                u_l3_pos: lPositions[3],
                u_l0_col: lColors[0],
                u_l1_col: lColors[1],
                u_l2_col: lColors[2],
                u_l3_col: lColors[3],
                u_l0_cone: lCones[0],
                u_l1_cone: lCones[1],
                u_l2_cone: lCones[2],
                u_l3_cone: lCones[3],
                u_l0_edge: lEdges[0],
                u_l1_edge: lEdges[1],
                u_l2_edge: lEdges[2],
                u_l3_edge: lEdges[3],
                u_lkind: lKinds,
                u_lmask: lMasks,
                u_lspec: lSpecs,
                u_lgobo: lGobos,
                u_original: origPct / 100.0,
                u_ambient: ambientPct / 100.0,
                u_recover: recoverVal,
                u_depth_scale: depthScaleMap,
                u_mode: p.mode === 1 ? 1 : 0,
                u_surf: surfOn ? 1 : 0,
                u_s1: sv ? sv[0] : DUMMY_RGBA8, u_s2: sv ? sv[1] : DUMMY_RGBA8, u_r1: rv ? rv[0] : DUMMY_RGBA8, u_r2: rv ? rv[1] : DUMMY_RGBA8,
                u_ms0: [msS[0], msS[2], msS[1], msS[3]], u_ms1: [msS[4], msS[5]],
                u_mr0: [msR[0], msR[2], msR[1], msR[3]], u_mr1: [msR[4], msR[5]],
                u_sScale: surfOn ? (SM.meta && SM.meta.sScale) || 1 : 1,
                u_trust: [RELIGHT_SURFACE_TRUST[0], RELIGHT_SURFACE_TRUST[1]],
                u_mnOn: mn ? 1 : 0,
                u_mn: mn ? { data: mn.map.data, width: mn.map.w, height: mn.map.h, channels: 4, linear: true, static: true, key: "relight:mn:" + (mn.map.dataVersion || 0) + ":" + mn.map.w } : DUMMY_RGBA8,
                u_mn0: [mnM[0], mnM[2], mnM[1], mnM[3]], u_mn1: [mnM[4], mnM[5]],
                u_mnF: mn ? mn.m : [1, 0, 0, 1],
            };
        },
        skip: relightSkip,   // the CPU twin's own predicate (applyRelight), not a copy of it
    });
    relightRegistered = true;
}

/**
 * Guided filter for lighting ratios: clamps q to [0.2, 5.0] instead of [0, 1].
 *
 * @param {Float32Array} I guide image (floats 0..1)
 * @param {Float32Array} p input ratio image to filter (floats 0.2..5.0)
 * @param {number} w width
 * @param {number} h height
 * @param {number} r radius in working pixels
 * @param {number} eps regularization parameter
 * @param {(data: Float32Array, w: number, h: number, radii: number[]) => Float32Array} box box blur function
 * @returns {Float32Array}
 */
export function guidedFilterRatio(I, p, w, h, r, eps, box) {
    const n = w * h;
    const meanI = box(I, w, h, [r]);
    const meanP = box(p, w, h, [r]);

    const Ip = new Float32Array(n);
    const II = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const iv = I[i];
        Ip[i] = iv * p[i];
        II[i] = iv * iv;
    }
    const meanIp = box(Ip, w, h, [r]);
    const meanII = box(II, w, h, [r]);

    const a = new Float32Array(n);
    const b = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const mi = meanI[i];
        const covIp = meanIp[i] - mi * meanP[i];
        const varI = meanII[i] - mi * mi;
        const av = covIp / (varI + eps);
        a[i] = av;
        b[i] = meanP[i] - av * mi;
    }

    const meanA = box(a, w, h, [r]);
    const meanB = box(b, w, h, [r]);

    const q = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        let v = meanA[i] * I[i] + meanB[i];
        if (v < 0.2) v = 0.2;
        else if (v > 5.0) v = 5.0;
        q[i] = v;
    }
    return q;
}

/**
 * Transfers generative relighting lighting from low-res / route answer ansPx
 * onto full-resolution fullPx while preserving fullPx microtexture detail.
 *
 * @param {Uint8Array|Uint8ClampedArray} fullPx - Full-resolution RGBA image (W x H)
 * @param {Uint8Array|Uint8ClampedArray|null} lowPx - Downscaled RGBA image (wAns x hAns) or null
 * @param {Uint8Array|Uint8ClampedArray} ansPx - Route relit answer RGBA image (wAns x hAns)
 * @param {number} W - Full width
 * @param {number} H - Full height
 * @param {number} wAns - Route answer width
 * @param {number} hAns - Route answer height
 * @param {(data: Float32Array, w: number, h: number, radii: number[]) => Float32Array} [box] - Box blur function
 * @returns {Uint8Array} - Relit RGBA image at (W x H)
 */
export function detailRatio(fullPx, lowPx, ansPx, W, H, wAns, hAns, box = null) {
    const boxFn = box || boxBlurs;
    const nFull = W * H;
    const nAns = wAns * hAns;
    const out = new Uint8Array(nFull * 4);
    const haveLow = lowPx && lowPx.length === nAns * 4;

    for (let c = 0; c < 3; c++) {
        let lowC;
        if (haveLow) {
            lowC = new Float32Array(nAns);
            for (let i = 0; i < nAns; i++) {
                lowC[i] = lowPx[i * 4 + c] / 255.0;
            }
        } else {
            const fullC = new Float32Array(nFull);
            for (let i = 0; i < nFull; i++) {
                fullC[i] = fullPx[i * 4 + c] / 255.0;
            }
            lowC = (W === wAns && H === hAns) ? fullC : bilinearResize(fullC, W, H, wAns, hAns);
        }

        const ratioLow = new Float32Array(nAns);
        for (let i = 0; i < nAns; i++) {
            const ansVal = ansPx[i * 4 + c] / 255.0;
            const pVal = lowC[i];
            const r = ansVal / Math.max(pVal, 0.01);
            ratioLow[i] = Math.max(0.2, Math.min(5.0, r));
        }

        const pRatio = (wAns === W && hAns === H) ? ratioLow : bilinearResize(ratioLow, wAns, hAns, W, H);

        const I = new Float32Array(nFull);
        for (let i = 0; i < nFull; i++) {
            I[i] = fullPx[i * 4 + c] / 255.0;
        }

        const q = guidedFilterRatio(I, pRatio, W, H, 8, 1e-3, boxFn);

        for (let i = 0; i < nFull; i++) {
            const origByte = fullPx[i * 4 + c];
            const multiplied = Math.round(origByte * q[i]);
            out[i * 4 + c] = Math.max(0, Math.min(255, multiplied));
        }
    }

    for (let i = 0; i < nFull; i++) {
        out[i * 4 + 3] = fullPx[i * 4 + 3];
    }

    return out;
}
