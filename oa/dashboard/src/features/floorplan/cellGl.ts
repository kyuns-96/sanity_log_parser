/**
 * WebGL2 EDA-style std-cell placement renderer with area-preserving pixel accumulation
 * (and graceful Canvas2D fallback when WebGL2 / EXT_color_buffer_float is unavailable).
 *
 * Rendering model (matches Innovus / ICC2 highlight behavior):
 *  - Zoomed out (`k >= coverage.pixel_um` or chunks still loading):
 *      Renders precomputed L0 coverage raster blocks into an R16F accumulation FBO (additive)
 *      and composites with node color — multiple child nodes physically sum without inflation.
 *  - Zoomed in (`k < coverage.pixel_um` and visible chunks cached):
 *      Pass 1: Instanced quad draw per visible chunk into R16F FBO (additive ONE, ONE).
 *              Cells smaller than 1px expand to 1px with weight = trueArea / drawArea so area
 *              is strictly conserved (natural zoom-out merging, zero small-module inflation).
 *      Pass 2: Composite accumulated occupancy to screen with layer color.
 *      Pass 3: When average cell height on screen >= 4px, draw crisp 1px cell borders so
 *              individual standard-cell rectangles stand out clearly.
 */

import type { CellPackIndex, CellPackStore, ChunkBlockMeta, DecodedChunkBlock } from './cellPack'
import type { CellNamePackStore, DeepModuleCellPoints } from './cellNamePack'
import type { DriveFocusBucket, VtFilterMode, VtFocusClass } from './densityMap'
import { clearGlOr2dCanvas, hexToRgbTuple, linkProgram, loseGlContextSafely } from './glUtils'

export type CellRenderMode = 'idle' | 'coverage' | 'cells'
export type CellGpuHeatmapKind = 'none' | 'gpu_heatmap' | 'gpu_cells'

export interface CellHeatmapGpuOverlay {
  mode: 'cell_fc' | 'vt_ratio' | 'drive_strength'
  nodeIds: number[]
  opacity?: number
  // Vth parameters
  vtSplitLlp?: boolean
  vtFocusClass?: VtFocusClass
  vtFilterMode?: VtFilterMode
  vtTargetFrac?: number
  vtNearFrac?: number
  vtHiFrac?: number
  // Drive parameters
  driveFocusBucket?: DriveFocusBucket
  driveMinPct?: number
  driveExcludeClock?: boolean
  driveScaleLo?: number
  driveScaleHi?: number
  driveLvtCut?: number
  driveDriveCut?: number
  /** Invoked whenever GPU live viewport-resolution heatmap/cells activates or deactivates. */
  onGpuHeatmapReady?: (active: boolean, kind: CellGpuHeatmapKind) => void
}

export interface CellVtColorOverlay {
  nodeIds: number[]
  splitLlp: boolean
  focusClass: VtFocusClass
  filterMode: VtFilterMode
  opacity?: number
  /** Invoked whenever zoom-in per-cell WebGL2 Vth rendering becomes fully ready (all visible chunks drawn) or inactive. */
  onVtCellsReady?: (ready: boolean) => void
}

export interface CellHighlightLayer {
  path: string
  color: string
  focused: boolean
  dimmed?: boolean
  /** True when this module layer is actively selected in the unified Select-to-Paint workflow. */
  selected?: boolean
  /** True when this layer is an unpainted selection preview (renders in vivid selection blue/cyan). */
  selectionPreview?: boolean
  /** When true, draw crisp colored cell/region outlines only instead of solid interior fills. */
  outlineOnly?: boolean
  nodeIds: number[]
  /** Deep-hierarchy module paths (`depth > cell_pack.hier_depth`) rendered on-demand via `cellNamePackStore`. */
  deepPaths?: string[]
}

export interface CellOutlineBackground {
  nodeIds: number[]
  color: string
  opacity: number
}

export interface CellRenderParams {
  width: number
  height: number
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  zoom?: number
  baseOpacity?: number
  /** User-adjustable blur strength multiplier (`0` = off/crisp, `1` = default crisp-connected, `2` = stronger). */
  blurStrength?: number
  /** Subtle global std-cell footprint/outline painted lightly across the whole die underneath highlights. */
  backgroundOutline?: CellOutlineBackground | null
  /** Optional functional cell-kind bitmask (v2/v3 packs): 1=STD, 2=FF, 4=LAT, 7=ALL. */
  kindMask?: number
  /** Optional zoom-in per-cell Vth coloring overlay (DAFPCELL v3, active when k < index.coverage.pixel_um). */
  vtColorOverlay?: CellVtColorOverlay | null
  /** Optional WebGL2 live viewport-resolution GPU heatmap / individual-cell overlay (cell_fc / vt_ratio / drive_strength). */
  heatmapGpuOverlay?: CellHeatmapGpuOverlay | null
  /** Theme flag for high-contrast selection frames matching `cellPaintOverlay.ts`. */
  isDarkTheme?: boolean
  /** Optional `DAFPNAME` store for on-demand rendering of deep-hierarchy modules (`depth > cell_pack.hier_depth`). */
  cellNamePackStore?: CellNamePackStore | null
  layers: CellHighlightLayer[]
  onDataReady: () => void
  /** Optional callback fired when L0 coverage blocks finish decoding (defaults to `onDataReady`). */
  onCoverageDataReady?: () => void
  /** When true (active rapid pan/wheel zoom), render cached chunks & L0 coverage without launching new chunk fetches. */
  deferChunkFetch?: boolean
  /** Invoked when visible missing chunks were skipped due to `deferChunkFetch`, so caller can schedule a settle refresh. */
  onDeferredChunkFetch?: () => void
}

// ── Shaders (GLSL ES 3.00, origin-anchored unified 20-byte batch VBO) ─────────
// Instance layout (20 bytes/cell, stride 20):
//   location 0: vec4 a_rect = (rx0, ry0, rw, rh) in CAD µm relative to batch (anchorX, anchorY)
//   location 1: uint a_meta = (u8 attr) | ((kind & 3u) << 8u)

const CELL_ACCUM_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;

uniform vec2 u_anchorOffset; // (anchorX - vbX, anchorY + vbY) computed in Float64 on CPU
uniform vec2 u_camScale;     // (fbW / vbW, fbH / vbH)
uniform vec2 u_viewportPx;   // (fbW, fbH)
uniform vec2 u_invViewport2; // (2.0 / fbW, 2.0 / fbH)
uniform float u_minDrawPx;
uniform float u_solidMix;

out float v_weight;

void main() {
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float trueW = max(a_rect.z * u_camScale.x, 1e-6);
  float sx1 = sx0 + trueW;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float trueH = max(a_rect.w * u_camScale.y, 1e-6);
  float syTop = syBot - trueH;
  float minPx = max(1.0, u_minDrawPx);
  float pad = max(1.0, minPx);
  if (sx1 < -pad || sx0 > u_viewportPx.x + pad || syBot < -pad || syTop > u_viewportPx.y + pad) {
    v_weight = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float drawW = max(trueW, minPx);
  float drawH = max(trueH, minPx);
  float cx = 0.5 * (sx0 + sx1);
  float cy = 0.5 * (syTop + syBot);
  float areaW = max((trueW * trueH) / (drawW * drawH), 0.004);
  v_weight = mix(areaW, 1.0, clamp(u_solidMix, 0.0, 1.0));

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = (cx - 0.5 * drawW) + corner.x * drawW;
  float py = (cy - 0.5 * drawH) + corner.y * drawH;
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const CELL_ACCUM_FS = `#version 300 es
precision highp float;
in float v_weight;
out vec4 o_cov;
void main() {
  o_cov = vec4(v_weight, 0.0, 0.0, 1.0);
}
`

const COMPOSITE_VS = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const BLUR_FS = `#version 300 es
precision highp float;
uniform sampler2D u_srcTex;
uniform ivec2 u_dir;
uniform int u_halfTaps;
uniform float u_inv2Sig2;
uniform ivec2 u_maxCoord;
out vec4 o_cov;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float sum = texelFetch(u_srcTex, p, 0).r;
  float wSum = 1.0;
  for (int i = 1; i <= 10; i++) {
    if (i > u_halfTaps) break;
    ivec2 off = u_dir * i;
    float d = float(abs(off.x + off.y));
    float w = exp(-d * d * u_inv2Sig2);
    float sPos = texelFetch(u_srcTex, clamp(p + off, ivec2(0), u_maxCoord), 0).r;
    float sNeg = texelFetch(u_srcTex, clamp(p - off, ivec2(0), u_maxCoord), 0).r;
    sum += (sPos + sNeg) * w;
    wSum += 2.0 * w;
  }
  o_cov = vec4(sum / wSum, 0.0, 0.0, 1.0);
}
`

const COMPOSITE_FS = `#version 300 es
precision highp float;
uniform sampler2D u_rawTex;
uniform sampler2D u_blurTex;
uniform vec3 u_color;
uniform float u_opacity;
uniform float u_blurMix;
uniform float u_softEdge;
uniform float u_outlineEdge;
uniform float u_rawGamma;
uniform float u_visBoost;
uniform int u_vividHighlight;
uniform float u_vividFloor;
uniform int u_dilatePx;
uniform vec3 u_rimColor;
uniform float u_rimAlpha;
uniform ivec2 u_maxCoord;
out vec4 o_color;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float raw = clamp(texelFetch(u_rawTex, p, 0).r, 0.0, 1.0);
  if (u_outlineEdge > 1.5) {
    if (raw <= 0.0004) {
      if (u_vividHighlight >= 2 && u_dilatePx > 0) {
        int d = u_dilatePx;
        float nCard = max(
          max(texelFetch(u_rawTex, clamp(p + ivec2(-d, 0), ivec2(0), u_maxCoord), 0).r,
              texelFetch(u_rawTex, clamp(p + ivec2(d, 0), ivec2(0), u_maxCoord), 0).r),
          max(texelFetch(u_rawTex, clamp(p + ivec2(0, -d), ivec2(0), u_maxCoord), 0).r,
              texelFetch(u_rawTex, clamp(p + ivec2(0, d), ivec2(0), u_maxCoord), 0).r)
        );
        if (nCard > 0.0004) {
          float a = clamp(u_rimAlpha * 0.92, 0.0, 0.96);
          o_color = vec4(u_rimColor * a, a);
          return;
        }
      }
      discard;
    }
    float visOut = mix(pow(raw, 0.72), clamp(0.55 + 0.45 * pow(raw, 0.34), 0.0, 1.0), max(u_visBoost, u_vividHighlight > 0 ? 0.6 : 0.0) * smoothstep(0.0004, 0.003, raw));
    float rL = clamp(texelFetch(u_rawTex, clamp(p + ivec2(-1, 0), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rR = clamp(texelFetch(u_rawTex, clamp(p + ivec2(1, 0), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rD = clamp(texelFetch(u_rawTex, clamp(p + ivec2(0, -1), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rU = clamp(texelFetch(u_rawTex, clamp(p + ivec2(0, 1), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float minN = min(min(rL, rR), min(rD, rU));
    float edge = clamp((raw - minN) * (u_visBoost > 0.1 || u_vividHighlight > 0 ? 18.0 : 2.6), 0.0, 1.0);
    float bodyAlpha = u_opacity * 0.14 * visOut;
    float edgeAlpha = min(0.98, u_opacity * 1.4) * max(edge, (u_vividHighlight > 0 ? 0.55 : u_visBoost * 0.35) * visOut);
    float alpha = max(bodyAlpha, edgeAlpha);
    if (alpha <= 0.004) discard;
    o_color = vec4(u_color * alpha, alpha);
    return;
  }
  if (u_outlineEdge > 0.001) {
    if (raw <= 0.0004) discard;
    float rL = clamp(texelFetch(u_rawTex, clamp(p + ivec2(-1, 0), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rR = clamp(texelFetch(u_rawTex, clamp(p + ivec2(1, 0), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rD = clamp(texelFetch(u_rawTex, clamp(p + ivec2(0, -1), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rU = clamp(texelFetch(u_rawTex, clamp(p + ivec2(0, 1), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float minN = min(min(rL, rR), min(rD, rU));
    float edge = clamp((raw - minN) * 2.8, 0.0, 1.0);
    float vis = pow(clamp(raw * 6.0, 0.0, 1.0), 0.42);
    float bodyAlpha = clamp(u_opacity * 1.65 * vis, 0.0, 0.48);
    float edgeAlpha = clamp(u_opacity * 1.75 * edge * u_outlineEdge, 0.0, 0.54);
    float alpha = max(bodyAlpha, edgeAlpha);
    if (alpha <= 0.004) discard;
    vec3 col = mix(u_color, u_color * 0.68, max(edge * 0.85, 0.22));
    o_color = vec4(col * alpha, alpha);
    return;
  }
  // Clean vivid highlight / selection mode (matches CELL_DIRECT_FS fill seamlessly without speckled dark rims)
  if (u_vividHighlight > 0) {
    float denseMix = clamp((0.84 - u_vividFloor) / 0.10, 0.0, 1.0);
    if (raw > 0.0004) {
      float gamma = mix(0.25, 0.30, denseMix);
      float coreVis = clamp(u_vividFloor + (0.90 - u_vividFloor) * pow(raw, gamma), u_vividFloor, 0.90);
      float fillAlpha = clamp(u_opacity * coreVis, 0.0, 0.88);
      o_color = vec4(u_color * fillAlpha, fillAlpha);
      return;
    }
    if (u_dilatePx > 0) {
      int d = u_dilatePx;
      float nL = texelFetch(u_rawTex, clamp(p + ivec2(-d, 0), ivec2(0), u_maxCoord), 0).r;
      float nR = texelFetch(u_rawTex, clamp(p + ivec2(d, 0), ivec2(0), u_maxCoord), 0).r;
      float nD = texelFetch(u_rawTex, clamp(p + ivec2(0, -d), ivec2(0), u_maxCoord), 0).r;
      float nU = texelFetch(u_rawTex, clamp(p + ivec2(0, d), ivec2(0), u_maxCoord), 0).r;
      float maxCard = max(max(nL, nR), max(nD, nU));
      float maxDiag = 0.0;
      if (maxCard <= 0.0004) {
        float d1 = texelFetch(u_rawTex, clamp(p + ivec2(-d, -d), ivec2(0), u_maxCoord), 0).r;
        float d2 = texelFetch(u_rawTex, clamp(p + ivec2(d, -d), ivec2(0), u_maxCoord), 0).r;
        float d3 = texelFetch(u_rawTex, clamp(p + ivec2(-d, d), ivec2(0), u_maxCoord), 0).r;
        float d4 = texelFetch(u_rawTex, clamp(p + ivec2(d, d), ivec2(0), u_maxCoord), 0).r;
        maxDiag = max(max(d1, d2), max(d3, d4));
      }
      float maxN = max(maxCard, maxDiag);
      float dilateThresh = (u_vividHighlight >= 2) ? mix(0.0004, 0.02, denseMix) : mix(0.0004, 0.03, denseMix);
      if (maxN > dilateThresh) {
        if (u_vividHighlight >= 2) {
          float rimA = clamp(u_rimAlpha * (maxCard > dilateThresh ? mix(0.76, 0.62, denseMix) : mix(0.42, 0.28, denseMix)), 0.0, 0.84);
          o_color = vec4(u_rimColor * rimA, rimA);
          return;
        }
        vec3 col = mix(u_color, u_rimColor, 0.24);
        float alpha = clamp(u_opacity * (maxCard > dilateThresh ? 0.72 : 0.42), 0.0, 0.80);
        o_color = vec4(col * alpha, alpha);
        return;
      }
    }
    discard;
  }
  float rawAlpha = pow(raw, u_rawGamma);
  float boosted = clamp(0.45 + 0.55 * pow(raw, 0.36), 0.0, 1.0);
  float vis = mix(rawAlpha, boosted, u_visBoost * smoothstep(0.0004, 0.003, raw));
  if (u_blurMix <= 0.001) {
    if (raw <= 0.0004) discard;
    float alpha = u_opacity * vis;
    if (alpha <= 0.004) discard;
    o_color = vec4(u_color * alpha, alpha);
    return;
  }
  float sm = clamp(texelFetch(u_blurTex, p, 0).r, 0.0, 1.0);
  // Crisp S-curve bridges small inter-cell gaps into a cohesive zone without fuzzy fog halos
  float lo = mix(0.11, 0.05, u_softEdge);
  float hi = mix(0.30, 0.42, u_softEdge);
  float body = smoothstep(lo, hi, sm) * (0.76 + 0.24 * smoothstep(0.28, 0.85, sm));
  float sharpCell = max(pow(raw, 0.72), vis);
  float merged = clamp(max(body * 0.84, sharpCell) + sharpCell * 0.16, 0.0, 1.0);
  float cov = mix(vis, merged, u_blurMix);
  if (cov <= 0.004) discard;
  float alpha = u_opacity * cov;
  vec3 col = mix(u_color, u_color * 0.86, sharpCell * u_blurMix * 0.38);
  o_color = vec4(col * alpha, alpha);
}
`

const CELL_DIRECT_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;

out vec2 v_localPx;
out vec2 v_sizePx;

void main() {
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float trueW = max(a_rect.z * u_camScale.x, 1e-6);
  float sx1 = sx0 + trueW;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float trueH = max(a_rect.w * u_camScale.y, 1e-6);
  float syTop = syBot - trueH;
  if (sx1 < -1.0 || sx0 > u_viewportPx.x + 1.0 || syBot < -1.0 || syTop > u_viewportPx.y + 1.0) {
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float drawW = max(trueW, 1.0);
  float drawH = max(trueH, 1.0);
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = sx0 + corner.x * drawW;
  float py = syTop + corner.y * drawH;
  v_localPx = corner * vec2(drawW, drawH);
  v_sizePx = vec2(drawW, drawH);
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const CELL_DIRECT_FS = `#version 300 es
precision highp float;
uniform vec3 u_color;
uniform float u_fillAlpha;
uniform vec3 u_borderColor;
uniform float u_borderAlpha;
uniform float u_borderPx;
uniform float u_minBorderSizePx;
in vec2 v_localPx;
in vec2 v_sizePx;
out vec4 o_color;
void main() {
  float fillA = u_fillAlpha;
  vec3 fillPremul = u_color * fillA;
  if (u_borderPx > 0.0 && u_borderAlpha > 0.002) {
    float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
    float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
    float edgeCov = 0.0;
    if (u_minBorderSizePx <= 0.0) {
      // Explicit user outline-only mode: crisp AA outline at all cell sizes
      float b = min(u_borderPx, max(0.65, min(v_sizePx.x, v_sizePx.y) * 0.42));
      float covX = clamp(b + 0.5 - dx, 0.0, 1.0);
      float covY = clamp(b + 0.5 - dy, 0.0, 1.0);
      edgeCov = max(covX, covY);
    } else {
      // Size-gated subpixel-AA hairline:
      // - Zero Moire/dark-stripe eyestrain when cells are small (< ~3.6 CSS px)
      // - Fades in horizontal row seams & vertical cell walls independently
      // - Constant ~1px optical seam between touching cells (no 2px dark walls)
      float minY = u_minBorderSizePx;
      float minX = u_minBorderSizePx * 0.88;
      float showY = smoothstep(minY, minY * 2.4, v_sizePx.y);
      float showX = smoothstep(minX, minX * 2.35, v_sizePx.x);
      if (showY > 0.001 || showX > 0.001) {
        float bY = min(u_borderPx, v_sizePx.y * 0.25);
        float bX = min(u_borderPx, v_sizePx.x * 0.25);
        float covY = clamp(bY + 0.5 - dy, 0.0, 1.0) * showY;
        float covX = clamp(bX + 0.5 - dx, 0.0, 1.0) * showX;
        edgeCov = max(covX, covY);
      }
    }
    if (edgeCov > 0.002) {
      float ba = u_borderAlpha * edgeCov;
      float outA = ba + fillA * (1.0 - ba);
      if (outA <= 0.004) discard;
      vec3 outPremul = u_borderColor * ba + fillPremul * (1.0 - ba);
      o_color = vec4(outPremul, outA);
      return;
    }
  }
  if (fillA <= 0.004) discard;
  o_color = vec4(fillPremul, fillA);
}
`

const CELL_BORDER_VS = CELL_DIRECT_VS

const CELL_BORDER_FS = `#version 300 es
precision highp float;
uniform vec3 u_color;
uniform float u_alpha;
uniform float u_borderPx;
uniform float u_colorScale;
in vec2 v_localPx;
in vec2 v_sizePx;
out vec4 o_color;
void main() {
  float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
  float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
  float edgeCov = 0.0;
  if (u_colorScale >= 0.99) {
    float b = min(u_borderPx, max(0.65, min(v_sizePx.x, v_sizePx.y) * 0.42));
    edgeCov = max(clamp(b + 0.5 - dx, 0.0, 1.0), clamp(b + 0.5 - dy, 0.0, 1.0));
  } else {
    float minY = max(3.6, u_borderPx * 6.5);
    float minX = minY * 0.88;
    float showY = smoothstep(minY, minY * 2.4, v_sizePx.y);
    float showX = smoothstep(minX, minX * 2.35, v_sizePx.x);
    if (showY <= 0.001 && showX <= 0.001) discard;
    float bY = min(u_borderPx, v_sizePx.y * 0.25);
    float bX = min(u_borderPx, v_sizePx.x * 0.25);
    edgeCov = max(clamp(bY + 0.5 - dy, 0.0, 1.0) * showY, clamp(bX + 0.5 - dx, 0.0, 1.0) * showX);
  }
  if (edgeCov <= 0.002) discard;
  vec3 c = u_color * u_colorScale;
  float a = u_alpha * edgeCov;
  o_color = vec4(c * a, a);
}
`

const CELL_VT_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in uint a_meta;

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;
uniform int u_splitLlp;
uniform int u_focusCode;   // 0=all, 1=lvt, 2=rvt, 3=hvt, 5=lvt_llp, 6=rvt_llp, 7=hvt_llp
uniform int u_filterMode;  // 0=all, 1=near, 2=over
uniform float u_opacity;

out vec4 v_color;
out vec2 v_localPx;
out vec2 v_sizePx;

void main() {
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float trueW = max(a_rect.z * u_camScale.x, 1e-6);
  float sx1 = sx0 + trueW;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float trueH = max(a_rect.w * u_camScale.y, 1e-6);
  float syTop = syBot - trueH;
  if (sx1 < -1.0 || sx0 > u_viewportPx.x + 1.0 || syBot < -1.0 || syTop > u_viewportPx.y + 1.0) {
    v_color = vec4(0.0);
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  // Extract low 4-bit vt_code and fold slvt(4)->lvt(1), slvt_llp(8)->lvt_llp(5)
  uint rawVt = a_meta & 15u;
  uint vt = (rawVt == 4u) ? 1u : ((rawVt == 8u) ? 5u : rawVt);
  uint fam = (vt == 1u || vt == 5u) ? 1u : ((vt == 2u || vt == 6u) ? 2u : ((vt == 3u || vt == 7u) ? 3u : 0u));

  vec3 rgb = vec3(0.580, 0.639, 0.722); // neutral slate for other(0)
  float baseAlpha = 0.26;
  if (u_splitLlp != 0) {
    if (vt == 1u)      { rgb = vec3(0.918, 0.345, 0.047); baseAlpha = 0.88; } // lvt #ea580c
    else if (vt == 5u) { rgb = vec3(0.918, 0.702, 0.031); baseAlpha = 0.88; } // lvt_llp #eab308
    else if (vt == 2u) { rgb = vec3(0.145, 0.388, 0.922); baseAlpha = 0.82; } // rvt #2563eb
    else if (vt == 6u) { rgb = vec3(0.024, 0.714, 0.831); baseAlpha = 0.82; } // rvt_llp #06b6d4
    else if (vt == 3u) { rgb = vec3(0.082, 0.502, 0.239); baseAlpha = 0.80; } // hvt #15803d
    else if (vt == 7u) { rgb = vec3(0.518, 0.800, 0.086); baseAlpha = 0.80; } // hvt_llp #84cc16
  } else {
    if (fam == 1u)      { rgb = vec3(0.918, 0.345, 0.047); baseAlpha = 0.88; } // LVT
    else if (fam == 2u) { rgb = vec3(0.145, 0.388, 0.922); baseAlpha = 0.80; } // RVT
    else if (fam == 3u) { rgb = vec3(0.082, 0.502, 0.239); baseAlpha = 0.78; } // HVT
  }

  if (u_focusCode != 0) {
    bool matchFocus = (u_splitLlp != 0) ? (int(vt) == u_focusCode) : (int(fam) == u_focusCode);
    if (!matchFocus) {
      if (u_filterMode == 2 && (u_focusCode == 1 || u_focusCode == 5)) {
        v_color = vec4(0.0);
        v_localPx = vec2(0.0);
        v_sizePx = vec2(0.0);
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
      rgb = vec3(0.580, 0.639, 0.722);
      baseAlpha = 0.14;
    } else {
      if (u_filterMode == 2 && fam == 1u) {
        rgb = (u_splitLlp != 0 && vt == 5u) ? vec3(0.851, 0.467, 0.024) : vec3(0.863, 0.149, 0.149);
      }
      baseAlpha = 0.94;
    }
  } else if (u_filterMode == 2) {
    if (fam != 1u) {
      v_color = vec4(0.0);
      v_localPx = vec2(0.0);
      v_sizePx = vec2(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    rgb = (u_splitLlp != 0 && vt == 5u) ? vec3(0.851, 0.467, 0.024) : vec3(0.863, 0.149, 0.149);
    baseAlpha = 0.95;
  } else if (u_filterMode == 1) {
    if (fam != 1u) {
      rgb = vec3(0.580, 0.639, 0.722);
      baseAlpha = 0.14;
    } else {
      baseAlpha = 0.94;
    }
  }

  float drawW = max(trueW, 1.0);
  float drawH = max(trueH, 1.0);
  float areaWeight = clamp((trueW * trueH) / (drawW * drawH), 0.18, 1.0);
  float cx = 0.5 * (sx0 + sx1);
  float cy = 0.5 * (syTop + syBot);

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = (cx - 0.5 * drawW) + corner.x * drawW;
  float py = (cy - 0.5 * drawH) + corner.y * drawH;
  v_localPx = corner * vec2(drawW, drawH);
  v_sizePx = vec2(drawW, drawH);
  v_color = vec4(rgb, clamp(baseAlpha * u_opacity * areaWeight, 0.0, 0.96));
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const CELL_VT_FS = `#version 300 es
precision highp float;
uniform float u_borderPx;
in vec4 v_color;
in vec2 v_localPx;
in vec2 v_sizePx;
out vec4 o_color;
void main() {
  if (v_color.a <= 0.004) discard;
  vec3 rgb = v_color.rgb;
  float alpha = v_color.a;
  float basePx = u_borderPx;
  if (basePx > 0.0) {
    float minY = 3.6 * basePx;
    float minX = 3.2 * basePx;
    float showY = smoothstep(minY, minY * 2.4, v_sizePx.y);
    float showX = smoothstep(minX, minX * 2.35, v_sizePx.x);
    if (showY > 0.001 || showX > 0.001) {
      float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
      float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
      float bY = min(0.55 * basePx, v_sizePx.y * 0.25);
      float bX = min(0.55 * basePx, v_sizePx.x * 0.25);
      float edgeCov = max(clamp(bY + 0.5 - dy, 0.0, 1.0) * showY, clamp(bX + 0.5 - dx, 0.0, 1.0) * showX);
      if (edgeCov > 0.002) {
        rgb = mix(rgb, rgb * 0.60, edgeCov * 0.46);
        alpha = min(0.95, alpha + 0.06 * edgeCov);
      }
    }
  }
  o_color = vec4(rgb * alpha, alpha);
}
`

const CELL_ATTR_ACCUM_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in uint a_meta;

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;
uniform int u_attrMode;     // 1=vt, 2=drive_buckets, 3=drive_lvt_cross
uniform int u_splitLlp;
uniform int u_focusCode;    // 0=all, 1..7 for vt focus
uniform int u_excludeClock;

out vec4 v_weights;

void main() {
  if (u_attrMode >= 2 && u_excludeClock != 0 && ((a_meta & 128u) != 0u)) {
    v_weights = vec4(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float trueW = max(a_rect.z * u_camScale.x, 1e-6);
  float sx1 = sx0 + trueW;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float trueH = max(a_rect.w * u_camScale.y, 1e-6);
  float syTop = syBot - trueH;
  if (sx1 < -1.0 || sx0 > u_viewportPx.x + 1.0 || syBot < -1.0 || syTop > u_viewportPx.y + 1.0) {
    v_weights = vec4(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float drawW = max(trueW, 1.0);
  float drawH = max(trueH, 1.0);
  float w = (trueW * trueH) / (drawW * drawH);

  if (u_attrMode == 1) {
    uint rawVt = a_meta & 15u;
    uint vt = (rawVt == 4u) ? 1u : ((rawVt == 8u) ? 5u : rawVt);
    uint fam = (vt == 1u || vt == 5u) ? 1u : ((vt == 2u || vt == 6u) ? 2u : ((vt == 3u || vt == 7u) ? 3u : 0u));
    if (fam == 0u) {
      v_weights = vec4(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    if (u_focusCode != 0) {
      bool matchF = (u_splitLlp != 0) ? (int(vt) == u_focusCode) : (int(fam) == u_focusCode);
      v_weights = vec4(matchF ? w : 0.0, (fam == 1u) ? w : 0.0, (fam == 3u) ? w : 0.0, w);
    } else {
      v_weights = vec4((fam == 1u) ? w : 0.0, (fam == 2u) ? w : 0.0, (fam == 3u) ? w : 0.0, w);
    }
  } else if (u_attrMode == 2) {
    uint drv = (a_meta >> 4u) & 7u;
    if (drv == 0u) {
      v_weights = vec4(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    v_weights = vec4(
      (drv == 1u) ? w : 0.0,
      (drv == 2u) ? w : 0.0,
      (drv == 3u) ? w : 0.0,
      (drv == 4u) ? w : 0.0
    );
  } else {
    uint drv = (a_meta >> 4u) & 7u;
    uint rawVt = a_meta & 15u;
    bool isLvt = (rawVt == 1u || rawVt == 4u || rawVt == 5u || rawVt == 8u);
    bool isD4 = (drv == 3u || drv == 4u);
    v_weights = vec4(isLvt ? w : 0.0, isD4 ? w : 0.0, (drv == 4u) ? w : 0.0, w);
  }

  float cx = 0.5 * (sx0 + sx1);
  float cy = 0.5 * (syTop + syBot);
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = (cx - 0.5 * drawW) + corner.x * drawW;
  float py = (cy - 0.5 * drawH) + corner.y * drawH;
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const CELL_ATTR_ACCUM_FS = `#version 300 es
precision highp float;
in vec4 v_weights;
out vec4 o_acc;
void main() {
  o_acc = v_weights;
}
`

const BLUR_RGBA_FS = `#version 300 es
precision highp float;
uniform sampler2D u_srcTex;
uniform ivec2 u_dir;
uniform int u_halfTaps;
uniform float u_inv2Sig2;
uniform ivec2 u_maxCoord;
out vec4 o_acc;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 sum = texelFetch(u_srcTex, p, 0);
  float wSum = 1.0;
  for (int i = 1; i <= 10; i++) {
    if (i > u_halfTaps) break;
    ivec2 off = u_dir * i;
    float d = float(abs(off.x + off.y));
    float w = exp(-d * d * u_inv2Sig2);
    vec4 sPos = texelFetch(u_srcTex, clamp(p + off, ivec2(0), u_maxCoord), 0);
    vec4 sNeg = texelFetch(u_srcTex, clamp(p - off, ivec2(0), u_maxCoord), 0);
    sum += (sPos + sNeg) * w;
    wSum += 2.0 * w;
  }
  o_acc = sum / wSum;
}
`

const HEATMAP_SHADE_FS = `#version 300 es
precision highp float;
uniform sampler2D u_rawTex;
uniform sampler2D u_occBlurTex;
uniform sampler2D u_attrBlurTex;
uniform int u_mode;         // 0=cell_fc, 1=vt_ratio, 2=drive_strength
uniform float u_opacity;
// Vth uniforms
uniform int u_vtFocusCode;
uniform int u_vtFilterMode; // 0=all, 1=near, 2=over
uniform float u_vtTargetFrac;
uniform float u_vtNearFrac;
uniform float u_vtHiFrac;
// Drive uniforms
uniform int u_driveBucket;  // 0=all, 1=d4_plus, 2=d8_plus, 3=sub1x, 4=d1_d3, 5=mean, 6=lvt_x_drive
uniform float u_driveMinFrac;
uniform float u_driveScaleLo;
uniform float u_driveScaleHi;
uniform float u_driveLvtCut;
uniform float u_driveDriveCut;

out vec4 o_color;

vec3 rampCellDensity(float t) {
  float c = clamp(t, 0.0, 1.0);
  if (c <= 0.25) return mix(vec3(0.024, 0.714, 0.831), vec3(0.063, 0.725, 0.506), c / 0.25);
  if (c <= 0.50) return mix(vec3(0.063, 0.725, 0.506), vec3(0.980, 0.800, 0.082), (c - 0.25) / 0.25);
  if (c <= 0.75) return mix(vec3(0.980, 0.800, 0.082), vec3(0.976, 0.451, 0.086), (c - 0.50) / 0.25);
  if (c <= 0.90) return mix(vec3(0.976, 0.451, 0.086), vec3(0.863, 0.149, 0.149), (c - 0.75) / 0.15);
  return mix(vec3(0.863, 0.149, 0.149), vec3(0.576, 0.200, 0.918), (c - 0.90) / 0.10);
}

vec3 rampDriveThermal(float t) {
  float c = clamp(t, 0.0, 1.0);
  if (c <= 0.24) return mix(vec3(0.996, 0.941, 0.541), vec3(0.980, 0.800, 0.082), c / 0.24);
  if (c <= 0.50) return mix(vec3(0.980, 0.800, 0.082), vec3(0.976, 0.451, 0.086), (c - 0.24) / 0.26);
  if (c <= 0.76) return mix(vec3(0.976, 0.451, 0.086), vec3(0.863, 0.149, 0.149), (c - 0.50) / 0.26);
  return mix(vec3(0.863, 0.149, 0.149), vec3(0.533, 0.075, 0.216), (c - 0.76) / 0.24);
}

vec3 rampDriveD8(float t) {
  float c = clamp(t, 0.0, 1.0);
  if (c <= 0.35) return mix(vec3(0.992, 0.729, 0.455), vec3(0.976, 0.451, 0.086), c / 0.35);
  if (c <= 0.70) return mix(vec3(0.976, 0.451, 0.086), vec3(0.863, 0.149, 0.149), (c - 0.35) / 0.35);
  return mix(vec3(0.863, 0.149, 0.149), vec3(0.620, 0.090, 0.522), (c - 0.70) / 0.30);
}

vec3 rampBlue(float t) {
  float c = clamp(t, 0.0, 1.0);
  return mix(vec3(0.576, 0.773, 0.992), vec3(0.114, 0.306, 0.847), c);
}

vec3 rampGreen(float t) {
  float c = clamp(t, 0.0, 1.0);
  return mix(vec3(0.525, 0.937, 0.675), vec3(0.082, 0.502, 0.239), c);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float rawCov = clamp(texelFetch(u_rawTex, p, 0).r, 0.0, 1.0);
  if (rawCov <= 0.015) discard;
  float cellCov = min(1.0, pow(rawCov, 0.35));

  if (u_mode == 0) {
    float localUtil = clamp(texelFetch(u_occBlurTex, p, 0).r, 0.0, 1.0);
    vec3 rgb = rampCellDensity(localUtil);
    float alpha = clamp(cellCov * (0.76 + 0.22 * pow(localUtil, 0.55)) * u_opacity, 0.0, 0.98);
    o_color = vec4(rgb * alpha, alpha);
    return;
  }

  vec4 acc = texelFetch(u_attrBlurTex, p, 0);

  if (u_mode == 1) {
    if (acc.a <= 1e-5) discard;
    float invA = 1.0 / acc.a;
    if (u_vtFocusCode != 0) {
      float fv = clamp(acc.r * invA, 0.0, 1.0);
      if (u_vtFilterMode == 2 && (u_vtFocusCode == 1 || u_vtFocusCode == 5) && fv < u_vtTargetFrac) discard;
      vec3 rgb;
      if (u_vtFocusCode == 1) rgb = rampDriveThermal(fv);
      else if (u_vtFocusCode == 5) rgb = mix(vec3(0.996, 0.941, 0.541), vec3(0.851, 0.467, 0.024), fv);
      else if (u_vtFocusCode == 2) rgb = rampBlue(fv);
      else if (u_vtFocusCode == 6) rgb = mix(vec3(0.647, 0.953, 0.988), vec3(0.031, 0.569, 0.698), fv);
      else if (u_vtFocusCode == 3) rgb = rampGreen(fv);
      else rgb = mix(vec3(0.851, 0.976, 0.616), vec3(0.302, 0.486, 0.059), fv);
      float baseA = (u_vtFilterMode == 1 && (u_vtFocusCode == 1 || u_vtFocusCode == 5) && fv < u_vtNearFrac)
        ? 0.14
        : (0.22 + 0.72 * pow(fv, 0.72));
      float alpha = clamp(cellCov * baseA * u_opacity, 0.0, 0.96);
      o_color = vec4(rgb * alpha, alpha);
      return;
    }

    float lv = clamp(acc.r * invA, 0.0, 1.0);
    float rv = clamp(acc.g * invA, 0.0, 1.0);
    float hv = clamp(acc.b * invA, 0.0, 1.0);
    float tFrac = max(0.05, u_vtTargetFrac);
    float nFrac = clamp(u_vtNearFrac, 0.01, tFrac - 0.01);
    float hFrac = max(tFrac + 0.05, u_vtHiFrac);

    if (u_vtFilterMode == 2 && lv < tFrac) discard;

    vec3 rgb;
    float baseA;
    if (lv >= tFrac) {
      float u = clamp((lv - tFrac) / max(0.04, hFrac - tFrac), 0.0, 1.0);
      rgb = (u < 0.55)
        ? mix(vec3(0.976, 0.451, 0.086), vec3(0.863, 0.149, 0.149), u / 0.55)
        : mix(vec3(0.863, 0.149, 0.149), vec3(0.533, 0.075, 0.216), (u - 0.55) / 0.45);
      baseA = 0.84 + 0.12 * u;
    } else if (lv >= nFrac) {
      float u = clamp((lv - nFrac) / max(0.02, tFrac - nFrac), 0.0, 1.0);
      rgb = mix(vec3(0.992, 0.878, 0.278), vec3(0.976, 0.451, 0.086), u);
      baseA = 0.62 + 0.20 * u;
    } else {
      if (u_vtFilterMode == 1) {
        rgb = vec3(0.580, 0.639, 0.722);
        baseA = 0.14;
      } else {
        float nonLvt = max(1e-4, rv + hv);
        float hvtShare = clamp(hv / nonLvt, 0.0, 1.0);
        rgb = mix(vec3(0.145, 0.388, 0.922), vec3(0.082, 0.502, 0.239), hvtShare);
        rgb = mix(rgb, vec3(0.063, 0.725, 0.506), clamp(lv / max(0.02, nFrac), 0.0, 1.0) * 0.45);
        baseA = 0.64;
      }
    }
    float alpha = clamp(cellCov * baseA * u_opacity, 0.0, 0.96);
    o_color = vec4(rgb * alpha, alpha);
    return;
  }

  // u_mode == 2: drive_strength
  float localUtil = clamp(texelFetch(u_occBlurTex, p, 0).r, 0.0, 1.0);
  if (u_driveBucket == 6) {
    if (acc.a <= 1e-5) discard;
    float lv = clamp(acc.r / acc.a, 0.0, 1.0);
    float hv = clamp(acc.g / acc.a, 0.0, 1.0);
    bool hiL = lv >= u_driveLvtCut;
    bool hiD = hv >= u_driveDriveCut;
    vec3 rgb;
    float baseA;
    if (hiL && hiD) { rgb = vec3(0.863, 0.149, 0.149); baseA = 0.92; }
    else if (hiD)   { rgb = vec3(0.976, 0.451, 0.086); baseA = 0.78; }
    else if (hiL)   { rgb = vec3(0.545, 0.361, 0.965); baseA = 0.68; }
    else            { rgb = vec3(0.580, 0.639, 0.722); baseA = 0.16; }
    float alpha = clamp(cellCov * baseA * u_opacity, 0.0, 0.96);
    o_color = vec4(rgb * alpha, alpha);
    return;
  }

  float den = acc.r + acc.g + acc.b + acc.a;
  if (den <= 1e-5) discard;
  float invD = 1.0 / den;
  float sv = clamp(acc.r * invD, 0.0, 1.0);
  float mv = clamp(acc.g * invD, 0.0, 1.0);
  float d47 = clamp(acc.b * invD, 0.0, 1.0);
  float d8v = clamp(acc.a * invD, 0.0, 1.0);
  float hv = clamp(d47 + d8v, 0.0, 1.0);
  float span = max(0.02, u_driveScaleHi - u_driveScaleLo);

  if (u_driveBucket == 0) {
    float pLoad = localUtil * (d47 + 1.85 * d8v);
    if (u_driveMinFrac > 0.0 && pLoad < u_driveMinFrac) {
      float a = cellCov * 0.10 * u_opacity;
      o_color = vec4(vec3(0.580, 0.639, 0.722) * a, a);
      return;
    }
    float t = clamp((pLoad - u_driveScaleLo) / span, 0.0, 1.0);
    if (t <= 0.02) {
      float a = cellCov * 0.08 * u_opacity;
      o_color = vec4(vec3(0.580, 0.639, 0.722) * a, a);
      return;
    }
    vec3 rgb = rampDriveThermal(t);
    float alpha = clamp(cellCov * (0.28 + 0.68 * pow(t, 0.68)) * u_opacity, 0.0, 0.96);
    o_color = vec4(rgb * alpha, alpha);
    return;
  }

  float metric = (u_driveBucket == 1) ? hv
    : (u_driveBucket == 2) ? d8v
    : (u_driveBucket == 3) ? sv
    : (u_driveBucket == 4) ? mv
    : (0.7 * sv + 2.0 * mv + 5.2 * d47 + 11.5 * d8v);
  if (u_driveMinFrac > 0.0 && metric < u_driveMinFrac) {
    float a = cellCov * 0.10 * u_opacity;
    o_color = vec4(vec3(0.580, 0.639, 0.722) * a, a);
    return;
  }
  float t = clamp((metric - u_driveScaleLo) / span, 0.0, 1.0);
  vec3 rgb = (u_driveBucket == 2) ? rampDriveD8(t)
    : (u_driveBucket == 3) ? rampBlue(t)
    : (u_driveBucket == 4) ? rampGreen(t)
    : rampDriveThermal(t);
  float alpha = clamp(cellCov * (0.26 + 0.68 * pow(t, 0.72)) * u_opacity, 0.0, 0.96);
  o_color = vec4(rgb * alpha, alpha);
}
`

const CELL_DRIVE_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in uint a_meta;

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;
uniform int u_driveBucket;  // 0=all, 1=d4_plus, 2=d8_plus, 3=sub1x, 4=d1_d3, 5=mean, 6=lvt_x_drive
uniform int u_excludeClock;
uniform float u_opacity;

out vec4 v_color;
out vec2 v_localPx;
out vec2 v_sizePx;

void main() {
  if (u_excludeClock != 0 && ((a_meta & 128u) != 0u)) {
    v_color = vec4(0.0); v_localPx = vec2(0.0); v_sizePx = vec2(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float trueW = max(a_rect.z * u_camScale.x, 1e-6);
  float sx1 = sx0 + trueW;
  float syBot = -(a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float trueH = max(a_rect.w * u_camScale.y, 1e-6);
  float syTop = syBot - trueH;
  if (sx1 < -1.0 || sx0 > u_viewportPx.x + 1.0 || syBot < -1.0 || syTop > u_viewportPx.y + 1.0) {
    v_color = vec4(0.0); v_localPx = vec2(0.0); v_sizePx = vec2(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  uint drv = (a_meta >> 4u) & 7u;
  uint rawVt = a_meta & 15u;
  bool isLvt = (rawVt == 1u || rawVt == 4u || rawVt == 5u || rawVt == 8u);
  vec3 rgb = vec3(0.580, 0.639, 0.722);
  float baseA = 0.16;

  if (u_driveBucket == 6) {
    bool isD4 = (drv == 3u || drv == 4u);
    if (isLvt && isD4) { rgb = vec3(0.863, 0.149, 0.149); baseA = 0.94; }
    else if (isD4)     { rgb = vec3(0.976, 0.451, 0.086); baseA = 0.84; }
    else if (isLvt)    { rgb = vec3(0.545, 0.361, 0.965); baseA = 0.74; }
    else               { rgb = vec3(0.580, 0.639, 0.722); baseA = 0.14; }
  } else if (u_driveBucket == 2) {
    if (drv == 4u) { rgb = vec3(0.745, 0.071, 0.235); baseA = 0.96; }
    else if (drv == 3u) { rgb = vec3(0.976, 0.451, 0.086); baseA = 0.24; }
    else { baseA = 0.10; }
  } else if (u_driveBucket == 1) {
    if (drv == 4u) { rgb = vec3(0.863, 0.149, 0.149); baseA = 0.96; }
    else if (drv == 3u) { rgb = vec3(0.976, 0.451, 0.086); baseA = 0.88; }
    else { baseA = 0.12; }
  } else if (u_driveBucket == 3) {
    if (drv == 1u) { rgb = vec3(0.145, 0.388, 0.922); baseA = 0.88; }
    else { baseA = 0.12; }
  } else if (u_driveBucket == 4) {
    if (drv == 2u) { rgb = vec3(0.063, 0.725, 0.506); baseA = 0.84; }
    else { baseA = 0.12; }
  } else {
    if (drv == 4u)      { rgb = vec3(0.863, 0.149, 0.149); baseA = 0.95; }
    else if (drv == 3u) { rgb = vec3(0.976, 0.451, 0.086); baseA = 0.86; }
    else if (drv == 2u) { rgb = vec3(0.063, 0.725, 0.506); baseA = 0.34; }
    else if (drv == 1u) { rgb = vec3(0.231, 0.510, 0.965); baseA = 0.26; }
    else                { rgb = vec3(0.580, 0.639, 0.722); baseA = 0.14; }
  }

  float drawW = max(trueW, 1.0);
  float drawH = max(trueH, 1.0);
  float areaWeight = clamp((trueW * trueH) / (drawW * drawH), 0.18, 1.0);
  float cx = 0.5 * (sx0 + sx1);
  float cy = 0.5 * (syTop + syBot);
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float px = (cx - 0.5 * drawW) + corner.x * drawW;
  float py = (cy - 0.5 * drawH) + corner.y * drawH;
  v_localPx = corner * vec2(drawW, drawH);
  v_sizePx = vec2(drawW, drawH);
  v_color = vec4(rgb, clamp(baseA * u_opacity * areaWeight, 0.0, 0.97));
  vec2 ndc = vec2(px * u_invViewport2.x - 1.0, 1.0 - py * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`

const BATCH_STRIDE_BYTES = 20 // 4x float32 rect + 1x uint32 meta
const BATCH_STRIDE_WORDS = 5
// Soft cap for idle batches only; batches drawn in the current frame are never evicted.
const MAX_GPU_BATCHES = 256
const MAX_GPU_BATCH_BYTES = 256 * 1024 * 1024 // 256 MiB retained GPU VBO pool (up to 12.8M cells resident)

interface WebGLMultiDrawInstancedBaseVertexBaseInstance {
  multiDrawArraysInstancedBaseInstanceWEBGL(
    mode: GLenum,
    firstsList: Int32Array,
    firstsOffset: GLuint,
    countsList: Int32Array,
    countsOffset: GLuint,
    instanceCountsList: Int32Array,
    instanceCountsOffset: GLuint,
    baseInstancesList: Uint32Array,
    baseInstancesOffset: GLuint,
    drawcount: GLsizei,
  ): void
}

interface GpuCellBatch {
  vao: WebGLVertexArrayObject
  buf: WebGLBuffer
  count: number
  bytes: number
  builtVpCells: number
  builtVpChunks: number
  anchorX: number
  anchorY: number
  overscanBox: [number, number, number, number]
  builtVbSpan: number
  kindMask: number
  requireAttrs: boolean
  nodeIdsRef: readonly number[]
  nodeIdsCopy: Int32Array
  chunkDecodeRev: number
  builtAtMs: number
  missingChunks: ChunkBlockMeta[]
  hasMissing: boolean
  /** Deep-module batch cache fields (`DAFPNAME` on-demand paths). */
  deepSignature?: string
  deepRev?: number
  deepExactMode?: boolean
  /** O(1) spatial tile index coalescing per-(node, cx, cy) chunks into the gx×gy grid. */
  useTileGrid: boolean
  tileGridW: number
  tileGridH: number
  tileOriginX: number
  tileOriginY: number
  tileStepX: number
  tileStepY: number
  tileNegSpillX: number
  tilePosSpillX: number
  tileNegSpillY: number
  tilePosSpillY: number
  tileStarts: Int32Array
  tileCounts: Int32Array
  tileBounds: Float32Array
  nonEmptyTiles: number
  singleTileIdx: number
  /** Fallback per-chunk span list when tile grid is unavailable. */
  chunkSpanBounds: Float32Array
  chunkSpanStarts: Int32Array
  chunkSpanCounts: Int32Array
  chunkSpanLen: number
}

interface NodeIdsCacheKey {
  nodeIdsRef: readonly number[]
  nodeIdsCopy: Int32Array
}

function sameNodeIds(entry: NodeIdsCacheKey, nodeIds: readonly number[]): boolean {
  if (entry.nodeIdsRef === nodeIds) return true
  const copy = entry.nodeIdsCopy
  if (copy.length !== nodeIds.length) return false
  for (let i = 0; i < copy.length; i++) {
    if (copy[i] !== nodeIds[i]) return false
  }
  entry.nodeIdsRef = nodeIds
  return true
}

function hasChunkOverlappingBox(
  chunks: readonly ChunkBlockMeta[],
  dx0: number,
  dy0: number,
  spanX: number,
  spanY: number,
  invDbu: number,
  vx0: number,
  vy0: number,
  vx1: number,
  vy1: number,
  spillUm: number,
): boolean {
  for (let i = 0; i < chunks.length; i++) {
    const m = chunks[i]
    const cx0 = (dx0 + m.cx * spanX) * invDbu
    const cy0 = (dy0 + m.cy * spanY) * invDbu
    const cx1 = (dx0 + (m.cx + 1) * spanX) * invDbu + spillUm
    const cy1 = (dy0 + (m.cy + 1) * spanY) * invDbu + spillUm
    if (cx1 >= vx0 && cx0 <= vx1 && cy1 >= vy0 && cy0 <= vy1) return true
  }
  return false
}

/**
 * Compute chip-size-adaptive zoom blur for cell-chunk passes.
 *
 * - L0 coverage rasters are NEVER blurred (they already merge cells into area-averaged texels;
 *   blurring on top smears module footprints and dilutes small/sparse instances into fog).
 * - Sub-pixel chunks on large dies (`avgCellHeightCssPx < 0.35`, 3+ cell rows per CSS px) also
 *   have no visible row gaps to bridge and render crisp with perceptual visibility boost instead.
 * - Only in the narrow sub-row transition band (`~0.3..1.6 CSS px`, `zoom < 3.0`) does a tight
 *   `<= 1.15 CSS px` Gaussian bridge connect narrow inter-row gaps.
 */
function computeZoomBlur(
  avgCellHeightCssPx: number,
  zoom: number,
  stageMinPx: number,
  blurStrength: number,
): { blurT: number; sigmaCssPx: number; blurMix: number; softEdge: number } {
  const strength = Math.max(0, Math.min(2, blurStrength))
  if (strength <= 0.01) return { blurT: 0, sigmaCssPx: 0, blurMix: 0, softEdge: 0 }
  const zoomT = Math.max(0, Math.min(1, (3.0 - zoom) / 2.0))
  const upperT = Math.max(0, Math.min(1, (1.6 - avgCellHeightCssPx) / 1.1))
  const lowerT = Math.max(0, Math.min(1, (avgCellHeightCssPx - 0.25) / 0.45))
  const t = zoomT * upperT * lowerT
  if (t <= 0.03) return { blurT: 0, sigmaCssPx: 0, blurMix: 0, softEdge: 0 }
  const stageScale = Math.max(1.0, Math.min(1.4, stageMinPx / 900))
  const sigmaCssPx = 1.15 * stageScale * Math.pow(t, 1.05) * strength
  const blurMix = Math.min(0.85, t * Math.min(1.0, strength))
  const softEdge = Math.max(0, Math.min(0.35, (strength - 1.0) * 0.3))
  return { blurT: t, sigmaCssPx, blurMix, softEdge }
}

/**
 * Returns true once zoomed in far enough that individual standard cell outlines are clearly
 * distinguishable for direct cell hover and Shift+drag auto-selection (`avgCellHeightCssPx >= 0.75`).
 */
export function areCellsDistinguishable(
  avgCellHeightUm: number,
  k: number,
  _zoom: number,
  _stageMinPx: number,
  _blurStrength: number,
): boolean {
  if (!(k > 0) || !(avgCellHeightUm > 0)) return false
  const avgCellHeightCssPx = avgCellHeightUm / k
  return avgCellHeightCssPx >= 0.75
}

/**
 * Smoothly adapts highlight dilation & minimum cell pixel size to the layer's cell count
 * and screen density:
 *  - 0.0 for small/moderate/sparse modules (<= 8k cells) so they preserve full vivid punch.
 *  - Smoothly ramps to 1.0 for large high-cell-count modules (20k..100k+ cells) or dense
 *    multi-module frames on huge chips so gaps, macro cutouts, and routing channels stay sharp.
 */
function computeLayerDenseFactor(
  layerCells: number,
  drawnCells: number,
  totalVividCells: number,
  viewportAreaCssPx: number,
): number {
  const effectiveCells = Math.max(layerCells, drawnCells)
  const cellT = effectiveCells <= 8_000
    ? 0
    : Math.min(1, Math.log2(effectiveCells / 8_000) / Math.log2(100_000 / 8_000))
  // Only apply multi-layer frame crowding to layers that are themselves non-small (>= 5k cells),
  // so small/sparse modules painted alongside a huge core still keep full crisp visibility!
  const nonSmallWeight = effectiveCells <= 5_000
    ? 0
    : Math.min(1, (effectiveCells - 5_000) / 10_000)
  const frameT = totalVividCells <= 30_000
    ? 0
    : Math.min(0.85, (Math.log2(totalVividCells / 30_000) / Math.log2(250_000 / 30_000)) * 0.85) * nonSmallWeight
  const packDensity = viewportAreaCssPx > 0 ? drawnCells / viewportAreaCssPx : 0
  const packT = packDensity <= 0.015
    ? 0
    : Math.min(1, (packDensity - 0.015) / 0.085) * nonSmallWeight
  return Math.max(cellT, frameT, packT)
}

function sumLayerNodeCells(store: CellPackStore, nodeIds: readonly number[]): number {
  let total = 0
  for (let i = 0; i < nodeIds.length; i++) {
    const entry = store.treeById.get(nodeIds[i])
    if (entry) total += entry.node.cell_count
  }
  return total
}

export class CellPlacementRenderer {
  private readonly canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private ctx2d: CanvasRenderingContext2D | null = null
  private readonly useWebGl: boolean
  private hasFloatFbo = false

  private progCellAccum: WebGLProgram | null = null
  private progCellDirect: WebGLProgram | null = null
  private progBlur: WebGLProgram | null = null
  private progComposite: WebGLProgram | null = null
  private progCellBorder: WebGLProgram | null = null
  private progCellVt: WebGLProgram | null = null
  private progCellDrive: WebGLProgram | null = null
  private progCellAttrAccum: WebGLProgram | null = null
  private progBlurRgba: WebGLProgram | null = null
  private progHeatmapShade: WebGLProgram | null = null
  private emptyVao: WebGLVertexArrayObject | null = null
  private chunkSliceVao: WebGLVertexArrayObject | null = null
  private multiDrawInstancedExt: WebGLMultiDrawInstancedBaseVertexBaseInstance | null = null
  private mdFirsts = new Int32Array(256)
  private mdCounts = new Int32Array(256).fill(4)
  private mdInstCounts = new Int32Array(256)
  private mdBaseInsts = new Uint32Array(256)
  private drawRunStarts: number[] = []
  private drawRunCounts: number[] = []

  private rawFbo: WebGLFramebuffer | null = null
  private rawTex: WebGLTexture | null = null
  private accumFbo: WebGLFramebuffer | null = null
  private accumTex: WebGLTexture | null = null
  private blurFbo: WebGLFramebuffer | null = null
  private blurTex: WebGLTexture | null = null
  private accumW = 0
  private accumH = 0
  private rgbaRawFbo: WebGLFramebuffer | null = null
  private rgbaRawTex: WebGLTexture | null = null
  private rgbaBlurFbo: WebGLFramebuffer | null = null
  private rgbaBlurTex: WebGLTexture | null = null
  private rgbaAccumFbo: WebGLFramebuffer | null = null
  private rgbaAccumTex: WebGLTexture | null = null
  private rgbaAccumW = 0
  private rgbaAccumH = 0
  private rgbaFboReady = false

  private packId = ''
  private avgCellHeightUm = 1.5
  private sizeTableWUm = new Float32Array(0)
  private sizeTableHUm = new Float32Array(0)
  private sortTileCounts = new Int32Array(0)
  private sortTileOffsets = new Int32Array(0)
  private readonly cellBatches = new Map<string, GpuCellBatch>()
  /** Batch keys resolved during the current `render()`; evicting these would delete VAOs about to be drawn. */
  private readonly frameBatchKeys = new Set<string>()
  private gpuBatchBytes = 0
  private stagingBuf = new ArrayBuffer(65_536 * BATCH_STRIDE_BYTES)
  private stagingF32 = new Float32Array(this.stagingBuf)
  private stagingU32 = new Uint32Array(this.stagingBuf)

  // Uniform locations
  private uCellAccum: Record<string, WebGLUniformLocation | null> = {}
  private uCellDirect: Record<string, WebGLUniformLocation | null> = {}
  private uBlur: Record<string, WebGLUniformLocation | null> = {}
  private uComposite: Record<string, WebGLUniformLocation | null> = {}
  private uCellBorder: Record<string, WebGLUniformLocation | null> = {}
  private uCellVt: Record<string, WebGLUniformLocation | null> = {}
  private uCellDrive: Record<string, WebGLUniformLocation | null> = {}
  private uCellAttrAccum: Record<string, WebGLUniformLocation | null> = {}
  private uBlurRgba: Record<string, WebGLUniformLocation | null> = {}
  private uHeatmapShade: Record<string, WebGLUniformLocation | null> = {}
  private lastRenderStore: CellPackStore | null = null
  private lastRenderParams: CellRenderParams | null = null
  private contextLost = false

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    let glOk = false
    let hadWebGlBinding = false
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      })
      if (gl) {
        hadWebGlBinding = true
        if (gl.isContextLost()) {
          this.contextLost = true
        } else {
          this.hasFloatFbo = Boolean(
            gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'),
          )
          this.gl = gl
          this.initGl(gl)
          glOk = true
        }
      }
    } catch {
      this.gl = null
    }
    this.useWebGl = glOk
    if (!glOk && !hadWebGlBinding) {
      this.ctx2d = canvas.getContext('2d')
    }
  }

  private initGl(gl: WebGL2RenderingContext): void {
    this.multiDrawInstancedExt = gl.getExtension(
      'WEBGL_multi_draw_instanced_base_vertex_base_instance',
    ) as WebGLMultiDrawInstancedBaseVertexBaseInstance | null
    this.progCellAccum = linkProgram(gl, CELL_ACCUM_VS, CELL_ACCUM_FS)
    this.progCellDirect = linkProgram(gl, CELL_DIRECT_VS, CELL_DIRECT_FS)
    this.progBlur = linkProgram(gl, COMPOSITE_VS, BLUR_FS)
    this.progComposite = linkProgram(gl, COMPOSITE_VS, COMPOSITE_FS)
    this.progCellBorder = linkProgram(gl, CELL_BORDER_VS, CELL_BORDER_FS)
    this.progCellVt = linkProgram(gl, CELL_VT_VS, CELL_VT_FS)
    this.progCellDrive = linkProgram(gl, CELL_DRIVE_VS, CELL_VT_FS)
    this.progCellAttrAccum = linkProgram(gl, CELL_ATTR_ACCUM_VS, CELL_ATTR_ACCUM_FS)
    this.progBlurRgba = linkProgram(gl, COMPOSITE_VS, BLUR_RGBA_FS)
    this.progHeatmapShade = linkProgram(gl, COMPOSITE_VS, HEATMAP_SHADE_FS)
    this.emptyVao = gl.createVertexArray()
    this.chunkSliceVao = gl.createVertexArray()
    gl.bindVertexArray(this.chunkSliceVao)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribDivisor(0, 1)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribDivisor(1, 1)
    gl.bindVertexArray(null)
    this.rawFbo = gl.createFramebuffer()
    this.rawTex = gl.createTexture()
    this.accumFbo = gl.createFramebuffer()
    this.accumTex = gl.createTexture()
    this.blurFbo = gl.createFramebuffer()
    this.blurTex = gl.createTexture()

    this.uCellAccum = {
      anchorOffset: gl.getUniformLocation(this.progCellAccum, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progCellAccum, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progCellAccum, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progCellAccum, 'u_invViewport2'),
      minDrawPx: gl.getUniformLocation(this.progCellAccum, 'u_minDrawPx'),
      solidMix: gl.getUniformLocation(this.progCellAccum, 'u_solidMix'),
    }
    this.uCellDirect = {
      anchorOffset: gl.getUniformLocation(this.progCellDirect, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progCellDirect, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progCellDirect, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progCellDirect, 'u_invViewport2'),
      color: gl.getUniformLocation(this.progCellDirect, 'u_color'),
      fillAlpha: gl.getUniformLocation(this.progCellDirect, 'u_fillAlpha'),
      borderColor: gl.getUniformLocation(this.progCellDirect, 'u_borderColor'),
      borderAlpha: gl.getUniformLocation(this.progCellDirect, 'u_borderAlpha'),
      borderPx: gl.getUniformLocation(this.progCellDirect, 'u_borderPx'),
      minBorderSizePx: gl.getUniformLocation(this.progCellDirect, 'u_minBorderSizePx'),
    }
    this.uBlur = {
      srcTex: gl.getUniformLocation(this.progBlur, 'u_srcTex'),
      dir: gl.getUniformLocation(this.progBlur, 'u_dir'),
      halfTaps: gl.getUniformLocation(this.progBlur, 'u_halfTaps'),
      inv2Sig2: gl.getUniformLocation(this.progBlur, 'u_inv2Sig2'),
      maxCoord: gl.getUniformLocation(this.progBlur, 'u_maxCoord'),
    }
    this.uComposite = {
      rawTex: gl.getUniformLocation(this.progComposite, 'u_rawTex'),
      blurTex: gl.getUniformLocation(this.progComposite, 'u_blurTex'),
      color: gl.getUniformLocation(this.progComposite, 'u_color'),
      opacity: gl.getUniformLocation(this.progComposite, 'u_opacity'),
      blurMix: gl.getUniformLocation(this.progComposite, 'u_blurMix'),
      softEdge: gl.getUniformLocation(this.progComposite, 'u_softEdge'),
      outlineEdge: gl.getUniformLocation(this.progComposite, 'u_outlineEdge'),
      rawGamma: gl.getUniformLocation(this.progComposite, 'u_rawGamma'),
      visBoost: gl.getUniformLocation(this.progComposite, 'u_visBoost'),
      vividHighlight: gl.getUniformLocation(this.progComposite, 'u_vividHighlight'),
      vividFloor: gl.getUniformLocation(this.progComposite, 'u_vividFloor'),
      dilatePx: gl.getUniformLocation(this.progComposite, 'u_dilatePx'),
      rimColor: gl.getUniformLocation(this.progComposite, 'u_rimColor'),
      rimAlpha: gl.getUniformLocation(this.progComposite, 'u_rimAlpha'),
      maxCoord: gl.getUniformLocation(this.progComposite, 'u_maxCoord'),
    }
    this.uCellBorder = {
      anchorOffset: gl.getUniformLocation(this.progCellBorder, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progCellBorder, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progCellBorder, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progCellBorder, 'u_invViewport2'),
      color: gl.getUniformLocation(this.progCellBorder, 'u_color'),
      alpha: gl.getUniformLocation(this.progCellBorder, 'u_alpha'),
      borderPx: gl.getUniformLocation(this.progCellBorder, 'u_borderPx'),
      colorScale: gl.getUniformLocation(this.progCellBorder, 'u_colorScale'),
    }
    this.uCellVt = {
      anchorOffset: gl.getUniformLocation(this.progCellVt, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progCellVt, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progCellVt, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progCellVt, 'u_invViewport2'),
      splitLlp: gl.getUniformLocation(this.progCellVt, 'u_splitLlp'),
      focusCode: gl.getUniformLocation(this.progCellVt, 'u_focusCode'),
      filterMode: gl.getUniformLocation(this.progCellVt, 'u_filterMode'),
      opacity: gl.getUniformLocation(this.progCellVt, 'u_opacity'),
      borderPx: gl.getUniformLocation(this.progCellVt, 'u_borderPx'),
    }
    this.uCellDrive = {
      anchorOffset: gl.getUniformLocation(this.progCellDrive, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progCellDrive, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progCellDrive, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progCellDrive, 'u_invViewport2'),
      driveBucket: gl.getUniformLocation(this.progCellDrive, 'u_driveBucket'),
      excludeClock: gl.getUniformLocation(this.progCellDrive, 'u_excludeClock'),
      opacity: gl.getUniformLocation(this.progCellDrive, 'u_opacity'),
      borderPx: gl.getUniformLocation(this.progCellDrive, 'u_borderPx'),
    }
    this.uCellAttrAccum = {
      anchorOffset: gl.getUniformLocation(this.progCellAttrAccum, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(this.progCellAttrAccum, 'u_camScale'),
      viewportPx: gl.getUniformLocation(this.progCellAttrAccum, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(this.progCellAttrAccum, 'u_invViewport2'),
      attrMode: gl.getUniformLocation(this.progCellAttrAccum, 'u_attrMode'),
      splitLlp: gl.getUniformLocation(this.progCellAttrAccum, 'u_splitLlp'),
      focusCode: gl.getUniformLocation(this.progCellAttrAccum, 'u_focusCode'),
      excludeClock: gl.getUniformLocation(this.progCellAttrAccum, 'u_excludeClock'),
    }
    this.uBlurRgba = {
      srcTex: gl.getUniformLocation(this.progBlurRgba, 'u_srcTex'),
      dir: gl.getUniformLocation(this.progBlurRgba, 'u_dir'),
      halfTaps: gl.getUniformLocation(this.progBlurRgba, 'u_halfTaps'),
      inv2Sig2: gl.getUniformLocation(this.progBlurRgba, 'u_inv2Sig2'),
      maxCoord: gl.getUniformLocation(this.progBlurRgba, 'u_maxCoord'),
    }
    this.uHeatmapShade = {
      rawTex: gl.getUniformLocation(this.progHeatmapShade, 'u_rawTex'),
      occBlurTex: gl.getUniformLocation(this.progHeatmapShade, 'u_occBlurTex'),
      attrBlurTex: gl.getUniformLocation(this.progHeatmapShade, 'u_attrBlurTex'),
      mode: gl.getUniformLocation(this.progHeatmapShade, 'u_mode'),
      opacity: gl.getUniformLocation(this.progHeatmapShade, 'u_opacity'),
      vtFocusCode: gl.getUniformLocation(this.progHeatmapShade, 'u_vtFocusCode'),
      vtFilterMode: gl.getUniformLocation(this.progHeatmapShade, 'u_vtFilterMode'),
      vtTargetFrac: gl.getUniformLocation(this.progHeatmapShade, 'u_vtTargetFrac'),
      vtNearFrac: gl.getUniformLocation(this.progHeatmapShade, 'u_vtNearFrac'),
      vtHiFrac: gl.getUniformLocation(this.progHeatmapShade, 'u_vtHiFrac'),
      driveBucket: gl.getUniformLocation(this.progHeatmapShade, 'u_driveBucket'),
      driveMinFrac: gl.getUniformLocation(this.progHeatmapShade, 'u_driveMinFrac'),
      driveScaleLo: gl.getUniformLocation(this.progHeatmapShade, 'u_driveScaleLo'),
      driveScaleHi: gl.getUniformLocation(this.progHeatmapShade, 'u_driveScaleHi'),
      driveLvtCut: gl.getUniformLocation(this.progHeatmapShade, 'u_driveLvtCut'),
      driveDriveCut: gl.getUniformLocation(this.progHeatmapShade, 'u_driveDriveCut'),
    }
  }

  private clearPackResources(): void {
    const gl = this.gl
    if (gl) {
      for (const b of this.cellBatches.values()) {
        gl.deleteVertexArray(b.vao)
        gl.deleteBuffer(b.buf)
      }
    }
    this.cellBatches.clear()
    this.gpuBatchBytes = 0
    this.packId = ''
  }

  dispose(): void {
    this.clearPackResources()
    const gl = this.gl
    if (gl) {
      if (this.rawTex) gl.deleteTexture(this.rawTex)
      if (this.rawFbo) gl.deleteFramebuffer(this.rawFbo)
      if (this.accumTex) gl.deleteTexture(this.accumTex)
      if (this.accumFbo) gl.deleteFramebuffer(this.accumFbo)
      if (this.blurTex) gl.deleteTexture(this.blurTex)
      if (this.blurFbo) gl.deleteFramebuffer(this.blurFbo)
      if (this.rgbaRawTex) gl.deleteTexture(this.rgbaRawTex)
      if (this.rgbaRawFbo) gl.deleteFramebuffer(this.rgbaRawFbo)
      if (this.rgbaBlurTex) gl.deleteTexture(this.rgbaBlurTex)
      if (this.rgbaBlurFbo) gl.deleteFramebuffer(this.rgbaBlurFbo)
      if (this.rgbaAccumTex) gl.deleteTexture(this.rgbaAccumTex)
      if (this.rgbaAccumFbo) gl.deleteFramebuffer(this.rgbaAccumFbo)
      if (this.emptyVao) gl.deleteVertexArray(this.emptyVao)
      if (this.chunkSliceVao) gl.deleteVertexArray(this.chunkSliceVao)
      if (this.progCellAccum) gl.deleteProgram(this.progCellAccum)
      if (this.progCellDirect) gl.deleteProgram(this.progCellDirect)
      if (this.progBlur) gl.deleteProgram(this.progBlur)
      if (this.progComposite) gl.deleteProgram(this.progComposite)
      if (this.progCellBorder) gl.deleteProgram(this.progCellBorder)
      if (this.progCellVt) gl.deleteProgram(this.progCellVt)
      if (this.progCellDrive) gl.deleteProgram(this.progCellDrive)
      if (this.progCellAttrAccum) gl.deleteProgram(this.progCellAttrAccum)
      if (this.progBlurRgba) gl.deleteProgram(this.progBlurRgba)
      if (this.progHeatmapShade) gl.deleteProgram(this.progHeatmapShade)
      loseGlContextSafely(gl)
    }
    try {
      this.canvas.width = 0
      this.canvas.height = 0
    } catch { /* ignore */ }
    this.gl = null
    this.ctx2d = null
    this.contextLost = true
    this.lastRenderStore = null
    this.lastRenderParams = null
  }

  /** Synchronously re-render the last frame into the backbuffer (used right before canvas snapshot readback). */
  redrawLast(): void {
    if (this.lastRenderParams) {
      this.render(this.lastRenderStore, this.lastRenderParams)
    }
  }

  /**
   * Direct GPU-only camera redraw bypassing React reconciliation during active wheel-zoom / pan bursts.
   * Updates only camera uniforms and executes GPU instanced draws straight from resident VRAM VBOs.
   */
  redrawWithCamera(
    vbX: number,
    vbY: number,
    vbW: number,
    vbH: number,
    k: number,
    zoom: number,
    deferChunkFetch = true,
  ): CellRenderMode | null {
    if (!this.lastRenderParams || !this.lastRenderStore) return null
    return this.render(this.lastRenderStore, {
      ...this.lastRenderParams,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom,
      deferChunkFetch,
    })
  }

  private syncPack(index: CellPackIndex): void {
    if (this.packId === index.pack_id) return
    this.clearPackResources()
    this.packId = index.pack_id

    // Estimate median/average cell height and precompute flat µm size tables for the VBO hot loop
    const sizes = index.size_table_dbu
    const invDbu = 1 / index.dbu
    const wArr = new Float32Array(sizes.length)
    const hArr = new Float32Array(sizes.length)
    if (sizes.length > 0) {
      let sumH = 0
      for (let i = 0; i < sizes.length; i++) {
        const s = sizes[i]
        wArr[i] = s[0] * invDbu
        hArr[i] = s[1] * invDbu
        sumH += s[1]
      }
      this.avgCellHeightUm = Math.max(0.05, (sumH / sizes.length) * invDbu)
    } else {
      this.avgCellHeightUm = 1.5
    }
    this.sizeTableWUm = wArr
    this.sizeTableHUm = hArr
  }

  private ensureAccumTarget(gl: WebGL2RenderingContext, fbW: number, fbH: number): void {
    if (this.accumW === fbW && this.accumH === fbH) return
    this.accumW = fbW
    this.accumH = fbH
    const internalFmt = this.hasFloatFbo ? gl.R16F : gl.R8
    const pixelType = this.hasFloatFbo ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE
    for (const [tex, fbo] of [
      [this.rawTex, this.rawFbo],
      [this.accumTex, this.accumFbo],
      [this.blurTex, this.blurFbo],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, fbW, fbH, 0, gl.RED, pixelType, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)
  }

  private ensureRgbaAccumTarget(gl: WebGL2RenderingContext, fbW: number, fbH: number): boolean {
    if (!this.hasFloatFbo) return false
    if (this.rgbaAccumW === fbW && this.rgbaAccumH === fbH && this.rgbaRawTex) {
      return this.rgbaFboReady
    }
    this.rgbaAccumW = fbW
    this.rgbaAccumH = fbH
    if (!this.rgbaRawFbo) this.rgbaRawFbo = gl.createFramebuffer()
    if (!this.rgbaRawTex) this.rgbaRawTex = gl.createTexture()
    if (!this.rgbaBlurFbo) this.rgbaBlurFbo = gl.createFramebuffer()
    if (!this.rgbaBlurTex) this.rgbaBlurTex = gl.createTexture()
    if (!this.rgbaAccumFbo) this.rgbaAccumFbo = gl.createFramebuffer()
    if (!this.rgbaAccumTex) this.rgbaAccumTex = gl.createTexture()
    let ok = true
    for (const [tex, fbo] of [
      [this.rgbaRawTex, this.rgbaRawFbo],
      [this.rgbaBlurTex, this.rgbaBlurFbo],
      [this.rgbaAccumTex, this.rgbaAccumFbo],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, fbW, fbH, 0, gl.RGBA, gl.HALF_FLOAT, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) ok = false
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)
    this.rgbaFboReady = ok
    return ok
  }

  private ensureStagingCapacity(cellsNeeded: number): void {
    const bytesNeeded = cellsNeeded * BATCH_STRIDE_BYTES
    if (this.stagingBuf.byteLength >= bytesNeeded) return
    let nextBytes = Math.max(this.stagingBuf.byteLength, 65_536 * BATCH_STRIDE_BYTES)
    while (nextBytes < bytesNeeded) nextBytes *= 2
    this.stagingBuf = new ArrayBuffer(nextBytes)
    this.stagingF32 = new Float32Array(this.stagingBuf)
    this.stagingU32 = new Uint32Array(this.stagingBuf)
  }

  private evictOldBatches(gl: WebGL2RenderingContext): void {
    if (this.cellBatches.size <= MAX_GPU_BATCHES && this.gpuBatchBytes <= MAX_GPU_BATCH_BYTES) return
    for (const [k, old] of this.cellBatches) {
      if (this.frameBatchKeys.has(k)) continue
      this.cellBatches.delete(k)
      this.gpuBatchBytes -= old.bytes
      gl.deleteVertexArray(old.vao)
      gl.deleteBuffer(old.buf)
      if (this.cellBatches.size <= MAX_GPU_BATCHES && this.gpuBatchBytes <= MAX_GPU_BATCH_BYTES * 0.8) break
    }
  }

  /**
   * Build or reuse a single origin-anchored retained GPU batch VBO covering an overscanned viewport.
   * Inside the overscanned box, pan/zoom frames perform ZERO chunk lookups, ZERO CPU cell loops,
   * and issue ONE `gl.drawArraysInstanced` call per layer instead of thousands of per-chunk draw calls.
   */
  private resolveCellBatch(
    gl: WebGL2RenderingContext,
    store: CellPackStore,
    opts: {
      cacheKey: string
      nodeIds: readonly number[]
      vx0: number
      vy0: number
      vx1: number
      vy1: number
      vbW: number
      vbH: number
      maxCells: number
      maxChunks: number
      kindMask: number
      requireAttrs: boolean
      deferChunkFetch: boolean
      onDataReady: () => void
      onDeferred: () => void
    },
  ): { batch: GpuCellBatch; vpHasMissing: boolean; estimatedCells: number; estimatedChunks: number } | null {
    const {
      cacheKey,
      nodeIds,
      vx0,
      vy0,
      vx1,
      vy1,
      vbW,
      vbH,
      maxCells,
      maxChunks,
      kindMask,
      requireAttrs,
      deferChunkFetch,
      onDataReady,
      onDeferred,
    } = opts
    this.frameBatchKeys.add(cacheKey)
    const index = store.index
    const [dx0, dy0, dx1, dy1] = index.die_bbox_dbu
    const [spanX, spanY] = index.chunk_span_dbu
    const invDbu = 1 / index.dbu
    const dieX0Um = dx0 * invDbu
    const dieY0Um = dy0 * invDbu
    const dieX1Um = dx1 * invDbu
    const dieY1Um = dy1 * invDbu
    const curVbSpan = Math.max(vbW, vbH)
    const decodeRev = store.chunkDecodeRev

    const existing = this.cellBatches.get(cacheKey)
    const existingMatchesSpec = Boolean(
      existing
      && existing.kindMask === kindMask
      && existing.requireAttrs === requireAttrs
      && sameNodeIds(existing, nodeIds),
    )
    const existingCoversViewport = Boolean(
      existing
      && vx0 >= existing.overscanBox[0]
      && vx1 <= existing.overscanBox[2]
      && vy0 >= existing.overscanBox[1]
      && vy1 <= existing.overscanBox[3],
    )
    const existingIsFullDie = Boolean(existing && existing.overscanBox[0] <= -1e11)
    const existingGeomReusable = Boolean(
      existingMatchesSpec
      && existingCoversViewport
      && (existingIsFullDie || existing!.count <= 120_000 || curVbSpan >= existing!.builtVbSpan * 0.25),
    )

    // Avoid O(N^2) full-VBO rebuilds while parts are still streaming in:
    //  1) If none of THIS layer's missing chunks arrived yet, keep reusing the VBO (0 ms).
    //  2) While `store.hasPendingLoads` is true and this layer already rendered cells, coalesce
    //     intermediate VBO rebuilds to >= 450 ms or >= +45% (+250k) newly decoded cells, then
    //     immediately perform the final full build as soon as all missing chunks arrive or streaming settles.
    let deferStreamingRebuild = false
    let skipBecauseNoNewChunks = false
    let existingHasUnfetched = false
    if (existing && existingGeomReusable && existing.hasMissing && existing.chunkDecodeRev !== decodeRev) {
      const mList = existing.missingChunks
      let newlyReadyCells = 0
      let stillMissing = 0
      for (let i = 0; i < mList.length; i++) {
        const m = mList[i]
        const dec = store.peekChunk(m.key)
        if (dec && (!requireAttrs || dec.attrs)) {
          newlyReadyCells += dec.cellCount
        } else {
          stillMissing += 1
          if (!existingHasUnfetched && !store.isChunkInflight(m.key)) {
            existingHasUnfetched = true
          }
        }
      }
      if (newlyReadyCells === 0) {
        skipBecauseNoNewChunks = true
        existing.chunkDecodeRev = decodeRev
      } else if (existing.count > 0 && stillMissing > 0 && store.hasPendingLoads) {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const elapsed = nowMs - existing.builtAtMs
        const growthThreshold = Math.max(250_000, Math.floor(existing.count * 0.45))
        if (elapsed < 450 && newlyReadyCells < growthThreshold) {
          deferStreamingRebuild = true
        }
      }
    }

    // Prefer reusing the retained full-die GPU VBO (spatial tile culling in drawBatchVisible
    // skips off-screen chunks on GPU in 0.01 ms with zero CPU VBO rebuilds during pan or zoom!).
    const reuseExisting = existingMatchesSpec && (
      (existingGeomReusable && (!existing!.hasMissing || existing!.chunkDecodeRev === decodeRev || skipBecauseNoNewChunks || deferStreamingRebuild))
      || (deferChunkFetch && existing!.count > 0)
    )
    if (existing && reuseExisting) {
      this.cellBatches.delete(cacheKey)
      this.cellBatches.set(cacheKey, existing)
      let vpHasMissing = false
      if (existing.hasMissing && existing.missingChunks.length > 0) {
        if (deferChunkFetch) {
          onDeferred()
        } else if (deferStreamingRebuild || skipBecauseNoNewChunks) {
          if (existingHasUnfetched) store.ensureVisibleChunks(existing.missingChunks, onDataReady)
          else store.registerChunkReadyListener(onDataReady)
        } else {
          store.ensureVisibleChunks(existing.missingChunks, onDataReady)
        }
        const spillUm = Math.max(20, this.avgCellHeightUm * 20)
        vpHasMissing = hasChunkOverlappingBox(
          existing.missingChunks,
          dx0,
          dy0,
          spanX,
          spanY,
          invDbu,
          vx0,
          vy0,
          vx1,
          vy1,
          spillUm,
        )
      } else if (deferChunkFetch && (!existingCoversViewport || existing.chunkDecodeRev !== decodeRev)) {
        onDeferred()
      }
      return {
        batch: existing,
        vpHasMissing,
        estimatedCells: existing.builtVpCells,
        estimatedChunks: existing.builtVpChunks,
      }
    }

    let chosenRes: { metas: ChunkBlockMeta[]; totalCells: number } | null = null
    let ox0 = vx0
    let oy0 = vy0
    let ox1 = vx1
    let oy1 = vy1
    let isFullDieBatch = false
    const fullDieRes = store.visibleChunksForNodesCapped(nodeIds, dieX0Um - 1, dieY0Um - 1, dieX1Um + 1, dieY1Um + 1, maxCells, maxChunks)
    if (fullDieRes) {
      chosenRes = fullDieRes
      ox0 = -1e12
      oy0 = -1e12
      ox1 = 1e12
      oy1 = 1e12
      isFullDieBatch = true
    } else {
      const vpRes = store.visibleChunksForNodesCapped(nodeIds, vx0, vy0, vx1, vy1, maxCells, maxChunks)
      if (!vpRes) return null
      chosenRes = vpRes
      const padFrac = vpRes.totalCells <= 400_000 ? 0.65 : 0.30
      const candOx0 = vx0 - vbW * padFrac
      const candOx1 = vx1 + vbW * padFrac
      const candOy0 = vy0 - vbH * padFrac
      const candOy1 = vy1 + vbH * padFrac
      const osRes = store.visibleChunksForNodesCapped(
        nodeIds,
        candOx0,
        candOy0,
        candOx1,
        candOy1,
        maxCells,
        maxChunks,
      )
      if (osRes) {
        chosenRes = osRes
        ox0 = candOx0
        oy0 = candOy0
        ox1 = candOx1
        oy1 = candOy1
      }
    }

    const visMetas = chosenRes.metas
    let decoded: DecodedChunkBlock[] = []
    const missing: ChunkBlockMeta[] = []
    let maxDecodedCells = 0
    for (let i = 0; i < visMetas.length; i++) {
      const m = visMetas[i]
      const dec = store.peekChunk(m.key)
      if (dec && (!requireAttrs || dec.attrs)) {
        decoded.push(dec)
        maxDecodedCells += dec.cellCount
      } else {
        missing.push(m)
      }
    }
    if (missing.length > 0) {
      if (deferChunkFetch) onDeferred()
      else store.ensureVisibleChunks(missing, onDataReady)
    }

    // Sort decoded chunks in row-major grid order (cy, cx) so spatially adjacent chunks sit in
    // contiguous VBO byte ranges; coalescing per-(node, cx, cy) chunks into the gx×gy tile grid
    // lets drawBatchVisible cull in O(1) tile bounds (typically 1-4 tiles at deep zoom) instead of
    // scanning tens of thousands of per-node chunk AABBs.
    const gx = Math.max(1, index.chunk_grid[0])
    const gy = Math.max(1, index.chunk_grid[1])
    let useTileGrid = gx > 0 && gy > 0 && gx * gy <= 65_536 && spanX > 0 && spanY > 0
    if (useTileGrid) {
      for (let ci = 0; ci < decoded.length; ci++) {
        const ch = decoded[ci]
        if (ch.cx < 0 || ch.cx >= gx || ch.cy < 0 || ch.cy >= gy) {
          useTileGrid = false
          break
        }
      }
    }

    const tileCount = useTileGrid ? gx * gy : 0
    if (decoded.length > 1) {
      if (useTileGrid && decoded.length >= 64) {
        // O(M + tileCount) linear counting sort avoids O(M log M) JS comparator overhead on 30k+ chunks
        if (this.sortTileCounts.length < tileCount) {
          this.sortTileCounts = new Int32Array(tileCount)
          this.sortTileOffsets = new Int32Array(tileCount)
        }
        const counts = this.sortTileCounts
        const offsets = this.sortTileOffsets
        counts.fill(0, 0, tileCount)
        for (let ci = 0; ci < decoded.length; ci++) {
          const ch = decoded[ci]
          counts[ch.cy * gx + ch.cx] += 1
        }
        let acc = 0
        for (let ti = 0; ti < tileCount; ti++) {
          offsets[ti] = acc
          acc += counts[ti]
        }
        const sorted = new Array<DecodedChunkBlock>(decoded.length)
        for (let ci = 0; ci < decoded.length; ci++) {
          const ch = decoded[ci]
          const ti = ch.cy * gx + ch.cx
          sorted[offsets[ti]++] = ch
        }
        decoded = sorted
      } else {
        decoded.sort((a, b) => (a.cy * gx + a.cx) - (b.cy * gx + b.cx))
      }
    }

    // Anchor at die origin for full-die VBOs (nanometer-accurate in Float32 across 20mm+ dies) or viewport origin
    const anchorX = isFullDieBatch ? dieX0Um : vx0
    const anchorY = isFullDieBatch ? dieY0Um : vy1
    this.ensureStagingCapacity(Math.max(1, maxDecodedCells))
    const f32 = this.stagingF32
    const u32 = this.stagingU32
    const sizeWUm = this.sizeTableWUm
    const sizeHUm = this.sizeTableHUm
    const sizeTableLen = sizeWUm.length
    const qUm = index.pos_quantum_dbu * invDbu
    const hasCellKinds = store.hasCellKinds
    const allKinds = !hasCellKinds || (kindMask & 7) === 7

    const tileOriginX = dx0 * invDbu
    const tileOriginY = dy0 * invDbu
    const tileStepX = spanX * invDbu
    const tileStepY = spanY * invDbu
    const tileStarts = useTileGrid ? new Int32Array(tileCount) : new Int32Array(0)
    const tileCounts = useTileGrid ? new Int32Array(tileCount) : new Int32Array(0)
    const tileBounds = useTileGrid ? new Float32Array(tileCount * 4) : new Float32Array(0)
    let nonEmptyTiles = 0
    let singleTileIdx = -1
    let tileNegSpillX = 0
    let tilePosSpillX = 0
    let tileNegSpillY = 0
    let tilePosSpillY = 0

    const spanBounds = useTileGrid ? new Float32Array(0) : new Float32Array(decoded.length * 4)
    const spanStarts = useTileGrid ? new Int32Array(0) : new Int32Array(decoded.length)
    const spanCounts = useTileGrid ? new Int32Array(0) : new Int32Array(decoded.length)
    let spanLen = 0
    let outCount = 0
    let wOff = 0
    for (let ci = 0; ci < decoded.length; ci++) {
      const ch = decoded[ci]
      const origX = (dx0 + ch.cx * spanX) * invDbu
      const origY = (dy0 + ch.cy * spanY) * invDbu
      const xs = ch.xs
      const ys = ch.ys
      const sids = ch.sizeIdx
      const attrs = ch.attrs
      const n = ch.cellCount
      const chunkStart = outCount
      let bMinX = Infinity
      let bMinY = Infinity
      let bMaxX = -Infinity
      let bMaxY = -Infinity
      for (let i = 0; i < n; i++) {
        const rawSid = sids[i]
        let kind = 0
        let sid = rawSid
        if (hasCellKinds) {
          kind = (rawSid >> 14) & 3
          if (!allKinds && ((kindMask >> kind) & 1) === 0) continue
          sid = rawSid & 0x3fff
        }
        if (sid >= sizeTableLen) continue
        const cx0 = origX + xs[i] * qUm
        const cy0 = origY + ys[i] * qUm
        const cw = sizeWUm[sid]
        const chUm = sizeHUm[sid]
        if (!isFullDieBatch && (cx0 + cw < ox0 || cx0 > ox1 || cy0 + chUm < oy0 || cy0 > oy1)) continue
        const cx1 = cx0 + cw
        const cy1 = cy0 + chUm
        if (cx0 < bMinX) bMinX = cx0
        if (cy0 < bMinY) bMinY = cy0
        if (cx1 > bMaxX) bMaxX = cx1
        if (cy1 > bMaxY) bMaxY = cy1
        f32[wOff] = cx0 - anchorX
        f32[wOff + 1] = cy0 - anchorY
        f32[wOff + 2] = cw
        f32[wOff + 3] = chUm
        u32[wOff + 4] = ((attrs ? attrs[i] : 0) & 0xff) | (kind << 8)
        wOff += BATCH_STRIDE_WORDS
        outCount += 1
      }
      if (outCount > chunkStart) {
        const added = outCount - chunkStart
        if (useTileGrid) {
          const ti = ch.cy * gx + ch.cx
          const tbo = ti * 4
          if (tileCounts[ti] === 0) {
            tileStarts[ti] = chunkStart
            tileCounts[ti] = added
            tileBounds[tbo] = bMinX
            tileBounds[tbo + 1] = bMinY
            tileBounds[tbo + 2] = bMaxX
            tileBounds[tbo + 3] = bMaxY
            nonEmptyTiles += 1
            singleTileIdx = ti
          } else {
            tileCounts[ti] += added
            if (bMinX < tileBounds[tbo]) tileBounds[tbo] = bMinX
            if (bMinY < tileBounds[tbo + 1]) tileBounds[tbo + 1] = bMinY
            if (bMaxX > tileBounds[tbo + 2]) tileBounds[tbo + 2] = bMaxX
            if (bMaxY > tileBounds[tbo + 3]) tileBounds[tbo + 3] = bMaxY
          }
          const nomX0 = tileOriginX + ch.cx * tileStepX
          const nomX1 = nomX0 + tileStepX
          const nomY0 = tileOriginY + ch.cy * tileStepY
          const nomY1 = nomY0 + tileStepY
          if (nomX0 - bMinX > tileNegSpillX) tileNegSpillX = nomX0 - bMinX
          if (bMaxX - nomX1 > tilePosSpillX) tilePosSpillX = bMaxX - nomX1
          if (nomY0 - bMinY > tileNegSpillY) tileNegSpillY = nomY0 - bMinY
          if (bMaxY - nomY1 > tilePosSpillY) tilePosSpillY = bMaxY - nomY1
        } else {
          const bo = spanLen * 4
          spanBounds[bo] = bMinX
          spanBounds[bo + 1] = bMinY
          spanBounds[bo + 2] = bMaxX
          spanBounds[bo + 3] = bMaxY
          spanStarts[spanLen] = chunkStart
          spanCounts[spanLen] = added
          spanLen += 1
        }
      }
    }

    const byteLen = outCount * BATCH_STRIDE_BYTES
    let vao: WebGLVertexArrayObject
    let buf: WebGLBuffer
    if (existing) {
      vao = existing.vao
      buf = existing.buf
      this.gpuBatchBytes -= existing.bytes
      this.cellBatches.delete(cacheKey)
    } else {
      vao = gl.createVertexArray()!
      buf = gl.createBuffer()!
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, BATCH_STRIDE_BYTES, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, BATCH_STRIDE_BYTES, 16)
      gl.vertexAttribDivisor(1, 1)
      gl.bindVertexArray(null)
    }

    if (outCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(this.stagingBuf, 0, byteLen), gl.STATIC_DRAW)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
    }

    const batch: GpuCellBatch = {
      vao,
      buf,
      count: outCount,
      bytes: byteLen,
      builtVpCells: chosenRes.totalCells,
      builtVpChunks: chosenRes.metas.length,
      anchorX,
      anchorY,
      overscanBox: [ox0, oy0, ox1, oy1],
      builtVbSpan: curVbSpan,
      kindMask,
      requireAttrs,
      nodeIdsRef: nodeIds,
      nodeIdsCopy: existing && sameNodeIds(existing, nodeIds) ? existing.nodeIdsCopy : Int32Array.from(nodeIds),
      chunkDecodeRev: decodeRev,
      builtAtMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      missingChunks: missing,
      hasMissing: missing.length > 0,
      useTileGrid,
      tileGridW: gx,
      tileGridH: gy,
      tileOriginX,
      tileOriginY,
      tileStepX,
      tileStepY,
      tileNegSpillX,
      tilePosSpillX,
      tileNegSpillY,
      tilePosSpillY,
      tileStarts,
      tileCounts,
      tileBounds,
      nonEmptyTiles,
      singleTileIdx,
      chunkSpanBounds: spanBounds,
      chunkSpanStarts: spanStarts,
      chunkSpanCounts: spanCounts,
      chunkSpanLen: spanLen,
    }
    this.cellBatches.set(cacheKey, batch)
    this.gpuBatchBytes += byteLen
    this.evictOldBatches(gl)

    const spillUm = Math.max(20, this.avgCellHeightUm * 20)
    const vpHasMissing = missing.length > 0 && hasChunkOverlappingBox(
      missing,
      dx0,
      dy0,
      spanX,
      spanY,
      invDbu,
      vx0,
      vy0,
      vx1,
      vy1,
      spillUm,
    )
    return {
      batch,
      vpHasMissing,
      estimatedCells: chosenRes.totalCells,
      estimatedChunks: chosenRes.metas.length,
    }
  }

  private resolveDeepCellBatch(
    gl: WebGL2RenderingContext,
    store: CellPackStore,
    nameStore: CellNamePackStore,
    opts: {
      cacheKey: string
      deepPaths: readonly string[]
      vx0: number
      vy0: number
      vx1: number
      vy1: number
      avgCellHeightCssPx: number
      kindMask: number
      deferChunkFetch: boolean
      onDataReady: () => void
      onDeferred: () => void
    },
  ): { batch: GpuCellBatch; vpHasMissing: boolean; estimatedCells: number; estimatedChunks: number } | null {
    const {
      cacheKey,
      deepPaths,
      vx0,
      vy0,
      vx1,
      vy1,
      avgCellHeightCssPx,
      kindMask,
      deferChunkFetch,
      onDataReady,
      onDeferred,
    } = opts
    if (!deepPaths.length) return null
    this.frameBatchKeys.add(cacheKey)

    const loadedSets: DeepModuleCellPoints[] = []
    let anyMissingDeep = false
    for (let i = 0; i < deepPaths.length; i++) {
      const dp = deepPaths[i]
      const cached = nameStore.getDeepModuleCells(dp)
      if (cached) {
        if (cached.count > 0) loadedSets.push(cached)
      } else {
        anyMissingDeep = true
        if (deferChunkFetch) onDeferred()
        else nameStore.ensureDeepModuleCells(dp, onDataReady)
      }
    }

    const wantExactBoxes = avgCellHeightCssPx >= 1.1
    const decodeRev = store.chunkDecodeRev
    const deepRev = nameStore.deepModuleRev
    const sig = deepPaths.join('\0')
    const existing = this.cellBatches.get(cacheKey)
    const exactFresh = !wantExactBoxes || (Boolean(existing?.deepExactMode) && existing?.chunkDecodeRev === decodeRev)
    if (
      existing
      && existing.deepSignature === sig
      && existing.kindMask === kindMask
      && existing.deepRev === deepRev
      && exactFresh
      && (!existing.hasMissing || !wantExactBoxes)
    ) {
      this.cellBatches.delete(cacheKey)
      this.cellBatches.set(cacheKey, existing)
      return {
        batch: existing,
        vpHasMissing: anyMissingDeep,
        estimatedCells: existing.count,
        estimatedChunks: loadedSets.length,
      }
    }

    if (!loadedSets.length) return null

    const [dx0, dy0, dx1, dy1] = nameStore.index.die_bbox_um
    const dieW = Math.max(dx1 - dx0, 1e-6)
    const dieH = Math.max(dy1 - dy0, 1e-6)
    const qStepX = dieW / 65535
    const qStepY = dieH / 65535
    const tolUm = Math.max(0.25, Math.hypot(qStepX, qStepY) * 1.8)
    const avgH = Math.max(0.15, store.avgCellHeightUm)
    const allKinds = (kindMask & 7) === 7

    // When zoomed in to individual cells, ensure overlapping ancestor `cell_pack` chunks are fetched
    // so every deep-module cell snaps to its exact `(llx, lly, width, height)` even if cellOutline is OFF.
    let missingExactChunks: ChunkBlockMeta[] = []
    const ancestorNodeSets: (ReadonlySet<number> | null)[] = loadedSets.map(ds => {
      const ancIds = store.findDeepestAncestorNodeIds(ds.path)
      return ancIds && ancIds.length > 0 ? new Set<number>(ancIds) : null
    })
    if (wantExactBoxes) {
      const seenMissing = new Set<string>()
      for (let si = 0; si < loadedSets.length; si++) {
        const ds = loadedSets[si]
        const [bx0, by0, bx1, by1] = ds.bboxUm
        if (bx1 < vx0 || bx0 > vx1 || by1 < vy0 || by0 > vy1) continue
        const ancIds = store.findDeepestAncestorNodeIds(ds.path)
        if (!ancIds || !ancIds.length) continue
        const qx0 = Math.max(vx0, bx0 - avgH * 4)
        const qy0 = Math.max(vy0, by0 - avgH * 4)
        const qx1 = Math.min(vx1, bx1 + avgH * 4)
        const qy1 = Math.min(vy1, by1 + avgH * 4)
        const res = store.visibleChunksForNodesCapped(ancIds, qx0, qy0, qx1, qy1, 500_000, 128)
        if (!res) continue
        for (let mi = 0; mi < res.metas.length; mi++) {
          const m = res.metas[mi]
          if (!store.getChunk(m.key) && !seenMissing.has(m.key)) {
            seenMissing.add(m.key)
            missingExactChunks.push(m)
          }
        }
      }
      if (missingExactChunks.length > 0) {
        if (deferChunkFetch) onDeferred()
        else store.ensureVisibleChunks(missingExactChunks, onDataReady)
      }
    }

    let totalCap = 0
    for (let i = 0; i < loadedSets.length; i++) totalCap += loadedSets[i].count
    this.ensureStagingCapacity(Math.max(1, totalCap))
    const f32 = this.stagingF32
    const u32 = this.stagingU32
    const anchorX = dx0
    const anchorY = dy0
    const tmpRect = new Float64Array(4)

    const spanBounds = new Float32Array(loadedSets.length * 4)
    const spanStarts = new Int32Array(loadedSets.length)
    const spanCounts = new Int32Array(loadedSets.length)
    let spanLen = 0
    let outCount = 0
    let wOff = 0

    for (let si = 0; si < loadedSets.length; si++) {
      const ds = loadedSets[si]
      const ancSet = ancestorNodeSets[si]
      const xq = ds.xq
      const yq = ds.yq
      const kinds = ds.kinds
      const n = ds.count
      const start = outCount
      let bMinX = Infinity
      let bMinY = Infinity
      let bMaxX = -Infinity
      let bMaxY = -Infinity

      for (let i = 0; i < n; i++) {
        const kCode = kinds[i] & 3
        if (!allKinds && ((kindMask >> kCode) & 1) === 0) continue
        let cx0 = dx0 + (xq[i] / 65535) * dieW
        let cy0 = dy0 + (yq[i] / 65535) * dieH
        let cw = kCode === 1 ? avgH * 2.4 : (kCode === 2 ? avgH * 1.9 : avgH * 1.15)
        let chUm = avgH

        if (wantExactBoxes && store.findCellBoxNearOrigin(cx0, cy0, tolUm, kCode, tmpRect, ancSet)) {
          cx0 = tmpRect[0]
          cy0 = tmpRect[1]
          cw = tmpRect[2]
          chUm = tmpRect[3]
        }

        const cx1 = cx0 + cw
        const cy1 = cy0 + chUm
        if (cx0 < bMinX) bMinX = cx0
        if (cy0 < bMinY) bMinY = cy0
        if (cx1 > bMaxX) bMaxX = cx1
        if (cy1 > bMaxY) bMaxY = cy1
        f32[wOff] = cx0 - anchorX
        f32[wOff + 1] = cy0 - anchorY
        f32[wOff + 2] = cw
        f32[wOff + 3] = chUm
        u32[wOff + 4] = kCode << 8
        wOff += BATCH_STRIDE_WORDS
        outCount += 1
      }

      if (outCount > start) {
        const bo = spanLen * 4
        spanBounds[bo] = bMinX
        spanBounds[bo + 1] = bMinY
        spanBounds[bo + 2] = bMaxX
        spanBounds[bo + 3] = bMaxY
        spanStarts[spanLen] = start
        spanCounts[spanLen] = outCount - start
        spanLen += 1
      }
    }

    const byteLen = outCount * BATCH_STRIDE_BYTES
    let vao: WebGLVertexArrayObject
    let buf: WebGLBuffer
    if (existing) {
      vao = existing.vao
      buf = existing.buf
      this.gpuBatchBytes -= existing.bytes
      this.cellBatches.delete(cacheKey)
    } else {
      vao = gl.createVertexArray()!
      buf = gl.createBuffer()!
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, BATCH_STRIDE_BYTES, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, BATCH_STRIDE_BYTES, 16)
      gl.vertexAttribDivisor(1, 1)
      gl.bindVertexArray(null)
    }

    if (outCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(this.stagingBuf, 0, byteLen), gl.STATIC_DRAW)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
    }

    const batch: GpuCellBatch = {
      vao,
      buf,
      count: outCount,
      bytes: byteLen,
      builtVpCells: outCount,
      builtVpChunks: loadedSets.length,
      anchorX,
      anchorY,
      overscanBox: [-1e12, -1e12, 1e12, 1e12],
      builtVbSpan: 0,
      kindMask,
      requireAttrs: false,
      nodeIdsRef: [],
      nodeIdsCopy: new Int32Array(0),
      chunkDecodeRev: decodeRev,
      builtAtMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      missingChunks: missingExactChunks,
      hasMissing: missingExactChunks.length > 0 || anyMissingDeep,
      deepSignature: sig,
      deepRev,
      deepExactMode: wantExactBoxes,
      useTileGrid: false,
      tileGridW: 0,
      tileGridH: 0,
      tileOriginX: 0,
      tileOriginY: 0,
      tileStepX: 0,
      tileStepY: 0,
      tileNegSpillX: 0,
      tilePosSpillX: 0,
      tileNegSpillY: 0,
      tilePosSpillY: 0,
      tileStarts: new Int32Array(0),
      tileCounts: new Int32Array(0),
      tileBounds: new Float32Array(0),
      nonEmptyTiles: 0,
      singleTileIdx: -1,
      chunkSpanBounds: spanBounds,
      chunkSpanStarts: spanStarts,
      chunkSpanCounts: spanCounts,
      chunkSpanLen: spanLen,
    }
    this.cellBatches.set(cacheKey, batch)
    this.gpuBatchBytes += byteLen
    this.evictOldBatches(gl)

    return {
      batch,
      vpHasMissing: anyMissingDeep || missingExactChunks.length > 0,
      estimatedCells: outCount,
      estimatedChunks: loadedSets.length,
    }
  }

  private ensureMultiDrawCapacity(runLen: number): void {
    if (runLen <= this.mdFirsts.length) return
    let cap = this.mdFirsts.length
    while (cap < runLen) cap <<= 1
    this.mdFirsts = new Int32Array(cap)
    this.mdCounts = new Int32Array(cap).fill(4)
    this.mdInstCounts = new Int32Array(cap)
    this.mdBaseInsts = new Uint32Array(cap)
  }

  /**
   * Draw only the VBO instance ranges belonging to tiles/chunks overlapping `[vx0..vx1, vy0..vy1]`.
   * Coalesced grid tiles let deep zoom index only 1-4 tiles in O(1) and merge adjacent row tiles
   * into 1-2 contiguous runs drawn via single-call `WEBGL_multi_draw_instanced_base_vertex_base_instance`
   * (or `chunkSliceVao` fallback) with ZERO CPU VBO rebuilds and ZERO uploads!
   */
  private drawBatchVisible(
    gl: WebGL2RenderingContext,
    batch: GpuCellBatch,
    vx0: number,
    vy0: number,
    vx1: number,
    vy1: number,
    interactiveBudget = 0,
  ): { drew: boolean; strided: boolean } {
    if (batch.count <= 0) return { drew: false, strided: false }
    const padUm = Math.max(4, this.avgCellHeightUm * 4)
    const qx0 = vx0 - padUm
    const qy0 = vy0 - padUm
    const qx1 = vx1 + padUm
    const qy1 = vy1 + padUm
    const regionCount = batch.useTileGrid ? batch.nonEmptyTiles : batch.chunkSpanLen

    if (regionCount <= 1 || batch.count <= 32_000 || (!this.multiDrawInstancedExt && !this.chunkSliceVao)) {
      if (regionCount === 1) {
        if (batch.useTileGrid) {
          const bo = batch.singleTileIdx * 4
          if (bo >= 0) {
            const tb = batch.tileBounds
            if (tb[bo + 2] < qx0 || tb[bo] > qx1 || tb[bo + 3] < qy0 || tb[bo + 1] > qy1) {
              return { drew: false, strided: false }
            }
          }
        } else {
          const bounds = batch.chunkSpanBounds
          if (bounds[2] < qx0 || bounds[0] > qx1 || bounds[3] < qy0 || bounds[1] > qy1) {
            return { drew: false, strided: false }
          }
        }
      }
      if (interactiveBudget > 0 && batch.count > interactiveBudget && this.chunkSliceVao) {
        const step = Math.min(12, Math.max(2, Math.ceil(batch.count / interactiveBudget)))
        const byteStride = BATCH_STRIDE_BYTES * step
        const nInst = Math.floor((batch.count - 1) / step) + 1
        gl.bindVertexArray(this.chunkSliceVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, batch.buf)
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, byteStride, 0)
        gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, byteStride, 16)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, nInst)
        gl.bindBuffer(gl.ARRAY_BUFFER, null)
        gl.bindVertexArray(null)
        return { drew: true, strided: true }
      }
      gl.bindVertexArray(batch.vao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
      gl.bindVertexArray(null)
      return { drew: true, strided: false }
    }

    const runStarts = this.drawRunStarts
    const runCounts = this.drawRunCounts
    let runLen = 0
    let totalVis = 0

    if (batch.useTileGrid) {
      const gx = batch.tileGridW
      const gy = batch.tileGridH
      const invStepX = 1 / batch.tileStepX
      const invStepY = 1 / batch.tileStepY
      const cxMin = Math.max(0, Math.ceil((qx0 - batch.tilePosSpillX - batch.tileOriginX) * invStepX - 1e-6) - 1)
      const cxMax = Math.min(gx - 1, Math.floor((qx1 + batch.tileNegSpillX - batch.tileOriginX) * invStepX + 1e-6))
      const cyMin = Math.max(0, Math.ceil((qy0 - batch.tilePosSpillY - batch.tileOriginY) * invStepY - 1e-6) - 1)
      const cyMax = Math.min(gy - 1, Math.floor((qy1 + batch.tileNegSpillY - batch.tileOriginY) * invStepY + 1e-6))
      if (cxMin > cxMax || cyMin > cyMax) return { drew: false, strided: false }

      const starts = batch.tileStarts
      const counts = batch.tileCounts
      const bounds = batch.tileBounds
      for (let cy = cyMin; cy <= cyMax; cy++) {
        const rowBase = cy * gx
        for (let cx = cxMin; cx <= cxMax; cx++) {
          const ti = rowBase + cx
          const ct = counts[ti]
          if (ct === 0) continue
          const bo = ti * 4
          if (bounds[bo + 2] < qx0 || bounds[bo] > qx1 || bounds[bo + 3] < qy0 || bounds[bo + 1] > qy1) {
            continue
          }
          const st = starts[ti]
          totalVis += ct
          if (runLen > 0 && runStarts[runLen - 1] + runCounts[runLen - 1] === st) {
            runCounts[runLen - 1] += ct
          } else {
            runStarts[runLen] = st
            runCounts[runLen] = ct
            runLen += 1
          }
        }
      }
    } else {
      const spanLen = batch.chunkSpanLen
      const bounds = batch.chunkSpanBounds
      const starts = batch.chunkSpanStarts
      const counts = batch.chunkSpanCounts
      for (let s = 0; s < spanLen; s++) {
        const bo = s * 4
        if (bounds[bo + 2] < qx0 || bounds[bo] > qx1 || bounds[bo + 3] < qy0 || bounds[bo + 1] > qy1) {
          continue
        }
        const st = starts[s]
        const ct = counts[s]
        totalVis += ct
        if (runLen > 0 && runStarts[runLen - 1] + runCounts[runLen - 1] === st) {
          runCounts[runLen - 1] += ct
        } else {
          runStarts[runLen] = st
          runCounts[runLen] = ct
          runLen += 1
        }
      }
    }
    if (runLen === 0 || totalVis === 0) return { drew: false, strided: false }

    const strideStep = interactiveBudget > 0 && totalVis > interactiveBudget
      ? Math.min(12, Math.max(2, Math.ceil(totalVis / interactiveBudget)))
      : 1

    if (strideStep === 1 && runLen === 1 && runStarts[0] === 0 && runCounts[0] === batch.count) {
      gl.bindVertexArray(batch.vao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
      gl.bindVertexArray(null)
      return { drew: true, strided: false }
    }

    if (strideStep === 1 && this.multiDrawInstancedExt) {
      this.ensureMultiDrawCapacity(runLen)
      const instCounts = this.mdInstCounts
      const baseInsts = this.mdBaseInsts
      for (let r = 0; r < runLen; r++) {
        instCounts[r] = runCounts[r]
        baseInsts[r] = runStarts[r]
      }
      gl.bindVertexArray(batch.vao)
      this.multiDrawInstancedExt.multiDrawArraysInstancedBaseInstanceWEBGL(
        gl.TRIANGLE_STRIP,
        this.mdFirsts,
        0,
        this.mdCounts,
        0,
        instCounts,
        0,
        baseInsts,
        0,
        runLen,
      )
      gl.bindVertexArray(null)
      return { drew: true, strided: false }
    }

    if (!this.chunkSliceVao) {
      gl.bindVertexArray(batch.vao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
      gl.bindVertexArray(null)
      return { drew: true, strided: false }
    }

    const byteStride = BATCH_STRIDE_BYTES * strideStep
    gl.bindVertexArray(this.chunkSliceVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, batch.buf)
    for (let r = 0; r < runLen; r++) {
      const baseByte = runStarts[r] * BATCH_STRIDE_BYTES
      const instCount = strideStep === 1 ? runCounts[r] : (Math.floor((runCounts[r] - 1) / strideStep) + 1)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, byteStride, baseByte)
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, byteStride, baseByte + 16)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instCount)
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    gl.bindVertexArray(null)
    return { drew: true, strided: strideStep > 1 }
  }

  render(store: CellPackStore | null, params: CellRenderParams): CellRenderMode {
    this.lastRenderStore = store
    this.lastRenderParams = params
    this.frameBatchKeys.clear()
    if (this.contextLost || (this.gl && this.gl.isContextLost())) {
      this.contextLost = true
      return 'idle'
    }
    const { width, height, vbX, vbY, vbW, vbH, k, layers, backgroundOutline, onDataReady } = params
    const deferChunkFetch = Boolean(params.deferChunkFetch)
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
    const fbW = Math.max(1, Math.round(width * dpr))
    const fbH = Math.max(1, Math.round(height * dpr))
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    const hasBg = Boolean(backgroundOutline && backgroundOutline.nodeIds.length > 0 && backgroundOutline.opacity > 0.005)
    const hmOv = params.heatmapGpuOverlay
    const hasHmOv = Boolean(
      hmOv && hmOv.nodeIds.length > 0 && store
      && (hmOv.mode === 'cell_fc' || store.hasCellAttrs),
    )
    const vtOv = params.vtColorOverlay
    const hasVtOv = Boolean(!hasHmOv && vtOv && vtOv.nodeIds.length > 0 && store?.hasCellAttrs)
    if (!store || (!layers.length && !hasBg && !hasVtOv && !hasHmOv) || !(k > 0)) {
      vtOv?.onVtCellsReady?.(false)
      hmOv?.onGpuHeatmapReady?.(false, 'none')
      clearGlOr2dCanvas(this.canvas, this.gl, this.ctx2d)
      return 'idle'
    }

    this.syncPack(store.index)
    const index = store.index
    const wantCells = k < index.coverage.pixel_um
    const vx0 = vbX
    const vx1 = vbX + vbW
    const vy0 = -(vbY + vbH)
    const vy1 = -vbY

    if (!this.useWebGl || !this.gl) {
      hmOv?.onGpuHeatmapReady?.(false, 'none')
      return this.renderCanvas2dFallback(store, params, dpr, wantCells, vx0, vy0, vx1, vy1)
    }

    const gl = this.gl
    const camScaleX = fbW / Math.max(1e-6, vbW)
    const camScaleY = fbH / Math.max(1e-6, vbH)
    const invFbW2 = 2.0 / fbW
    const invFbH2 = 2.0 / fbH

    // Clear screen framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    const [dx0, dy0, dx1, dy1] = index.die_bbox_dbu
    const invDbu = 1 / index.dbu
    const dieWUm = (dx1 - dx0) * invDbu
    const dieHUm = (dy1 - dy0) * invDbu
    const avgCellHeightCssPx = this.avgCellHeightUm / k
    const { sigmaCssPx, blurMix, softEdge } = computeZoomBlur(
      avgCellHeightCssPx,
      params.zoom ?? 1,
      Math.min(width, height),
      params.blurStrength ?? 1.0,
    )
    const rawGamma = 0.60 + 0.25 * Math.max(0, Math.min(1, avgCellHeightCssPx))
    // Perceptual visibility lift for highlighted Instance layers when zoomed out on large dies
    // (where 1-10 std-cells inside a 10-20 µm pixel have < 2% raw area coverage).
    const instanceVisBoost = Math.max(0, Math.min(1, (1.2 - avgCellHeightCssPx) / 1.0))
    const sigmaFb = sigmaCssPx * dpr
    const applyBlur = sigmaFb >= 0.4 && this.progBlur !== null && this.blurFbo !== null && this.blurTex !== null && this.rawFbo !== null && this.rawTex !== null
    const blurRawHalf = applyBlur ? Math.ceil(sigmaFb * 2.2) : 0
    const blurStep = applyBlur ? Math.max(1, Math.ceil(blurRawHalf / 10)) : 1
    const blurHalfTaps = applyBlur ? Math.min(10, Math.max(1, Math.ceil(blurRawHalf / blurStep))) : 0
    const blurInv2Sig2 = applyBlur ? 1.0 / (2.0 * sigmaFb * sigmaFb) : 0

    let anyCellsDrawn = false
    let deferredAnyFetch = false
    let accumReady = false
    const ensureAccum = () => {
      if (!accumReady) {
        this.ensureAccumTarget(gl, fbW, fbH)
        accumReady = true
      }
    }
    const userOpacity = Math.max(0.15, Math.min(1.0, params.baseOpacity ?? 1.0))
    const kindMask = params.kindMask ?? 7

    // Pass 0A: Unified WebGL2 Live GPU Viewport-Resolution Heatmap & Per-Cell Engine
    // Uses a single origin-anchored retained batch VBO (1 draw call/frame instead of thousands).
    let gpuHeatmapActive = false
    let gpuHeatmapKind: CellGpuHeatmapKind = 'none'
    const zoomVal = params.zoom ?? 1
    if (hasHmOv && hmOv && this.progCellAccum && this.progHeatmapShade) {
      const needAttrs = hmOv.mode !== 'cell_fc'
      const attrRasterPxUm = hmOv.mode === 'vt_ratio'
        ? (index.vt_raster?.pixel_um ?? 0)
        : hmOv.mode === 'drive_strength'
          ? (index.drive_raster?.pixel_um ?? 0)
          : Math.min(index.coverage.pixel_um, index.vt_raster?.pixel_um || Infinity, index.drive_raster?.pixel_um || Infinity)
      const attrRasterLong = hmOv.mode === 'vt_ratio'
        ? (index.vt_raster ? Math.max(index.vt_raster.raster[0], index.vt_raster.raster[1]) : 0)
        : hmOv.mode === 'drive_strength'
          ? (index.drive_raster ? Math.max(index.drive_raster.raster[0], index.drive_raster.raster[1]) : 0)
          : Math.max(
              index.coverage.raster[0],
              index.coverage.raster[1],
              index.vt_raster ? Math.max(index.vt_raster.raster[0], index.vt_raster.raster[1]) : 0,
              index.drive_raster ? Math.max(index.drive_raster.raster[0], index.drive_raster.raster[1]) : 0,
            )
      const isLowResLegacyPack = attrRasterLong < 1024
      const totalPackCells = index.totals.cell_count || 0
      const allowOverviewGpuUpgrade = isLowResLegacyPack && totalPackCells > 0 && totalPackCells <= 3_000_000
      const wantGpuLive = allowOverviewGpuUpgrade || (zoomVal >= 1.9 && (
        avgCellHeightCssPx >= 0.35
        || (attrRasterPxUm > 0 && k < attrRasterPxUm * 0.6)
        || (attrRasterPxUm === 0 && zoomVal >= 1.9)
      ))
      const isDeepCellMode = needAttrs && (avgCellHeightCssPx >= 2.2 || (attrRasterPxUm > 0 && k < Math.min(0.65, attrRasterPxUm * 0.14)))
      if (wantGpuLive) {
        const hmBatchRes = this.resolveCellBatch(gl, store, {
          cacheKey: '__hm__',
          nodeIds: hmOv.nodeIds,
          vx0,
          vy0,
          vx1,
          vy1,
          vbW,
          vbH,
          maxCells: allowOverviewGpuUpgrade ? 3_200_000 : (isDeepCellMode ? 1_200_000 : 1_000_000),
          maxChunks: allowOverviewGpuUpgrade ? 24_000 : (isDeepCellMode ? 10_000 : 8_000),
          kindMask,
          requireAttrs: needAttrs,
          deferChunkFetch,
          onDataReady,
          onDeferred: () => { deferredAnyFetch = true },
        })
        if (hmBatchRes && hmBatchRes.batch.count > 0 && !hmBatchRes.vpHasMissing) {
          const hmBatch = hmBatchRes.batch
          const hmOffX = hmBatch.anchorX - vbX
          const hmOffY = hmBatch.anchorY + vbY
          const hmOpacity = Math.max(0.2, Math.min(1.0, hmOv.opacity ?? 0.94))
          const drvBucketCode =
            hmOv.driveFocusBucket === 'd4_plus' ? 1
              : hmOv.driveFocusBucket === 'd8_plus' ? 2
                : hmOv.driveFocusBucket === 'sub1x' ? 3
                  : hmOv.driveFocusBucket === 'd1_d3' ? 4
                    : hmOv.driveFocusBucket === 'mean' ? 5
                      : hmOv.driveFocusBucket === 'lvt_x_drive' ? 6
                        : 0

          if (isDeepCellMode && hmOv.mode === 'vt_ratio' && this.progCellVt) {
            gpuHeatmapActive = true
            gpuHeatmapKind = 'gpu_cells'
            anyCellsDrawn = true
            const fc = hmOv.vtFocusClass ?? 'all'
            const rawFocusCode =
              fc === 'lvt' ? 1 : fc === 'rvt' ? 2 : fc === 'hvt' ? 3
                : fc === 'lvt_llp' ? 5 : fc === 'rvt_llp' ? 6 : fc === 'hvt_llp' ? 7 : 0
            const focusCode = hmOv.vtSplitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
            const filterCode = hmOv.vtFilterMode === 'over' ? 2 : hmOv.vtFilterMode === 'near' ? 1 : 0
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, fbW, fbH)
            gl.enable(gl.BLEND)
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
            gl.useProgram(this.progCellVt)
            gl.uniform2f(this.uCellVt.anchorOffset, hmOffX, hmOffY)
            gl.uniform2f(this.uCellVt.camScale, camScaleX, camScaleY)
            gl.uniform2f(this.uCellVt.viewportPx, fbW, fbH)
            gl.uniform2f(this.uCellVt.invViewport2, invFbW2, invFbH2)
            gl.uniform1i(this.uCellVt.splitLlp, hmOv.vtSplitLlp ? 1 : 0)
            gl.uniform1i(this.uCellVt.focusCode, focusCode)
            gl.uniform1i(this.uCellVt.filterMode, filterCode)
            gl.uniform1f(this.uCellVt.opacity, hmOpacity)
            gl.uniform1f(this.uCellVt.borderPx, Math.max(1.0, dpr))
            this.drawBatchVisible(gl, hmBatch, vx0, vy0, vx1, vy1)
          } else if (isDeepCellMode && hmOv.mode === 'drive_strength' && this.progCellDrive) {
            gpuHeatmapActive = true
            gpuHeatmapKind = 'gpu_cells'
            anyCellsDrawn = true
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, fbW, fbH)
            gl.enable(gl.BLEND)
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
            gl.useProgram(this.progCellDrive)
            gl.uniform2f(this.uCellDrive.anchorOffset, hmOffX, hmOffY)
            gl.uniform2f(this.uCellDrive.camScale, camScaleX, camScaleY)
            gl.uniform2f(this.uCellDrive.viewportPx, fbW, fbH)
            gl.uniform2f(this.uCellDrive.invViewport2, invFbW2, invFbH2)
            gl.uniform1i(this.uCellDrive.driveBucket, drvBucketCode)
            gl.uniform1i(this.uCellDrive.excludeClock, hmOv.driveExcludeClock ? 1 : 0)
            gl.uniform1f(this.uCellDrive.opacity, hmOpacity)
            gl.uniform1f(this.uCellDrive.borderPx, Math.max(1.0, dpr))
            this.drawBatchVisible(gl, hmBatch, vx0, vy0, vx1, vy1)
          } else if (this.progBlur && this.rawFbo && this.blurFbo && this.accumFbo && (!needAttrs || (this.progCellAttrAccum && this.progBlurRgba && this.ensureRgbaAccumTarget(gl, fbW, fbH)))) {
            ensureAccum()
            gpuHeatmapActive = true
            gpuHeatmapKind = 'gpu_heatmap'
            anyCellsDrawn = true

            // Step 1: Accumulate exact unblurred cell occupancy into rawFbo (1 draw call)
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.rawFbo)
            gl.viewport(0, 0, fbW, fbH)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            gl.enable(gl.BLEND)
            gl.blendFunc(gl.ONE, gl.ONE)
            gl.useProgram(this.progCellAccum)
            gl.uniform2f(this.uCellAccum.anchorOffset, hmOffX, hmOffY)
            gl.uniform2f(this.uCellAccum.camScale, camScaleX, camScaleY)
            gl.uniform2f(this.uCellAccum.viewportPx, fbW, fbH)
            gl.uniform2f(this.uCellAccum.invViewport2, invFbW2, invFbH2)
            gl.uniform1f(this.uCellAccum.minDrawPx, 1.0)
            gl.uniform1f(this.uCellAccum.solidMix, 0.0)
            this.drawBatchVisible(gl, hmBatch, vx0, vy0, vx1, vy1)

            // Step 2: Physical-scale separable blur of occupancy (rawTex -> blurFbo -> accumFbo)
            const longDieUm = Math.max(1, dieWUm, dieHUm)
            const occWinUm = Math.max(12, Math.min(26, longDieUm / 60))
            const occSigFb = Math.max(1.2, Math.min(36, (occWinUm * 0.42 / k) * dpr))
            const occHalf = Math.ceil(occSigFb * 2.1)
            const occStep = Math.max(1, Math.ceil(occHalf / 10))
            const occTaps = Math.min(10, Math.max(1, Math.ceil(occHalf / occStep)))
            const occInv2Sig2 = 1.0 / (2.0 * occSigFb * occSigFb)
            if (hmOv.mode === 'cell_fc' || hmOv.mode === 'drive_strength') {
              gl.disable(gl.BLEND)
              gl.useProgram(this.progBlur)
              gl.bindVertexArray(this.emptyVao)
              gl.activeTexture(gl.TEXTURE0)
              gl.uniform1i(this.uBlur.srcTex, 0)
              gl.uniform1i(this.uBlur.halfTaps, occTaps)
              gl.uniform1f(this.uBlur.inv2Sig2, occInv2Sig2)
              gl.uniform2i(this.uBlur.maxCoord, fbW - 1, fbH - 1)
              gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFbo)
              gl.viewport(0, 0, fbW, fbH)
              gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
              gl.uniform2i(this.uBlur.dir, occStep, 0)
              gl.drawArrays(gl.TRIANGLES, 0, 3)
              gl.bindFramebuffer(gl.FRAMEBUFFER, this.accumFbo)
              gl.viewport(0, 0, fbW, fbH)
              gl.bindTexture(gl.TEXTURE_2D, this.blurTex)
              gl.uniform2i(this.uBlur.dir, 0, occStep)
              gl.drawArrays(gl.TRIANGLES, 0, 3)
              gl.bindVertexArray(null)
            }

            // Step 3 (Vth / Drive): Accumulate & blur 4-channel attribute weights in RGBA16F (1 draw call)
            const fc = hmOv.vtFocusClass ?? 'all'
            const rawFocusCode =
              fc === 'lvt' ? 1 : fc === 'rvt' ? 2 : fc === 'hvt' ? 3
                : fc === 'lvt_llp' ? 5 : fc === 'rvt_llp' ? 6 : fc === 'hvt_llp' ? 7 : 0
            const vtFocusCode = hmOv.vtSplitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
            if (needAttrs && this.progCellAttrAccum && this.progBlurRgba && this.rgbaRawFbo && this.rgbaBlurFbo && this.rgbaAccumFbo) {
              const attrMode = hmOv.mode === 'vt_ratio' ? 1 : (drvBucketCode === 6 ? 3 : 2)
              gl.bindFramebuffer(gl.FRAMEBUFFER, this.rgbaRawFbo)
              gl.viewport(0, 0, fbW, fbH)
              gl.clearColor(0, 0, 0, 0)
              gl.clear(gl.COLOR_BUFFER_BIT)
              gl.enable(gl.BLEND)
              gl.blendFunc(gl.ONE, gl.ONE)
              gl.useProgram(this.progCellAttrAccum)
              gl.uniform2f(this.uCellAttrAccum.anchorOffset, hmOffX, hmOffY)
              gl.uniform2f(this.uCellAttrAccum.camScale, camScaleX, camScaleY)
              gl.uniform2f(this.uCellAttrAccum.viewportPx, fbW, fbH)
              gl.uniform2f(this.uCellAttrAccum.invViewport2, invFbW2, invFbH2)
              gl.uniform1i(this.uCellAttrAccum.attrMode, attrMode)
              gl.uniform1i(this.uCellAttrAccum.splitLlp, hmOv.vtSplitLlp ? 1 : 0)
              gl.uniform1i(this.uCellAttrAccum.focusCode, vtFocusCode)
              gl.uniform1i(this.uCellAttrAccum.excludeClock, hmOv.driveExcludeClock ? 1 : 0)
              this.drawBatchVisible(gl, hmBatch, vx0, vy0, vx1, vy1)

              const attrWinUm = Math.max(8, Math.min(18, longDieUm / 90))
              const attrSigFb = Math.max(1.1, Math.min(24, (attrWinUm * 0.42 / k) * dpr))
              const attrHalf = Math.ceil(attrSigFb * 2.1)
              const attrStep = Math.max(1, Math.ceil(attrHalf / 10))
              const attrTaps = Math.min(10, Math.max(1, Math.ceil(attrHalf / attrStep)))
              const attrInv2Sig2 = 1.0 / (2.0 * attrSigFb * attrSigFb)

              gl.disable(gl.BLEND)
              gl.useProgram(this.progBlurRgba)
              gl.bindVertexArray(this.emptyVao)
              gl.activeTexture(gl.TEXTURE0)
              gl.uniform1i(this.uBlurRgba.srcTex, 0)
              gl.uniform1i(this.uBlurRgba.halfTaps, attrTaps)
              gl.uniform1f(this.uBlurRgba.inv2Sig2, attrInv2Sig2)
              gl.uniform2i(this.uBlurRgba.maxCoord, fbW - 1, fbH - 1)
              gl.bindFramebuffer(gl.FRAMEBUFFER, this.rgbaBlurFbo)
              gl.viewport(0, 0, fbW, fbH)
              gl.bindTexture(gl.TEXTURE_2D, this.rgbaRawTex)
              gl.uniform2i(this.uBlurRgba.dir, attrStep, 0)
              gl.drawArrays(gl.TRIANGLES, 0, 3)
              gl.bindFramebuffer(gl.FRAMEBUFFER, this.rgbaAccumFbo)
              gl.viewport(0, 0, fbW, fbH)
              gl.bindTexture(gl.TEXTURE_2D, this.rgbaBlurTex)
              gl.uniform2i(this.uBlurRgba.dir, 0, attrStep)
              gl.drawArrays(gl.TRIANGLES, 0, 3)
              gl.bindVertexArray(null)
            }

            // Step 4: Shade masked live GPU heatmap onto screen framebuffer
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, fbW, fbH)
            gl.enable(gl.BLEND)
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
            gl.useProgram(this.progHeatmapShade)
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
            gl.uniform1i(this.uHeatmapShade.rawTex, 0)
            gl.activeTexture(gl.TEXTURE1)
            gl.bindTexture(gl.TEXTURE_2D, this.accumTex)
            gl.uniform1i(this.uHeatmapShade.occBlurTex, 1)
            gl.activeTexture(gl.TEXTURE2)
            gl.bindTexture(gl.TEXTURE_2D, needAttrs && this.rgbaAccumTex ? this.rgbaAccumTex : this.accumTex)
            gl.uniform1i(this.uHeatmapShade.attrBlurTex, 2)
            gl.activeTexture(gl.TEXTURE0)
            gl.uniform1i(this.uHeatmapShade.mode, hmOv.mode === 'cell_fc' ? 0 : (hmOv.mode === 'vt_ratio' ? 1 : 2))
            gl.uniform1f(this.uHeatmapShade.opacity, hmOpacity)
            gl.uniform1i(this.uHeatmapShade.vtFocusCode, vtFocusCode)
            gl.uniform1i(this.uHeatmapShade.vtFilterMode, hmOv.vtFilterMode === 'over' ? 2 : (hmOv.vtFilterMode === 'near' ? 1 : 0))
            gl.uniform1f(this.uHeatmapShade.vtTargetFrac, hmOv.vtTargetFrac ?? 0.30)
            gl.uniform1f(this.uHeatmapShade.vtNearFrac, hmOv.vtNearFrac ?? 0.22)
            gl.uniform1f(this.uHeatmapShade.vtHiFrac, hmOv.vtHiFrac ?? 0.55)
            gl.uniform1i(this.uHeatmapShade.driveBucket, drvBucketCode)
            const minRaw = Math.max(0, hmOv.driveMinPct ?? 0)
            gl.uniform1f(this.uHeatmapShade.driveMinFrac, drvBucketCode === 5 ? (minRaw / 10) : (minRaw / 100))
            gl.uniform1f(this.uHeatmapShade.driveScaleLo, hmOv.driveScaleLo ?? (drvBucketCode === 5 ? 1.0 : 0.05))
            gl.uniform1f(this.uHeatmapShade.driveScaleHi, hmOv.driveScaleHi ?? (drvBucketCode === 5 ? 8.0 : 0.55))
            gl.uniform1f(this.uHeatmapShade.driveLvtCut, hmOv.driveLvtCut ?? 0.30)
            gl.uniform1f(this.uHeatmapShade.driveDriveCut, hmOv.driveDriveCut ?? 0.25)
            gl.bindVertexArray(this.emptyVao)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            gl.bindVertexArray(null)
          }
        }
      }
    }
    hmOv?.onGpuHeatmapReady?.(gpuHeatmapActive, gpuHeatmapKind)

    // Pass 0B (legacy DAFPCELL v3 zoom-in fallback): Individual per-cell Vth coloring (1 draw call)
    let vtCellsReady = gpuHeatmapActive && hmOv?.mode === 'vt_ratio' && gpuHeatmapKind === 'gpu_cells'
    const vtPixelUm = index.vt_raster?.pixel_um ?? 0
    const wantVtCells = wantCells && zoomVal >= 2.0 && (avgCellHeightCssPx >= 1.0 || (vtPixelUm > 0 && k < vtPixelUm * 0.25))
    if (hasVtOv && vtOv && wantVtCells && this.progCellVt) {
      const isVtDeepZoom = avgCellHeightCssPx >= 1.5 || (vtPixelUm > 0 && k < vtPixelUm * 0.12)
      const vtBatchRes = this.resolveCellBatch(gl, store, {
        cacheKey: '__vt__',
        nodeIds: vtOv.nodeIds,
        vx0,
        vy0,
        vx1,
        vy1,
        vbW,
        vbH,
        maxCells: isVtDeepZoom ? 1_200_000 : 1_000_000,
        maxChunks: isVtDeepZoom ? 10_000 : 8_000,
        kindMask,
        requireAttrs: true,
        deferChunkFetch,
        onDataReady,
        onDeferred: () => { deferredAnyFetch = true },
      })
      if (vtBatchRes && vtBatchRes.batch.count > 0 && !vtBatchRes.vpHasMissing) {
        const vtBatch = vtBatchRes.batch
        vtCellsReady = true
        anyCellsDrawn = true
        const rawFocusCode =
          vtOv.focusClass === 'lvt' ? 1
            : vtOv.focusClass === 'rvt' ? 2
              : vtOv.focusClass === 'hvt' ? 3
                : vtOv.focusClass === 'lvt_llp' ? 5
                  : vtOv.focusClass === 'rvt_llp' ? 6
                    : vtOv.focusClass === 'hvt_llp' ? 7
                      : 0
        const focusCode = vtOv.splitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
        const filterCode = vtOv.filterMode === 'over' ? 2 : vtOv.filterMode === 'near' ? 1 : 0
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, fbW, fbH)
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.useProgram(this.progCellVt)
        gl.uniform2f(this.uCellVt.anchorOffset, vtBatch.anchorX - vbX, vtBatch.anchorY + vbY)
        gl.uniform2f(this.uCellVt.camScale, camScaleX, camScaleY)
        gl.uniform2f(this.uCellVt.viewportPx, fbW, fbH)
        gl.uniform2f(this.uCellVt.invViewport2, invFbW2, invFbH2)
        gl.uniform1i(this.uCellVt.splitLlp, vtOv.splitLlp ? 1 : 0)
        gl.uniform1i(this.uCellVt.focusCode, focusCode)
        gl.uniform1i(this.uCellVt.filterMode, filterCode)
        gl.uniform1f(this.uCellVt.opacity, Math.max(0.2, Math.min(1.0, vtOv.opacity ?? 0.92)))
        gl.uniform1f(this.uCellVt.borderPx, Math.max(1.0, dpr))
        this.drawBatchVisible(gl, vtBatch, vx0, vy0, vx1, vy1)
      }
    }
    vtOv?.onVtCellsReady?.(vtCellsReady)

    const isDarkTheme = Boolean(params.isDarkTheme)
    const hasFocused = (layers.length > 1 && layers.some(l => l.focused && !l.selectionPreview)) || layers.some(l => l.dimmed)
    const orderedLayers = [
      ...layers.filter(l => !l.focused && !l.selected && !l.selectionPreview),
      ...layers.filter(l => l.focused && !l.selected && !l.selectionPreview),
      ...layers.filter(l => l.selected && !l.selectionPreview),
      ...layers.filter(l => l.selectionPreview),
    ]

    type LayerDrawSpec = {
      cacheKey: string
      nodeIds: number[]
      deepPaths?: string[]
      color: string
      opacity: number
      isOutline: boolean
      userOutline: boolean
      dimBorder: boolean
      selected: boolean
      selectionPreview: boolean
    }
    const nameStore = params.cellNamePackStore ?? null
    const drawSpecs: LayerDrawSpec[] = []
    if (hasBg && backgroundOutline && !vtCellsReady && !gpuHeatmapActive) {
      drawSpecs.push({
        cacheKey: '__bg__',
        nodeIds: backgroundOutline.nodeIds,
        color: backgroundOutline.color,
        opacity: backgroundOutline.opacity,
        isOutline: true,
        userOutline: false,
        dimBorder: true,
        selected: false,
        selectionPreview: false,
      })
    }
    for (const layer of orderedLayers) {
      const hasNodes = layer.nodeIds.length > 0
      const hasDeep = Boolean(nameStore && layer.deepPaths && layer.deepPaths.length > 0)
      if (!hasNodes && !hasDeep) continue
      const isSelected = Boolean(layer.selected || layer.selectionPreview)
      const isDim = Boolean(layer.dimmed || (!isSelected && hasFocused && !layer.focused))
      const opacity = isDim
        ? Math.max(0.08, userOpacity * 0.22)
        : (isSelected || layer.focused ? Math.min(0.98, userOpacity * 1.24) : userOpacity)
      if (hasNodes) {
        drawSpecs.push({
          cacheKey: `L:${layer.path}`,
          nodeIds: layer.nodeIds,
          color: layer.color,
          opacity,
          isOutline: Boolean(layer.outlineOnly),
          userOutline: Boolean(layer.outlineOnly),
          dimBorder: isDim,
          selected: isSelected,
          selectionPreview: Boolean(layer.selectionPreview),
        })
      }
      if (hasDeep && layer.deepPaths) {
        drawSpecs.push({
          cacheKey: `D:${layer.path}`,
          nodeIds: [],
          deepPaths: layer.deepPaths,
          color: layer.color,
          opacity,
          isOutline: Boolean(layer.outlineOnly),
          userOutline: Boolean(layer.outlineOnly),
          dimBorder: isDim,
          selected: isSelected,
          selectionPreview: Boolean(layer.selectionPreview),
        })
      }
    }

    // Always render real individual STD cells directly from cell chunks starting at 1x overview
    // (zero L0 coverage raster tiles for cells or module highlights).
    let remFrameCells = 12_000_000
    let remFrameChunks = 400_000

    type LayerBatchPlan = {
      useCellChunks: boolean
      batch: GpuCellBatch | null
      vpHasMissing: boolean
    }
    const layerPlans: LayerBatchPlan[] = new Array(drawSpecs.length)
    // Allocate GPU cell/chunk budget in priority order: focused/top highlight layers first, background outline last
    for (let pi = drawSpecs.length - 1; pi >= 0; pi--) {
      const spec = drawSpecs[pi]
      const layerMaxCells = 6_000_000
      const layerMaxChunks = 200_000
      let batch: GpuCellBatch | null = null
      let vpHasMissing = false
      let useCellChunks = false
      if (spec.deepPaths && spec.deepPaths.length > 0 && nameStore) {
        const res = this.resolveDeepCellBatch(gl, store, nameStore, {
          cacheKey: spec.cacheKey,
          deepPaths: spec.deepPaths,
          vx0,
          vy0,
          vx1,
          vy1,
          avgCellHeightCssPx,
          kindMask,
          deferChunkFetch,
          onDataReady,
          onDeferred: () => { deferredAnyFetch = true },
        })
        if (res) {
          remFrameCells -= Math.min(remFrameCells, res.estimatedCells)
          batch = res.batch
          vpHasMissing = res.vpHasMissing
          useCellChunks = true
        }
      } else if (remFrameCells > 0 && remFrameChunks > 0) {
        const res = this.resolveCellBatch(gl, store, {
          cacheKey: spec.cacheKey,
          nodeIds: spec.nodeIds,
          vx0,
          vy0,
          vx1,
          vy1,
          vbW,
          vbH,
          maxCells: Math.min(layerMaxCells, remFrameCells),
          maxChunks: Math.min(layerMaxChunks, remFrameChunks),
          kindMask,
          requireAttrs: false,
          deferChunkFetch,
          onDataReady,
          onDeferred: () => { deferredAnyFetch = true },
        })
        if (res) {
          remFrameCells -= Math.min(remFrameCells, res.estimatedCells)
          remFrameChunks -= Math.min(remFrameChunks, res.estimatedChunks)
          batch = res.batch
          vpHasMissing = res.vpHasMissing
          useCellChunks = true
        }
      }
      layerPlans[pi] = { useCellChunks, batch, vpHasMissing }
    }

    const viewportAreaCssPx = Math.max(1, width * height)
    const layerCellCounts = drawSpecs.map((spec, idx) => {
      if (spec.deepPaths && spec.deepPaths.length > 0 && nameStore) {
        let total = 0
        for (const dp of spec.deepPaths) {
          const cached = nameStore.getDeepModuleCells(dp)
          if (cached) total += cached.count
          else if (nameStore.hierTree) {
            const nid = nameStore.hierTree.findIdByPath(dp)
            if (nid >= 0) total += nameStore.hierTree.cellCounts[nid]
          }
        }
        return total || (layerPlans[idx]?.batch?.count ?? 0)
      }
      return sumLayerNodeCells(store, spec.nodeIds)
    })
    let totalVividCells = 0
    for (let pi = 0; pi < drawSpecs.length; pi++) {
      const spec = drawSpecs[pi]
      const isBg = spec.isOutline && !spec.userOutline
      if (!isBg && !spec.dimBorder) totalVividCells += layerCellCounts[pi]
    }

    for (let pi = 0; pi < drawSpecs.length; pi++) {
      const spec = drawSpecs[pi]
      const { useCellChunks, batch } = layerPlans[pi]
      const [cr, cg, cb] = hexToRgbTuple(spec.color, [0.18, 0.5, 0.85])
      const opacity = spec.opacity
      const isBgOutline = spec.isOutline && !spec.userOutline
      const isVividPass = !isBgOutline && !spec.dimBorder
      const denseT = isVividPass
        ? computeLayerDenseFactor(layerCellCounts[pi], batch?.count ?? 0, totalVividCells, viewportAreaCssPx)
        : 0
      const layerApplyBlur = false
      let rimR = cr * 0.56
      let rimG = cg * 0.56
      let rimB = cb * 0.56
      let rimAlpha = isVividPass ? 0.90 : 0.0
      if (spec.selectionPreview) {
        ;[rimR, rimG, rimB] = isDarkTheme ? [0.878, 0.949, 0.996] : [0.118, 0.251, 0.686]
        rimAlpha = 0.96
      }

      if (!useCellChunks || !batch || batch.count === 0) {
        continue
      }

      // Fast Single-Pass Direct Path:
      // 1) Once individual cells reach >= 0.95 CSS px, draw smooth fill + size-gated AA hairlines directly to screen.
      // 2) During active wheel-zoom/pan (`deferChunkFetch`), bypass R16F FBO + full-screen composite completely
      //    and draw strided real cells straight to screen in 1 pass, then snap to 100% precision on settle!
      const useInteractiveDirectFastPath = deferChunkFetch && avgCellHeightCssPx < 0.95 && (isBgOutline || isVividPass)
      if (
        (avgCellHeightCssPx >= 0.95 || useInteractiveDirectFastPath)
        && this.progCellDirect
      ) {
        anyCellsDrawn = true
        const fillAlpha = useInteractiveDirectFastPath
          ? (spec.userOutline
              ? opacity * 0.22
              : isBgOutline
                ? Math.min(0.40, opacity * 1.35)
                : Math.min(0.88, opacity * 0.86))
          : (spec.userOutline
              ? opacity * 0.12
              : isBgOutline
                ? opacity * 0.48
                : isVividPass
                  ? Math.min(0.88, opacity * 0.86)
                  : opacity * 0.86)
        let bR: number
        let bG: number
        let bB: number
        if (spec.userOutline) {
          bR = cr
          bG = cg
          bB = cb
        } else if (spec.selectionPreview) {
          bR = rimR
          bG = rimG
          bB = rimB
        } else if (isBgOutline) {
          bR = cr * 0.62
          bG = cg * 0.62
          bB = cb * 0.62
        } else if (isDarkTheme) {
          // Subtle micro-etched seam blending toward dark canvas (#0b1220)
          bR = cr * 0.30 + 0.015
          bG = cg * 0.30 + 0.025
          bB = cb * 0.30 + 0.044
        } else {
          // Calm tonal darker hairline on light canvas (no muddy dark grid)
          bR = cr * 0.58
          bG = cg * 0.58
          bB = cb * 0.58
        }
        const borderAlpha = spec.selectionPreview
          ? 0.62
          : spec.userOutline
            ? (spec.dimBorder ? Math.max(0.24, opacity * 1.0) : Math.min(0.92, opacity + 0.14))
            : isBgOutline
              ? Math.min(0.38, opacity * 1.15)
              : (spec.dimBorder ? Math.max(0.14, opacity * 0.55) : (isDarkTheme ? 0.56 : 0.50))
        const borderPx = useInteractiveDirectFastPath
          ? 0.0
          : (spec.userOutline
              ? Math.max(0.95, dpr * 0.95)
              : spec.selectionPreview
                ? Math.max(0.65, dpr * 0.65)
                : Math.max(0.55, dpr * 0.55))
        const minBorderSizePx = spec.userOutline
          ? 0.0
          : spec.selectionPreview
            ? 3.2 * dpr
            : isBgOutline
              ? 3.8 * dpr
              : 3.6 * dpr
        const interactiveBudget = deferChunkFetch
          ? (isBgOutline ? 750_000 : 1_200_000)
          : 0

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, fbW, fbH)
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.useProgram(this.progCellDirect)
        gl.uniform2f(this.uCellDirect.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
        gl.uniform2f(this.uCellDirect.camScale, camScaleX, camScaleY)
        gl.uniform2f(this.uCellDirect.viewportPx, fbW, fbH)
        gl.uniform2f(this.uCellDirect.invViewport2, invFbW2, invFbH2)
        gl.uniform3f(this.uCellDirect.color, cr, cg, cb)
        gl.uniform1f(this.uCellDirect.fillAlpha, fillAlpha)
        gl.uniform3f(this.uCellDirect.borderColor, bR, bG, bB)
        gl.uniform1f(this.uCellDirect.borderAlpha, borderAlpha)
        gl.uniform1f(this.uCellDirect.borderPx, borderPx)
        gl.uniform1f(this.uCellDirect.minBorderSizePx, minBorderSizePx)
        const drawRes = this.drawBatchVisible(gl, batch, vx0, vy0, vx1, vy1, interactiveBudget)
        if (useInteractiveDirectFastPath || drawRes.strided) {
          deferredAnyFetch = true
        }
        continue
      }

      ensureAccum()

      // Pass 1: Accumulate exact real-cell occupancy into rawFbo (chunk-culled, zero L0 tiles)
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.rawFbo)
      gl.viewport(0, 0, fbW, fbH)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE)

      let drewAnyInLayer = false
      if (this.progCellAccum) {
        anyCellsDrawn = true
        gl.useProgram(this.progCellAccum)
        gl.uniform2f(this.uCellAccum.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
        gl.uniform2f(this.uCellAccum.camScale, camScaleX, camScaleY)
        gl.uniform2f(this.uCellAccum.viewportPx, fbW, fbH)
        gl.uniform2f(this.uCellAccum.invViewport2, invFbW2, invFbH2)
        // Smoothly taper overview dot enlargement down to 1px as cells approach the 0.95 CSS px direct transition
        const zoomGrowT = Math.max(0, Math.min(1, (0.95 - avgCellHeightCssPx) / 0.55))
        const baseMinPx = spec.selectionPreview
          ? Math.max(1.0, (1.0 + 1.3 * zoomGrowT) * dpr)
          : Math.max(1.0, (1.0 + 1.0 * zoomGrowT) * dpr)
        const denseMinPx = 1.0
        const vividMinDrawPx = baseMinPx + (denseMinPx - baseMinPx) * denseT
        gl.uniform1f(
          this.uCellAccum.minDrawPx,
          isVividPass ? vividMinDrawPx : 1.0,
        )
        gl.uniform1f(
          this.uCellAccum.solidMix,
          isVividPass && !spec.userOutline ? 1.0 : 0.0,
        )
        const drawRes = this.drawBatchVisible(gl, batch, vx0, vy0, vx1, vy1, deferChunkFetch ? 900_000 : 0)
        drewAnyInLayer = drawRes.drew
        if (drawRes.strided) deferredAnyFetch = true
      }
      if (!drewAnyInLayer) {
        continue
      }

      // Pass 1.5: Tight separable Gaussian bridge ONLY for non-vivid sub-row chunk passes;
      // vivid module highlights stay razor-sharp (like painted cells) with zero foggy blur
      if (layerApplyBlur) {
        gl.disable(gl.BLEND)
        gl.useProgram(this.progBlur)
        gl.bindVertexArray(this.emptyVao)
        gl.activeTexture(gl.TEXTURE0)
        gl.uniform1i(this.uBlur.srcTex, 0)
        gl.uniform1i(this.uBlur.halfTaps, blurHalfTaps)
        gl.uniform1f(this.uBlur.inv2Sig2, blurInv2Sig2)
        gl.uniform2i(this.uBlur.maxCoord, fbW - 1, fbH - 1)

        // Horizontal: rawTex -> blurFbo
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFbo)
        gl.viewport(0, 0, fbW, fbH)
        gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
        gl.uniform2i(this.uBlur.dir, blurStep, 0)
        gl.drawArrays(gl.TRIANGLES, 0, 3)

        // Vertical: blurTex -> accumFbo
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.accumFbo)
        gl.viewport(0, 0, fbW, fbH)
        gl.bindTexture(gl.TEXTURE_2D, this.blurTex)
        gl.uniform2i(this.uBlur.dir, 0, blurStep)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        gl.bindVertexArray(null)
        gl.enable(gl.BLEND)
      }

      // Pass 2: Composite crisp solid highlight (zero watercolor bleed or speckled dark rim)
      const vividMode = isVividPass ? (spec.selectionPreview ? 2 : 1) : 0
      const vividFloor = 0.84 - 0.06 * denseT
      const dilatePx = vividMode === 0
        ? 0
        : (denseT >= 0.45
            ? 0
            : (spec.selectionPreview
                ? Math.max(1, Math.min(2, Math.round(1.0 * dpr)))
                : 0))

      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, fbW, fbH)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.useProgram(this.progComposite)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
      gl.uniform1i(this.uComposite.rawTex, 0)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, layerApplyBlur ? this.accumTex : this.rawTex)
      gl.uniform1i(this.uComposite.blurTex, 1)
      gl.activeTexture(gl.TEXTURE0)
      gl.uniform3f(this.uComposite.color, cr, cg, cb)
      gl.uniform1f(this.uComposite.opacity, opacity)
      gl.uniform1f(this.uComposite.blurMix, layerApplyBlur ? blurMix : 0.0)
      gl.uniform1f(this.uComposite.softEdge, spec.isOutline ? 0.0 : softEdge)
      gl.uniform1f(this.uComposite.outlineEdge, spec.userOutline ? 2.0 : (spec.isOutline ? 1.0 : 0.0))
      gl.uniform1f(this.uComposite.rawGamma, rawGamma)
      gl.uniform1f(this.uComposite.visBoost, isBgOutline ? 0.0 : instanceVisBoost)
      gl.uniform1i(this.uComposite.vividHighlight, vividMode)
      gl.uniform1f(this.uComposite.vividFloor, vividFloor)
      gl.uniform1i(this.uComposite.dilatePx, dilatePx)
      gl.uniform3f(this.uComposite.rimColor, rimR, rimG, rimB)
      gl.uniform1f(this.uComposite.rimAlpha, rimAlpha)
      gl.uniform2i(this.uComposite.maxCoord, fbW - 1, fbH - 1)
      gl.bindVertexArray(this.emptyVao)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.bindVertexArray(null)

      // Pass 3: Subtle AA hairlines around individual cells on FBO fallback (only when large enough or explicit userOutline)
      const wantPassBorders = avgCellHeightCssPx >= 3.6
      if ((wantPassBorders || spec.userOutline) && batch.count > 0 && this.progCellBorder) {
        gl.useProgram(this.progCellBorder)
        gl.uniform2f(this.uCellBorder.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
        gl.uniform2f(this.uCellBorder.camScale, camScaleX, camScaleY)
        gl.uniform2f(this.uCellBorder.viewportPx, fbW, fbH)
        gl.uniform2f(this.uCellBorder.invViewport2, invFbW2, invFbH2)
        if (spec.selectionPreview && !spec.userOutline) {
          gl.uniform3f(this.uCellBorder.color, rimR, rimG, rimB)
          gl.uniform1f(this.uCellBorder.colorScale, 1.0)
        } else {
          gl.uniform3f(this.uCellBorder.color, cr, cg, cb)
          gl.uniform1f(this.uCellBorder.colorScale, spec.userOutline ? 1.0 : (isDarkTheme ? 0.42 : 0.62))
        }
        gl.uniform1f(
          this.uCellBorder.alpha,
          spec.selectionPreview
            ? 0.62
            : spec.userOutline
              ? (spec.dimBorder ? Math.max(0.24, opacity * 1.0) : Math.min(0.92, opacity + 0.14))
              : spec.isOutline
                ? Math.min(0.36, opacity * 1.15)
                : (spec.dimBorder ? Math.max(0.14, opacity * 0.55) : (isDarkTheme ? 0.52 : 0.44)),
        )
        gl.uniform1f(
          this.uCellBorder.borderPx,
          spec.userOutline
            ? Math.max(0.95, dpr * 0.95)
            : spec.selectionPreview
              ? Math.max(0.65, dpr * 0.65)
              : Math.max(0.55, dpr * 0.55),
        )
        this.drawBatchVisible(gl, batch, vx0, vy0, vx1, vy1)
      }
    }

    if (deferredAnyFetch) params.onDeferredChunkFetch?.()
    if (anyCellsDrawn) return 'cells'
    return 'cells'
  }

  private renderCanvas2dFallback(
    store: CellPackStore,
    params: CellRenderParams,
    dpr: number,
    wantCells: boolean,
    vx0: number,
    vy0: number,
    vx1: number,
    vy1: number,
  ): CellRenderMode {
    const ctx = this.ctx2d
    if (!ctx) return 'idle'
    const { width, height, vbX, vbY, k, layers, backgroundOutline, onDataReady } = params
    const deferChunkFetch = Boolean(params.deferChunkFetch)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    const index = store.index
    const [dx0, dy0] = index.die_bbox_dbu
    const [spanX, spanY] = index.chunk_span_dbu
    const invDbu = 1 / index.dbu
    const invK = 1 / k
    const qUm = index.pos_quantum_dbu * invDbu
    const avgCellHeightCssPx = this.avgCellHeightUm * invK
    const { blurT } = computeZoomBlur(
      avgCellHeightCssPx,
      params.zoom ?? 1,
      Math.min(width, height),
      params.blurStrength ?? 1.0,
    )
    const drawBorders = avgCellHeightCssPx >= 4.0 && blurT === 0

    let drawnCells = false
    let deferredAnyFetch = false
    const userOpacity = Math.max(0.15, Math.min(1.0, params.baseOpacity ?? 1.0))
    const vtOv = params.vtColorOverlay
    let vtCellsReady2d = false
    const vtPixelUm = index.vt_raster?.pixel_um ?? 0
    const wantVtCells2d = wantCells && (params.zoom ?? 1) >= 2.0 && (avgCellHeightCssPx >= 1.0 || (vtPixelUm > 0 && k < vtPixelUm * 0.25))
    if (vtOv && vtOv.nodeIds.length > 0 && store.hasCellAttrs && wantVtCells2d) {
      const vtRes = store.visibleChunksForNodesCapped(vtOv.nodeIds, vx0, vy0, vx1, vy1, 120_000, 1_200)
      if (vtRes && vtRes.metas.length > 0) {
        const visVtMetas = vtRes.metas
        const decodedVt: DecodedChunkBlock[] = []
        const missingVtMetas: ChunkBlockMeta[] = []
        for (let i = 0; i < visVtMetas.length; i++) {
          const dec = store.getChunk(visVtMetas[i].key)
          if (dec && dec.attrs) decodedVt.push(dec)
          else missingVtMetas.push(visVtMetas[i])
        }
        if (missingVtMetas.length > 0) {
          if (deferChunkFetch) deferredAnyFetch = true
          else store.ensureVisibleChunks(missingVtMetas, onDataReady)
        }
        if (decodedVt.length > 0 && missingVtMetas.length === 0) {
          vtCellsReady2d = true
          drawnCells = true
          const vtOp = Math.max(0.2, Math.min(1.0, vtOv.opacity ?? 0.92))
          const kindMask = params.kindMask ?? 7
          const hasCellKinds = store.hasCellKinds
          const rawFocusCode =
            vtOv.focusClass === 'lvt' ? 1
              : vtOv.focusClass === 'rvt' ? 2
                : vtOv.focusClass === 'hvt' ? 3
                  : vtOv.focusClass === 'lvt_llp' ? 5
                    : vtOv.focusClass === 'rvt_llp' ? 6
                      : vtOv.focusClass === 'hvt_llp' ? 7
                        : 0
          const focusCode = vtOv.splitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
          const vtPalette6: Record<number, string> = {
            1: `rgba(234,88,12,${(0.88 * vtOp).toFixed(2)})`,
            5: `rgba(234,179,8,${(0.88 * vtOp).toFixed(2)})`,
            2: `rgba(37,99,235,${(0.82 * vtOp).toFixed(2)})`,
            6: `rgba(6,182,212,${(0.82 * vtOp).toFixed(2)})`,
            3: `rgba(21,128,61,${(0.80 * vtOp).toFixed(2)})`,
            7: `rgba(132,204,22,${(0.80 * vtOp).toFixed(2)})`,
          }
          const vtPalette3: Record<number, string> = {
            1: `rgba(234,88,12,${(0.88 * vtOp).toFixed(2)})`,
            2: `rgba(37,99,235,${(0.80 * vtOp).toFixed(2)})`,
            3: `rgba(21,128,61,${(0.78 * vtOp).toFixed(2)})`,
          }
          const dimFill = `rgba(148,163,184,${(0.14 * vtOp).toFixed(2)})`
          const otherFill = `rgba(148,163,184,${(0.26 * vtOp).toFixed(2)})`
          ctx.strokeStyle = 'rgba(15,23,42,0.22)'
          ctx.lineWidth = 0.85
          for (const ch of decodedVt) {
            const origX = (dx0 + ch.cx * spanX) * invDbu
            const origY = (dy0 + ch.cy * spanY) * invDbu
            const attrs = ch.attrs!
            for (let i = 0; i < ch.cellCount; i++) {
              const rawSid = ch.sizeIdx[i]
              if (hasCellKinds) {
                const kind = (rawSid >> 14) & 3
                if (((kindMask >> kind) & 1) === 0) continue
              }
              const sz = index.size_table_dbu[hasCellKinds ? (rawSid & 0x3fff) : rawSid]
              if (!sz) continue
              const ux = origX + ch.xs[i] * qUm
              const uy = origY + ch.ys[i] * qUm
              const uw = sz[0] * invDbu
              const uh = sz[1] * invDbu
              if (ux + uw < vx0 || ux > vx1 || uy + uh < vy0 || uy > vy1) continue
              const rawVt = attrs[i] & 0x0f
              const vt = rawVt === 4 ? 1 : rawVt === 8 ? 5 : rawVt
              const fam = (vt === 1 || vt === 5) ? 1 : (vt === 2 || vt === 6) ? 2 : (vt === 3 || vt === 7) ? 3 : 0
              let fill = vtOv.splitLlp ? (vtPalette6[vt] ?? otherFill) : (vtPalette3[fam] ?? otherFill)
              if (focusCode !== 0) {
                const matched = vtOv.splitLlp ? vt === focusCode : fam === focusCode
                if (!matched) {
                  if (vtOv.filterMode === 'over' && (focusCode === 1 || focusCode === 5)) continue
                  fill = dimFill
                } else if (vtOv.filterMode === 'over' && fam === 1) {
                  fill = (vtOv.splitLlp && vt === 5)
                    ? `rgba(217,119,6,${(0.94 * vtOp).toFixed(2)})`
                    : `rgba(220,38,38,${(0.94 * vtOp).toFixed(2)})`
                }
              } else if (vtOv.filterMode === 'over') {
                if (fam !== 1) continue
                fill = (vtOv.splitLlp && vt === 5)
                  ? `rgba(217,119,6,${(0.95 * vtOp).toFixed(2)})`
                  : `rgba(220,38,38,${(0.95 * vtOp).toFixed(2)})`
              } else if (vtOv.filterMode === 'near' && fam !== 1) {
                fill = dimFill
              }
              const sx = (ux - vbX) * invK
              const sy = (-(uy + uh) - vbY) * invK
              const sw = Math.max(1, uw * invK)
              const sh = Math.max(1, uh * invK)
              ctx.fillStyle = fill
              ctx.fillRect(sx, sy, sw, sh)
              if (drawBorders && sh >= 4.0 && sw >= 3.2) {
                ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(0.5, sw - 1), Math.max(0.5, sh - 1))
              }
            }
          }
        }
      }
    }
    vtOv?.onVtCellsReady?.(vtCellsReady2d)

    const isDarkTheme = Boolean(params.isDarkTheme)
    const hasFocused = (layers.length > 1 && layers.some(l => l.focused && !l.selectionPreview)) || layers.some(l => l.dimmed)
    const orderedLayers = [
      ...layers.filter(l => !l.focused && !l.selected && !l.selectionPreview),
      ...layers.filter(l => l.focused && !l.selected && !l.selectionPreview),
      ...layers.filter(l => l.selected && !l.selectionPreview),
      ...layers.filter(l => l.selectionPreview),
    ]
    const nameStore2d = params.cellNamePackStore ?? null
    const passes: { nodeIds: number[]; deepPaths?: string[]; color: string; opacity: number; isOutline: boolean; userOutline: boolean; selected: boolean; selectionPreview: boolean; isDim: boolean }[] = []
    if (backgroundOutline && backgroundOutline.nodeIds.length > 0 && backgroundOutline.opacity > 0.005 && !vtCellsReady2d) {
      passes.push({ nodeIds: backgroundOutline.nodeIds, color: backgroundOutline.color, opacity: backgroundOutline.opacity, isOutline: true, userOutline: false, selected: false, selectionPreview: false, isDim: true })
    }
    for (const layer of orderedLayers) {
      const hasNodes = layer.nodeIds.length > 0
      const hasDeep = Boolean(nameStore2d && layer.deepPaths && layer.deepPaths.length > 0)
      if (!hasNodes && !hasDeep) continue
      const isSelected = Boolean(layer.selected || layer.selectionPreview)
      const isDim = Boolean(layer.dimmed || (!isSelected && hasFocused && !layer.focused))
      const layerOpacity = isDim
        ? Math.max(0.08, userOpacity * 0.22)
        : (isSelected || layer.focused ? Math.min(0.98, userOpacity * 1.24) : userOpacity)
      if (hasNodes) {
        passes.push({ nodeIds: layer.nodeIds, color: layer.color, opacity: layerOpacity, isOutline: Boolean(layer.outlineOnly), userOutline: Boolean(layer.outlineOnly), selected: isSelected, selectionPreview: Boolean(layer.selectionPreview), isDim })
      }
      if (hasDeep && layer.deepPaths) {
        passes.push({ nodeIds: [], deepPaths: layer.deepPaths, color: layer.color, opacity: layerOpacity, isOutline: Boolean(layer.outlineOnly), userOutline: Boolean(layer.outlineOnly), selected: isSelected, selectionPreview: Boolean(layer.selectionPreview), isDim })
      }
    }
    const viewportAreaCss2d = Math.max(1, width * height)
    const passCellCounts2d = passes.map(p => {
      if (p.deepPaths && p.deepPaths.length > 0 && nameStore2d) {
        let total = 0
        for (const dp of p.deepPaths) total += nameStore2d.getDeepModuleCells(dp)?.count ?? 0
        return total
      }
      return sumLayerNodeCells(store, p.nodeIds)
    })
    let totalVividCells2d = 0
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i]
      if (!(p.isOutline && !p.userOutline) && !p.isDim) totalVividCells2d += passCellCounts2d[i]
    }
    const hasCellKinds = store.hasCellKinds
    const kindMask = params.kindMask ?? 7
    for (let pi = 0; pi < passes.length; pi++) {
      const pass = passes[pi]
      const [cr, cg, cb] = hexToRgbTuple(pass.color, [0.18, 0.5, 0.85])
      const r8 = Math.round(cr * 255)
      const g8 = Math.round(cg * 255)
      const b8 = Math.round(cb * 255)
      const layerOpacity = pass.opacity

      const isBgOutline = pass.isOutline && !pass.userOutline
      const passVivid = !isBgOutline && !pass.isDim

      if (pass.deepPaths && pass.deepPaths.length > 0 && nameStore2d) {
        const deepSets: DeepModuleCellPoints[] = []
        for (const dp of pass.deepPaths) {
          const cached = nameStore2d.getDeepModuleCells(dp)
          if (cached) {
            if (cached.count > 0) deepSets.push(cached)
          } else if (deferChunkFetch) {
            deferredAnyFetch = true
          } else {
            nameStore2d.ensureDeepModuleCells(dp, onDataReady)
          }
        }
        if (deepSets.length > 0) {
          drawnCells = true
          const [ndx0, ndy0, ndx1, ndy1] = nameStore2d.index.die_bbox_um
          const ndW = Math.max(ndx1 - ndx0, 1e-6)
          const ndH = Math.max(ndy1 - ndy0, 1e-6)
          const avgH = Math.max(0.15, store.avgCellHeightUm)
          const tolUm = Math.max(0.25, Math.hypot(ndW / 65535, ndH / 65535) * 1.8)
          const tmpRect = new Float64Array(4)
          const wantExact = avgCellHeightCssPx >= 1.1
          const zoomGrow2d = Math.max(0, Math.min(1, (0.95 - avgCellHeightCssPx) / 0.55))
          const baseMin2d = pass.selectionPreview ? (1.0 + 1.3 * zoomGrow2d) : (1.0 + 1.0 * zoomGrow2d)
          const denseT2d = passVivid
            ? computeLayerDenseFactor(passCellCounts2d[pi], passCellCounts2d[pi], totalVividCells2d, viewportAreaCss2d)
            : 0
          const minPx2d = passVivid ? baseMin2d + (1.0 - baseMin2d) * denseT2d : 1.0
          ctx.filter = 'none'
          ctx.fillStyle = `rgba(${r8},${g8},${b8},${pass.userOutline ? layerOpacity * 0.12 : (passVivid ? Math.min(0.88, layerOpacity * 0.86) : layerOpacity * 0.86)})`
          ctx.beginPath()
          for (const ds of deepSets) {
            const ancIds = wantExact ? store.findDeepestAncestorNodeIds(ds.path) : null
            const ancSet = ancIds && ancIds.length > 0 ? new Set<number>(ancIds) : null
            for (let i = 0; i < ds.count; i++) {
              const kc = ds.kinds[i] & 3
              if (((kindMask >> kc) & 1) === 0) continue
              let ux = ndx0 + (ds.xq[i] / 65535) * ndW
              let uy = ndy0 + (ds.yq[i] / 65535) * ndH
              let uw = kc === 1 ? avgH * 2.4 : (kc === 2 ? avgH * 1.9 : avgH * 1.15)
              let uh = avgH
              if (wantExact && store.findCellBoxNearOrigin(ux, uy, tolUm, kc, tmpRect, ancSet)) {
                ux = tmpRect[0]
                uy = tmpRect[1]
                uw = tmpRect[2]
                uh = tmpRect[3]
              }
              if (ux + uw < vx0 || ux > vx1 || uy + uh < vy0 || uy > vy1) continue
              const rawSx = (ux - vbX) * invK
              const rawSy = (-(uy + uh) - vbY) * invK
              const sw = Math.max(minPx2d, uw * invK)
              const sh = Math.max(minPx2d, uh * invK)
              ctx.rect(rawSx, rawSy, sw, sh)
            }
          }
          ctx.fill()
        }
        continue
      }

      const decodedChunks: DecodedChunkBlock[] = []
      const missingChunks: ChunkBlockMeta[] = []
      const res = store.visibleChunksForNodesCapped(pass.nodeIds, vx0, vy0, vx1, vy1, 500_000, 12_000)
      if (res) {
        const visMetas = res.metas
        for (let i = 0; i < visMetas.length; i++) {
          const m = visMetas[i]
          const dec = store.getChunk(m.key)
          if (dec) decodedChunks.push(dec)
          else missingChunks.push(m)
        }
        if (missingChunks.length > 0) {
          if (deferChunkFetch) deferredAnyFetch = true
          else store.ensureVisibleChunks(missingChunks, onDataReady)
        }
      }
      let drawn2dCount = 0
      for (let i = 0; i < decodedChunks.length; i++) drawn2dCount += decodedChunks[i].cellCount
      const denseT2d = passVivid
        ? computeLayerDenseFactor(passCellCounts2d[pi], drawn2dCount, totalVividCells2d, viewportAreaCss2d)
        : 0

      if (decodedChunks.length > 0) {
        drawnCells = true
        const isVivid2d = passVivid
        const zoomGrow2d = Math.max(0, Math.min(1, (0.95 - avgCellHeightCssPx) / 0.55))
        const baseMin2d = pass.selectionPreview ? (1.0 + 1.3 * zoomGrow2d) : (1.0 + 1.0 * zoomGrow2d)
        const denseMin2d = 1.0
        const minPx2d = isVivid2d ? baseMin2d + (denseMin2d - baseMin2d) * denseT2d : 1.0
        const borderFade2d = Math.max(0, Math.min(1, (avgCellHeightCssPx - 4.0) / 5.0))
        const wantBorders2d = borderFade2d > 0.02
        const borderAlpha2d = pass.selectionPreview
          ? 0.58 * borderFade2d
          : pass.isOutline
            ? Math.min(0.34, layerOpacity * 1.1) * borderFade2d
            : (isDarkTheme ? 0.46 : 0.38) * borderFade2d
        const darkMul2d = isDarkTheme ? 0.42 : 0.62
        ctx.filter = 'none'
        ctx.fillStyle = `rgba(${r8},${g8},${b8},${pass.userOutline ? layerOpacity * 0.12 : (isVivid2d ? Math.min(0.88, layerOpacity * 0.86) : (pass.isOutline ? layerOpacity * 0.48 : layerOpacity * 0.86))})`
        ctx.strokeStyle = pass.selectionPreview && !pass.userOutline
          ? (isDarkTheme ? `rgba(224,242,254,${borderAlpha2d.toFixed(3)})` : `rgba(30,64,175,${borderAlpha2d.toFixed(3)})`)
          : pass.userOutline
            ? `rgba(${r8},${g8},${b8},${Math.min(0.92, layerOpacity + 0.14)})`
            : `rgba(${Math.round(r8 * darkMul2d)},${Math.round(g8 * darkMul2d)},${Math.round(b8 * darkMul2d)},${borderAlpha2d.toFixed(3)})`
        ctx.lineWidth = pass.userOutline ? 1.0 : 0.85
        const strokeRects: number[] = []
        ctx.beginPath()
        let hasFill = false
        for (const ch of decodedChunks) {
          const origX = (dx0 + ch.cx * spanX) * invDbu
          const origY = (dy0 + ch.cy * spanY) * invDbu
          for (let i = 0; i < ch.cellCount; i++) {
            const rawSid = ch.sizeIdx[i]
            if (hasCellKinds) {
              const kind = (rawSid >> 14) & 3
              if (((kindMask >> kind) & 1) === 0) continue
            }
            const sz = index.size_table_dbu[hasCellKinds ? (rawSid & 0x3fff) : rawSid]
            if (!sz) continue
            const ux = origX + ch.xs[i] * qUm
            const uy = origY + ch.ys[i] * qUm
            const uw = sz[0] * invDbu
            const uh = sz[1] * invDbu
            if (ux + uw < vx0 || ux > vx1 || uy + uh < vy0 || uy > vy1) continue
            const rawSx = (ux - vbX) * invK
            const rawSy = (-(uy + uh) - vbY) * invK
            const rawSw = uw * invK
            const rawSh = uh * invK
            const sw = Math.max(minPx2d, rawSw)
            const sh = Math.max(minPx2d, rawSh)
            const sx = rawSw < minPx2d ? rawSx + (rawSw - sw) * 0.5 : rawSx
            const sy = rawSh < minPx2d ? rawSy + (rawSh - sh) * 0.5 : rawSy
            if (!pass.userOutline) {
              ctx.rect(sx, sy, sw, sh)
              hasFill = true
              if (wantBorders2d && sh >= 4.0 && sw >= 3.2) strokeRects.push(sx + 0.5, sy + 0.5, Math.max(0.5, sw - 1), Math.max(0.5, sh - 1))
            } else if (sw >= 3 && sh >= 3) {
              strokeRects.push(sx + 0.5, sy + 0.5, Math.max(1, sw - 1), Math.max(1, sh - 1))
            } else {
              ctx.rect(sx, sy, sw, sh)
              hasFill = true
            }
          }
        }
        if (hasFill) ctx.fill()
        if (strokeRects.length > 0) {
          ctx.beginPath()
          for (let si = 0; si < strokeRects.length; si += 4) {
            ctx.rect(strokeRects[si], strokeRects[si + 1], strokeRects[si + 2], strokeRects[si + 3])
          }
          ctx.stroke()
        }
        ctx.filter = 'none'
      }
    }
    if (deferredAnyFetch) params.onDeferredChunkFetch?.()
    if (drawnCells) return 'cells'
    return 'cells'
  }
}
