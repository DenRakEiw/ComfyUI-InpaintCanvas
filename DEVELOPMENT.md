# Development notes

> **js/ is generated** (build 753d3836d336056a from scumble 70a91c41+local changes): every file in js/ except host.js, inpaint_node.js and inpaint_bridge.js comes from `renderer/editor/` in scumble-app/scumble through its `tools/build_node.py`. Edit the editor there, build, commit both repos.

Everything that is not obvious from the code. Written so a fresh session can
continue without the chat history. Dates are 2026-09-04 unless stated.

## 1. Origin and decisions

- The user inpaints in Krita with the krita-ai-diffusion plugin and wanted the
  same loop inside ComfyUI. Existing packs (Comfyui-LayerForge, Comfy-Canvas)
  were judged "right direction, different idea".
- First version had the editor inside the node as a DOM widget. The user found
  it clunky and asked for a separate window plus icons. The editor is now a
  full-window overlay (`.ipc-modal`, `position: fixed`, z-index 10000) opened
  from a thumbnail widget in the node.
- The user rejected a two-node round trip ("Send to Canvas" helper node) and
  asked to "trick ComfyUI into allowing cycles". The sanctioned way is below.

## 2. How the round trip works (backend)

ComfyUI facts verified in `execution.py` / `comfy_execution/graph.py` (v0.33.2):

- `validate_inputs` walks links from output nodes with a `visiting` list and
  reports `dependency_cycle`. A real back-link would fail validation.
- A node may return `{"result": ..., "expand": graph}`. Nodes in `graph` are
  added with `dynprompt.add_ephemeral_node(id, info, parent_id, display_id)`;
  `display_id` defaults to the parent. Ephemeral OUTPUT nodes are added to the
  execution list and pull their upstream chain in, including nodes that were
  not ancestors of any output. Their inputs may link to original prompt node
  ids (`["12", 0]`).
- Non-link entries in the expanded result are used as the parent's outputs
  (`pending_subgraph_results` resolution keeps plain tensors).
- `executed` websocket messages carry `display_node`; the frontend looks the
  node up by it and calls `node.onExecuted(output)`.
- `IsChangedCache.get` calls `get_input_data` **without** dynprompt, so hidden
  `PROMPT` is `{}` inside `IS_CHANGED`. That is why `IS_CHANGED` returns NaN
  unconditionally. Consequence: everything downstream re-runs on each queue,
  which is what an inpaint loop wants anyway.
- `get_input_data` passes only declared inputs to the function; extra keys in
  the prompt (`canvas_state`, `result_source`) are ignored by validation and
  read via the hidden `PROMPT` dict instead.
- Output node: `InpaintCanvas.OUTPUT_NODE = True`, so a workflow with only
  canvas → chain → back works without Save/Preview Image.
- `GraphBuilder` prefixes ids (`"1.0.0.1"` was the stitch id in tests).

Stitch (`InpaintCanvasStitch.stitch`): takes `result[0:1, :, :, :3]` (API nodes
return RGBA), lanczos-resizes with `crop="center"` to the bbox (keeps aspect,
crops instead of distorting), blurs the full selection mask by `feather`,
composites, saves the patch as RGBA PNG to `output/inpaint_canvas/` and returns
`ui.inpaint_result = [{filename, subfolder, type, x, y, width, height, canvas_node}]`
plus the stitched full image as its IMAGE output.

Crop (`InpaintCanvas.run`): bbox = selection bounds + `padding`, clamped. With
`target_size > 0` the crop is scaled so the long side is `target_size`, both
sides rounded to `multiple_of`. With `target_size == 0` the bbox itself is grown
symmetrically to a multiple (`_fit_span_to_multiple`). `control_image` is the
control PNG cropped/scaled identically (zeros if none). Outputs in order:
`crop_image, crop_mask, image, mask, stitch_info, crop_width, crop_height, prompt, control_image, denoise, seed, mode, negative, setting_1..setting_8`.
Only ever append outputs; reordering breaks saved workflows (section 12 for
how outputs after the setting slots are shown and remapped).

Setting outputs (2026-09-05): eight wildcard (`"*"`) outputs after `negative`
(`FIXED_OUTPUTS` = 13 in the JS must equal the number of outputs before
them). The backend always returns all eight (`_cast_setting` types the stored
value by the target widget: INT, FLOAT, BOOLEAN, else as is; unconnected ones
are None). The frontend keeps only the connected ones plus one free slot
(`syncSettingOutputs`: trailing outputs are removed/added, so slot indices of
connected ones never move; the label says "(free)"). `onConnectionsChange` for
an output slot >= 13 resyncs and calls `editor.settingsChanged()`, which reads
the link targets (`settingTargets`: target node, input name, its spec from
`nodeData.input`, its widget), stores `{value, type, label, target}` in
`canvas_state.settings[n]` seeded from the widget's current value, and
renders a control per entry (`renderSettings`: combo -> select with the
option list, INT/FLOAT -> number with min/max/step, BOOLEAN -> checkbox, else
text). Editing pushes the value into the target widget too. Wildcard outputs
pass backend validation (`validate_node_input` returns True for "*") and the
frontend connects "*" to any input, including combo widgets. Verified in the
browser with `LoraLoader.lora_name` (1178 options) and `KSampler.steps`, via
the API with INT/FLOAT/COMBO targets on ImageBlur and ImageScaleBy.

Refine (`gen.refine`, local only): crop_mask is the plain selection (grow 0,
feather 0), fill forced to none, the composite keeps the blend so the seam
stays soft. Strength scaling: `_auto_selection_params(..., strength)` with
strength = denoise in local mode multiplies the feather (and its 32 px
minimum) like Krita's `feather_rel * strength`. `negative` output =
`canvas_state.negative`.

Two result inputs (2026-09-05): `result` (API chain) and `result_local`
(local chain), both lazy and both removed from the prompt by the queuePrompt
wrapper (`result_source`, `result_source_local`). `run()` picks the source
by `canvas_state.gen.mode` and expands the stitch only for that one, so the
other chain is never executed (its nodes are not ancestors of anything once
the back-link is gone). When the mode's input is not wired, the other one is
used (2026-09-05 late: the user switched to local for the denoise slider
while the Flux.2 chain sat on `result`, and three runs came back without a
layer; the editor now shows "(only input wired)" in the Crop info). `gen = {mode, denoise, seed, seedRandom}` lives in
the state; the frontend rolls a new seed before every Generate when
`seedRandom` is on and stores mode/seed/denoise in each history entry.

## 3. Frontend facts (comfyui-frontend-package 1.49.6)

- `node.addDOMWidget(name, type, element, {getValue, setValue, getMinHeight})`;
  `widget.value` is backed by those callbacks; `widget.serializeValue` (async)
  is awaited by `graphToPrompt` and its return value goes into
  `inputs[widget.name]` — for **every** named widget, declared or not.
- `graphToPrompt` skips widgets with `options.serialize === false`.
- `api.queuePrompt(number, {output, workflow})` — the wrapper edits
  `prompt.output[id].inputs`.
- `configure()` assigns `widgets_values` by index, then calls `onConfigure`.
  Hence the migration in `onConfigure`.
- The frontend auto-restores the last workflow from local storage **2–4
  minutes after page load** with this many custom nodes (`.p-blockui-mask`
  stays until then). Any graph built by script before that gets replaced.
- Some third-party extension wraps `api.queuePrompt` and throws
  `ReferenceError: app is not defined` (or "reading 'output'") on the **first**
  call after load. `generate()` retries once after 300 ms.
- ComfyUI's own Escape handler (closes side panels such as the Job Queue) runs
  before ours; the editor's Escape listener is on `window` in capture phase.
- Executed-event routing for a standalone stitch node uses
  `output.inpaint_result[i].canvas_node` to find the canvas.
- `window.comfyAPI.app.app` is the app object in the browser console;
  `window.app` is not set.

## 4. State model

`canvas_state` widget value (persisted in the workflow, JSON string):

```
{ width, height,
  base: {filename, subfolder, type},          // input/inpaint_canvas/...
  prompt: "...",
  layers: [{ id, name, kind: "result"|"paint"|"image"|"filter", role: "none"|"reference"|"scribble"|...,
             blend: "normal"|"multiply"|..., ref, x, y, w, h, opacity, visible,
             mask: {filename, subfolder, type} | null,      // transparency mask PNG (alpha = visible)
             filter, params, lut: {name, size, ref} }],     // kind "filter" only (ref = null there)
  history: [{ key, name, ref, x, y, w, h, prompt, layerId, time, seed, mode, denoise }],
  selection: "data:image/png;base64,...",     // red where selected
  seen: ["subfolder/filename", ...],           // results already added
  negative: "...",
  crop: { context: "auto"|"manual", feather: "auto"|"manual",
          fill: "none"|"neutral"|"blur"|"border"|"green", colorMatch, extendFill },
  upsample: { useCase, backend },
  gen: { mode: "api"|"local", denoise, seed, seedRandom, refine },
  settings: { "1": { value, type, label, target }, ... },   // setting_n outputs
  refs: { fit: "pad"|"crop"|"stretch" },                     // how references are fitted to the crop size
  cutout: { backend: "auto"|"rmbg2"|"birefnet"|"ben2"|"bria14" } }
```

Prompt-time JSON (what the backend sees, from `serializeForPrompt`):
`{ width, height, base, mask, control, prompt, negative, layers, crop, gen, settings, references, refs }` where `base` is the
flattened visible non-control, non-reference layers (or the original ref when
no layer is visible), `mask` the selection as grayscale PNG, `control` the
control layers on black (or null), `references` the list of file refs of the
visible reference layers (top of the list first). Files are named `n{nodeId}_{base|mask|control|layer}_{sha1[:12]}.png`
and uploaded with `overwrite=true`; unchanged content is not re-uploaded
(`this.uploaded.*Hash`). A reference that does not load is left out of the
batch with a print, and the later ones move up; Scumble adds `named_refs: true`
when its prompt names a reference by its place in the batch (`@img1` sent as
`<image3>` ..), and then `run()` raises instead ("reference 2 (@img2) could
not be loaded ..."), so a name never lands on the wrong picture
(`tests/test_refs.py`). The node's own editor does not send it.

In memory each layer has `canvas` (HTMLCanvasElement, its own pixel size) drawn
at `(x, y, w, h)`; result layers are patch-sized, paint layers are canvas-sized.
Painting maps image coords into layer pixels (`sx = canvas.width / w`).

## 5. Editor internals worth knowing

- Tools: `select`, `rect`, `lasso`, `deselect` (selection); `paint`, `erase`,
  `transform`, `hand` (layers). Selection is a canvas with red pixels; the
  mask export reads alpha.
- `closeStrokeLoop(path, subtract)` = Photoshop Selection Brush loop closing
  (2026-09-05, replaced the border flood fill): the stroke's path points are
  recorded, and when the last point is within `max(brushSize, 24 / scale)` of
  the first, the path is closed with a straight line and filled with nonzero
  winding (subtract brush: destination-out). Tiny scribbles (bbox < 1.5 brush
  sizes) are ignored. Adobe's own description: "close a freehand stroke into
  a lasso shape by connecting back to your starting point, and Photoshop fills
  the area automatically". The old flood fill needed a pixel-tight ring and
  never filled loops that touched the image border.
- `growSelection(n)` uses an exact Euclidean distance transform
  (Felzenszwalb, `distanceTransform`); negative n shrinks.
- Layer strokes go into a per-gesture stroke buffer (`pointer.stroke`) and are
  committed with `globalAlpha = brushOpacity`; soft brushes stamp radial
  gradient dabs (`hardness < 0.98`), hard brushes use a round line.
  `layerWithStroke(layer)` gives the live preview.
- `drawComposite(ctx, {forRun, controlOnly})`: `forRun` skips control layers,
  `controlOnly` draws only them on black. Blend modes map straight to
  `globalCompositeOperation`.
- Undo stack entries: `{kind: "selection"|"layer"|"transform"|"layerfull", ...}`
  with PNG data URLs for pixels (MAX_UNDO 30). `layerfull` stores pixels and
  rect together; it is what rotate/distort/warp push before baking.
- Transform tool: scale mode is live and non-destructive (x, y, w, h). Rotate,
  distort and warp use `this.pending` (`{mode, layer, angle | points, n}`);
  `pendingDst(p, u, v)` maps the normalised layer position to image coords
  (rotation about the center, a homography for distort, bilinear control-grid
  interpolation for warp). `drawLayer` renders the preview through `drawMesh`
  (triangle pairs, affine per triangle, clip grown 0.7 px to hide seams);
  `applyPending` bakes into a new canvas at the layer's native resolution and
  updates the rect. The sub-toolbar (`buildSubbar`/`updateSubbar`) lives inside
  `.ipc-view`; `.ipc-modal [hidden]` needs `display:none !important` because
  the flex rules would otherwise override the attribute.
- `extendCanvas()` bakes visible non-control layers into a new base, keeps
  control layers (shifted / resized), sets the border as selection. The
  border fill is `cropSettings.extendFill`: average colour of a 64 px
  thumbnail (default), grey, green, black, per-pixel random noise, or the
  original stretched edge pixels (the user found the stretching distorting
  and wanted plain colour / noise for context and latent models).
- `history` entries are results; `soloResult`, `removeLayer`, `restoreResult`.
- `setValue` is guarded by a load token and `lastValueString`; concurrent
  restores were producing duplicated layers before.

## 6. Testing

Restart ComfyUI only when idle:

```powershell
$q = (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8188/queue).Content
# must contain "queue_running": [], "queue_pending": []
Stop-Process -Id (Get-NetTCPConnection -LocalPort 8188 -State Listen).OwningProcess -Force
Start-Process -FilePath "F:\Comfyui\ComfyUI_windows_portable_nvidia\run_nvidia_gpu.bat" -WorkingDirectory "F:\Comfyui\ComfyUI_windows_portable_nvidia"
```

Server ready when `GET /object_info/InpaintCanvas` returns 200 (about a minute).

Model-free smoke test of the round trip: canvas `crop_image` → `ImageInvert`
→ canvas `result`. Test assets: `input/inpaint_canvas/test_base.png` (512×384
gradient with a white rectangle) and `test_mask.png`.

Browser (in-app browser, `window.comfyAPI.app.app`):

```js
const app = window.comfyAPI.app.app;
app.graph.clear();
const c = LiteGraph.createNode('InpaintCanvas'); c.pos = [80, 80]; app.graph.add(c);
const inv = LiteGraph.createNode('ImageInvert'); inv.pos = [520, 120]; app.graph.add(inv);
c.connect(0, inv, 0); inv.connect(0, c, 'result');
await c.inpaintEditor.setValue(JSON.stringify({width:512,height:384,
  base:{filename:'test_base.png',subfolder:'inpaint_canvas',type:'input'},layers:[]}));
c.inpaintEditor.open();
// synthetic strokes: dispatch PointerEvents on c.inpaintEditor.canvas, map image
// coords with view.scale/view.x/view.y and the canvas bounding rect.
await c.inpaintEditor.generate();   // then poll /history?max_items=1
```

Wait for `.p-blockui-mask` to disappear before scripting, or the restored
workflow will replace the graph mid-test.

Verified on 2026-09-04: loop close, paint/erase/fill, transform + undo,
prompt output, soft brush alpha (50% → 128), blend multiply, control layer
excluded from run image and present on black, grow/shrink exact to the pixel,
selection from layer, extend canvas (border selected), history discard /
restore / solo, workflow reload without duplicate layers.

## 6b. Helper prompts, "Select by text" and object selection (2026-09-05, browser-verified)

Why a helper prompt: the editor needs model runs (segmentation) without
running the user's main chain (Flux.2 API = money) and without custom HTTP
routes. So the frontend queues a standalone prompt at the front of the queue:

```
seg_load: InpaintCanvasLoadRef {ref: JSON of the flattened base upload}
<backend nodes>                       // see SEGMENT_BACKENDS in the JS
seg_out:  InpaintCanvasMaskOut {mask: [.., idx], canvas_node: "<node id>", purpose: "segment"}
```

`api.queuePrompt(-1, {output, workflow: {nodes: [], links: [], version: 0.4,
extra: {inpaint_canvas_helper: true}}})`. Node ids in helper prompts are
strings like `seg_run`; ComfyUI accepts any string keys. The editor listens on
`api` `executed` events for `output.inpaint_mask` and routes by `canvas_node`
(`applyMaskFile`, modes replace / add / subtract, undo pushed). Errors are
matched by `detail.prompt_id === editor.segmentPromptId`.

Backends (`SEGMENT_BACKENDS`, in order of preference; availability = required
node types registered in `LiteGraph.registered_node_types`, plus an optional
`available()` check). Measured on 2026-09-05 with the user's 1776x2368 photo:

- `sam3_rmbg` (default): `SAM3Segment` from comfyui-rmbg -> mask index 1.
  Clean "woman" mask (19 % coverage), ~8 s cold, ~2 s warm. **Every optional
  input must be sent** (`device`, `max_segments`, ... ) because the Python
  signature has no defaults for them; a prompt without `device` fails with
  "missing 1 required positional argument". Weights: `models/sam3/sam3.pt`
  (the node would download that file from `1038lab/sam3` itself). The user
  downloaded the official `sam3.pt` (3.45 GB, facebook/sam3, license gated) to
  `models/checkpoints/sam3.pt`; `models/sam3/sam3.pt` is a hardlink to it
  (`mklink /H`), so core and RMBG share one file.
- `dino_sam`: `GroundingDinoModelLoader (segment anything)` SwinT +
  `SAMModelLoader (segment anything)` (vit_b, or vit_h with the HQ toggle) +
  `GroundingDinoSAMSegment (segment anything)` -> mask output index 1.
  Weights are on disk (`models/grounding-dino`, `models/sams`).
- `sam3_core` (experimental, last): `CheckpointLoaderSimple` (`sam3.pt` shows
  up in the checkpoint list) -> `CLIPTextEncode` -> `SAM3_Detect` -> mask 0.
  **Text prompts return noise here**: for "woman", "person", "face", "legs"
  and even "white rectangle" on the 512x384 test image the mask is scattered
  speckles, independent of threshold and refine_iterations, and the coverage
  is nearly identical for different prompts. The point-prompt path of the same
  node (`positive_coords`) segments the test rectangle correctly, so the
  detector/text path is what is broken (core picks fp16 for SAM3; bf16/fp32
  was not tried because it needs a restart flag). Revisit after a ComfyUI
  update; until then the backend is offered but not default.

Florence-2 was rejected for masks (polygon output is coarse); it would only
serve as a detector in front of SAM2, which GroundingDINO does better.

### Object selection tool (`object`, key O)

Photoshop "object selection" style hover: one model run per image, then
instant hover in the browser.

- Backend: `InpaintCanvasObjectMap` takes Kijai's `SAM2MODEL` (loaded by
  `DownloadAndLoadSAM2Model` with segmentor `automaskgenerator`,
  `sam2_hiera_base_plus.safetensors`, fp16) and an IMAGE, runs
  `model.generate()` (the SAM2AutomaticMaskGenerator instance Kijai's loader
  returns), drops masks under `min_area` (0.02 % of the image), sorts by area
  descending and paints ids into a uint16 label map; it is saved as RGB PNG
  with `id = R + 256 * G` (0 = none) to `temp/inpaint_canvas/` and reported
  as `ui.inpaint_mask` with `purpose: "segments"` and `count`. Kijai's own
  `Sam2AutoSegmentation` node only outputs the union mask (its per-mask data
  ends up in a random-color preview image), which is why the node exists.
  36 objects on the test photo (background, person, face, swimsuit, hair,
  coral pieces, floor), ~4 s warm, ~20 s cold after a restart.
- Frontend: `OBJECT_BACKEND` builds `obj_load` (LoadRef) + `obj_model` +
  `obj_run`; `ensureObjects()` uploads the source, skips the run when
  `objects.hash` already matches, otherwise queues the helper prompt (front of
  queue). `applySegmentsFile()` decodes the PNG into `objects.ids`
  (Uint16Array). `updateObjectHover()` reads the id under the cursor and
  builds a cached red shape canvas (`objectShape`, LRU of 12);
  `draw()` paints it with `ctx.filter = "hue-rotate(180deg)"` (cyan) at 50 %.
  Click (`toggleObjectAt`, only when the pointer moved < 4 px) adds the shape
  to the selection, or removes it when the pixel under the cursor is already
  selected; Shift forces add, Alt forces subtract; each click pushes a
  selection undo step.
- Staleness: the object map is keyed by the source hash. For source *image*
  that is `uploaded.baseHash`, which every layer edit sets to null, so the next
  hover in the tool triggers a refresh. For *active layer* the hash contains
  the layer id and the upload hash, checked when the tool or source changes.

### Source switch (image / active layer)

`segmentSource()` is used by both text segmentation and the object tool.
*image* = the flattened visible non-control layers (reuses `uploaded.baseRef`).
*active layer* = only that layer drawn on #808080 at its rect, uploaded as
`n{id}_segsrc_{hash}.png`; the returned mask (`applyMaskFile`) or label map
(`applySegmentsFile`) is clipped with `layerAlpha(layer)` (alpha > 0 in image
coordinates). Verified: a red brush blob on a paint layer gives 2 objects
(grey + blob), hovering outside the blob gives id 0, "red shape" via SAM3
selects only the blob.

Why not LoadImage: its `image` widget is a combo validated against the
top-level input listing, so files in `input/inpaint_canvas/` fail validation.
Hence `InpaintCanvasLoadRef`.

`InpaintCanvasMaskOut` saves to `temp/inpaint_canvas/`, merges a mask batch
with max, and reports `coverage` (mean) in the ui payload.

Florence-2 was considered and rejected for masks (polygon output is coarse);
it would only serve as a detector in front of SAM2, which GroundingDINO does
better. Comparison: SAM3 > GroundingDINO+SAM for text prompts; both beat
Florence.

## 7. Known limitations

- Base layer is not editable (no erase); painting on it creates a paint layer.
- History thumbnails come from the layer canvas or the output file; discarded
  results keep their file in `output/inpaint_canvas/` until the user runs
  "Clean up files" (section 12); uploads accumulate in `input/inpaint_canvas/`
  (hash-named, deduplicated per content) the same way.
- Transforming a layer that has a mask (rotate / distort / warp / scale bake)
  applies the mask first; the mask is not transformed separately.
- Very large canvases: `selectionBounds`, `layerAlpha`, the object map and the
  distance transform are O(W*H) in JS; a 4K canvas takes a few hundred ms per
  op.
- Painting on a scaled layer paints into its native resolution (fine), but
  brush size is scaled by the average of the two axes.
- The object tool's map is computed at `points_per_side` 32; very small parts
  are missed (a detail slider would raise it to 48/64).
- Prompt upsampling with the 2B model: German requests sometimes lose a word,
  *remove* keeps describing the object (see section 11).
- Setting outputs push values into the target widget, but a value typed into
  the target widget itself is not read back until the link is re-made.
- No LICENSE file yet (user has not chosen one).

## 8. State at the end of the 2026-09-05 session

Everything in README is built and verified (browser and/or API), pushed to
GitHub as DenRakEiw, latest commit "README rewritten ..." (`64ce260`). Nothing
is half-done. Screenshots for the README live in `docs/img/*.jpg` and were
taken with `docs/shots.py`: a headless Edge with `--remote-debugging-port`
driven over the DevTools protocol (aiohttp websocket), which loads ComfyUI,
builds a demo graph, opens the editor, runs SAM3 / SAM2 / a model-free
round trip and captures `Page.captureScreenshot`. Re-run it after UI changes
(see the docstring; ComfyUI must be running).

Test recipes: section 6 (round trip), 6b (helper prompts), and from the
console `ed = c.inpaintEditor`, `ed.setTool("object")`, dispatch
`PointerEvent`s on `ed.canvas` (map image coords with `ed.view` and the
canvas bounding rect; `buttons: 0` for hover, pointerdown + pointerup at the
same spot for a click). In the in-app browser the pane must be visible for
the editor to have a layout; hidden panes give a 0x0 canvas. The
`.p-blockui-mask` element can stay in the DOM with size 0x0 after the
workflow restore; check `offsetWidth` rather than existence.

## 9. Roadmap

Done from the user's Krita list and the plugin analysis: control layers,
soft brush + opacity, blend modes, outpainting with border fill, grow /
shrink / from layer, history, select by text, object selection, prompt
upsampling, auto context / feather, fill modes, color match, API / local
switch, denoise + seed, refine, negative prompt, strength-scaled feather,
editor-driven setting outputs.

Open, roughly by value for the user's workflow (Flux.2 API plus local Klein):

1. **Reference layers**: done (section 12).
2. **Batch / variants**: N results per Generate landing in the history, plus
   an A/B compare (InvokeAI's staging area idea: accept or discard before the
   layer stays). Local only by default; on the API it is N paid calls, so ask
   for confirmation.
3. **Layer masks and cutouts**: done (section 12).
4. **Styles**: presets bundling prompt prefix / suffix, `<lora:name:1.0>`
   syntax parsed out of the prompt, sampler settings (Krita's new "Style &
   Prompt" node does this for custom workflows); here they would become
   string outputs and setting values.
5. **Regions**: per-layer prompts through the installed comfyui-tooling-nodes
   (`ETN_BackgroundRegion`, `ETN_DefineRegion`, `ETN_AttentionMask`), local
   models only; verify Flux.2 Klein support first. Krita 1.53 also added
   semantic segmentation control layers (Anima regional controlnet), which
   is the same idea from the control side.
6. **Object tool details**: a detail slider (points_per_side 48 / 64), all
   object outlines shown while the tool is active, SAM3 point prompts for a
   click-to-segment without the precomputed map (core's point path works).
7. **Live preview**: Krita's live mode (continuous low-step generation while
   painting) is a separate project; a cheap first step is "auto-generate on
   selection change" with a local model.
8. **Housekeeping**: LICENSE; Comfy Registry publish once
   `REGISTRY_ACCESS_TOKEN` exists; soft-edged selection preview; brush
   presets; keyboard colour picker. (File cleanup is done, section 12.)

Done since (2026-09-05, late): 1 reference layers, 3 layer masks / cutouts,
file cleanup from 8. See section 12.

Sources looked at on 2026-09-05: the installed Krita AI plugin (`%APPDATA%/
krita/pykrita/ai_diffusion`, GPL-3: reimplement, never copy), its 1.49 / 1.53
release notes, Comfyui-LayerForge (polygonal inpaint selection, IndexedDB
persistence, background removal), InvokeAI's unified canvas (infinite canvas,
staging area, region prompting).

## 10. Crop settings: auto sizing, fill modes, color match (2026-09-05)

Stored in `canvas_state.crop = {context, feather, fill, colorMatch}` (not as
node widgets: invariant 5). Defaults for new canvases `CROP_DEFAULTS`
(auto / auto / none / true); states without a `crop` key load `CROP_LEGACY`
(manual / manual / none / false) so old workflows behave as before. The
editor's Crop section edits them; `cropRect()` and `renderInfo()` mirror the
backend formula so the dashed rectangle matches what is emitted.

Formulas (`_auto_selection_params` in nodes.py, `autoSelectionParams` in JS;
Krita AI defaults reimplemented): `diag` = selection bbox diagonal,
`feather = max(int(0.10 * diag), 32)`, `grow = 4 + feather // 2`,
`blend = min(25, grow + feather // 2)`, `pad = feather + 4 + int(0.06 * diag)`.
Auto context pads the bbox by `pad` and then widens it symmetrically to
`MIN_AUTO_CROP` = 512 per side (`_ensure_min_span`, clamped to the image).

Masks in auto feather mode:
- denoise mask (`crop_mask` output) = selection -> dilate(grow) -> gaussian
  blur(sigma feather / 2.5) -> max with selection (opaque inside).
- composite mask (stitch) = denoise -> erode(blend // 2) -> blur(sigma
  blend / 2.5) -> max with selection. Manual mode keeps the old
  `_blur_mask(mask, feather)`.
`stitch_info` carries `feather, grow, blend, auto_feather, color_match`.

Fill (`_fill_masked`, applied to the crop before scaling, fill mask =
selection dilated by `max(grow - feather // 2, 0)`, i.e. 4 px in auto mode):
neutral = mean colour of the unmasked crop pixels with a soft edge (sigma 4);
blur = normalized-convolution smear of the surroundings (sigma
`max(8, 5 % of the crop's long side)`) so the old content does not bleed;
border = OpenCV `cv2.inpaint(..., INPAINT_NS)` averaged with the smear; green
= (0, 1, 0) hard. `cv2` 4.13 is in python_embeded; blurs fall back to PIL.

`crop.withOriginal` (2026-09-05 late, user request): with a fill mode the
`crop_image` output is `torch.cat([filled, untouched])`, filled first, so an
edit model that gets the green area also sees what was there (the user
masked a whole head to change the hair and got the back of a head). The
stitch takes `result[0:1]` as before. Off by default; the Crop info shows
"×2 (filled + original)" when it applies.

Color match (`_color_match`): per-channel mean/std transfer in RGB, measured
where the composite keeps the base (`1 - composite mask`, the ring), std ratio
clamped to [0.5, 2], skipped when the ring has < 64 px of weight. Verified on
an inverted patch: ring means moved from (124, 153, 144) to (121, 94, 101)
against a base ring of (130, 102, 111).

Verified via the API (`InpaintCanvas` -> `ImageInvert` -> back, synthetic
1024x768 base with a 120x90 ellipse selection): manual crop 249x219,
auto crop 512x512, all five fill modes visually correct, composite opaque
inside the selection.

## 11. Prompt upsampling (2026-09-05)

Helper prompt: `up_load` (LoadRef of the context image) -> backend -> `up_out`
(`InpaintCanvasTextOut`, `ui.inpaint_text = [{text, canvas_node, purpose}]`),
routed in the `executed` listener to `applyTextResult`. The node strips
wrapping quotes and a "Prompt:" prefix.

Context image (`promptContextCanvas`): the crop rect of the flattened image,
long side <= 1024, with the selection marked by a magenta outline (about
1/300 of the width; a red tint was tried first and made the model describe
the tint instead of the requested colour), or solid green when
`cropSettings.fill === "green"` (so the model sees what the generator sees).
Uploaded as `n{id}_promptctx_{hash}.png`.

Backends (`UPSAMPLE_BACKENDS`): `qwenvl` = `AILab_QwenVL` from ComfyUI-QwenVL
with `Qwen3-VL-2B-Instruct` (on disk in `models/LLM/Qwen-VL`, fp16;
`custom_prompt` replaces the preset entirely; the preset combo value must
still be a valid option, it is the emoji-prefixed "Detailed Description"),
~9 s cold. `gemini` = core `GeminiNode` (Comfy API, `gemini-2.5-flash`,
`images` input) for users with API credits.

Instructions (`upsampleInstruction`): deliberately short, "Look at the
image ..." + the request, the task paragraph per use case (fill 40-80 words
blending with the surroundings; add = object + scale, contact, shadows;
remove = only what is visible with the object gone; edit = verb-first
instruction <= 50 words; outpaint = continuation beyond the border), a rules
sentence (translate, keep requested colours/materials, never mention the
marker/region/image, prompt text only) and the request repeated at the end.
A long preamble made Qwen3-VL 2B drop the request entirely. `resolveUseCase()`
maps auto to outpaint when the selection touches a canvas edge, else **edit**
(changed 2026-09-05 late: the user's chains are edit models, and the fill
description that auto produced before read like an image caption, e.g.
"change her haircolor to light blue" -> a paragraph about a surreal portrait).
The edit instruction is its own template: role sentence, the request first,
the rewrite rules (15-35 words, verb first, name the subject as seen, exact
colours / materials, end with what stays unchanged, no description of the
picture or its current state), two worked examples (one German), the request
again at the end. Measured with Qwen3-VL 2B (2-6 s warm): "change her
haircolor to light blue" -> "Change the woman's hair color to light blue,
maintaining her facial features, expression, skin tone, makeup, clothing,
posture, setting, and all other elements that remain constant."; "mach den
Badeanzug rot mit weißen Punkten" -> "Change the swimsuit to red with white
dots, keeping the woman's posture, ..."; "remove the corals on her arms" ->
"Remove the coral decorations from the woman's arms, preserving ...".

Measured with Qwen3-VL 2B (2-5 s warm): fill/edit/add follow English requests
well ("red silk swimsuit" -> correct colour and material); the German
"roter Seiden-Badeanzug" kept the swimsuit black in fill (edit got it
right); remove keeps describing the object that should disappear, the 2B
model cannot imagine it gone. Hence the 4B backend option (downloads on
first use) and Gemini for quality.
Settings persist in `canvas_state.upsample = {useCase, backend}`; the backend
list is filled in `refreshSegmentBackends()` from the registered node types.

Two-way link with "Select by text" (user request, 2026-09-05):
- Segmentation -> upsampling: `selectionLabel` remembers the term of the last
  text segmentation (replace sets it, add/subtract append, `clearSelection`
  resets it) and `upsampleInstruction` gets it as `hint`: the region is
  described as "... (it currently contains: swimsuit)".
- Prompt -> segmentation: Go with an empty Select-by-text field and a prompt
  present chains, inside one helper prompt, `term_run` (the upsample backend
  with `segmentTermInstruction`, a two-step "translate, then name the object"
  instruction; a single question made the 2B model copy German words) ->
  the segmentation node's `prompt` input (STRING link) -> `InpaintCanvasMaskOut`
  with the optional `label` input linked to the same text, echoed as
  `info.label` so the editor can show the derived term in the field. Measured
  with Qwen3-VL 2B: "roter Seiden-Badeanzug" -> bathing suit, "eine goldene
  Kette um den Hals" -> necklace (not in the picture yet, SAM3 then finds
  nothing), "entferne die Korallen an den Armen" -> coral branches.
- The HQ toggle is hidden unless the GroundingDINO + SAM backend is chosen.

Key handling: the window keydown listener (capture phase, registered in
`open()`, removed in `close()`) now handles every key while the editor is
open and calls `stopImmediatePropagation()`, except for keys typed into the
editor's own inputs. Before, Ctrl+Z reached ComfyUI's workflow undo as well
and reverted the canvas state.

## 12. Reference layers, layer masks / cutouts, file cleanup (2026-09-05, late)

### Reference layers (in the `crop_image` batch)

**Changed the same evening:** the separate `reference_images` output is gone.
Wired into a node with no reference layers present it was an empty batch,
and everything downstream (PreviewImage, the API node's preview) failed with
"index 0 is out of bounds". References are now appended to `crop_image`
after the crop (and after the untouched crop when "Original" is on), each
fitted to the crop's size with `_fit_image(img, W, H, fit)` (pad with the
border colour / cover-crop / stretch). Without reference layers
`crop_image` is unchanged. `TAIL_OUTPUTS` is empty; `syncSettingOutputs`
removes leftover non-setting outputs from saved workflows. The mechanism
below is kept for the record and for future tail outputs.

Role `reference` on a layer (`ROLES` now has it between none and the control
roles). `isControl()` excludes it, `isReference()` / `referenceLayers()` (visible
ones, panel order = array reversed, so the top of the list is reference 1)
select it. `drawComposite({forRun})` skips control *and* reference layers;
`controlOnly` skips them as well. In the editor they are drawn normally plus a
cyan dashed frame with "ref n" (`draw()`), the layer badge says "ref n" or
"ref (hidden)". Upload: image button in the Layers header (`refInput`,
multiple), drop on the layer list, or drop on the canvas with Shift
(`addImageLayers(files, role, {place, at})`; a plain drop on the canvas adds
image layers with `place: "at"`, centred on the drop point, Ctrl+drop or a
drop without a base calls `loadFile`): the original file is uploaded
with `overwrite: false` and *is* the layer's `ref` (kind `image`, `dirty`
false), the layer is shown at a third of the canvas, cascaded from the top
left. `extendCanvas()` and `flatten()` keep reference layers.

`serializeForPrompt` adds `references: [ref, ...]`: the file itself when the
layer is untouched and has no mask, otherwise `layer.exportRef`, an upload of
`layerPixels(layer)` (mask applied), invalidated by `markLayerChanged` /
`markMaskChanged` / role change. Plus `refs: {size, fit}` from the Canvas
section.

Backend: `_reference_batch(images, size, fit)` scales every image down to the
long side `size` (0 = native; small images are never upscaled), takes the
largest remaining width and height as the batch size and pads (border mean
colour, `_border_color`), crops (`common_upscale` with `crop="center"`) or
stretches the others. Transparent PNGs are composited on white
(`_load_rgb(ref, background=(255, 255, 255))`). No references -> a
`[0, 64, 64, 3]` batch, which the Flux.2 API nodes treat as "no reference"
(`get_number_of_images` = 0). Verified in `comfy_api_nodes/nodes_bfl.py`
(v0.33.2): `Flux2ImageNode` flattens 4-D tensors of every `image_n` input, and
`Flux2ProImageNode` / `Flux2MaxImageNode` iterate `images.shape[0]`; both cap
at 8 / 9 references and downscale each to 2048² pixels themselves.

**Output slot mapping.** The backend appends `reference_images` after
`setting_8` (slot 21 = `FIXED_OUTPUTS + SETTING_SLOTS`). The frontend keeps
its "connected settings plus one free slot" behaviour, so it cannot show slot
21 at index 21. `TAIL_OUTPUTS` lists such outputs; `syncSettingOutputs`
orders the node's outputs as fixed (13), settings by number, tail, and rewrites
`link.origin_slot` for every link (`linkOf(graph, id)` covers `getLink`,
`_links.get` and `links[id]`; litegraph's `removeOutput` decrements
`origin_slot` of later links itself, `addOutput` only appends). The
`api.queuePrompt` wrapper then maps every prompt input `[canvasId, slot]`
whose visible output is a tail output to the backend slot by name.
`isSettingOutput` (`/^setting_\d+$/`) is what tells setting slots from tail
outputs everywhere (`settingTargets`, `onConnectionsChange`). Saved
workflows without the tail output get it appended on load (the `onConfigure`
timeout calls `syncSettingOutputs`); setting links keep their slots.

### Layer masks and cutouts

Per layer: `mask` (canvas at `layer.canvas` size, alpha = visible, colour
white), `maskRef` (uploaded `n{id}_lmask_{hash}.png`, RGBA so the alpha
survives), `maskDirty`, `maskEdit`. `layerPixels(layer)` is the one accessor
for a layer's composited pixels: `layerWithStroke` (pixels + live pixel
stroke) `destination-in` `maskWithStroke` (mask + live mask stroke), cached in
`layer._masked` / `_maskedValid` when no stroke is live. It replaced
`layer.canvas` in `drawLayer` (also the pending-transform preview),
`layerAlpha`, `selectionFromLayer`, `segmentSource` (active layer),
`drawHistoryThumb` and the reference export. Strokes: `onPointerDown` routes
paint / erase to `{kind: "maskpaint", white: true}` when the active layer has
`maskEdit`; `layerDab` paints white, `commitStroke` targets the mask, paint =
source-over (reveal), erase = destination-out (hide). `fillSelection` on a
mask in edit mode reveals the selection. Undo: kind `mask` (data URL or
null); `layerfull` snapshots carry the mask too, and `applyPending` bakes the
mask (`applyMask(layer, {silent, undo: false})`) before transforming.

Mask row in the layer panel: cutout (scissors), backend select (on the active
layer only, `cutoutSel`, persisted in `cutout.backend`), mask from selection,
state text, edit toggle (`ipc-on`, pencil), apply (check), remove (trash).
`toggleMaskEdit` switches to the paint tool and turns the other layers' edit
off; the edited layer gets a magenta dashed frame in `draw()`.

Cutout helper prompt (`cutoutLayer`): `cut_load` (LoadRef of
`n{id}_cutsrc_{hash}.png` = `layer.canvas`, transparent pixels turn black on
the way to RGB) -> backend -> `cut_out` (`InpaintCanvasMaskOut`, purpose
`cutout`). `CUTOUT_BACKENDS`: `rmbg2` (comfyui-rmbg `RMBG` with model
RMBG-2.0; every optional input is sent, same as SAM3), `birefnet`
(`BiRefNetRMBG`, BiRefNet-general), `ben2` (`RMBG`, BEN2), `bria14`
(`BRIA_RMBG_ModelLoader_Zho` + `BRIA_RMBG_Zho`, weights ship with the node).
comfyui-rmbg downloads its weights into `models/RMBG/<model>` on first use
(`1038lab/*` mirrors, not gated). The `executed` listener routes purpose
`cutout` to `applyCutoutFile`, which reads the grayscale PNG into the mask's
alpha; `execution_error` with `cutoutPromptId` clears `cutoutPending`.

### File cleanup

`POST /inpaint_canvas/cleanup` with `{keep: [filenames], dry_run, min_age}`
(`_register_routes` at import; `PromptServer.instance` exists when custom
nodes load). `_cleanup_files` lists the three `inpaint_canvas` folders
(input/ and output/ restricted to `INTERNAL_FILE_RE`, the node's own
`n<id>_<kind>_...` names, so user uploads and exports are never candidates),
scans every `*.json` under `folder_paths.get_user_directory()` (saved
workflows of every user; files over 50 MB skipped) for the file names, keeps
those, the `keep` list and anything younger than `min_age` (default 120 s),
and deletes or only counts the rest. The editor (`cleanupFiles`) collects
`keep` with `InpaintEditor.referencedFiles()`: every open editor's state
(`lastValueString`, `getValue()`, `uploaded`, layer / mask / export refs),
every open workflow tab (`app.extensionManager.workflow.openWorkflows`:
`content`, `activeState`, `initialState`) and every `localStorage` value
(the frontend keeps unsaved workflows there). Flow: dry run -> confirm with
counts and sizes -> real run -> status. `_prune_temp()` in `MaskOut.send` and
`ObjectMap.run` deletes helper results older than an hour.

## 13. Filter layers (2026-09-05, late)

Scope decided with the user: only what helps an inpainted patch blend and the
image finish (grain, sharpen, levels, LUT, vignette), no Nik-style suite.
`js/inpaint_filters.js` holds the registry `FILTERS` (`{label, params:
[{key, label, min, max, step, default, unit, type}], apply(src, params,
info), needsLut}`) and the `.cube` helpers; the editor knows nothing about
individual filters.

Layer model: kind `filter`, `filter` id, `params`, `lut: {name, size, ref}`
plus `_lutData` (Float32Array size³·3) in memory, `_fcache`. The layer keeps an
empty W×H canvas so masks, undo and the panel code work unchanged; paint,
erase, fill, transform and cutout refuse filter layers (mask editing works).

Compositing: `drawComposite` takes a fast path without filter layers and
otherwise renders everything into `this.flatCanvas` (image-sized) through
`drawLayersInto`, so a filter layer sees the composite below it at full
resolution (`applyFilterLayer`), then draws the flat canvas onto the target
(view, thumbnail, flatten). `filteredCanvas` caches the result per layer,
keyed on `compositeVersion`, params, LUT file, `forRun` (control / reference
layers are excluded there) and preview mode. `compositeVersion` is bumped by
the `uploaded.baseHash` setter (`makeUploaded`) whenever it is cleared, which
every composite change already did. During a slider drag (`filterPreview`
= layer id, set on `input`, cleared on `change`) the filter runs on a copy
downscaled to 1024 px (`info.scale` shrinks radii) and the result is drawn
scaled up; `change` pushes one undo step captured at the first `input`
(`_undoPending`, `pushUndoSnapshot`). While a gesture edits a layer below the
filter, the filter is skipped for that frame so the live stroke stays visible.

LUTs: `lutFromCube` parses 3D `.cube` (DOMAIN_MIN/MAX honoured, 1D rejected),
`lutToCanvas` bakes it into a size²×size RGB PNG (x = r + b·size, y = g) that
is uploaded like any layer file (`n{id}_lut_{hash}.png`, so the cleanup keeps
it), `lutFromImage` reads it back on restore. Applying is trilinear in a
pixel loop, `strength` mixes with the input.

Grain presets (`GRAIN_PRESETS`, param type `select`, grouped by `group`
into optgroups): a preset copies its `amount`, `size`, `chroma` and `look`
into the params; any grain slider sets the preset back to `custom` (the
`Look` slider, `keepPreset`, does not). `look` = `{sat, contrast, warmth,
tint, fade, mix (3x3 row-major channel mixer), mono (luminance weights for
black-and-white, ortho and infrared)}` applied by `applyLook` before the
grain, mixed by `look_strength`. The artistic stocks (LomoChrome Purple /
Turquoise, Aerochrome, redscale) are channel mixes; Metropolis, cross-
processing, expired and instant film are saturation / contrast / fade /
cast combinations.

Grain distribution (measured 2026-09-05 on fotokorn.de plates the user
downloaded: Kodak Gold 200, Lomography CN 400, Rollei RPX 400, Tri-X from
the demo PSD, 6048 px wide, greyscale overlays): high-pass noise is skewed
and heavy-tailed (skew 0.48 / 0.62 / 0.77 / 0.94, kurtosis 3.2 / 3.7 / 4.6 /
5.4), correlation length about 0.5 px at 6048 px (sharpened scans; real
grain is sub-pixel at our working sizes), chroma zero (the plates are
desaturated), and the amplitudes are normalised by the vendor, so they do not
calibrate amounts. The synthetic noise is therefore a standardised lognormal
(`speckle` slider -> sigma up to 0.5; sigma 0.3 gives skew ~0.95 / kurtosis
~4.6 like the black-and-white plates, presets: classic B&W 60, T-grain 40,
colour negative 36, cine 30, slide 24). A real plate can be loaded per
layer (`layer.plate = {name, ref, w, h, mean, std}`, `_plateImg`,
`plateStats`): it is tiled with a canvas pattern at `plate_scale`, centred on
its mean and normalised by its high-pass std so `amount` keeps its meaning;
`size`, `speckle` and `chroma` are hidden while a plate is loaded. The
measuring script: high-pass with a 12 px gaussian, std / skew / kurtosis,
lag autocorrelation 1..12 px. `chroma` replaced the `mono` flag the same evening (old
layers: `mono === false` -> 100, else 0); the noise is a luminance part
shared by all channels plus a per-channel part weighted by chroma. The
values are approximations of how the stocks are described, not measured.

Performance (2026-09-05 late, after the user found the opacity slider on a
grain layer "lahm"): a filter layer's own opacity or blend never invalidates
its cache (the input below is unchanged), the noise field of the grain
filter is cached per layer in `layer._fxCache` (key: size, speckle, chroma,
seed, canvas size, or plate + scale), samples come from a 64k lookup table
instead of exp/log per pixel, and slider `input` events draw once per
animation frame (`drawSoon`, `markFilterChanged(layer, {soon: true})`);
dragging the opacity of a layer *below* a filter sets `filterPreview = "*"`
(all filters at preview size). Measured on the 1776×2368 photo: grain full
107 ms (was 226), preview 17 ms (was 143), filter opacity drag 0 ms per
event, 20 opacity events on a layer below the filter 527 ms in total.

Measured on the 1776×2368 photo in headless Edge: grain 144 ms, sharpen
75 ms, cached redraw 0 ms; invert LUT exact (mean 16.25 -> 238.75, strength
50 -> 128); mask from selection limits the effect to the selection (outside
diff 0); getValue/setValue round trip identical (diff 0, LUT restored); the
run uploads a flattened base with the grain baked in.

### 13b. Adjustment filters (2026-09-06)

Six point / convolution filters were added to `FILTERS` (ids `blur`,
`curves`, `brightness_contrast`, `hue_sat`, `color_balance`, `bw`, plus the
parameter-less `invert`), all in `inpaint_filters.js`; the curves editor and
its interpolation live in `js/inpaint_curves.js` (imported by the filter
module, nothing in the editor file knows about it). All of them are one pass
over the pixels with precomputed tables or a 3x3 matrix; `openPixels` /
`applyTables` / `copyCanvas` are the shared helpers, identity parameters
return a plain copy.

- `hue_sat`: SVG `feColorMatrix` hueRotate and saturate matrices (Rec. 709
  luma constants) multiplied into one 3x3 (`hueSatMatrix`), lightness as a
  256 table (positive blends to white, negative to black). Hue 180 turns a
  pure red into (0, 109, 109): the matrix keeps luma, so pure primaries do
  not become pure complements as an HSL shift would.
- `brightness_contrast`: one 256 table. Brightness `b` (scaled to ±0.4)
  adds `b (1 - v²)` above zero and `b (1 - (1 - v)²)` below, so one end stays
  fixed and the slope never goes negative; contrast is the Photoshop legacy
  pivot around 0.5 with slope `1 / (1 - 0.98 c)` (c > 0) or `1 + c` (c < 0).
- `color_balance`: nine sliders `{shadows,mid,high}_{cr,mg,yb}` and the bool
  `preserve`. The shift of a pixel depends only on its luma, so the three
  channel offsets are `Float32Array(256)` tables indexed by Rec. 601 luma
  (`colorBalanceTables`): tone weights are the GIMP ramps (shadows fade out
  0.21..0.46, highlights fade in 0.54..0.79, midtones the product), gain
  0.4·255 per 100, and *preserve luminosity* subtracts the luma of the offset
  from all three channels inside the table. +100 midtone red moves mid grey
  to (200, 98, 98).
- `curves`: `params.curves = {rgb, r, g, b}`, each a point list `[[x, y],
  ...]` in 0..255 (a `type: "custom"` param, default from `curveDefaults`).
  `curveTable` is Fritsch–Carlson monotone cubic (no overshoot, flat outside
  the end points), `curvesToTables` composes master then channel into three
  tables (`null` when everything is identity: plain copy). The apply pass
  also stores a luma histogram of its input (every 4th pixel) in
  `info.cache.histogram` = `layer._fxCache.histogram`, which the control
  draws behind the curve (sqrt-scaled). The control (`buildCurvesControl`,
  220x160 CSS px, DPR-aware, channel buttons, Reset / Shift+Reset): the
  gesture calls `callbacks.begin()` and then *replaces*
  `layer.params.curves` with a deep copy before mutating it, because the
  editor's filter snapshot copies params shallowly — the undo snapshot keeps
  the old object. Pointer capture on the canvas; click adds a point on a free
  column, drag clamps y to 0..255 and x between the neighbours (end points
  keep their x), dragging more than 36 px outside the box removes an interior
  point (re-entering re-inserts it), double-click removes, `preview()` per
  move, `commit()` on up / cancel. `callbacks.stop` is attached for click,
  pointerdown, dblclick and keydown on the wrapper so the layer row ignores
  the gesture. After an undo the layer list is re-rendered, so tests must
  re-query the row before dispatching more events.
- `blur`: `ctx.filter = blur(sigma)` with sigma = radius · `info.scale`, on a
  canvas padded by `ceil(3 sigma) + 2` px of mirrored source (eight
  `drawImage` calls with flipped transforms), cropped back and backed with
  the source through `destination-over` so alpha is exactly 255 everywhere.
  Radius < 0.05 px returns a copy.
- `bw`: weights normalised by their sum (30/59/11 and 60/118/22 are the
  same), one dot product per pixel; tint = `hueToRgb(hue) - 0.5` times
  `0.35 · 255 · strength` times a midtone tent `1 - |2l - 1|`, so black and
  white stay neutral (hue 35 at 100 % on mid grey: 172, 135, 84).
- `invert`: the 255 - i table, no params (`filterDefaults` returns `{}`).

Measured 2026-09-06 in headless Edge on a 2048x2048 gradient (best of 3,
`applyFilter` plus a 1x1 `getImageData`): hue_sat 51 ms, brightness_contrast
39, color_balance 39, curves 26, bw 33, invert 23, levels 23 (for
comparison), blur radius 4 / 64 1–2 ms (GPU; 11 ms with a full 2048²
readback, checker variance 16256 -> 0, min alpha 255), blur 64 on the 1024
preview 2 ms. Scene checks (512x384 patches through `addFilterLayer` +
`flattenToCanvas({forRun: true})`): hue 180 red -> (0, 109, 109), saturation
-100 -> grey, lightness ±50 on mid grey -> 192 / 64; brightness +50: 40 ->
90, 128 -> 166, 220 -> 233; contrast -100 -> everything 128; curves
[128 -> 192] lifts mid grey to 192 and a blue curve [0,255]-[255,0] inverts
blue only (master then channel: 192, 192, 63); bw red-only weights make red
white and green black; invert red -> cyan; the curves params survive a
getValue/setValue round trip; no `console.error` during the run. The scene
file is `scratchpad/fx2/scenes_fx2.py` (runner on port 9334).

## 14. Export (2026-09-05, late)

`exportImage({download})`: `flattenToCanvas({forRun: true})` (filters baked,
control / reference layers out) -> PNG or JPEG blob -> `uploadBlob(..., {type:
"output", subfolder: ""})`, i.e. the output root like SaveImage (not
`output/inpaint_canvas`, which the cleanup treats as working files). The
upload route de-duplicates identical content (same name returned, no new
file) and appends " (n)" for changed content. PNG gets tEXt chunks
`workflow` (graph serialize) and `inpaint_canvas` (prompt, negative, size,
seed, mode) inserted after IHDR by `pngWithText` (CRC32 in JS); non-ASCII is
`\uXXXX`-escaped by `asciiJson` so the chunk stays Latin-1 and the JSON
stays valid. Verified: chunks parse, `Bäume` survives, levels are baked
(mean 138 -> 85). Download = object URL + `<a download>`. Ctrl+S in the
editor, the Save button in the top bar, name / format / Download in the
Canvas section.

## 15. Doubled contours: stretch-back, alignment, whole-crop paste (2026-09-05, late)

The user's swimsuit edit (Flux.2 [pro], crop 765×1424 emitted as 576×1024)
came back with doubled outlines along the arm and shoulder while the model's
own output looked right. Measured on the stitched patch against the base in
the ring outside the selection: ECC affine fit scale x 1.048, shift -18 px,
ring mean abs difference 14.2 -> 9.6 after warping; the patch's Laplacian
variance was 145 against 1366 for the base (rendered at 1024 px, upscaled).

1. `run()` rounds both emitted sides to `multiple_of` independently, which
   changes the aspect ratio (here 4.7 %) and *stretches* the crop; the stitch
   then center-cropped the result instead of stretching it back. Now
   `stitch_info.emitted` carries the emitted size and a result with that
   aspect (within 1 %) is resized with `crop="disabled"`, the exact inverse;
   only a result with another aspect is center-cropped. The Crop info warns
   "aspect n % off, stretched back on stitch" above 1.5 %.
2. Edit models drift anyway. `_align_patch(patch, region, keep)`: grayscale,
   downscaled to 512 px, `cv2.findTransformECC` MOTION_AFFINE with the ring
   (`1 - dilate(blend, blend + feather/2)`) as inputMask; accepted only when
   scale is within 8 %, shear < 0.03, shift < 5 % of the region and the ring
   difference drops by at least 3 %; then `cv2.warpAffine` (inverse map,
   reflect border) on the RGB patch. `crop.align` (Crop section "Align",
   default on); the report goes into `ui.inpaint_result[].align` and the
   status line. Verified offline on the real result: ring difference 14.17
   without, 9.95 with alignment.
3. `crop.paste` = "selection" | "crop" (Crop section "Paste"). With "crop"
   the composite mask is the whole bbox rectangle, eroded by `f // 2` and
   blurred by `f / 2.5` (`f = max(8, feather, blend)`), multiplied by the
   rectangle so the fade stays inside it: alpha 1 in the middle, 0.64 at
   10 px, 0.2 at 2 px from the edge with feather 16. The user's request: the
   model's output is consistent in itself, only the selection border was
   the problem.

The remaining softness is resolution: `target_size` 0 (native) or above the
region size for API models (Flux.2 accepts up to 2048 px).

## 16. Corner rotation, canvas tool, text layers (2026-09-06)

### Rotation at the corners (transform tool)

`rotateZoneAt(l, ix, iy)`: outside the layer frame (beyond the handle radius)
and within 5 handle radii of a corner. In scale mode a pointer-down there calls
`startPending("rotate")` and hands the event to `pendingPointerDown`, so the
rotation is the usual pending transform (bar switches to Rotate, angle field,
Enter bakes via `applyPending`, Esc cancels). While it is pending,
`pendingPointerDown` maps the pointer into the un-rotated frame
(`toLayerLocal`, inverse rotation about the centre): a handle there scales,
inside moves, outside rotates. Scaling while rotated: `applyScale` runs in the
local frame with the centre fixed at gesture start (`p.center`); because the
preview rotates about the *current* centre, the rect is then shifted by
`(R - I)(c_new - c_orig)` so the anchor corner stays put on screen (measured
in the headless test: 1 px drift at 20°). Cursors: `CURSOR_CLASSES`,
`setHandleCursor(handle, rotate)`; the rotate cursor is an inline SVG.

### Canvas tool (extend by dragging)

Tool `canvas` (key C). The four Canvas-section inputs are the single source of
truth: `extendRect()` derives the planned rectangle from them, `draw()` shows
it as a dashed frame with handles, a tint over the new border and the pixel
counts per side, `canvasHandleAt` hit-tests the frame. Dragging a handle
writes the inputs (`pointer.kind === "canvasext"`, 8 px steps, Alt = 1 px,
never below 0: shrinking is not a crop). Enter (or the button) calls
`extendCanvas()`, Esc resets the inputs while something is pending, then
closes as usual.

### Text layers

Layer kind `text` with `layer.text = {content, font, fontRef, size, color,
bold, italic, align, lineHeight, letterSpacing, outline, outlineColor, res}`
(`TEXT_DEFAULTS` in `js/inpaint_text.js`). `renderText()` measures with
`fontBoundingBoxAscent/Descent`, draws at `res = 2` (stroke for the outline,
then fill) and `renderTextLayer()` puts the result into the layer keeping the
user's scale factor (`layer.w / (canvas.width / res)`). Everything else treats
it as a pixel layer: transform (a baked rotation is lost on the next text
edit), masks, match, blend, flatten, upload (`syncLayers`) and reload from
`ref`; `getValue` also stores `text`, and a text layer that was never uploaded
is rendered again on load (`textToRender` in `setValue`). Undo kind `text`
(canvas + geometry + description); the text area snapshots on focus and pushes
on change, the colour inputs likewise, everything else through `change()`.

Fonts: `js/fonts/fonts.json` lists the 17 bundled families (variable-weight
files get a `100 900` FontFace weight so bold uses the axis, static ones are
synthesised), licences in `js/fonts/licenses`. User fonts: uploaded through
the plain `/upload/image` endpoint (it accepts any file) to
`input/inpaint_canvas/fonts`, listed by `GET /inpaint_canvas/fonts`,
registered with `addUserFont`; a layer remembers `fontRef` so another browser
can load the face without the listing. The cleanup only looks at files
directly in `input/inpaint_canvas`, so the fonts folder is never touched.
The `familyOf()` name comes from the file name (brackets, "Regular", "VF"
stripped).

Test: scratchpad `scenes_text.py` (rotate zone cursor, pending rotate, scale
in the rotated frame with anchor check, move, Enter; canvas tool drag with
and without Alt, Enter; text layer creation, font list, re-render on input,
bold + undo, kind select round trip, persistence).

## 17. Quality-of-life plan (2026-09-06)

The user's list of what Photoshop / Krita have and the node lacked, built in
this order (each package committed and browser-tested on its own):

1. **Canvas extension by dragging applies on release** and is undoable
   (undo kind `canvas`: base, size, selection, shallow layer copies). Done.
2. **Layers**: rename (double-click), duplicate (Ctrl+J), merge down
   (Ctrl+E), thumbnails, drag reorder, lock / alpha lock, Alt+eye solo,
   Ctrl+click on the canvas selects the layer under the cursor.
3. **Adjustment filter layers** (`inpaint_filters.js`): hue / saturation,
   brightness / contrast, colour balance, curves (custom control via
   `FILTERS[id].control`, param `type: "custom"`), gaussian blur, black &
   white. Built by a subagent in parallel with 2.
4. **Painting**: eyedropper (Alt in brush / I), Shift-click straight lines,
   tablet pressure for size and opacity, bucket fill, gradient tool, then
   smudge, clone stamp and healing brush.
5. **Selection**: magic wand / colour range with tolerance, ellipse, feather,
   move the selection outline, save / restore selections, quick mask mode.
6. **Transform / canvas**: flip, rotate 90°, numeric position / size,
   snapping to canvas edges and centre, centre layer, crop, resize image.
7. **View**: zoom 100%, rotate view, rulers / grid / guides, before-after
   toggle, side-by-side compare, on-canvas text editing, autosave / recovery.

Status 2026-09-06, late: all seven packages are built, browser-tested and
pushed, plus an eighth: **tool groups**. The left column went from 31 to 17
buttons: `addGroup(items, actions)` makes one button per family (selection
brushes, marquees, smart selection, brushes, retouch, fill) that shows the
family's current tool plus a triangle; hover (400 ms), right-click or hold
(450 ms) opens `openFlyout()` (icon, name, shortcut; actions and toggles
below a separator, toggles keep the flyout open), `refreshGroupButton()` is
called from `setTool` so shortcuts keep the buttons in sync. Two `addMenu`
buttons hold the selection actions (clear, invert, marching ants) and the
view toggles (fit, rulers, grid, before / after). Standalone: quick mask,
eyedropper, transform, text, hand, canvas, undo / redo, flatten.

## 18. Notes on the QoL packages (2026-09-06)

- **Layers**: undo kind `layers` = shallow copies of the list (canvases are
  replaced, never mutated, by merge / duplicate / reorder / delete), so an
  undo restores new layer objects with the same ids: never keep layer object
  references across an undo (tests learned this the hard way). Locked layers
  block paint, erase, transform, fill, clear, merge and delete; alpha lock
  composites strokes with `source-atop`. Merge down draws the upper layer
  with its opacity and blend onto the lower one's canvas at the lower one's
  resolution; the bottom layer merges into the base (canvas undo).
- **Painting**: `inpaint_raster.js` holds `floodMask` (scanline fill, 4 ms
  for 512×384, tolerance per channel) shared by the bucket and the wand.
  Smudge works directly on the layer canvas (dab = previous patch masked by
  `dabMask`), clone / heal go through the normal stroke buffer so opacity,
  selection clip and undo apply; heal shifts each dab by the difference of
  the 8×8 means of source and destination.
- **Selection**: feather is a `ctx.filter` blur of the mask; soft alpha is
  honoured by strokes (`destination-in`), fills and the mask sent along,
  while `getBounds` still uses alpha > 127. Saved selections are data URLs in
  the workflow state. Quick mask maps paint / erase to the selection brushes
  and the bucket to the wand.
- **View**: the view transform is `translate(v) rotate(angle) scale(s)`;
  `canvasToImage` / `imageToScreen` / `applyViewTransform` are the only
  places that know it. Compare mode draws two clipped passes with
  `compareShow` and invalidates the composite caches between them. The text
  overlay is a transparent textarea over the layer (caret only), the layer
  renders live. Autosave = `syncLayers` 15 s after the last change.

## 19. MCP server and command bridge (2026-09-07)

**What.** `mcp/inpaint_canvas_mcp.py` (stdio MCP server, mcp 1.x or 2.x), the routes
`POST /inpaint_canvas/command`, `POST /inpaint_canvas/reply` and `GET
/inpaint_canvas/info` in `nodes.py`, and `js/inpaint_bridge.js`, which runs the
commands against the editor. An agent drives the editor that is open in a browser
tab; nothing runs without a tab, because layers, filters and colour match live in the
browser.

**Mechanism.** The route creates a future per command, pushes
`{id, cmd, args, node}` with `PromptServer.send_sync("inpaint_canvas.command", …)`
and awaits the future with the caller's timeout (1..3600 s). The bridge handles the
event, picks the editor (node id or the first `InpaintCanvas` node), runs
`COMMANDS[cmd](editor, args)` and posts `{id, ok, result|error, node, client}` to
`/reply`, which resolves the future. Loopback only (`request.remote`).

**Tabs.** `ping` / `list_nodes` are broadcast; the route collects the answers for
0.5 s after the first and remembers the client id of the first tab that reported a
node. Later commands are sent to that sid only, so two tabs never both run a
`generate`. A tab that vanished (sid not in `server.sockets`) drops the target and the
next ping picks a new one.

**Long jobs.** `select_by_text`, `upsample_prompt` and `cutout_layer` start the
editor's own helper prompt and wait for its pending flag; `segmentPending` drops when
the mask *file* arrives, the selection is applied after the image load, so the bridge
additionally waits for the status text to leave "Segmenting…". `generate` calls
`editor.generate()` and waits for `history.length` to grow; it also polls `/queue`
and gives up 2.5 s after the queue went idle without a result (the run failed elsewhere
in the graph, the status carries the error). `resultInputState().wired` is checked
first, so an agent gets "nothing is wired into result_local" instead of a silent run.

**Screenshots.** `screenshot` flattens with `forRun: true` (what the chain sees),
scales to `max_size`, tints the selection and outlines its bounds in magenta,
optionally draws layer frames, returns a base64 JPEG. The MCP tool hands it back as
image content, so the model looks at the composite between steps.

**Testing.** Scratchpad `test_bridge.py` runs ~60 commands through
`inpaint_canvas_mcp.cmd()` against the headless tab (scene `scenes_bridge.json` builds
one node with `test_base.png`; `scenes_bridge_chain.json` wires
`crop_image -> ImageInvert -> result_local`, a model-free round trip that makes
`generate` return a result layer in about a second). `test_mcp_client.py` talks to the
server over stdio with the mcp client: 43 tools, `inpaint_status`, `screenshot` as
`ImageContent`, an error path (`ToolError` keeps the editor's message), the guide
resource. Both passed on 2026-09-07.

**Adding a command.** One entry in `COMMANDS` (`inpaint_bridge.js`, keep the result
JSON-safe, throw with a message the model can act on) and one tool in
`inpaint_canvas_mcp.py`. Validate arguments in the bridge: unknown filter parameters,
crop keys and layer names are refused with the list of valid ones.

**Headless (2026-09-07, later).** `Headless` in the MCP server starts Edge/Chrome with
`--headless=new` on the ComfyUI URL (profile `temp/inpaint_canvas_headless`, flags in
`BROWSER_FLAGS`, extras from `INPAINT_CANVAS_BROWSER_ARGS`), finds the new tab by
diffing `ping.tabs` before and after, and pins every later command to that client id
(`client` in the command body; the route answers 410 when that socket is gone).
Two lessons: (1) the bridge answers as soon as the extension's `setup()` ran, but the
frontend restores its persisted workflow about six seconds later and replaces the
graph, destroying anything prepared before. `ping` therefore reports `ready`
(`app.vueAppReady` and no `.p-blockui-mask`) and `nodes_total`; `_wait_ready()` waits
for ready plus three seconds of unchanged node count before `load_workflow` /
`ensure_node` (both tab-level commands that need no editor). (2) A "missing result"
in the headless tab was the prompt waiting behind the user's own jobs in the shared
queue; the bridge's `generate` only gives up once `/queue` is idle, and its grace after
that now uses the remaining budget (up to 180 s) because a software-rendered tab
composites a 16-megapixel image slowly. The route timeout for long jobs is `timeout +
45 s` so the bridge's wait always ends first. Scratchpad tests: `wf_invert.json`
(canvas + ImageInvert wired to result_local, exported through `/userdata`), `diag2.py`
and `diag3.py` (CDP on port 9444, step through graphToPrompt / api.queuePrompt and list
the api events that arrive).

## 20. Large images (2026-09-09)

A 10500 × 7000 PNG (157 MB) failed to load: ComfyUI's `/upload/image` answers 413
above `--max-upload-size` (100 MB default, aiohttp `client_max_size`). Fix without
touching the user's launch script: `POST /inpaint_canvas/upload?filename&subfolder&
type&overwrite` in `nodes.py` reads `request.content.iter_chunked()`, which the
`client_max_size` check does not cover, writes to a `.part` file and renames it;
naming follows ComfyUI (md5-equal file under the same name is reused, otherwise
` (n)` suffixes, `overwrite=true` replaces). Own cap `UPLOAD_MAX_BYTES` = 4 GB. Path
checks like `_ref_path`. `uploadBlob` in the editor uses `/upload/image` below 64 MB
(`LARGE_UPLOAD`) and the new route above it or after a 413; a 404 from the new route
means an old server and says so. The MCP server's `_upload` does the same. Pillow's
`MAX_IMAGE_PIXELS` is raised to 400 MP (20000²) in `nodes.py`, otherwise `Image.open`
refuses anything above ~178 MP. Unit test of the route logic: scratchpad
`patch_bigupload.py` session, aiohttp app with a 1 MB limit, 5 MB body passes,
dedup / suffix / overwrite / traversal / bad type / empty body covered.

## 21. The drawing pipeline for large images (2026-09-10)

Editing a 6k-12k image used to redraw everything at full resolution on every frame: an
opacity slider tick on a 66 MP document cost 250-400 ms, a colour match tick 350-900 ms.
The plan and the measurements live in the app repo (`F:\canvas\docs\PERFORMANCE.md`);
phase 1 is in the editor here and is what the app syncs. In short:

- **Display pyramid.** `displaySource(src, scale)` returns a cached halving of a source
  canvas (base, layer, mask, selection, object shape) that is at or above the scale it is
  drawn at; `touchSource(src)` drops the levels and bumps `pixelVersion`. Every place that
  writes pixels calls `touchSource`, so a missing call shows as a stale picture, not as a
  crash. Canvases that change every frame (`strokePreview`, `maskedPreview`, `maskPreview`,
  `clipScratch`) carry `_livePreview = true` and are drawn straight. Only one new level is
  built per frame (`_pyramidBudget`), the frame draws with the level it has and asks for
  another frame through `drawSoon()`.
- **The base is a canvas.** `baseSource()` converts `base.img` once; an `<img>` that big is
  re-decoded by Chromium on every draw. The `<img>` stays for uploads and exports.
- **Viewport composite.** `drawViewComposite()` composites only `viewportRegion()` at
  screen resolution into `viewCanvas` and blits that. While it runs, `this.viewPass`
  ({x, y, w, h, sx, sy}) is set: `drawLayersInto`, `drawLayer`, `applyFilterLayer`,
  `filteredCanvas` and `layerMatchedPixels` then work on the region and at that scale.
  `flattenToCanvas` clears `viewPass`, so exports, runs and uploads are always full
  resolution and exact (verified: identical pixels at 100 % zoom).
  The region's size depends only on zoom, rotation and canvas size, never on the pan
  position, and it may reach outside the image - a size that changed per frame reallocated
  the viewport canvas on every pan step, which cost more than the composite.
- **Scene cache.** `sceneSignature()` lists everything the composited image depends on;
  while it is unchanged `drawScene` blits the last `sceneCanvas` and only
  `drawSceneOverlays` runs. That is what makes the marching-ants timer, hover and rubber
  bands free. If you add state that changes the picture, add it to the signature.
- **Undo.** A brush stroke stores the rectangle it painted over (`snapshotRect`, bounds
  collected by `strokeBounds` in the dab functions, taken in `commitStroke` before the
  stroke is applied), not a PNG of the whole layer at pointerdown. Every other snapshot
  encodes with `canvas.toBlob` into a blob URL in the background; the step holds the
  promise, `snapImage()` awaits it, `releaseSnapshot()` revokes it. Budget:
  `MAX_UNDO_BYTES` next to `MAX_UNDO`.
- **Selection bounds.** `markSelectionChanged(bounds)` takes the new box when the caller
  knows it (`boundsAfter` for rectangle / ellipse / lasso / polygon, a shift for a moved
  outline); only a subtract or an unknown op scans, and the scan reads alpha as one 32-bit
  test per pixel.
- `getValue()` encodes the selection PNG in the background above 16 MP and calls
  `notifyChanged()` when it lands; below that it stays synchronous.
- Eyedropper, clone, heal, bucket and wand read `compositeCanvas()` (cached per composite
  version) instead of flattening the document on every press.

Benchmark: `python tools/perf_test.py` in the app repo (it drives the app over DevTools).

### 21b. Colour match and the grain field (2026-09-10, phase 2)

- **The colour match is a filter-module function now.** `matchCanvas(src, stats, strength)`
  in `inpaint_filters.js` holds the pixel loop; `layerMatchedPixels` computes the statistics
  (`matchStats`, 256 px thumbnails, cached per composite version) and calls it. The app
  patches `matchCanvas` to try a shader pass first (`applyMatchGL`, mode 6). Keep the CPU
  loop the reference: the node has no WebGL path.
- **The grain noise field is a cached tile.** `grainNoiseCanvas(W, H, {gs, sigma, chroma,
  seed, plate, plateScale, origin})` repeats one 1024 x 1024 tile of cells
  (`grainTileCanvas`, cached per speckle / colour share / seed) at the cell size, anchored
  at `origin`. It used to be generated cell by cell for the exact canvas size, so every
  preview size change re-rolled millions of cells (100-190 ms per zoom step). The app's GPU
  module imports this very function, so both paths always see the same field - do not write
  a second implementation.
- **`info.origin`** is where the filter's input sits in the image, in the input's own
  pixels (the editor passes the region of the viewport pass). Filters with a field of their
  own use it so the field does not crawl while panning.
- **`touchSourceRect(src, x0, y0, x1, y1)`** refreshes the cached display levels inside a
  rectangle instead of dropping them: selection dabs, a finished brush stroke
  (`markLayerChanged(layer, rect)`) and a selection stroke pass the box they touched.
- **`selectionBounds()`** scans a display level first and makes the box exact only inside
  the region the level marked, which keeps a 96 MP selection under 100 ms.

### 21c. The editor's worker (2026-09-10, phase 3)

`js/inpaint_worker.js` is a module worker, created from
`new Worker(new URL("./inpaint_worker.js", import.meta.url), { type: "module" })`, so it
works in the ComfyUI page and in the app without either host knowing about it. Jobs:

- `png`: an ImageBitmap in, a PNG blob (and the short SHA-1 upload hash) out. The editor
  calls it through `encodeCanvas(canvas, {hash})`, which `uploadCanvas`, the undo snapshots
  (`snapUrl`) and the autosave's selection PNG use. On a 96 MP canvas `canvas.toBlob` holds
  the main thread for 738 ms, `createImageBitmap` plus the transfer for 17 ms.
- `export_begin` / `export_layer` / `export_finish`: a PSD or ORA file, one layer at a
  time. `inpaint_export.js` has `PsdWriter` and `OraWriter` for that (`buildPsd` /
  `buildOra` are thin wrappers over them and stay the main-thread fallback); the module no
  longer needs a `document`, it uses `OffscreenCanvas` when there is none. 4146 ms of
  blocking became 101 ms.

Rules when you touch this:

- Everything the worker does must have a main-thread fallback. `editorWorker()` returns
  null once a worker failed to start, `workerCall` times out after `WORKER_TIMEOUT`, and
  every caller catches and does the work itself. The node must keep working in browsers
  that block module workers.
- Only transferables cross the line: ImageBitmaps (transferred, then closed in the worker),
  plain objects, blobs. Never a canvas or a layer object - `postMessage` throws
  `DataCloneError` on an HTMLCanvasElement.
- `createImageBitmap(canvas)` and `canvas.toBlob` both snapshot the canvas at call time, so
  a snapshot taken before an edit still shows the state before it (verified).
- The worker's output must stay byte-identical to the main thread's; the writers are shared
  code for exactly that reason.

### 21d. Selection work in the worker (2026-09-10, phase 4)

Grow, shrink, feather, invert, the magic wand and the bucket used to run on the main thread
over the whole image (one to four seconds at 96 MP). They are worker jobs now:

- `inpaint_raster.js` owns what both sides need: `distanceTransform`, `growMask`,
  `invertMask`, `maskBounds`, `floodMask`, `maskToColorCanvas`, `clipMaskToSelection` and
  `makeRasterCanvas` (an `OffscreenCanvas` when there is no `document`). One implementation,
  so the worker and the fallback cannot drift apart.
- `growMask` runs the distance transform on the selection's bounding box padded by the
  radius: only pixels within n of the edge can change. It clears with a `Uint32Array.fill`
  of "red, transparent" (`RED_CLEAR`, built at run time so byte order does not matter).
- The editor's `selectionInWorker(kind, args)` and `floodShape(src, x, y, opts)` do the
  round trip and return null / a CPU result when there is no worker. The five methods
  (`growSelection`, `featherSelection`, `invertSelection`, `wandSelect`, `bucketFill`) are
  **async** now; the command bridge awaits them, the UI handlers do not have to.
- **Every worker answer carries the new bounding box.** Without it `markSelectionChanged`
  triggers a full scan through `renderInfo`, which was most of what remained after the
  algorithms moved out. `applyShapeToSelection(shape, mode, box)` turns the region's box
  into the selection's new box with `boundsAfter`.
- Undo still works because `pushUndo({kind: "selection"})` runs before the worker call and
  `canvas.toBlob` snapshots the canvas at that moment.

### 21e. The WebGL2 compositor (2026-09-10, phase 5 step 1)

`js/inpaint_compositor.js` stacks the visible region on the GPU: one shader pass per layer
into a viewport-sized framebuffer, sources cached as textures by `_dispVer`, the version
`touchSource` already bumps. `InpaintEditor.drawViewComposite` uses it when
`glCompositeUsable()` says the stack allows it and falls back to Canvas 2D otherwise, so
nothing depends on WebGL2 being there.

Rules when you touch this:

- **It stacks prepared pixels and nothing else.** The editor hands over what it would have
  drawn (`layerPixels`, or `layerMatchedPixels` for a colour-matched layer), so masks, the
  stroke preview and colour match keep working without the compositor knowing about them.
  Filter layers, a running stroke, a pending transform, the compare split, peek, exports and
  runs stay on Canvas 2D.
- **Two orientation and alpha traps**, both found by comparing against Canvas 2D:
  a canvas texture's first row is the image's top while a framebuffer texture's is its
  bottom, so the layer pass samples `1.0 - v`; and textures are uploaded with
  `UNPACK_PREMULTIPLY_ALPHA_WEBGL = true` (then un-premultiplied in the shader) so scaling
  interpolates across transparent edges the way Canvas 2D does. Without the second one,
  scaled layers were up to 45 levels off along the edges of transparent areas.
- **The blend modes follow the W3C compositing spec** and agree with Canvas 2D to 2.3 levels
  in premultiplied values. Straight-alpha differences reach 85 levels at alpha 1/255, which
  is 8-bit rounding amplified by the division, not a different picture. Compare
  premultiplied when you check this.
- **The texture cache is bounded** (`TEXTURE_CACHE`, least recently used evicted): pyramid
  levels are new canvases after every change, so an unbounded map would grow all session.
- **Every pixel change has to raise `_dispVer`**, or the compositor draws the texture it
  uploaded before. `touchSourceRect` refreshes the cached levels in place instead of
  dropping them, and for a while it left the version alone for exactly that reason: the
  result was that a brush stroke or an erase stayed in the layer canvas (and in every
  export) but never reached the screen. It now raises the version, moves the pyramid entry
  to it, and raises the version of every level it redrew.
- **Never redraw part of a canvas with `globalCompositeOperation = "copy"`.** Chromium applies
  `copy` (and `source-in`, `source-out`, `destination-in`, `destination-atop`) to the whole
  canvas, not to the drawn shape: everything outside the drawn rectangle is cleared too.
  `touchSourceRect` did that to refresh a stroke's rectangle in each pyramid level, and one
  erase stroke left the level holding only the strip around the stroke, so a zoomed-out view
  lost the whole layer while its pixels were intact (2026-09-11). Replace a rectangle with
  `clearRect` followed by a `source-over` draw; `copy` is only right when the draw covers the
  whole canvas.
- **A colour match needs a backdrop of its own here.** Canvas 2D reads the statistics off
  the target it has drawn into so far; the compositor's target is empty until the pass runs,
  which left `matchStats` with no samples and the slider without an effect. `glViewComposite`
  passes `layerMatchedPixels` a thunk (`glMatchBackdrop`) that composites the stack below the
  layer into a canvas of its own, and `matchStats` resolves it only when the statistics are
  not cached, so panning pays nothing.
- The gate is `python tools/composite_test.py`, which draws the same view through both paths
  in one run and compares. Keep it deterministic: grain seeds its noise from the layer id
  (the test pins it) and marching ants walk with the clock (the test uses the tint overlay).
  Watch what the two paths share: the test agreed on colour match for a while only because
  the second shot re-used the first one's cached match canvas. It drops the match statistics
  before each shot now, and erases into a layer through a rectangle touch first, which is
  what catches both bugs above.

### 21f. What a long session costs, and giving it back (2026-09-10, phase 6)

The symptom the phase started from: after several large documents had been built and closed
in one page, a `levels` slider tick cost 45 ms instead of 8 and a pan frame 47 ms instead of
4. The app repo's `tools/mem_test.py` measures it - it builds a 96 MP document per round,
benchmarks it, closes it, forces a collection and reports the private bytes of the renderer
and of the GPU process next to a census of every canvas the page ever made.

**The cause was not the drawing code.** Four closed 96 MP documents were still reachable
from one strong reference each, and through them 19 GB of canvas backing store. A heap
snapshot found the retaining path in one hop: an event listener registered while a panel was
being built, closing over that panel's document. Nothing in the editor was at fault, and
none of the mechanisms the plan suspected first (undo tiles, the object map, the texture
cache, the surface pool) contributed more than a few hundred MB. **Take the heap snapshot
before rewriting anything**: it is one CDP call and it answers the question the census only
poses.

Rules that came out of it:

- **Whoever keeps a per-editor map has to empty it when the editor goes.** `host.emit(
  "removed", { editor })` fires from `removeEditor`, before the shell calls `destroy()`, so
  the editor is still usable in that handler. The app's plugin host is the example: panels
  and tool buttons are Maps keyed by the editor, and the listeners a panel registers belong
  to that panel instance.
- **A closed editor's WebGL context has to be lost, not just emptied.** `dispose()` deletes
  the textures, zeroes its canvas and calls `WEBGL_lose_context`; a context is otherwise only
  dropped when its canvas is collected, and Chromium keeps at most 16 per page.
- **The compositor's texture cache is bounded in bytes** (`TEXTURE_BUDGET`, 1 GB), with a
  count cap behind it. A count says nothing here: one level-0 texture of a 96 MP source is
  384 MB and 48 small ones are 12. `_evict` never drops a texture the current frame used.
- **`releaseCaches({ deep })`** gives the caches back - the filtered and matched copies, the
  masked layers, the scratch canvases, the display pyramids, the compositor's textures, and
  through the `releaseGpu` hook the host may set, the GPU-side pool as well. It returns the
  bytes it dropped and **does not draw**: a background tab that redrew there would rebuild
  every cache it just gave up. Free VRAM calls it and draws itself.
- **Measuring GPU memory needs patience.** The shared image behind a collected canvas is
  released asynchronously, and a document that was just closed keeps its layers until the
  upload `close()` started has read them: closing four 96 MP tabs at once held 19 GB for a
  few seconds. Read the number until it stops falling, never after a fixed wait.
- **What is left is not ours.** With the leak gone, four 96 MP documents opened and closed
  in a row leave 5 to 7 canvases (about 30 MB) alive and the benchmark within a few percent
  of the first round. Four of them *open at the same time* still cost 40 ms a frame, because
  19 GB of layer pixels really are live; that is what the host app's memory watch is for.

## 22. Brush tips from Photoshop .abr files (2026-09-11, verified 2026-09-12)

`js/inpaint_brushes.js` reads the format after GIMP's `gimpbrush-load.c` and scurest/abrupng
(both GPL-3.0). Versions 1 and 2 are a flat list; 6 and 10 are `8BIM` blocks, padded to four
bytes: `samp` holds the sampled bitmaps (each entry starts with the brush's UUID as a Pascal
string, then a 10 or 264 byte header by subversion, the bounds, the depth and PackBits rows),
`desc` an Action Descriptor (the PSD "Descriptor structure": Objc / VlLs / UntF / TEXT / enum /
long / bool / type / alis / tdta / obj / ObAr) whose `Brsh` list holds one preset per entry,
and `patt` the patterns. Neither reference reads `desc`; this reader does, because it is the
only place the names and spacings live: a preset's `Brsh.sampledData` is the UUID of its
bitmap, `Nm  ` its name (`$$$/Presets/Brushes/X=Name`), `Spcn` the spacing in percent of the
diameter, `Dmtr` the preset's diameter (not the bitmap's size), `Angl` / `Rndn` / `flipX` /
`flipY` the tip transform, which is not applied. Several presets may share one bitmap (the
first one names it); a `dualBrush` inside a preset holds a second `Brsh`, named
"<preset> (dual)". A preset without `sampledData` is a computed round tip: counted, skipped.

Verified on Photoshop 2026's own packs (Default Brushes 6.2: 18 bitmaps, 28 presets; Legacy
Brushes 10.2: 214 / 471; Converted Legacy Tool Presets 10.2: 36 / 144) and a 377 MB
third-party 6.2 pack (109 / 187): every bitmap is referenced by a preset, the descriptor
parser consumes the `desc` block to its last byte, and the mean coverage of the tips is
0.03 to 0.7 (an inverted polarity would read 0.3 to 0.97). The stored value is the alpha.

In the editor: `importBrushFiles` -> `tipsFromAbr` / `tipFromImage` -> `makeTip` (id, name,
canvas, spacing as a fraction of the tip's size, source file); `stampDab` stamps the tinted
tip (`tipStamp`, cached per size and colour) every `spacing * size` pixels and rotates it by
the segment angle when `tipRotate` is on; `drawBrushRing` draws the tip's box instead of the
circle; the eraser goes through the same `layerDab`, so a tip erases too. `onBrushTips` is
the host hook, called after an import, a removal and a spacing change with the whole list;
Scumble persists it, the node keeps the list in memory. Scumble's `tools/brush_test.js`
writes synthetic files of every version (nothing copyrighted is stored) and checks the reader,
`tools/brush_test.py` the editor path.

## 23. Large documents without tiles: the quick wins (2026-09-13, Scumble phase A)

Scumble's `docs/PLAN_TILES.md` is the plan for a tile engine; its phase A is what could be
done inside the current model, and it landed here first. Everything was measured on a
synthetic 15,000 × 10,000 document (base, three full-size paint layers, a colour-matched
result layer, a film look) on an RTX 5090 shared with ComfyUI. The rules that came out of it:

- **The selection's undo step is a copy of its extent** (`snapshotSelection`): the 1/16
  display level says where any alpha lies (`selectionExtent`, one cell of padding so a
  feathered tail is inside), the copy is a canvas up to `SNAP_CANVAS_PX` (16 MP) and a PNG
  of the extent above that, an empty selection is `{ empty: true }`. The restore clears the
  canvas, draws the copy at its offset and refreshes the levels inside the union of the old
  extent and the copy's rectangle (`markSelectionChanged(bounds, rect)`). Never encode a
  whole-canvas PNG per selection step again.
- **The bounding box is never a readback of the whole canvas.** `scanBoundsIn(box)` reads
  64 px strips from the edges of a box known to hold the selection (rows from the top and
  the bottom, then columns within those rows); the box is the extent, or after a subtract
  the old box carried as a superset (`markSelectionChanged({ within })`, `selectionLoose`).
  Wherever `selectionDirty = true` is set by hand, `selectionLoose = false` goes with it, or a
  stale superset would be trusted. On a GPU canvas the cost of a readback is mostly waiting
  for the work queued before it, so fewer and smaller readbacks matter more than fast loops.
- **A rect undo keeps the display levels** (`applySnapshot` layerrect passes the rectangle
  to `markLayerChanged` / `markMaskChanged`) and redraws only that layer's row thumbnail
  (`refreshLayerThumb`); a full touch of a 600 MB layer cost the next frame 400 ms.
- **A change keeps the colour-match statistics of the layers it cannot have touched**
  (`bumpComposite`): matched layers below the changed one, and those whose rectangle plus
  the statistics' 8 % padding lies clear of the changed box. `matchStats` is a readback and
  waits for the GPU.
- **Stroke buffers cover the gesture, not the layer** (`StrokeBuffer`): `ensure(box)` grows
  the buffer with 32 px of padding and a quarter of headroom on the sides that grew, and
  returns a context translated to the buffer's origin, so the dab code keeps drawing in
  target pixels; `all()` is the whole target (a gradient). The selection clip is drawn for
  the buffer's box on demand (`clipCanvasFor`, cached per buffer canvas in `p.clipCanvas`);
  `clippedStroke(p)` is a canvas of the buffer's size placed at `p.stroke.x, p.stroke.y`.
  `paintShape` takes the buffer's origin; `shapeBox` / `finishShape` set `p.bounds` from the
  shape so the undo copy is the shape's box. A gesture's live previews (`strokePreview`,
  `maskPreview`, `maskedPreview`) are refreshed inside the dab's rectangle
  (`strokeDirty` / `takeDirty` / `refreshStrokePreview`, one dirty box per preview) and the
  big ones are given back on pointer up (`releaseStrokeScratch`, above
  `STROKE_SCRATCH_KEEP_PX`). A small buffer starts as a software canvas and grows onto the
  GPU: Skia's CPU and GPU blending of twenty overlapping soft dabs round a few levels apart,
  which is why Scumble's gate compares premultiplied values with a tolerance of 8.
- **`destination-in`, `source-in`, `destination-atop` and `copy` apply to the whole canvas**,
  not to the drawn rectangle (§21e met `copy`). A regional one needs `clip()` first, which is
  how the masked live preview refreshes its box.
- **The wand and the bucket flood a region** (`floodRegion`): a coarse flood on a composite
  of at most `FLOOD_COARSE_PX` (2048) on the long side finds the box, the fine flood runs
  inside it at full resolution and widens the box on every edge the region touches (the
  worker reports `touches`) until it does not; a box above `FLOOD_WHOLE_SHARE` (40 %) of the
  picture goes the old one-pass way; a non-contiguous select always does. `sampleRegion
  (source, box, scale, opts)` composites a box at a scale through the same region pass the
  screen uses, and marks its `viewPass` with `sample: true` so the filter and match caches
  it fills are its own (`_fcacheSample`, `_fxCacheSample`, `_mcacheSample`) and the screen's
  survive. The eyedropper composites one pixel. `applyShapeToSelection(shape, mode, box,
  at)` places the shape at `at`. The bucket's undo step is a rect copy of the box.
- **The compositor uploads a window of a large source** (`_source` in
  `inpaint_compositor.js`, above `WINDOW_PX` = 16 MP): the part the view shows plus half the
  view on each side, drawn into a scratch canvas; the cached window is reused while the view
  stays inside it and the version is unchanged, and the quad is the window's rectangle
  mapped back to image coordinates. Windows count in `stats()`. The compositor and Canvas
  2D resample a level differently at a fractional zoom-out (up to 50 levels on a hard edge
  at fit); that is the same with and without the windows and is not a window bug.
- **Measured and not changed.** A `willReadFrequently` selection canvas lands in the GPU
  process just the same in Chromium 152 and fills slower; `imageSmoothingQuality: "low"` on
  the 2:1 pyramid levels gives the same pixels and is often faster, but the timings are
  drowned in GPU queue waits on a shared card, so "medium" stays until a quiet measurement
  says otherwise.

## 24. Paths and the registry package (2026-10-07, 0.3.4)

Every Comfy Registry version up to 0.3.3 was flagged ("policy-v0.4: PATH_TRAVERSAL", then
"policy-v0.5: path-traversal"), so the ComfyUI Manager had nothing to install. The verdict names no file; what was found:

- **Writes.** `InpaintCanvasMaskOut` and `InpaintCanvasObjectMap` put their `canvas_node` and
  `purpose` widget strings into the file name as they came, and `InpaintCanvasStitch` did the
  same with the `canvas_node` of `stitch_info`. A prompt with `purpose = "/../../../../x"` wrote
  a PNG outside `temp/inpaint_canvas` (reproduced in `tests/test_paths.py` against 0.3.3).
  Now `_name_token` keeps letters, digits, `.`, `_`, `-` only (valid ids and purposes are
  unchanged), and every write goes through `_inside`.
- **Reads and the upload route** checked `commonpath` on `abspath`, so a symlink or junction
  inside the input folder could point anywhere. `_inside(base, *parts)` refuses NUL bytes,
  absolute and drive-prefixed parts (on Windows any `:`), `..` segments, and a result whose
  `realpath` is not inside `realpath(base)` (another drive included). `_ref_path` and
  `/inpaint_canvas/upload` use it; the cleanup skips links.

The registry package is `git ls-files` minus `.comfyignore` (comfy-cli's `zip_files`, used by
`comfy node publish` in the publish action). It leaves out `docs/`, `mcp/`, `tests/`,
`DEVELOPMENT.md`, `.github/` and the ignore files: the scanner's info hits were there
(`docs/shots.py`, `DEVELOPMENT.md` line 233, `mcp/inpaint_canvas_mcp.py`). Check the package
with `python -c "from comfy_cli.file_utils import zip_files; zip_files('node.zip')"` in the repo
root (writes `node.zip` only). Tests: `python -m unittest discover -s tests -v`.

## 25. Boxes for FLUX 3: box_prompt and elements (2026-10-14, after 0.3.4)

ComfyUI core's *Flux 3 Image* takes `bounding_boxes` (core's elements `{type, bbox, text?, desc}`) and writes
new-image rows only (`{id: "box_N", bbox, desc}`): no Keep, Move, Remove or From, no `src_bbox` / `tgt_bbox`, no
`ref_image_k`. The node writes FLUX 3's **edit rows and caption** itself. Plan and decisions: `docs/PLAN_NODE_BOXES.md`
in the scumble repo (D1-D12).

- **The editor** owns the boxes (`js/inpaint_boxes.js`, built from scumble's `renderer/editor/`; the app keeps its
  Boxes plugin, the host member `boxesInEditor` decides): tool X, the Boxes section in the Generate pane, the Boxes
  switch under the prompt (`gen.boxes`; `host.boxSwitch` answers `takes: true, schema: "flux3"`). The tool, the model
  and the clipboard formatter are shared with the app: `js/boxes_tool.js`, `js/boxes_model.js`, `js/boxes_format.js`,
  `js/boxes.js`. The boxes live in `editor.pluginData.boxes` (`{version: 1, boxes: [{id, kind, rect, src, layer, desc,
  text, colour}]}`, image pixels), one undo step of kind `data` per change; `getValue()` carries them as `boxes` (the
  workflow keeps them), `setValue()` reads them. They follow a crop, extend, resize, turn and straighten
  (`mapExtras`); the geometry step's own undo puts the old ones back.
- **canvas_state** (`serializeForPrompt`, only while the switch is on): `boxes` (only when the document holds some; an
  empty list means the editor had to leave every box out), `referenceIds` (the layer ids of `references`, same order),
  `referenceLabels` (each reference's `@img` label, `img1` ..: nodes.py writes an `@imgN` in a description, and in the
  prompt that goes into `box_prompt`, as FLUX 3's "image n" of the batch as built; one that did not load stays, noted),
  `selectionBoxId` (`idWords(prompt) || "edit"` + `_1`). A box: `{id, kind, rect: [l, t, r, b] document pixels, src
  (keep / move / remove: document pixels; from: fractions of its layer's frame as shown), ref (from: index into
  references), desc, text?}`.
- **nodes.py** (`run()`, after the frame and the batch) calls `boxes_rows.node_outputs`: the frame is stitch_info's
  bbox; each box is checked (pluginBoxes' texts), measured (`to_frame`, a side under 1/1000 dropped), named from the
  batch as built (`ref_image_0` the crop, `ref_image_1` the Original when it went, then the references that loaded),
  a From box's source mapped through the reference fit (`fit_point`: pad / crop / stretch as `_fit_image` and
  `comfy.utils.common_upscale` do it, Python's `round`); the selection becomes one New box (S1) only when `boxes` is
  absent. It never raises: a box that cannot go is left out with a note, anything else gives the plain prompt and the
  note "Boxes were not written: ..". The notes go back as `ui: {"inpaint_boxes": [...]}` only when there are some
  (`inpaint_node.js` `onExecuted` shows them as a warn line) and to the console.
- **boxes_rows.py** is a line-by-line port of scumble's `electron/main/providers/boxes.js` (the caption's sentences,
  the rows, the grid): `tests/boxes_vectors.json` is a copy of scumble's `tools/boxes_vectors.json`, computed by that
  file; `tests/test_boxes.py` holds the port to every vector. Where Python and JavaScript differ the JavaScript side
  is copied: `Math.round` (not half to even), the ECMAScript whitespace set, lengths in UTF-16 units, ASCII `\b`,
  compact JSON with `ensure_ascii=False`; a character the 400-unit cut would split is dropped whole.
- **Outputs** `box_prompt` (STRING) and `elements` (ARRAY) are appended after `setting_8` (indices 21 and 22); the
  frontend shows them after the connected settings (`TAIL_OUTPUTS`) and the queuePrompt wrapper maps the visible slot
  to the backend's, by name, through `graphNodeOf` (a canvas in a subgraph: "92:7", unverified live).
- **Bridge / MCP**: `boxes_list`, `boxes_add`, `boxes_set`, `boxes_remove`, `boxes_from_selection`, `boxes_clear`;
  `set_generation(boxes)`; `status` carries the switch and the ids (52 MCP tools).
- **Example**: `examples/inpaint_canvas_flux3_boxes.json` (not yet loaded in a real ComfyUI).
- Tests: `tests/test_boxes.py` (the vectors, the Python-only cases, `run()` per kind, the Original, a reference that
  fails to load, the three fits, S1, the notes, the expand path); scumble's `tools/node_test.py` (the tool, undo,
  Delete / D, getValue / setValue, a resize, serializeForPrompt, the tail remap).
