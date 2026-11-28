// Generated from scumble-app/scumble renderer/editor/inpaint_filters.js by tools/build_node.py. Do not edit here: edit it in the app repo and build.
// Inpaint Canvas - filter layers (grain, sharpen, blur, levels, curves,
// brightness / contrast, hue / saturation, colour balance, black & white,
// invert, LUT, vignette).
//
// A filter layer has no pixels of its own: it takes everything composited below
// it (an image-sized canvas) and returns a filtered canvas of the same size. The
// editor caches that result per layer and applies mask, opacity and blend mode
// like for any other layer. Everything here is plain Canvas 2D / pixel loops;
// blurs go through ctx.filter (GPU). Kept separate from inpaint_canvas.js so the
// editor file does not grow with every filter. The point adjustments below are
// 256-entry tables and 3x3 matrices, one pass over the pixels each; the curves
// editor control lives in inpaint_curves.js.

import { curveDefaults, curvesToTables, buildCurvesControl } from "./inpaint_curves.js";
import { applyFilterGL, applyMatchGL, glToCanvas } from "./inpaint_filters_gl.js";
import { hazeStats, applyHaze, dehazeStats, applyDehaze } from "./inpaint_depthfx.js";
import { colorGradeTables, gradeIdentity, hslPixel, hslIdentity } from "./inpaint_grade.js";
import { buildWheelsControl, buildHslControl } from "./inpaint_wheels.js";
import { applyVibrance, applyGradientMap, applyThreshold, applyPosterize } from "./inpaint_adjustments.js";
import { applyLensBlur, lensBlurReach } from "./inpaint_lensblur.js";
import { applyRelight, relightStats, relightSkip } from "./inpaint_relight.js";
import { applySurface } from "./inpaint_surfacefx.js";
import { matchPixels } from "./px/kernels.js";


function makeCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, w | 0);
    c.height = Math.max(1, h | 0);
    return c;
}

/** Deterministic 32-bit RNG (mulberry32) so grain does not change on every recompute. */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hashString(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
}

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

// ---------------------------------------------------------------------------
// grain
// ---------------------------------------------------------------------------

// Film stocks: grain character (amount, grain size in px on a ~2000 px image,
// colour share of the noise) plus a parametric colour character ("look":
// saturation, contrast, warmth, tint, fade, an optional channel mix and a
// black-and-white weighting). Approximations of how the stocks are described,
// not measurements. A real film LUT below a grain layer is still the more
// faithful colour rendering; the look here is meant to get close quickly.
const NEG = "Colour negative", SLIDE = "Slide", BW = "Black & white", CINE = "Cine", FX = "Special & artistic";
export const GRAIN_PRESETS = [
    { id: "custom", label: "Custom" },
    // colour negative
    { id: "ektar100", group: NEG, label: "Kodak Ektar 100", amount: 10, size: 1.1, speckle: 36, chroma: 20, look: { sat: 25, contrast: 10, warmth: 6 } },
    { id: "portra160", group: NEG, label: "Kodak Portra 160", amount: 12, size: 1.2, speckle: 36, chroma: 25, look: { sat: -6, contrast: -4, warmth: 8, fade: 3 } },
    { id: "portra400", group: NEG, label: "Kodak Portra 400", amount: 18, size: 1.5, speckle: 36, chroma: 30, look: { sat: -3, contrast: -4, warmth: 9, fade: 4 } },
    { id: "portra800", group: NEG, label: "Kodak Portra 800", amount: 28, size: 1.9, speckle: 36, chroma: 35, look: { sat: 2, contrast: 0, warmth: 10, fade: 3 } },
    { id: "gold200", group: NEG, label: "Kodak Gold 200", amount: 20, size: 1.5, speckle: 36, chroma: 45, look: { sat: 15, contrast: 6, warmth: 16 } },
    { id: "colorplus200", group: NEG, label: "Kodak ColorPlus 200", amount: 24, size: 1.6, speckle: 36, chroma: 50, look: { sat: 10, contrast: 8, warmth: 12 } },
    { id: "ultramax400", group: NEG, label: "Kodak UltraMax 400", amount: 26, size: 1.7, speckle: 36, chroma: 50, look: { sat: 18, contrast: 6, warmth: 10 } },
    { id: "fujic200", group: NEG, label: "Fujifilm 200 (C200)", amount: 22, size: 1.5, speckle: 36, chroma: 45, look: { sat: 8, contrast: 4, warmth: -3, tint: -6 } },
    { id: "superia400", group: NEG, label: "Fujifilm Superia 400", amount: 24, size: 1.6, speckle: 36, chroma: 50, look: { sat: 12, contrast: 6, warmth: -5, tint: -8 } },
    { id: "pro400h", group: NEG, label: "Fujifilm Pro 400H", amount: 18, size: 1.5, speckle: 36, chroma: 25, look: { sat: -5, contrast: -4, warmth: -6, tint: -6, fade: 3 } },
    { id: "lomo800", group: NEG, label: "Lomography Color 800", amount: 34, size: 2.0, speckle: 36, chroma: 55, look: { sat: 20, contrast: 8, warmth: 10 } },
    { id: "agfavista200", group: NEG, label: "Agfa Vista 200", amount: 22, size: 1.5, speckle: 36, chroma: 45, look: { sat: 15, contrast: 8, warmth: 4 } },
    // slide
    { id: "ektachrome100", group: SLIDE, label: "Kodak Ektachrome E100", amount: 9, size: 1.0, speckle: 24, chroma: 12, look: { sat: 15, contrast: 12, warmth: -2 } },
    { id: "kodachrome64", group: SLIDE, label: "Kodachrome 64", amount: 12, size: 1.1, speckle: 24, chroma: 10, look: { sat: 10, contrast: 16, warmth: 6, mix: [1.08, -0.04, -0.04, 0, 1, 0, 0, -0.04, 1.04] } },
    { id: "velvia50", group: SLIDE, label: "Fujifilm Velvia 50", amount: 9, size: 1.0, speckle: 24, chroma: 15, look: { sat: 40, contrast: 18, warmth: 2 } },
    { id: "provia100f", group: SLIDE, label: "Fujifilm Provia 100F", amount: 9, size: 1.0, speckle: 24, chroma: 12, look: { sat: 12, contrast: 10, warmth: -3 } },
    { id: "astia100f", group: SLIDE, label: "Fujifilm Astia 100F", amount: 10, size: 1.0, speckle: 24, chroma: 12, look: { sat: -5, contrast: 2, warmth: 4 } },
    // black and white (mono = luminance weights r, g, b)
    { id: "panf50", group: BW, label: "Ilford Pan F Plus 50", amount: 6, size: 0.9, speckle: 60, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 15 } },
    { id: "tmax100", group: BW, label: "Kodak T-Max 100", amount: 10, size: 1.1, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 5 } },
    { id: "acros100", group: BW, label: "Fujifilm Acros 100 II", amount: 9, size: 1.0, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 5 } },
    { id: "fp4", group: BW, label: "Ilford FP4 Plus 125", amount: 14, size: 1.3, speckle: 60, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 8 } },
    { id: "kentmere400", group: BW, label: "Kentmere Pan 400", amount: 30, size: 1.8, speckle: 60, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 6 } },
    { id: "tmax400", group: BW, label: "Kodak T-Max 400", amount: 20, size: 1.5, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 8 } },
    { id: "trix400", group: BW, label: "Kodak Tri-X 400", amount: 32, size: 1.9, speckle: 60, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 15 } },
    { id: "hp5", group: BW, label: "Ilford HP5 Plus 400", amount: 28, size: 1.8, speckle: 60, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 5 } },
    { id: "delta400", group: BW, label: "Ilford Delta 400", amount: 20, size: 1.5, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 8 } },
    { id: "xp2", group: BW, label: "Ilford XP2 Super 400", amount: 16, size: 1.4, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 0 } },
    { id: "fomapan400", group: BW, label: "Fomapan 400", amount: 34, size: 2.0, speckle: 60, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 10 } },
    { id: "delta3200", group: BW, label: "Ilford Delta 3200", amount: 55, size: 2.8, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 12 } },
    { id: "tmax3200", group: BW, label: "Kodak T-Max P3200", amount: 50, size: 2.6, speckle: 40, chroma: 0, look: { mono: [0.3, 0.59, 0.11], contrast: 10 } },
    { id: "ortho80", group: BW, label: "Ilford Ortho Plus 80 (red goes dark)", amount: 8, size: 1.0, speckle: 60, chroma: 0, look: { mono: [0.05, 0.65, 0.30], contrast: 12 } },
    { id: "rolleiir400", group: BW, label: "Rollei Infrared 400 (foliage bright, sky dark)", amount: 24, size: 1.6, speckle: 60, chroma: 0, look: { mono: [0.85, 0.35, -0.2], contrast: 20 } },
    // cine
    { id: "vision3_50d", group: CINE, label: "Kodak Vision3 50D", amount: 9, size: 1.0, speckle: 30, chroma: 25, look: { sat: -4, contrast: -8, fade: 5 } },
    { id: "vision3_250d", group: CINE, label: "Kodak Vision3 250D", amount: 14, size: 1.3, speckle: 30, chroma: 30, look: { sat: -5, contrast: -8, fade: 5 } },
    { id: "vision3_500t", group: CINE, label: "Kodak Vision3 500T (daylight, uncorrected)", amount: 26, size: 1.8, speckle: 30, chroma: 40, look: { sat: -4, contrast: -8, warmth: -14, tint: 3, fade: 5 } },
    { id: "cinestill50d", group: CINE, label: "CineStill 50D", amount: 10, size: 1.1, speckle: 30, chroma: 25, look: { sat: 5, contrast: 4, warmth: 3 } },
    { id: "cinestill400d", group: CINE, label: "CineStill 400D", amount: 22, size: 1.6, speckle: 30, chroma: 35, look: { sat: 5, contrast: 2, warmth: 5 } },
    { id: "cinestill800t", group: CINE, label: "CineStill 800T (daylight, teal cast)", amount: 34, size: 2.1, speckle: 30, chroma: 45, look: { sat: 0, contrast: 2, warmth: -15, tint: 4 } },
    // special and artistic (channel mix: rows r', g', b' from r, g, b)
    { id: "lomopurple", group: FX, label: "LomoChrome Purple (greens to purple)", amount: 26, size: 1.7, speckle: 40, chroma: 50, look: { sat: 15, contrast: 6, mix: [0.55, 0.45, 0, 0.1, 0.15, 0.75, 0.15, 0.85, 0] } },
    { id: "lomoturquoise", group: FX, label: "LomoChrome Turquoise (reds to blue, blues to gold)", amount: 26, size: 1.7, speckle: 40, chroma: 50, look: { sat: 15, contrast: 6, mix: [0.25, 0.05, 0.7, 0.05, 0.9, 0.05, 0.75, 0.2, 0.05] } },
    { id: "lomometropolis", group: FX, label: "LomoChrome Metropolis (muted, contrasty)", amount: 30, size: 1.8, speckle: 40, chroma: 40, look: { sat: -35, contrast: 20, warmth: -4, fade: 2 } },
    { id: "aerochrome", group: FX, label: "Kodak Aerochrome (false-colour infrared)", amount: 14, size: 1.3, speckle: 40, chroma: 20, look: { sat: 20, contrast: 8, mix: [0.15, 0.85, 0, 0.75, 0, 0.25, 0.35, 0, 0.65] } },
    { id: "redscale", group: FX, label: "Redscale (shot through the base)", amount: 30, size: 1.8, speckle: 40, chroma: 40, look: { sat: 10, contrast: 10, mix: [0.9, 0.35, 0, 0.3, 0.5, 0.05, 0.1, 0.05, 0.1] } },
    { id: "xpro", group: FX, label: "Cross-processed slide (E-6 in C-41)", amount: 22, size: 1.5, speckle: 40, chroma: 40, look: { sat: 30, contrast: 30, warmth: 5, tint: -10, fade: -2 } },
    { id: "expired", group: FX, label: "Expired colour negative", amount: 34, size: 2.0, speckle: 40, chroma: 55, look: { sat: -20, contrast: -6, warmth: 4, tint: 8, fade: 12 } },
    { id: "instant", group: FX, label: "Instant film (SX-70 style)", amount: 8, size: 2.5, speckle: 40, chroma: 20, look: { sat: -10, contrast: -10, warmth: 12, fade: 10 } },
];

const LOOK_DEFAULT = { sat: 0, contrast: 0, warmth: 0, tint: 0, fade: 0 };

/** Parametric colour character of a preset, applied in place on RGBA pixel data, mixed by `strength` (0..1). */
function applyLook(px, look, strength) {
    if (!look || strength <= 0) return;
    const L = { ...LOOK_DEFAULT, ...look };
    const mix = Array.isArray(L.mix) && L.mix.length === 9 ? L.mix : null;
    const mono = Array.isArray(L.mono) && L.mono.length === 3 ? L.mono : null;
    const satK = 1 + L.sat / 100, conK = 1 + L.contrast / 100, fade = L.fade / 100;
    const wR = 1 + L.warmth / 300, wB = 1 - L.warmth / 300, tG = 1 - L.tint / 300;
    for (let i = 0; i < px.length; i += 4) {
        let r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
        const r0 = r, g0 = g, b0 = b;
        if (mix) { const nr = mix[0] * r + mix[1] * g + mix[2] * b, ng = mix[3] * r + mix[4] * g + mix[5] * b, nb = mix[6] * r + mix[7] * g + mix[8] * b; r = nr; g = ng; b = nb; }
        if (mono) { const sum = mono[0] + mono[1] + mono[2] || 1; const l = (mono[0] * r + mono[1] * g + mono[2] * b) / sum; r = g = b = l; }
        r *= wR; b *= wB; g *= tG;
        if (!mono && satK !== 1) { const l = 0.299 * r + 0.587 * g + 0.114 * b; r = l + (r - l) * satK; g = l + (g - l) * satK; b = l + (b - l) * satK; }
        if (conK !== 1) { r = 0.5 + (r - 0.5) * conK; g = 0.5 + (g - 0.5) * conK; b = 0.5 + (b - 0.5) * conK; }
        if (fade) { r = fade + r * (1 - fade * 1.2); g = fade + g * (1 - fade * 1.2); b = fade + b * (1 - fade * 1.2); }
        if (strength < 1) { r = r0 + (r - r0) * strength; g = g0 + (g - g0) * strength; b = b0 + (b - b0) * strength; }
        px[i] = clamp255(r * 255); px[i + 1] = clamp255(g * 255); px[i + 2] = clamp255(b * 255);
    }
}

const GRAIN_TILE = 1024;        // cells; the field repeats every GRAIN_TILE * cell size pixels
const grainTiles = new Map();   // speckle / colour share / seed -> one tile of cells

/**
 * One tile of grain cells, values around 128, cached per speckle, colour share and seed.
 *
 * Real grain plates measure skewed and heavy-tailed (bright specks on a darker ground:
 * skew 0.5-0.9, kurtosis 3.2-5.4 on fotokorn's scans, black-and-white stocks the most).
 * A standardised lognormal reproduces that: sigma 0.3 gives skew ~0.95 / kurtosis ~4.6,
 * sigma 0.12 stays close to gaussian. Samples come from a 64k table so the per-cell work
 * is one random number and a lookup.
 */
function grainTileCanvas(sigma, chroma, seed) {
    const key = JSON.stringify([sigma, chroma, String(seed || "grain")]);
    const hit = grainTiles.get(key);
    if (hit) return hit;
    const N = GRAIN_TILE;
    const noise = makeCanvas(N, N);
    const nctx = noise.getContext("2d");
    const nd = nctx.createImageData(N, N);
    const d = nd.data;
    const rand = rng(hashString(String(seed || "grain")));
    const e1 = Math.exp(sigma * sigma / 2), norm = Math.sqrt((Math.exp(sigma * sigma) - 1) * Math.exp(sigma * sigma)) || 1;
    const gauss = () => { const u = Math.max(1e-12, rand()), v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const TN = 65536;
    const table = new Float32Array(TN);
    for (let i = 0; i < TN; i++) table[i] = (sigma > 0.005 ? (Math.exp(sigma * gauss()) - e1) / norm : gauss()) * 40;
    const sample = () => table[(rand() * TN) | 0];
    for (let i = 0; i < d.length; i += 4) {
        const g = sample();
        if (chroma <= 0) { d[i] = d[i + 1] = d[i + 2] = 128 + g; }
        else {
            // luminance grain shared by all channels plus a per-channel part (colour negative films)
            d[i] = 128 + g * (1 - chroma) + sample() * chroma;
            d[i + 1] = 128 + g * (1 - chroma) + sample() * chroma;
            d[i + 2] = 128 + g * (1 - chroma) + sample() * chroma;
        }
        d[i + 3] = 255;
    }
    nctx.putImageData(nd, 0, 0);
    if (grainTiles.size > 8) grainTiles.clear();
    grainTiles.set(key, noise);
    return noise;
}

/**
 * The grain field for a W x H input: the cell tile (or a real grain plate) repeated at
 * cell size `gs`, anchored at `origin` (the input's top-left in its own pixels, measured
 * from the image origin) so the grain sits still while the view pans and the preview size
 * changes. The GPU path uses the same function, so both paths see the same field.
 */
export function grainNoiseCanvas(W, H, { gs = 1, sigma = 0, chroma = 0, seed = "grain", plate = null, plateScale = 1, origin = null } = {}) {
    const big = makeCanvas(W, H);
    const bctx = big.getContext("2d");
    const tile = plate || grainTileCanvas(sigma, chroma, seed);
    const s = Math.max(0.01, plate ? plateScale : gs);
    const px = Math.max(1, tile.width * s), py = Math.max(1, tile.height * s);
    const ox = Math.round((origin && origin[0]) || 0), oy = Math.round((origin && origin[1]) || 0);
    const pat = bctx.createPattern(tile, "repeat");
    try {
        pat.setTransform(new DOMMatrix().translate(-(((ox % px) + px) % px), -(((oy % py) + py) % py)).scale(s));
    } catch (_) { /* old browsers: no anchor, no scale */ }
    bctx.imageSmoothingEnabled = s > 1;
    bctx.fillStyle = pat;
    bctx.fillRect(0, 0, W, H);
    return big;
}

function applyGrain(src, p, info) {
    const W = src.width, H = src.height;
    const amount = (p.amount ?? 25) / 100;
    const size = Math.max(0.5, (p.size ?? 1.5) * (info.scale || 1));
    // chroma: 0 = luminance grain only, 100 = independent noise per channel (old layers stored a "mono" flag)
    const chroma = Math.min(1, Math.max(0, (p.chroma ?? (p.mono === false ? 100 : 0)) / 100));
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    octx.drawImage(src, 0, 0);
    const lookStrength = Math.min(1, Math.max(0, (p.look_strength ?? 100) / 100));
    if (p.look && lookStrength > 0) {
        const img0 = octx.getImageData(0, 0, W, H);
        applyLook(img0.data, p.look, lookStrength);
        octx.putImageData(img0, 0, 0);
    }
    if (amount <= 0) return out;
    // The noise field depends only on size, speckle, colour share, seed and the
    // canvas size (or the plate and its scale), never on the picture: it is cached
    // per layer (info.cache) so amount, look and opacity changes only pay for the
    // final pixel loop.
    const cache = info.cache || {};
    const usePlate = !!(info.plate && info.plate.width);
    const sigma = Math.max(0, Math.min(0.5, (p.speckle ?? 25) / 100 * 0.5));
    const sc = Math.max(0.1, (p.plate_scale ?? 1) * (info.scale || 1));
    const org = info.origin || [0, 0];
    const noiseKey = JSON.stringify(usePlate ? ["plate", info.plateKey || "", sc, W, H, org] : ["synth", size, sigma, chroma, String(info.seed || "grain"), W, H, org]);
    let nz, center = 128, gain = 1.3;
    if (usePlate) { center = info.plateMean ?? 128; gain = 40 / Math.max(8, info.plateStd ?? 40); }   // plates come with their own contrast
    if (cache.noiseKey === noiseKey && cache.noise) {
        nz = cache.noise;
    } else {
        // a real grain plate (scan of a uniformly exposed film) replaces the synthetic
        // cells, tiled at plate_scale (1 = plate pixels 1:1) and centred on its mean
        const big = grainNoiseCanvas(W, H, {
            gs: Math.max(1, size), sigma, chroma, seed: info.seed,
            plate: usePlate ? info.plate : null, plateScale: sc, origin: org,
        });
        nz = big.getContext("2d").getImageData(0, 0, W, H).data;
        cache.noiseKey = noiseKey;
        cache.noise = nz;
    }
    const img = octx.getImageData(0, 0, W, H);
    const px = img.data;
    const k = amount * gain;
    for (let i = 0; i < px.length; i += 4) {
        // grain is strongest in the midtones, weaker in deep shadows and highlights
        const lum = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) / 255;
        const w = k * (0.35 + 0.65 * (1 - Math.abs(2 * lum - 1)));
        px[i] = clamp255(px[i] + (nz[i] - center) * w);
        px[i + 1] = clamp255(px[i + 1] + (nz[i + 1] - center) * w);
        px[i + 2] = clamp255(px[i + 2] + (nz[i + 2] - center) * w);
    }
    octx.putImageData(img, 0, 0);
    return out;
}

/** Mean and high-pass standard deviation of a grain plate, from a 512 px sample (for centring and gain). */
export const MATCH_CHUNK_BYTES = 4 * 1024 * 1024 * 4;

/**
 * A layer's pixels with their colour statistics shifted towards what is below them:
 * per channel (value - meanT) * scale + meanS, mixed in by `strength` (0..1). `stats`
 * comes from the editor's matchStats() (256 px thumbnails, ratio already clamped).
 * Fully transparent pixels are left alone. The app overrides this with a shader pass.
 */
export function matchCanvas(src, stats, strength) {
    const gl = applyMatchGL(src, stats, strength);
    if (gl) return gl;
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const ctx = out.getContext("2d");
    ctx.drawImage(src, 0, 0);
    const img = ctx.getImageData(0, 0, W, H);
    const d = img.data;
    const { meanS, meanT, scale } = stats;
    const k = Math.max(0, Math.min(1, strength));
    const params = new Float32Array([
        meanS[0], meanS[1], meanS[2],
        meanT[0], meanT[1], meanT[2],
        scale[0], scale[1], scale[2],
        k,
    ]);
    for (let off = 0; off < d.length; off += MATCH_CHUNK_BYTES) {
        matchPixels(d.subarray(off, off + MATCH_CHUNK_BYTES), params);
    }
    ctx.putImageData(img, 0, 0);
    return out;
}

export function plateStats(img) {
    const w = Math.min(512, img.naturalWidth || img.width), h = Math.min(512, img.naturalHeight || img.height);
    const c = makeCanvas(w, h);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, w, h, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    let s = 0, s2 = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { const l = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; s += l; s2 += l * l; n++; }
    const mean = s / n;
    return { mean, std: Math.sqrt(Math.max(0, s2 / n - mean * mean)) };
}

// ---------------------------------------------------------------------------
// sharpen (unsharp mask)
// ---------------------------------------------------------------------------

function applySharpen(src, p, info) {
    const W = src.width, H = src.height;
    const amount = (p.amount ?? 100) / 100;
    const radius = Math.max(0.3, (p.radius ?? 1.5) * (info.scale || 1));
    const threshold = p.threshold ?? 0;
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    octx.drawImage(src, 0, 0);
    if (amount <= 0) return out;
    const blurred = makeCanvas(W, H);
    const bctx = blurred.getContext("2d");
    try { bctx.filter = `blur(${radius}px)`; } catch (_) { /* no filter support */ }
    bctx.drawImage(src, 0, 0);
    bctx.filter = "none";
    const img = octx.getImageData(0, 0, W, H);
    const px = img.data;
    const bl = bctx.getImageData(0, 0, W, H).data;
    for (let i = 0; i < px.length; i += 4) {
        for (let c = 0; c < 3; c++) {
            const diff = px[i + c] - bl[i + c];
            if (Math.abs(diff) < threshold) continue;
            px[i + c] = clamp255(px[i + c] + diff * amount);
        }
    }
    octx.putImageData(img, 0, 0);
    return out;
}

// ---------------------------------------------------------------------------
// levels
// ---------------------------------------------------------------------------

function levelsTable(p) {
    const inB = p.inBlack ?? 0, inW = p.inWhite ?? 255, gamma = Math.max(0.1, p.gamma ?? 1);
    const outB = p.outBlack ?? 0, outW = p.outWhite ?? 255;
    const t = new Uint8ClampedArray(256);
    const span = Math.max(1, inW - inB);
    for (let i = 0; i < 256; i++) {
        let v = (i - inB) / span;
        v = v < 0 ? 0 : v > 1 ? 1 : v;
        v = Math.pow(v, 1 / gamma);
        t[i] = outB + v * (outW - outB);
    }
    return t;
}

function applyLevels(src, p) {
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    octx.drawImage(src, 0, 0);
    const t = levelsTable(p);
    const img = octx.getImageData(0, 0, W, H);
    const px = img.data;
    for (let i = 0; i < px.length; i += 4) { px[i] = t[px[i]]; px[i + 1] = t[px[i + 1]]; px[i + 2] = t[px[i + 2]]; }
    octx.putImageData(img, 0, 0);
    return out;
}

// ---------------------------------------------------------------------------
// 3D LUT (.cube)
// ---------------------------------------------------------------------------

/** Parse a .cube file into {size, data: Float32Array(size^3 * 3), title}. Red varies fastest. */
export function lutFromCube(text) {
    let size = 0, title = "";
    let domainMin = [0, 0, 0], domainMax = [1, 1, 1];
    const values = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const up = line.toUpperCase();
        if (up.startsWith("TITLE")) { title = line.slice(5).trim().replace(/^"|"$/g, ""); continue; }
        if (up.startsWith("LUT_3D_SIZE")) { size = parseInt(line.split(/\s+/)[1], 10); continue; }
        if (up.startsWith("LUT_1D_SIZE")) throw new Error("1D LUTs are not supported, use a 3D .cube");
        if (up.startsWith("DOMAIN_MIN")) { domainMin = line.split(/\s+/).slice(1, 4).map(Number); continue; }
        if (up.startsWith("DOMAIN_MAX")) { domainMax = line.split(/\s+/).slice(1, 4).map(Number); continue; }
        if (/^[-+0-9.eE\s]+$/.test(line)) {
            const parts = line.split(/\s+/).map(Number);
            if (parts.length >= 3) values.push(parts[0], parts[1], parts[2]);
        }
    }
    if (!Number.isInteger(size) || size < 2 || size > 256) throw new Error(`not a valid 3D .cube file: LUT_3D_SIZE ${size || "missing"} (2 to 256)`);
    if (values.length < size * size * size * 3) throw new Error("not a valid 3D .cube file");
    // DOMAIN_MIN / DOMAIN_MAX are the input range the lattice spans, not a scale of its outputs
    // (filters/cube-domain-applied-to-outputs): the outputs stay as written, clamped to 0..1
    const lo = [0, 1, 2].map((c) => (Number.isFinite(domainMin[c]) ? domainMin[c] : 0));
    const hi = [0, 1, 2].map((c) => (Number.isFinite(domainMax[c]) && domainMax[c] !== lo[c] ? domainMax[c] : lo[c] + 1));
    const unit = lo.every((v) => v === 0) && hi.every((v) => v === 1);
    let out = unit ? values : lutOnUnitDomain(values, size, lo, hi);
    // the layer stores its LUT as a strip size*size wide, and a canvas of 65,536 pixels draws nothing: a lattice above
    // LUT_MAX (a spec-valid 256) is resampled to it, trilinear (the filter samples it trilinear anyway)
    let N = size;
    if (N > LUT_MAX) { out = lutResized(out, N, LUT_MAX); N = LUT_MAX; }
    const m = N * N * N * 3;
    const data = new Float32Array(m);
    for (let i = 0; i < m; i++) {
        const v = out[i];
        data[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    return { size: N, data, title, ...(N !== size ? { from: size } : {}) };
}

/** The largest lattice a LUT layer keeps (its strip is LUT_MAX * LUT_MAX pixels wide). */
export const LUT_MAX = 128;

/** A lattice of N per side resampled to M per side, trilinear, red fastest (the .cube order). */
function lutResized(src, N, M) {
    const out = new Float32Array(M * M * M * 3);
    const at = (r, g, b, k) => src[((b * N + g) * N + r) * 3 + k];
    const axis = new Array(M);
    for (let i = 0; i < M; i++) {
        const u = (i / (M - 1)) * (N - 1);
        const f = Math.min(Math.floor(u), N - 2);
        axis[i] = [f, u - f];
    }
    for (let b = 0; b < M; b++) for (let g = 0; g < M; g++) for (let r = 0; r < M; r++) {
        const [r0, tr] = axis[r], [g0, tg] = axis[g], [b0, tb] = axis[b];
        for (let k = 0; k < 3; k++) {
            const c00 = at(r0, g0, b0, k) + (at(r0 + 1, g0, b0, k) - at(r0, g0, b0, k)) * tr;
            const c10 = at(r0, g0 + 1, b0, k) + (at(r0 + 1, g0 + 1, b0, k) - at(r0, g0 + 1, b0, k)) * tr;
            const c01 = at(r0, g0, b0 + 1, k) + (at(r0 + 1, g0, b0 + 1, k) - at(r0, g0, b0 + 1, k)) * tr;
            const c11 = at(r0, g0 + 1, b0 + 1, k) + (at(r0 + 1, g0 + 1, b0 + 1, k) - at(r0, g0 + 1, b0 + 1, k)) * tr;
            const c0 = c00 + (c10 - c00) * tg, c1 = c01 + (c11 - c01) * tg;
            out[((b * M + g) * M + r) * 3 + k] = c0 + (c1 - c0) * tb;
        }
    }
    return out;
}

/**
 * applyLut and the 3D texture index a lattice over input 0..1. A lattice spanning lo..hi per input channel is
 * resampled once onto a 0..1 input grid of the same size: trilinear in the original lattice, an input outside
 * lo..hi clamped to it. `src` holds the outputs as written (red fastest); the caller clamps the result.
 */
function lutOnUnitDomain(src, N, lo, hi) {
    const out = new Float64Array(N * N * N * 3);
    // per input axis and grid index: the lower lattice index and the weight of the next one
    const axes = [0, 1, 2].map((c) => {
        const i0 = new Int32Array(N), w = new Float64Array(N);
        for (let i = 0; i < N; i++) {
            const x = N > 1 ? i / (N - 1) : 0;
            const t = (x - lo[c]) / (hi[c] - lo[c]);
            const u = (t < 0 ? 0 : t > 1 ? 1 : t) * (N - 1);
            const f = Math.max(0, Math.min(Math.floor(u), N - 2));
            i0[i] = f;
            w[i] = u - f;
        }
        return { i0, w };
    });
    const [R, G, B] = axes;
    const at = (r, g, b, k) => src[((b * N + g) * N + r) * 3 + k];
    for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
        const r0 = R.i0[r], r1 = Math.min(r0 + 1, N - 1), tr = R.w[r];
        const g0 = G.i0[g], g1 = Math.min(g0 + 1, N - 1), tg = G.w[g];
        const b0 = B.i0[b], b1 = Math.min(b0 + 1, N - 1), tb = B.w[b];
        for (let k = 0; k < 3; k++) {
            const c00 = at(r0, g0, b0, k) + (at(r1, g0, b0, k) - at(r0, g0, b0, k)) * tr;
            const c10 = at(r0, g1, b0, k) + (at(r1, g1, b0, k) - at(r0, g1, b0, k)) * tr;
            const c01 = at(r0, g0, b1, k) + (at(r1, g0, b1, k) - at(r0, g0, b1, k)) * tr;
            const c11 = at(r0, g1, b1, k) + (at(r1, g1, b1, k) - at(r0, g1, b1, k)) * tr;
            const c0 = c00 + (c10 - c00) * tg, c1 = c01 + (c11 - c01) * tg;
            out[((b * N + g) * N + r) * 3 + k] = c0 + (c1 - c0) * tb;
        }
    }
    return out;
}

/** Bake a LUT into an RGB canvas (width size*size, height size): x = r + b * size, y = g. Lossless as PNG. */
export function lutToCanvas(lut) {
    const N = lut.size;
    const c = makeCanvas(N * N, N);
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(N * N, N);
    const d = img.data;
    for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
        const src = ((b * N + g) * N + r) * 3;
        const dst = (g * N * N + (b * N + r)) * 4;
        d[dst] = Math.round(lut.data[src] * 255);
        d[dst + 1] = Math.round(lut.data[src + 1] * 255);
        d[dst + 2] = Math.round(lut.data[src + 2] * 255);
        d[dst + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c;
}

/** Read a LUT back from the canvas / image written by lutToCanvas. */
export function lutFromImage(img, size) {
    const N = size || img.height || img.naturalHeight;
    const c = makeCanvas(N * N, N);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, N * N, N).data;
    const data = new Float32Array(N * N * N * 3);
    for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
        const dst = ((b * N + g) * N + r) * 3;
        const src = (g * N * N + (b * N + r)) * 4;
        data[dst] = d[src] / 255; data[dst + 1] = d[src + 1] / 255; data[dst + 2] = d[src + 2] / 255;
    }
    return { size: N, data };
}

function applyLut(src, p, info) {
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    octx.drawImage(src, 0, 0);
    const lut = info.lut;
    const strength = (p.strength ?? 100) / 100;
    if (!lut || !lut.data || strength <= 0) return out;
    const N = lut.size, data = lut.data;
    const img = octx.getImageData(0, 0, W, H);
    const px = img.data;
    const scale = (N - 1) / 255;
    const N2 = N * N;
    for (let i = 0; i < px.length; i += 4) {
        const fr = px[i] * scale, fg = px[i + 1] * scale, fb = px[i + 2] * scale;
        const r0 = fr | 0, g0 = fg | 0, b0 = fb | 0;
        const r1 = r0 < N - 1 ? r0 + 1 : r0, g1 = g0 < N - 1 ? g0 + 1 : g0, b1 = b0 < N - 1 ? b0 + 1 : b0;
        const tr = fr - r0, tg = fg - g0, tb = fb - b0;
        for (let c = 0; c < 3; c++) {
            const c000 = data[((b0 * N + g0) * N + r0) * 3 + c], c100 = data[((b0 * N + g0) * N + r1) * 3 + c];
            const c010 = data[((b0 * N + g1) * N + r0) * 3 + c], c110 = data[((b0 * N + g1) * N + r1) * 3 + c];
            const c001 = data[((b1 * N + g0) * N + r0) * 3 + c], c101 = data[((b1 * N + g0) * N + r1) * 3 + c];
            const c011 = data[((b1 * N + g1) * N + r0) * 3 + c], c111 = data[((b1 * N + g1) * N + r1) * 3 + c];
            const c00 = c000 + (c100 - c000) * tr, c10 = c010 + (c110 - c010) * tr;
            const c01 = c001 + (c101 - c001) * tr, c11 = c011 + (c111 - c011) * tr;
            const c0 = c00 + (c10 - c00) * tg, c1 = c01 + (c11 - c01) * tg;
            const v = (c0 + (c1 - c0) * tb) * 255;
            px[i + c] = clamp255(px[i + c] + (v - px[i + c]) * strength);
        }
        void N2;
    }
    octx.putImageData(img, 0, 0);
    return out;
}

// ---------------------------------------------------------------------------
// vignette
// ---------------------------------------------------------------------------

function applyVignette(src, p, info = {}) {
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const ctx = out.getContext("2d");
    ctx.drawImage(src, 0, 0);
    const amount = (p.amount ?? 40) / 100;
    if (amount <= 0) return out;
    const size = (p.size ?? 60) / 100;          // where the darkening starts, as a fraction of the half diagonal
    const softness = Math.max(0.02, (p.softness ?? 50) / 100);
    // E3: the vignette belongs to the picture, not to the part of it a pass composites (`info.full`, `info.origin`)
    const [FW, FH] = info.full || [W, H], [ox, oy] = info.full ? info.origin || [0, 0] : [0, 0];
    const cx = FW / 2 - ox, cy = FH / 2 - oy;
    const rMax = Math.hypot(FW / 2, FH / 2);
    const r0 = rMax * size * (1 - softness * 0.5);
    const r1 = Math.min(rMax * 1.15, r0 + rMax * softness);
    const g = ctx.createRadialGradient(cx, cy, r0, cx, cy, r1);
    g.addColorStop(0, "rgba(0,0,0,0)");
    g.addColorStop(1, `rgba(0,0,0,${amount})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    return out;
}

// ---------------------------------------------------------------------------
// fill layers (PLAN_0_1_31 §6 step 6): a colour or a gradient
// ---------------------------------------------------------------------------

/** `#rrggbb` (or `rrggbb`, `#rgb`) as [r, g, b]; `fallback` for anything else. */
export function hexRgb(s, fallback = [128, 128, 128]) {
    let m = /^#?([0-9a-f]{6})$/i.exec(String(s || "").trim());
    if (!m) { const k = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(String(s || "").trim()); if (k) m = [0, k[1] + k[1] + k[2] + k[2] + k[3] + k[3]]; }
    if (!m) return fallback.slice();
    const v = parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/**
 * A fill layer's own pixels (RGBA8, not premultiplied) for the `w` x `h` part at `origin` of a picture of `full`
 * ([FW, FH], in the same pixels). A pixel's value is a function of where it sits in the picture only, so every pass
 * (the screen's region, a band of an export, the whole flatten) gives the same bytes. Colour fill: the colour, opaque.
 * Gradient: the colour and the opacity each mixed straight between the two ends; linear runs along `angle` (0° left
 * to right, 90° top to bottom) across the picture's extent in that direction, reflected mirrors it at the centre,
 * radial runs from the centre to the half diagonal; `scale` stretches it, `x` / `y` move its centre.
 */
export function fillPixels(id, p, full, origin, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    const u32 = new Uint32Array(out.buffer);
    const pack = (r, g, b, a) => ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;   // little endian: RGBA in memory
    if (id === "fill") { const [r, g, b] = hexRgb(p.color); u32.fill(pack(r, g, b, 255)); return out; }
    const N = 1024;
    const lut = new Uint32Array(N);
    const c0 = hexRgb(p.from, [0, 0, 0]), c1 = hexRgb(p.to, [255, 255, 255]);
    const a0 = Math.max(0, Math.min(100, p.from_opacity ?? 100)) / 100 * 255, a1 = Math.max(0, Math.min(100, p.to_opacity ?? 100)) / 100 * 255;
    for (let k = 0; k < N; k++) {
        const t = k / (N - 1), m = (x, y) => Math.round(x + (y - x) * t);
        lut[k] = pack(m(c0[0], c1[0]), m(c0[1], c1[1]), m(c0[2], c1[2]), m(a0, a1));
    }
    const [FW, FH] = full, [ox, oy] = origin;
    const cx = ((p.x ?? 50) / 100) * FW - ox, cy = ((p.y ?? 50) / 100) * FH - oy;   // the centre, in this part's pixels
    const scale = Math.max(0.01, (p.scale ?? 100) / 100);
    const shape = p.shape || "linear";
    const K = N - 1;
    if (shape === "radial") {
        const R = (Math.hypot(FW, FH) / 2) * scale;
        const inv = K / Math.max(1e-6, R);
        for (let j = 0, i4 = 0; j < h; j++) {
            const dy = j + 0.5 - cy, dy2 = dy * dy;
            for (let i = 0; i < w; i++, i4++) {
                const dx = i + 0.5 - cx;
                const k = Math.round(Math.sqrt(dx * dx + dy2) * inv);
                u32[i4] = lut[k < K ? k : K];
            }
        }
        return out;
    }
    const th = ((p.angle ?? 90) * Math.PI) / 180, ux = Math.cos(th), uy = Math.sin(th);
    const L = ((Math.abs(FW * ux) + Math.abs(FH * uy)) / 2) * scale;   // half the length: the picture's extent along the direction
    const inv = K / Math.max(1e-6, L);
    const reflected = shape === "reflected";
    for (let j = 0, i4 = 0; j < h; j++) {
        const row = (j + 0.5 - cy) * uy;
        for (let i = 0; i < w; i++, i4++) {
            const u = (i + 0.5 - cx) * ux + row;   // along the direction, from the centre
            let k = reflected ? Math.round(Math.abs(u) * inv) : Math.round((u + L) * inv * 0.5);
            k = k < 0 ? 0 : k > K ? K : k;
            u32[i4] = lut[k];
        }
    }
    return out;
}

/** The filter's apply(): the fill as a canvas of the input's size. It never reads the input, only its size; kept in `info.cache` until the parameters or the part change. */
function fillApply(id) {
    return (src, p, info = {}) => {
        const W = src.width, H = src.height;
        const full = info.full || [W, H], origin = info.full ? info.origin || [0, 0] : [0, 0];
        const key = JSON.stringify([id, p, W, H, full, origin]);
        const cache = info.cache;
        if (cache && cache.fill && cache.fill.key === key) return cache.fill.canvas;
        const out = makeCanvas(W, H);
        const ctx = out.getContext("2d");
        if (id === "fill") { const [r, g, b] = hexRgb(p.color); ctx.fillStyle = `rgb(${r},${g},${b})`; ctx.fillRect(0, 0, W, H); }
        else ctx.putImageData(new ImageData(fillPixels(id, p, full, origin, W, H), W, H), 0, 0);
        if (cache) cache.fill = { key, canvas: out };
        return out;
    };
}

// ---------------------------------------------------------------------------
// point adjustments: shared helpers
// ---------------------------------------------------------------------------

/** Copy of `src` plus its pixel data, for the one-pass adjustments below. */
function openPixels(src) {
    const W = src.width, H = src.height;
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    octx.drawImage(src, 0, 0);
    const img = octx.getImageData(0, 0, W, H);
    return { out, octx, img, px: img.data };
}

/** Apply one 256-entry table to all three channels (or three tables, one per channel). */
function applyTables(src, tr, tg = tr, tb = tr) {
    const { out, octx, img, px } = openPixels(src);
    for (let i = 0; i < px.length; i += 4) { px[i] = tr[px[i]]; px[i + 1] = tg[px[i + 1]]; px[i + 2] = tb[px[i + 2]]; }
    octx.putImageData(img, 0, 0);
    return out;
}

function copyCanvas(src) {
    const out = makeCanvas(src.width, src.height);
    out.getContext("2d").drawImage(src, 0, 0);
    return out;
}

// Rec. 601 luma, the weights the rest of the file uses too.
const LR = 0.299, LG = 0.587, LB = 0.114;

// ---------------------------------------------------------------------------
// normalise: the layer's colours pulled towards its own mean, or its levels stretched
// ---------------------------------------------------------------------------

/**
 * Per-channel mean and 1 % / 99 % levels of a canvas (0..255), alpha-weighted, sampled at
 * up to 256 px on the long side, which is plenty for statistics. The GPU path uses the
 * same numbers, so both paths agree.
 */
export function colourStats(src) {
    const k = Math.min(1, 256 / Math.max(src.width, src.height));
    const w = Math.max(1, Math.round(src.width * k)), h = Math.max(1, Math.round(src.height * k));
    const c = makeCanvas(w, h);
    const ctx = c.getContext("2d");
    ctx.drawImage(src, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    const hist = [new Float64Array(256), new Float64Array(256), new Float64Array(256)];
    const lumaHist = new Float64Array(256);
    const sum = [0, 0, 0];
    let wsum = 0;
    for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3] / 255;
        if (!a) continue;
        wsum += a;
        for (let ch = 0; ch < 3; ch++) { const v = px[i + ch]; sum[ch] += v * a; hist[ch][v] += a; }
        const lum = Math.min(255, Math.max(0, (LR * px[i] + LG * px[i + 1] + LB * px[i + 2] + 0.5) | 0));
        lumaHist[lum] += a;
    }
    const hists = { r: hist[0], g: hist[1], b: hist[2], luma: lumaHist };
    if (!wsum) return { mean: [128, 128, 128], lo: [0, 0, 0], hi: [255, 255, 255], hist: hists, bytes: px, w, h };
    const mean = sum.map((v) => v / wsum);
    const level = (ch, frac) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[ch][v]; if (acc >= wsum * frac) return v; } return 255; };
    const lo = [0, 1, 2].map((ch) => level(ch, 0.01)), hi = [0, 1, 2].map((ch) => Math.max(level(ch, 0.99), 0));
    return { mean, lo, hi: hi.map((v, i) => Math.max(v, lo[i] + 1)), hist: hists, bytes: px, w, h };
}

/**
 * mode "colour": each pixel's chroma (its distance from its own luma) moves towards the mean
 * colour's chroma, so the tint evens out while the light stays; "all": every value moves
 * towards the mean; "levels": each channel stretched from its 1 % to its 99 % level.
 * `amount` mixes the result in.
 */
function applyNormalize(src, p, info = {}) {
    const k = Math.max(0, Math.min(1, (p.amount ?? 50) / 100));
    if (!k) return copyCanvas(src);
    const st = info.stats || colourStats(src);   // E3: the statistics of the whole picture, whatever part a pass composites
    const mode = p.mode || "colour";
    const { out, octx, img, px } = openPixels(src);
    const ym = LR * st.mean[0] + LG * st.mean[1] + LB * st.mean[2];
    const mc = [st.mean[0] - ym, st.mean[1] - ym, st.mean[2] - ym];
    const cl = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
    for (let i = 0; i < px.length; i += 4) {
        const r = px[i], g = px[i + 1], b = px[i + 2];
        let nr, ng, nb;
        if (mode === "levels") {
            nr = (r - st.lo[0]) * 255 / (st.hi[0] - st.lo[0]); ng = (g - st.lo[1]) * 255 / (st.hi[1] - st.lo[1]); nb = (b - st.lo[2]) * 255 / (st.hi[2] - st.lo[2]);
            nr = cl(nr); ng = cl(ng); nb = cl(nb);
        } else if (mode === "all") {
            nr = st.mean[0]; ng = st.mean[1]; nb = st.mean[2];
        } else {
            const y = LR * r + LG * g + LB * b;
            nr = y + mc[0]; ng = y + mc[1]; nb = y + mc[2];
        }
        px[i] = Math.round(cl(r + (nr - r) * k));
        px[i + 1] = Math.round(cl(g + (ng - g) * k));
        px[i + 2] = Math.round(cl(b + (nb - b) * k));
    }
    octx.putImageData(img, 0, 0);
    return out;
}

// ---------------------------------------------------------------------------
// hue / saturation / lightness
// ---------------------------------------------------------------------------

/** 3x3 row-major matrix: hue rotation (SVG feColorMatrix hueRotate) followed by a saturation scale. */
function hueSatMatrix(hueDeg, satK) {
    const a = hueDeg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    // SVG feColorMatrix hueRotate / saturate (Rec. 709 luma 0.213 / 0.715 / 0.072)
    const Hm = [
        0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
        0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283,
        0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
    ];
    const Sm = [
        0.213 + 0.787 * satK, 0.715 - 0.715 * satK, 0.072 - 0.072 * satK,
        0.213 - 0.213 * satK, 0.715 + 0.285 * satK, 0.072 - 0.072 * satK,
        0.213 - 0.213 * satK, 0.715 - 0.715 * satK, 0.072 + 0.928 * satK,
    ];
    const M = new Float32Array(9);
    for (let r = 0; r < 3; r++) for (let col = 0; col < 3; col++) M[r * 3 + col] = Sm[r * 3] * Hm[col] + Sm[r * 3 + 1] * Hm[3 + col] + Sm[r * 3 + 2] * Hm[6 + col];
    return M;
}

/** Photoshop-style lightness: positive blends towards white, negative towards black. */
function lightnessTable(l) {
    const t = new Uint8ClampedArray(256);
    const k = Math.max(-1, Math.min(1, l / 100));
    for (let i = 0; i < 256; i++) t[i] = k >= 0 ? i + (255 - i) * k : i * (1 + k);
    return t;
}

function applyHueSat(src, p) {
    const hue = p.hue ?? 0, sat = p.saturation ?? 0, light = p.lightness ?? 0;
    if (!hue && !sat && !light) return copyCanvas(src);
    const satK = Math.max(0, 1 + sat / 100);
    const M = hueSatMatrix(hue, satK);
    const m00 = M[0], m01 = M[1], m02 = M[2], m10 = M[3], m11 = M[4], m12 = M[5], m20 = M[6], m21 = M[7], m22 = M[8];
    const { out, octx, img, px } = openPixels(src);
    if (hue || sat) {
        for (let i = 0; i < px.length; i += 4) {
            const r = px[i], g = px[i + 1], b = px[i + 2];
            px[i] = m00 * r + m01 * g + m02 * b;          // Uint8ClampedArray rounds and clamps
            px[i + 1] = m10 * r + m11 * g + m12 * b;
            px[i + 2] = m20 * r + m21 * g + m22 * b;
        }
    }
    if (light) {
        const t = lightnessTable(light);
        for (let i = 0; i < px.length; i += 4) { px[i] = t[px[i]]; px[i + 1] = t[px[i + 1]]; px[i + 2] = t[px[i + 2]]; }
    }
    octx.putImageData(img, 0, 0);
    return out;
}

// ---------------------------------------------------------------------------
// brightness / contrast
// ---------------------------------------------------------------------------

/**
 * Brightness lifts (or lowers) with the ends protected: +100 takes black to
 * ~100 and mid grey to ~200 while white stays white (negative: mirrored, black
 * stays black). Contrast pivots around mid grey like Photoshop's legacy
 * control: slope 1 / (1 - c) above zero (+50 doubles, +100 is nearly a
 * threshold), 1 + c below (-100 is flat mid grey).
 */
function brightnessContrastTable(brightness, contrast) {
    const t = new Uint8ClampedArray(256);
    const b = Math.max(-1, Math.min(1, (brightness ?? 0) / 100)) * 0.4;
    const c = Math.max(-1, Math.min(1, (contrast ?? 0) / 100));
    const slope = c >= 0 ? 1 / (1 - c * 0.98) : 1 + c;
    for (let i = 0; i < 256; i++) {
        let v = i / 255;
        if (b > 0) v += b * (1 - v * v);
        else if (b < 0) v += b * (1 - (1 - v) * (1 - v));
        v = 0.5 + (v - 0.5) * slope;
        t[i] = v * 255;
    }
    return t;
}

function applyBrightnessContrast(src, p) {
    if (!(p.brightness ?? 0) && !(p.contrast ?? 0)) return copyCanvas(src);
    return applyTables(src, brightnessContrastTable(p.brightness, p.contrast));
}

// ---------------------------------------------------------------------------
// colour balance
// ---------------------------------------------------------------------------

/**
 * Tone weights on luma like Photoshop / GIMP: shadows fade out around 0.45,
 * highlights fade in around 0.55, midtones peak at 0.5. Because the shift of a
 * pixel depends only on its luma, the three per-channel offsets (and the
 * luminosity correction) are three 256-entry tables indexed by luma. +100 on
 * the midtones moves mid grey by about 100 levels (Photoshop's reach), before
 * the luminosity correction pulls the other two channels down.
 */
function colorBalanceTables(p) {
    const K = 0.4 * 255 / 100;
    const cl01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
    const dR = new Float32Array(256), dG = new Float32Array(256), dB = new Float32Array(256);
    const s = [p.shadows_cr ?? 0, p.shadows_mg ?? 0, p.shadows_yb ?? 0];
    const m = [p.mid_cr ?? 0, p.mid_mg ?? 0, p.mid_yb ?? 0];
    const h = [p.high_cr ?? 0, p.high_mg ?? 0, p.high_yb ?? 0];
    const preserve = p.preserve !== false;
    for (let i = 0; i < 256; i++) {
        const l = i / 255;
        const ws = cl01(0.5 - (l - 0.333) * 4);
        const wh = cl01(0.5 + (l - 0.667) * 4);
        const wm = cl01(0.5 + (l - 0.333) * 4) * cl01(0.5 - (l - 0.667) * 4);
        let r = (s[0] * ws + m[0] * wm + h[0] * wh) * K;
        let g = (s[1] * ws + m[1] * wm + h[1] * wh) * K;
        let b = (s[2] * ws + m[2] * wm + h[2] * wh) * K;
        if (preserve) { const dl = LR * r + LG * g + LB * b; r -= dl; g -= dl; b -= dl; }
        dR[i] = r; dG[i] = g; dB[i] = b;
    }
    return { dR, dG, dB };
}

function applyOffsets(src, dR, dG, dB) {
    const { out, octx, img, px } = openPixels(src);
    for (let i = 0; i < px.length; i += 4) {
        const r = px[i], g = px[i + 1], b = px[i + 2];
        const l = (LR * r + LG * g + LB * b + 0.5) | 0;
        px[i] = r + dR[l]; px[i + 1] = g + dG[l]; px[i + 2] = b + dB[l];
    }
    octx.putImageData(img, 0, 0);
    return out;
}

function applyColorBalance(src, p) {
    const keys = ["shadows_cr", "shadows_mg", "shadows_yb", "mid_cr", "mid_mg", "mid_yb", "high_cr", "high_mg", "high_yb"];
    if (keys.every((k) => !(p[k] ?? 0))) return copyCanvas(src);
    const { dR, dG, dB } = colorBalanceTables(p);
    return applyOffsets(src, dR, dG, dB);
}

function applyColorGrade(src, p) {
    if (gradeIdentity(p)) return copyCanvas(src);
    const { dR, dG, dB } = colorGradeTables(p);
    return applyOffsets(src, dR, dG, dB);
}

export function applyHsl(src, p) {
    if (hslIdentity(p)) return copyCanvas(src);
    const { out, octx, img, px } = openPixels(src);
    for (let i = 0; i < px.length; i += 4) {
        const [r, g, b] = hslPixel(px[i], px[i + 1], px[i + 2], p);
        px[i] = Math.round(r);
        px[i + 1] = Math.round(g);
        px[i + 2] = Math.round(b);
    }
    octx.putImageData(img, 0, 0);
    return out;
}


// ---------------------------------------------------------------------------
// curves
// ---------------------------------------------------------------------------

function applyCurves(src, p) {
    const tables = curvesToTables(p.curves);
    const { out, octx, img, px } = openPixels(src);
    if (!tables) return out;
    const tr = tables.r, tg = tables.g, tb = tables.b;
    for (let i = 0; i < px.length; i += 4) { px[i] = tr[px[i]]; px[i + 1] = tg[px[i + 1]]; px[i + 2] = tb[px[i + 2]]; }
    octx.putImageData(img, 0, 0);
    return out;
}

/**
 * The curve editor. Its luma histogram is the picture below the layer, from the editor's `belowHistogram` (cached per
 * composite below, as the range bars read it; `callbacks.histogram`), P8: the filter passes no longer read a thumbnail
 * of their input back on every view pass for it, and the panel has one on the tile backend and the GPU chain too.
 */
function curvesControl(layer, param, callbacks) {
    return buildCurvesControl(layer, param, callbacks, { histogram: typeof callbacks.histogram === "function" ? callbacks.histogram : null });
}

// ---------------------------------------------------------------------------
// gaussian blur
// ---------------------------------------------------------------------------

/**
 * `src` with `need` px of mirrored copies on every side. Where `need` is larger than the picture the mirrored copy is
 * mirrored again (one step at most the size reached so far), so any blur radius sees the picture reflected.
 */
function mirrorPadded(src, need) {
    let cur = src, done = 0;
    while (done < need) {
        const W = cur.width, H = cur.height;
        const pad = Math.min(need - done, W, H);
        const PW = W + 2 * pad, PH = H + 2 * pad;
        const padded = makeCanvas(PW, PH);
        const pctx = padded.getContext("2d");
        pctx.drawImage(cur, pad, pad);
        // mirrored strips: left / right, top / bottom, then the four corners
        pctx.save(); pctx.translate(pad, 0); pctx.scale(-1, 1); pctx.drawImage(cur, 0, 0, pad, H, 0, pad, pad, H); pctx.restore();
        pctx.save(); pctx.translate(PW, 0); pctx.scale(-1, 1); pctx.drawImage(cur, W - pad, 0, pad, H, 0, pad, pad, H); pctx.restore();
        pctx.save(); pctx.translate(0, pad); pctx.scale(1, -1); pctx.drawImage(cur, 0, 0, W, pad, pad, 0, W, pad); pctx.restore();
        pctx.save(); pctx.translate(0, PH); pctx.scale(1, -1); pctx.drawImage(cur, 0, H - pad, W, pad, pad, 0, W, pad); pctx.restore();
        pctx.save(); pctx.translate(pad, pad); pctx.scale(-1, -1); pctx.drawImage(cur, 0, 0, pad, pad, 0, 0, pad, pad); pctx.restore();
        pctx.save(); pctx.translate(PW, pad); pctx.scale(-1, -1); pctx.drawImage(cur, W - pad, 0, pad, pad, 0, 0, pad, pad); pctx.restore();
        pctx.save(); pctx.translate(pad, PH); pctx.scale(-1, -1); pctx.drawImage(cur, 0, H - pad, pad, pad, 0, 0, pad, pad); pctx.restore();
        pctx.save(); pctx.translate(PW, PH); pctx.scale(-1, -1); pctx.drawImage(cur, W - pad, H - pad, pad, pad, 0, 0, pad, pad); pctx.restore();
        cur = padded;
        done += pad;
    }
    return cur;
}

/**
 * ctx.filter blur on a canvas padded with mirrored copies of the source, so
 * the picture edges blur into themselves instead of into transparency; the
 * result is cropped back. The pad covers the whole kernel, so an opaque
 * picture stays at alpha 255 and a half-transparent one keeps its own alpha.
 */
function applyBlur(src, p, info) {
    const W = src.width, H = src.height;
    const sigma = Math.max(0, (p.radius ?? 4) * (info.scale || 1));
    if (sigma < 0.05) return copyCanvas(src);
    // the mirrored pad covers the whole kernel (3 sigma), also where sigma is larger than the picture (the mirrored
    // copy is mirrored again), so the result's alpha is the blur's own: an opaque picture stays opaque and nothing is
    // backed behind it (a backing with the source raised every half-transparent pixel to a + a_src (1 - a))
    const pad = Math.ceil(sigma * 3) + 2;
    const padded = mirrorPadded(src, pad);
    const out = makeCanvas(W, H);
    const octx = out.getContext("2d");
    try { octx.filter = `blur(${sigma}px)`; } catch (_) { /* no filter support: unblurred copy */ }
    octx.drawImage(padded, -pad, -pad);
    octx.filter = "none";
    return out;
}

// ---------------------------------------------------------------------------
// black & white
// ---------------------------------------------------------------------------

/** Pure hue (0..360) as r, g, b in 0..1. */
function hueToRgb(hue) {
    const h = (((hue % 360) + 360) % 360) / 60, x = 1 - Math.abs((h % 2) - 1);
    const k = Math.floor(h) % 6;
    return k === 0 ? [1, x, 0] : k === 1 ? [x, 1, 0] : k === 2 ? [0, 1, x] : k === 3 ? [0, x, 1] : k === 4 ? [x, 0, 1] : [1, 0, x];
}

/** Weighted mono (weights normalised, so 30/59/11 and 60/118/22 are the same) with a midtone tint mixed in by strength. */
function applyBlackWhite(src, p) {
    let wr = p.red ?? 30, wg = p.green ?? 59, wb = p.blue ?? 11;
    const sum = wr + wg + wb;
    if (sum > 0) { wr /= sum; wg /= sum; wb /= sum; } else { wr = LR; wg = LG; wb = LB; }
    const strength = Math.max(0, Math.min(1, (p.tint_strength ?? 0) / 100));
    const { out, octx, img, px } = openPixels(src);
    if (strength <= 0) {
        for (let i = 0; i < px.length; i += 4) { const l = wr * px[i] + wg * px[i + 1] + wb * px[i + 2]; px[i] = l; px[i + 1] = l; px[i + 2] = l; }
    } else {
        // tint: push the channels apart around the luma, strongest in the midtones (a duotone / sepia look)
        const t = hueToRgb(p.tint_hue ?? 35);
        const A = 0.35 * 255 * strength;
        const tr = (t[0] - 0.5) * A, tg = (t[1] - 0.5) * A, tb = (t[2] - 0.5) * A;
        for (let i = 0; i < px.length; i += 4) {
            const l = wr * px[i] + wg * px[i + 1] + wb * px[i + 2];
            const shape = l < 127.5 ? l / 127.5 : (255 - l) / 127.5;
            px[i] = l + tr * shape; px[i + 1] = l + tg * shape; px[i + 2] = l + tb * shape;
        }
    }
    octx.putImageData(img, 0, 0);
    return out;
}

// ---------------------------------------------------------------------------
// invert
// ---------------------------------------------------------------------------

const INVERT_TABLE = (() => { const t = new Uint8ClampedArray(256); for (let i = 0; i < 256; i++) t[i] = 255 - i; return t; })();
function applyInvert(src) { return applyTables(src, INVERT_TABLE); }

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

// `reach` (C6 c1): how many image pixels around a pixel (at full resolution) the filter's result there reads, as a
// number or a function of the params and the picture (`reach(params, { width, height })`). 0 for a filter that works
// pixel by pixel. Left out for a filter no margin can serve: a read of a box then takes the whole flatten
// (InpaintEditor.boxReach / readBox), and an export cannot be written in bands.
//
// E3: a filter that depends on the picture as a whole still has a reach when it takes what it needs from `info`
// instead of from its input: `info.full` ([w, h], the whole picture in the input's pixels) and `info.origin` (where
// the input sits in it) for a filter with a geometry of its own (vignette), `info.stats` (`colourStats` of the whole
// picture below the layer, asked for with `wholeStats: true`) for one that reads statistics (normalise).

export const FILTERS = {
    grain: {
        label: "Film / Grain",
        params: [
            { key: "preset", label: "Film", type: "select", options: GRAIN_PRESETS, default: "custom" },
            { key: "look_strength", label: "Look", min: 0, max: 100, step: 1, default: 100, unit: "%", keepPreset: true },
            { key: "amount", label: "Grain", min: 0, max: 100, step: 1, default: 25, unit: "%" },
            { key: "size", label: "Size", min: 0.5, max: 6, step: 0.1, default: 1.5, unit: "px", notWithPlate: true },
            { key: "speckle", label: "Speckle", min: 0, max: 100, step: 1, default: 25, unit: "%", notWithPlate: true },
            { key: "chroma", label: "Colour", min: 0, max: 100, step: 1, default: 0, unit: "%", notWithPlate: true },
            // plate pixels per image pixel: a resize scales it as it scales a length (`scalesWithPicture`)
            { key: "plate_scale", label: "Plate", min: 0.25, max: 4, step: 0.05, default: 1, unit: "×", onlyWithPlate: true, keepPreset: true, scales: true },
        ],
        presets: GRAIN_PRESETS,
        plate: true,
        reach: 0,   // the grain field is anchored at the image's origin: a pixel's grain does not depend on the pass
        apply: applyGrain,
    },
    sharpen: {
        label: "Sharpen",
        params: [
            { key: "amount", label: "Amount", min: 0, max: 300, step: 5, default: 100, unit: "%" },
            { key: "radius", label: "Radius", min: 0.3, max: 12, step: 0.1, default: 1.5, unit: "px" },
            { key: "threshold", label: "Threshold", min: 0, max: 64, step: 1, default: 0 },
        ],
        reach: (p) => Math.ceil(3 * Math.max(0.3, p.radius ?? 1.5)) + 4,   // its blur's three sigma, measured against a whole flatten
        apply: applySharpen,
    },
    blur: {
        label: "Gaussian blur",
        params: [
            { key: "radius", label: "Radius", min: 0, max: 64, step: 0.5, default: 4, unit: "px" },
        ],
        reach: (p) => ((p.radius ?? 4) < 0.05 ? 0 : Math.ceil(3 * (p.radius ?? 4)) + 4),
        apply: applyBlur,
    },
    levels: {
        label: "Levels",
        params: [
            { key: "inBlack", label: "In black", min: 0, max: 254, step: 1, default: 0 },
            { key: "inWhite", label: "In white", min: 1, max: 255, step: 1, default: 255 },
            { key: "gamma", label: "Gamma", min: 0.1, max: 4, step: 0.02, default: 1 },
            { key: "outBlack", label: "Out black", min: 0, max: 255, step: 1, default: 0 },
            { key: "outWhite", label: "Out white", min: 0, max: 255, step: 1, default: 255 },
        ],
        reach: 0,
        apply: applyLevels,
    },
    curves: {
        label: "Curves",
        params: [
            { key: "curves", label: "Curves", type: "custom", default: curveDefaults() },
        ],
        control: curvesControl,
        reach: 0,
        apply: applyCurves,
    },
    brightness_contrast: {
        label: "Brightness / Contrast",
        params: [
            { key: "brightness", label: "Brightness", min: -100, max: 100, step: 1, default: 0 },
            { key: "contrast", label: "Contrast", min: -100, max: 100, step: 1, default: 0 },
        ],
        reach: 0,
        apply: applyBrightnessContrast,
    },
    hue_sat: {
        label: "Hue / Saturation",
        params: [
            { key: "hue", label: "Hue", min: -180, max: 180, step: 1, default: 0, unit: "°" },
            { key: "saturation", label: "Saturation", min: -100, max: 100, step: 1, default: 0, unit: "%" },
            { key: "lightness", label: "Lightness", min: -100, max: 100, step: 1, default: 0, unit: "%" },
        ],
        reach: 0,
        apply: applyHueSat,
    },
    hsl: {
        label: "HSL",
        params: [
            { key: "channels", label: "Channels", type: "custom", default: null },
            { key: "red_h", label: "Red hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "red_s", label: "Red saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "red_l", label: "Red luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "orange_h", label: "Orange hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "orange_s", label: "Orange saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "orange_l", label: "Orange luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "yellow_h", label: "Yellow hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "yellow_s", label: "Yellow saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "yellow_l", label: "Yellow luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "green_h", label: "Green hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "green_s", label: "Green saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "green_l", label: "Green luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "aqua_h", label: "Aqua hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "aqua_s", label: "Aqua saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "aqua_l", label: "Aqua luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "blue_h", label: "Blue hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "blue_s", label: "Blue saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "blue_l", label: "Blue luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "purple_h", label: "Purple hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "purple_s", label: "Purple saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "purple_l", label: "Purple luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "magenta_h", label: "Magenta hue", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "magenta_s", label: "Magenta saturation", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "magenta_l", label: "Magenta luminance", min: -100, max: 100, step: 1, default: 0, hidden: true },
        ],
        control: (layer, param, callbacks) => buildHslControl(layer, param, callbacks),
        reach: 0,
        apply: applyHsl,
    },

    color_balance: {
        label: "Colour balance",
        params: [
            { key: "shadows_cr", label: "Shadows C–R", min: -100, max: 100, step: 1, default: 0 },
            { key: "shadows_mg", label: "Shadows M–G", min: -100, max: 100, step: 1, default: 0 },
            { key: "shadows_yb", label: "Shadows Y–B", min: -100, max: 100, step: 1, default: 0 },
            { key: "mid_cr", label: "Mid C–R", min: -100, max: 100, step: 1, default: 0 },
            { key: "mid_mg", label: "Mid M–G", min: -100, max: 100, step: 1, default: 0 },
            { key: "mid_yb", label: "Mid Y–B", min: -100, max: 100, step: 1, default: 0 },
            { key: "high_cr", label: "High C–R", min: -100, max: 100, step: 1, default: 0 },
            { key: "high_mg", label: "High M–G", min: -100, max: 100, step: 1, default: 0 },
            { key: "high_yb", label: "High Y–B", min: -100, max: 100, step: 1, default: 0 },
            { key: "preserve", label: "Preserve luminosity", type: "bool", default: true },
        ],
        reach: 0,
        apply: applyColorBalance,
    },
    color_grade: {
        label: "Colour grading",
        params: [
            { key: "wheels", label: "Wheels", type: "custom", default: null },
            { key: "sh_hue", label: "Shadows hue", min: 0, max: 360, step: 1, default: 220, unit: "\u00B0", hidden: true },
            { key: "sh_sat", label: "Shadows saturation", min: 0, max: 100, step: 1, default: 0, unit: "%", hidden: true },
            { key: "sh_lum", label: "Shadows brightness", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "mid_hue", label: "Midtones hue", min: 0, max: 360, step: 1, default: 30, unit: "\u00B0", hidden: true },
            { key: "mid_sat", label: "Midtones saturation", min: 0, max: 100, step: 1, default: 0, unit: "%", hidden: true },
            { key: "mid_lum", label: "Midtones brightness", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "hi_hue", label: "Highlights hue", min: 0, max: 360, step: 1, default: 40, unit: "\u00B0", hidden: true },
            { key: "hi_sat", label: "Highlights saturation", min: 0, max: 100, step: 1, default: 0, unit: "%", hidden: true },
            { key: "hi_lum", label: "Highlights brightness", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "glob_hue", label: "Global hue", min: 0, max: 360, step: 1, default: 0, unit: "\u00B0", hidden: true },
            { key: "glob_sat", label: "Global saturation", min: 0, max: 100, step: 1, default: 0, unit: "%", hidden: true },
            { key: "glob_lum", label: "Global brightness", min: -100, max: 100, step: 1, default: 0, hidden: true },
            { key: "balance", label: "Balance", min: -100, max: 100, step: 1, default: 0 },
            { key: "blending", label: "Blending", min: 0, max: 100, step: 1, default: 50 },
        ],
        control: (layer, p, cb) => buildWheelsControl(layer, p, cb),
        reach: 0,
        apply: applyColorGrade,
    },
    bw: {
        label: "Black & white",
        params: [
            { key: "red", label: "Red", min: 0, max: 200, step: 1, default: 30, unit: "%" },
            { key: "green", label: "Green", min: 0, max: 200, step: 1, default: 59, unit: "%" },
            { key: "blue", label: "Blue", min: 0, max: 200, step: 1, default: 11, unit: "%" },
            { key: "tint_hue", label: "Tint hue", min: 0, max: 360, step: 1, default: 35, unit: "°" },
            { key: "tint_strength", label: "Tint", min: 0, max: 100, step: 1, default: 0, unit: "%" },
        ],
        reach: 0,
        apply: applyBlackWhite,
    },
    invert: {
        label: "Invert",
        params: [],
        reach: 0,
        apply: applyInvert,
    },
    normalize: {
        label: "Normalise",
        params: [
            { key: "mode", label: "Mode", type: "select", default: "colour", title: "Colours: the tint evens out towards the mean colour, the light stays. All: every value moves towards the mean. Levels: each channel stretched to the full range.",
                options: [{ id: "colour", label: "Colours towards the mean" }, { id: "all", label: "Everything towards the mean" }, { id: "levels", label: "Stretch levels" }] },
            { key: "amount", label: "Amount", min: 0, max: 100, step: 1, default: 50, unit: "%" },
        ],
        wholeStats: true,
        reach: 0,
        apply: applyNormalize,
    },
    lut: {
        label: "LUT (.cube)",
        params: [
            { key: "strength", label: "Strength", min: 0, max: 100, step: 1, default: 100, unit: "%" },
        ],
        needsLut: true,
        reach: 0,
        apply: applyLut,
    },
    vignette: {
        label: "Vignette",
        params: [
            { key: "amount", label: "Amount", min: 0, max: 100, step: 1, default: 40, unit: "%" },
            { key: "size", label: "Size", min: 10, max: 100, step: 1, default: 60, unit: "%" },
            { key: "softness", label: "Softness", min: 2, max: 100, step: 1, default: 50, unit: "%" },
        ],
        reach: 0,
        apply: applyVignette,
    },
    haze: {
        label: "Haze by depth",
        params: [
            { key: "amount", label: "Density", min: 0, max: 100, step: 1, default: 50, unit: "%" },
            { key: "start", label: "Start", min: 0, max: 100, step: 1, default: 20, unit: "%" },
            { key: "curve", label: "Falloff", min: 0.3, max: 3, step: 0.05, default: 1 },
            { key: "color_mode", label: "Colour", type: "select", default: "auto", options: [{ id: "auto", label: "From the far distance" }, { id: "custom", label: "Custom" }] },
            { key: "color", label: "Haze colour", type: "color", default: "#c9d3dd", when: { color_mode: "custom" } },
            { key: "desaturate", label: "Fade colours", min: 0, max: 100, step: 1, default: 30, unit: "%" },
        ],
        maps: () => ["depth"],
        wholeStats: hazeStats,
        wholeStatsParams: [],   // the statistics read the picture and the depth map, none of the layer's parameters
        wholeStatsSize: 256,
        reach: 0,
        apply: applyHaze,
    },
    dehaze: {
        label: "Dehaze",
        params: [
            { key: "amount", label: "Amount", min: 0, max: 100, step: 1, default: 50, unit: "%" },
            { key: "mode", label: "Haze from", type: "select", default: "auto", options: [{ id: "auto", label: "The picture" }, { id: "depth", label: "The depth map", needs: "depth" }] },
            { key: "density", label: "Density", min: 0, max: 200, step: 1, default: 100, unit: "%", when: { mode: "depth" } },
            { key: "protect", label: "Protect sky", min: 0, max: 100, step: 1, default: 40, unit: "%" },
        ],
        maps: (p) => (p && p.mode === "depth" ? ["depth"] : []),
        wholeStats: dehazeStats,
        wholeStatsParams: [],   // the statistics read the picture and the depth map, none of the layer's parameters
        wholeStatsSize: 768,
        reach: 0,
        apply: applyDehaze,
    },
    lens_blur: {
        label: "Lens blur",
        params: [
            { key: "focus", label: "Focus", min: 0, max: 100, step: 1, default: 30, unit: "%" },
            { key: "dof", label: "Depth of field", min: 0, max: 100, step: 1, default: 15, unit: "%" },
            { key: "aperture", label: "Aperture", min: 0.1, max: 1.5, step: 0.1, default: 0.8, unit: "%" },
            { key: "highlights", label: "Highlights", min: 0, max: 100, step: 1, default: 20, unit: "%" },
            { key: "threshold", label: "Threshold", min: 50, max: 100, step: 1, default: 75, unit: "%" },
        ],
        maps: () => ["depth"],
        reach: (p, info) => lensBlurReach(p, info || { width: 1024, height: 1024 }),
        apply: applyLensBlur,
    },
    relight: {
        label: "Relight",
        params: [
            {
                key: "lights",
                type: "custom",
                default: [],
                schema: {
                    type: "array",
                    description: "Up to 4 lights: [{ id, type, x, y, dist, intensity, color, diffusion, on, range?, cone?, edge?, aim?, gobo?, gobo_layer? }] (gobo none / blinds / window / leaves / stripes, or layer with gobo_layer a layer id)",
                    items: { type: "object" },
                },
                example: [{ id: "light_1", type: "point", x: 256, y: 256, dist: -30, intensity: 100, color: 5500, diffusion: 30, on: true }],
            },
            { key: "original", label: "Original light", min: 0, max: 100, step: 1, default: 100, unit: "%" },
            { key: "ambient", label: "Ambient", min: 0, max: 100, step: 1, default: 15, unit: "%" },
            { key: "depth_scale", label: "Depth", min: 5, max: 200, step: 1, default: 50, unit: "%" },
            { key: "shadows", label: "Shadows", min: 0, max: 100, step: 1, default: 60, unit: "%" },
            // phase 2: horizon AO from the depth map on the added light and the Ambient fill; 0 for a layer saved before
            // (the persisted defaults fill it in), a new relight layer starts at 50 (addFilterLayer)
            { key: "ao", label: "Occlusion", min: 0, max: 100, step: 1, default: 0, unit: "%", title: "Darkens the light you add, and the Ambient fill, where the depth map closes the picture in: creases, corners, the ground next to an object. The picture's own light keeps its own shadows." },
            { key: "sigma", label: "Smooth normals", min: 0, max: 8, step: 0.5, default: 2, hidden: true },
            { key: "recover", label: "Recover shadows", min: 1, max: 6, step: 0.1, default: 3, hidden: true },
            // Deep paint's surface maps (docs/PLAN_SURFACE_PAINT.md SP6): the light lands on the picture's own colour
            // (B - R) / S and keeps its reflections, in place of the colour fitted from the depth map's light, and its
            // facing comes from MoGe-2's normals when the document has them (the shadows still from the depth map)
            { key: "surface", label: "Surface maps", type: "bool", default: false, surfaceOnly: true, title: "Light the picture's own colour from its surface maps (Image › Surface Maps), keep its reflections and take the surfaces' facing from their normals, in place of the colour and the facing estimated from the depth map (the shadows still come from it). Off, or without the maps, relight works as before." },
            // phase 2: perspective from MoGe-2's point map (inpaint_relight.js relightCamera); a new layer has it on when
            // the point map is there, a layer saved before keeps the relief seen from above
            { key: "perspective", label: "Perspective", type: "bool", default: false, surfaceOnly: true, title: "Place the picture and the lights in metres in front of the camera the surface maps measured (Image › Surface Maps): a light near the camera lights the near things more than the far ones, its Range is in the scene's size, and Close/Far moves it along its line of sight. The shadows still come from the depth map's relief. Without the surface maps' points the relief is seen straight from above, as before." },
            { key: "route", type: "custom", default: "app" },
        ],
        maps: (p) => [...(p && p.surface ? ["depth", "shading", "residual", "normals"] : ["depth"]), ...(p && p.perspective ? ["points"] : [])],
        wholeStats: relightStats,
        wholeStatsSize: 256,
        wholeStatsParams: ["depth_scale", "sigma"],   // what the fit reads of the layer's own parameters: a light drag keeps it
        reach: 0,
        skip: relightSkip,
        apply: applyRelight,
    },
    vibrance: {
        label: "Vibrance",
        params: [
            { key: "vibrance", label: "Vibrance", min: -100, max: 100, step: 1, default: 0, unit: "%" },
            { key: "saturation", label: "Saturation", min: -100, max: 100, step: 1, default: 0, unit: "%" },
        ],
        reach: 0,
        apply: applyVibrance,
    },
    gradient_map: {
        label: "Gradient map",
        params: [
            // its own title: a select keyed "preset" without one shows the grain's film-stock text
            { key: "preset", label: "Preset", type: "select", default: "cyberpunk", title: "The colours the picture's brightness is mapped to, dark to light; Custom: the two colours below", options: [
                { id: "cyberpunk", label: "Cyberpunk" },
                { id: "sunset", label: "Sunset" },
                { id: "teal_orange", label: "Teal / Orange" },
                { id: "sepia", label: "Sepia" },
                { id: "infrared", label: "Infrared" },
                { id: "bw_contrast", label: "B&W contrast" },
                { id: "custom", label: "Custom" },
            ] },
            { key: "shadow", label: "Shadow", type: "color", default: "#000000", when: { preset: "custom" } },
            { key: "highlight", label: "Highlight", type: "color", default: "#ffffff", when: { preset: "custom" } },
            { key: "reverse", label: "Reverse", type: "bool", default: false },
            // an offset on any preset, as the grain's look strength: moving it must not turn the preset to Custom
            { key: "opacity", label: "Opacity", min: 0, max: 100, step: 1, default: 100, unit: "%", keepPreset: true },
        ],
        reach: 0,
        apply: applyGradientMap,
    },
    threshold: {
        label: "Threshold",
        params: [
            { key: "level", label: "Level", min: 1, max: 254, step: 1, default: 128 },
        ],
        reach: 0,
        apply: applyThreshold,
    },
    posterize: {
        label: "Posterize",
        params: [
            { key: "levels", label: "Levels", min: 2, max: 32, step: 1, default: 4 },
        ],
        reach: 0,
        apply: applyPosterize,
    },
    // fill layers: `over` - the result goes over the picture below as a layer would (its own alpha, the layer's blend
    // mode, opacity and mask), it does not stand for that picture; `chain` - apply() takes a GPU surface as it is (it
    // reads only the input's size, so nothing is read back)
    fill: {
        label: "Colour fill",
        params: [
            { key: "color", label: "Colour", type: "color", default: "#808080" },
        ],
        over: true,
        chain: true,
        reach: 0,
        apply: fillApply("fill"),
    },
    gradient: {
        label: "Gradient fill",
        params: [
            { key: "shape", label: "Shape", type: "select", default: "linear", title: "Linear: along the angle across the picture. Reflected: from the centre out both ways. Radial: from the centre out to the corners.",
                options: [{ id: "linear", label: "Linear" }, { id: "reflected", label: "Reflected" }, { id: "radial", label: "Radial" }] },
            { key: "from", label: "From", type: "color", default: "#000000" },
            { key: "from_opacity", label: "From opacity", min: 0, max: 100, step: 1, default: 100, unit: "%" },
            { key: "to", label: "To", type: "color", default: "#ffffff" },
            { key: "to_opacity", label: "To opacity", min: 0, max: 100, step: 1, default: 100, unit: "%" },
            { key: "angle", label: "Angle", min: -180, max: 180, step: 1, default: 90, unit: "°" },
            { key: "scale", label: "Scale", min: 10, max: 300, step: 1, default: 100, unit: "%" },
            { key: "x", label: "Centre X", min: 0, max: 100, step: 1, default: 50, unit: "%" },
            { key: "y", label: "Centre Y", min: 0, max: 100, step: 1, default: 50, unit: "%" },
        ],
        over: true,
        chain: true,
        reach: 0,
        apply: fillApply("gradient"),
    },
    // Deep paint's layer (docs/PLAN_SURFACE_PAINT.md SP4, inpaint_surfacefx.js): its own pixels are the paint, laid on
    // the picture as the surface's colour under the picture's light and reflections; made by addSurfaceLayer, never
    // picked as a type (`ownPixels`: the type picker and set_filter leave it out)
    surface: {
        label: "Deep paint",
        params: [
            { key: "reflections", label: "Keep reflections", min: 0, max: 100, step: 1, default: 100, unit: "%" },
        ],
        maps: () => ["shading", "residual"],
        ownPixels: true,
        reach: 0,
        apply: applySurface,
    },
};

export const FILTER_IDS = Object.keys(FILTERS);

// table builders shared with the WebGL2 path
export { levelsTable, brightnessContrastTable, hueSatMatrix, lightnessTable, colorBalanceTables, colorGradeTables, hueToRgb, LOOK_DEFAULT };
export { applyVibrance, applyGradientMap, applyThreshold, applyPosterize };
export { applyLensBlur, lensBlurReach };

export function filterDefaults(id) {
    const out = {};
    for (const p of (FILTERS[id] || FILTERS.grain).params) {
        if (Array.isArray(p.default)) {
            out[p.key] = [...p.default];
        } else if (p.default !== null && typeof p.default === "object") {
            out[p.key] = { ...p.default };
        } else {
            out[p.key] = p.default;
        }
    }
    return out;
}

/**
 * Item 57: whether a filter parameter is a length in image pixels, which a resize of the picture scales. `scales: true`
 * says it is one (the grain's plate scale, plate pixels per image pixel), `scales: false` that it is not; otherwise a
 * number parameter is one when its unit is "px", what its slider shows (a radius, a grain size, a shift, a pattern size).
 * Percentages of the picture, angles, colours and levels are not.
 */
export function scalesWithPicture(p) {
    if (!p || (p.type && p.type !== "number")) return false;
    return p.scales != null ? !!p.scales : p.unit === "px";
}

/**
 * A filter layer's parameters after the picture was resized by `sx` x `sy` (Resize image, a whole-picture upscale, the
 * Realism Pass above 1x; resizeImageNow), so the effect keeps its size on the picture: every length in image pixels
 * (`scalesWithPicture`) times sqrt(sx * sy), the geometric mean (a radius, a cell or a shift is one length, none of them
 * is per axis; the film pack's control points scale their radii by the same factor), and kept within its min and max.
 * Not rounded to the slider's step: every renderer of these takes fractions (blur sigmas, bilinear shifts, pattern
 * periods), a step would turn a small length into 0 for good and a resize there and back would drift; only float noise
 * is trimmed (ten significant digits, so 1 px at 40 % and then 250 % is 1 px again). The row shows the value on its
 * step. Returns a new object when a value changed (the resize's undo step holds the old one), else null; null too for a
 * filter that is not installed (its plugin off), whose values stay as they are.
 */
export function scaleFilterParams(id, params, sx, sy) {
    const def = FILTERS[id];
    const k = Math.sqrt(sx * sy);
    if (!def || !Number.isFinite(k) || !(k > 0) || k === 1) return null;
    let out = null;
    for (const p of def.params || []) {
        if (!scalesWithPicture(p)) continue;
        const cur = params && params[p.key] != null ? +params[p.key] : +p.default;
        if (!Number.isFinite(cur)) continue;
        let v = +(cur * k).toPrecision(10);
        if (p.max != null && Number.isFinite(+p.max)) v = Math.min(+p.max, v);
        if (p.min != null && Number.isFinite(+p.min)) v = Math.max(+p.min, v);
        if (v === cur) continue;
        if (!out) out = { ...(params || {}) };
        out[p.key] = v;
    }
    return out;
}

let limitStage = null;

/**
 * Register the limit stage processor (R1-S7 inpaint_limit.js).
 * @param {(src: any, out: any, limit: any, info: any, def: any) => any} fn
 */
export function setLimitStage(fn) {
    limitStage = fn;
}

/**
 * Apply filter `id` to `src` (a canvas). `info`: {scale (1 = full resolution,
 * <1 for previews so radii shrink with the image), seed, lut}.
 */
export function applyFilter(id, src, params, info = {}) {
    const f = FILTERS[id];
    if (!f) return src;
    let out = null;
    if (!info.cpu) { const gl = applyFilterGL(id, src, params || {}, info); if (gl) out = gl; }
    // A plugin filter that runs its own shader stages (def.chain) takes the texture as it is;
    // every other apply() is a pixel loop and needs a canvas.
    if (!out) out = f.apply(f.chain ? src : glToCanvas(src), params || {}, info);
    if (params && params.limit && limitStage) out = limitStage(src, out, params.limit, info, f);
    return out;
}

export { applyRelight, relightSkip };

