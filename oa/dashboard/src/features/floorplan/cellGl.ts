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

import type { CellPackIndex, CellPackStore, ChunkBlockMeta, DecodedChunkBlock, DecodedCoverageBlock } from './cellPack'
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

const COV_ACCUM_VS = `#version 300 es
precision highp float;
uniform vec4 u_rectUm; // (x0, y0, x1, y1) in CAD µm
uniform vec4 u_uvRect; // (u0, v0, u1, v1) in coverage texture UV
uniform vec4 u_vb;     // (vbX, vbY, vbW, vbH)
out vec2 v_uv;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  float ux = mix(u_rectUm.x, u_rectUm.z, c.x);
  float uy = mix(u_rectUm.y, u_rectUm.w, c.y);
  float nx = ((ux - u_vb.x) / u_vb.z) * 2.0 - 1.0;
  float ny = 1.0 - ((-uy - u_vb.y) / u_vb.w) * 2.0;
  v_uv = mix(u_uvRect.xy, u_uvRect.zw, c);
  gl_Position = vec4(nx, ny, 0.0, 1.0);
}
`

const COV_ACCUM_FS = `#version 300 es
precision highp float;
uniform sampler2D u_covTex;
uniform vec4 u_uvRect;
uniform vec2 u_covTexSize;
uniform int u_covNearest;
uniform vec2 u_covTexelStep;
uniform int u_covMaxFootprint;
in vec2 v_uv;
out vec4 o_cov;
void main() {
  if (u_covNearest != 0) {
    vec2 uvLo = min(u_uvRect.xy, u_uvRect.zw);
    vec2 uvHi = max(u_uvRect.xy, u_uvRect.zw);
    vec2 clampedUv = clamp(v_uv, uvLo, uvHi);
    ivec2 tMax = max(ivec2(0), ivec2(u_covTexSize) - ivec2(1));
    ivec2 tc = clamp(ivec2(floor(clampedUv * u_covTexSize)), ivec2(0), tMax);
    float v = texelFetch(u_covTex, tc, 0).r;
    if (u_covMaxFootprint > 0) {
      int r = u_covMaxFootprint;
      ivec2 loIdx = clamp(ivec2(floor(uvLo * u_covTexSize)), ivec2(0), tMax);
      ivec2 hiIdx = clamp(ivec2(floor(uvHi * u_covTexSize)), ivec2(0), tMax);
      vec2 halfSpan = u_covTexelStep * u_covTexSize * float(r);
      ivec2 dMin = clamp(ivec2(floor(clampedUv * u_covTexSize - halfSpan)), loIdx, hiIdx);
      ivec2 dMax = clamp(ivec2(floor(clampedUv * u_covTexSize + halfSpan)), loIdx, hiIdx);
      for (int dy = -2; dy <= 2; dy++) {
        int ty = tc.y + dy;
        if (dy < -r || dy > r || ty < dMin.y || ty > dMax.y) continue;
        for (int dx = -2; dx <= 2; dx++) {
          int tx = tc.x + dx;
          if (dx < -r || dx > r || (dx == 0 && dy == 0) || tx < dMin.x || tx > dMax.x) continue;
          v = max(v, texelFetch(u_covTex, ivec2(tx, ty), 0).r);
        }
      }
    }
    o_cov = vec4(v, 0.0, 0.0, 1.0);
    return;
  }
  float v = texture(u_covTex, v_uv).r;
  o_cov = vec4(v, 0.0, 0.0, 1.0);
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
    if (raw <= 0.015) discard;
    float rL = clamp(texelFetch(u_rawTex, clamp(p + ivec2(-1, 0), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rR = clamp(texelFetch(u_rawTex, clamp(p + ivec2(1, 0), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rD = clamp(texelFetch(u_rawTex, clamp(p + ivec2(0, -1), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float rU = clamp(texelFetch(u_rawTex, clamp(p + ivec2(0, 1), ivec2(0), u_maxCoord), 0).r, 0.0, 1.0);
    float minN = min(min(rL, rR), min(rD, rU));
    float edge = clamp((raw - minN) * 2.4, 0.0, 1.0);
    float bodyAlpha = u_opacity * 0.52 * pow(raw, 0.72);
    float edgeAlpha = min(0.62, u_opacity * 1.55) * edge * u_outlineEdge;
    float alpha = max(bodyAlpha, edgeAlpha);
    vec3 col = mix(u_color, u_color * 0.62, edge);
    o_color = vec4(col * alpha, alpha);
    return;
  }
  // High-contrast vivid highlight / selection mode (matches cellPaintOverlay.ts crisp solid punch
  // on both small/moderate modules and 1M+ cell chips without watercolor bleed or bloating)
  if (u_vividHighlight > 0) {
    int stepPx = max(1, u_dilatePx);
    float denseMix = clamp((0.86 - u_vividFloor) / 0.12, 0.0, 1.0);
    if (raw > 0.0004) {
      float gamma = mix(0.25, 0.30, denseMix);
      float coreVis = clamp(u_vividFloor + (0.96 - u_vividFloor) * pow(raw, gamma), u_vividFloor, 0.96);
      float fillAlpha = clamp(u_opacity * coreVis, 0.0, 0.96);
      vec3 col = u_color;
      float alpha = fillAlpha;
      if (u_rimAlpha > 0.001 && u_vividHighlight == 1 && denseMix < 0.55) {
        float nL = texelFetch(u_rawTex, clamp(p + ivec2(-stepPx, 0), ivec2(0), u_maxCoord), 0).r;
        float nR = texelFetch(u_rawTex, clamp(p + ivec2(stepPx, 0), ivec2(0), u_maxCoord), 0).r;
        float nD = texelFetch(u_rawTex, clamp(p + ivec2(0, -stepPx), ivec2(0), u_maxCoord), 0).r;
        float nU = texelFetch(u_rawTex, clamp(p + ivec2(0, stepPx), ivec2(0), u_maxCoord), 0).r;
        float minCard = min(min(nL, nR), min(nD, nU));
        if (minCard <= 0.0004) {
          col = mix(u_color, u_rimColor, mix(0.28, 0.12, denseMix));
          alpha = max(fillAlpha, min(0.96, u_rimAlpha));
        }
      }
      o_color = vec4(col * alpha, alpha);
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
          float rimA = clamp(u_rimAlpha * (maxCard > dilateThresh ? mix(0.84, 0.72, denseMix) : mix(0.50, 0.34, denseMix)), 0.0, 0.92);
          o_color = vec4(u_rimColor * rimA, rimA);
          return;
        }
        vec3 col = mix(u_color, u_rimColor, 0.36);
        float alpha = clamp(u_opacity * (maxCard > dilateThresh ? 0.84 : 0.52), 0.0, 0.92);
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
  if (u_borderPx > 0.0) {
    bool isBorder = false;
    float bScale = 1.0;
    if (u_minBorderSizePx <= 0.0) {
      float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
      float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
      isBorder = min(dx, dy) <= u_borderPx;
    } else if (v_sizePx.y >= u_minBorderSizePx) {
      float b = u_borderPx;
      bool edgeY = (v_sizePx.y >= 2.5 * b)
        ? (min(v_localPx.y, v_sizePx.y - v_localPx.y) <= b)
        : (v_localPx.y <= b);
      bool edgeX = (v_sizePx.x >= 2.5 * b)
        ? (min(v_localPx.x, v_sizePx.x - v_localPx.x) <= b)
        : (v_sizePx.x >= 1.4 * b && v_localPx.x <= min(b, v_sizePx.x * 0.5));
      if (edgeY || edgeX) {
        isBorder = true;
      } else if (v_sizePx.x < 1.4 * b && v_localPx.x <= 0.55 * b) {
        isBorder = true;
        bScale = 0.55;
      }
    }
    if (isBorder) {
      float ba = u_borderAlpha * bScale;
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
  float b = u_borderPx;
  float aScale = 1.0;
  if (u_colorScale >= 0.99) {
    float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
    float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
    if (min(dx, dy) > b) discard;
  } else {
    if (v_sizePx.y < 1.3 * b) discard;
    bool edgeY = (v_sizePx.y >= 2.5 * b)
      ? (min(v_localPx.y, v_sizePx.y - v_localPx.y) <= b)
      : (v_localPx.y <= b);
    bool edgeX = (v_sizePx.x >= 2.5 * b)
      ? (min(v_localPx.x, v_sizePx.x - v_localPx.x) <= b)
      : (v_sizePx.x >= 1.4 * b && v_localPx.x <= min(b, v_sizePx.x * 0.5));
    if (!edgeY && !edgeX) {
      if (v_sizePx.x < 1.4 * b && v_localPx.x <= 0.55 * b) {
        aScale = 0.55;
      } else {
        discard;
      }
    }
  }
  vec3 c = u_color * u_colorScale;
  float a = u_alpha * aScale;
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
  float b = u_borderPx;
  if (b > 0.0 && v_sizePx.y >= 1.3 * b) {
    bool edgeY = (v_sizePx.y >= 2.5 * b)
      ? (min(v_localPx.y, v_sizePx.y - v_localPx.y) <= b)
      : (v_localPx.y <= b);
    bool edgeX = (v_sizePx.x >= 2.5 * b)
      ? (min(v_localPx.x, v_sizePx.x - v_localPx.x) <= b)
      : (v_sizePx.x >= 1.4 * b && v_localPx.x <= min(b, v_sizePx.x * 0.5));
    if (edgeY || edgeX) {
      rgb *= 0.58;
      alpha = min(0.98, alpha + 0.12);
    } else if (v_sizePx.x < 1.4 * b && v_localPx.x <= 0.55 * b) {
      rgb *= 0.76;
      alpha = min(0.98, alpha + 0.06);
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
const MAX_GPU_BATCHES = 20
const MAX_GPU_BATCH_BYTES = 96 * 1024 * 1024
const MAX_PER_NODE_COV_TEXTURES = 256
const MAX_COMPOSITE_COV_TEXTURES = 24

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
  missingChunks: ChunkBlockMeta[]
  hasMissing: boolean
}

interface NodeIdsCacheKey {
  nodeIdsRef: readonly number[]
  nodeIdsCopy: Int32Array
}

interface CompositeCovEntry extends NodeIdsCacheKey {
  tex: WebGLTexture
  covRev: number
  bx: number
  by: number
  bw: number
  bh: number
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
 * Returns true once zoomed in far enough that individual standard cells are clearly distinguishable
 * without blur merge (average cell row height >= 2.2 CSS px).
 */
export function areCellsDistinguishable(
  avgCellHeightUm: number,
  k: number,
  zoom: number,
  stageMinPx: number,
  blurStrength: number,
): boolean {
  if (!(k > 0) || !(avgCellHeightUm > 0)) return false
  const avgCellHeightCssPx = avgCellHeightUm / k
  if (avgCellHeightCssPx < 2.2) return false
  const { blurT } = computeZoomBlur(avgCellHeightCssPx, zoom, stageMinPx, blurStrength)
  return blurT === 0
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
  private progCovAccum: WebGLProgram | null = null
  private progBlur: WebGLProgram | null = null
  private progComposite: WebGLProgram | null = null
  private progCellBorder: WebGLProgram | null = null
  private progCellVt: WebGLProgram | null = null
  private progCellDrive: WebGLProgram | null = null
  private progCellAttrAccum: WebGLProgram | null = null
  private progBlurRgba: WebGLProgram | null = null
  private progHeatmapShade: WebGLProgram | null = null
  private emptyVao: WebGLVertexArrayObject | null = null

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
  private readonly cellBatches = new Map<string, GpuCellBatch>()
  private gpuBatchBytes = 0
  private stagingBuf = new ArrayBuffer(65_536 * BATCH_STRIDE_BYTES)
  private stagingF32 = new Float32Array(this.stagingBuf)
  private stagingU32 = new Uint32Array(this.stagingBuf)
  private readonly covTextures = new Map<number, WebGLTexture>()
  private readonly compositeCovCache = new Map<string, CompositeCovEntry>()

  // Uniform locations
  private uCellAccum: Record<string, WebGLUniformLocation | null> = {}
  private uCellDirect: Record<string, WebGLUniformLocation | null> = {}
  private uCovAccum: Record<string, WebGLUniformLocation | null> = {}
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
    this.progCellAccum = linkProgram(gl, CELL_ACCUM_VS, CELL_ACCUM_FS)
    this.progCellDirect = linkProgram(gl, CELL_DIRECT_VS, CELL_DIRECT_FS)
    this.progCovAccum = linkProgram(gl, COV_ACCUM_VS, COV_ACCUM_FS)
    this.progBlur = linkProgram(gl, COMPOSITE_VS, BLUR_FS)
    this.progComposite = linkProgram(gl, COMPOSITE_VS, COMPOSITE_FS)
    this.progCellBorder = linkProgram(gl, CELL_BORDER_VS, CELL_BORDER_FS)
    this.progCellVt = linkProgram(gl, CELL_VT_VS, CELL_VT_FS)
    this.progCellDrive = linkProgram(gl, CELL_DRIVE_VS, CELL_VT_FS)
    this.progCellAttrAccum = linkProgram(gl, CELL_ATTR_ACCUM_VS, CELL_ATTR_ACCUM_FS)
    this.progBlurRgba = linkProgram(gl, COMPOSITE_VS, BLUR_RGBA_FS)
    this.progHeatmapShade = linkProgram(gl, COMPOSITE_VS, HEATMAP_SHADE_FS)
    this.emptyVao = gl.createVertexArray()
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
    this.uCovAccum = {
      rectUm: gl.getUniformLocation(this.progCovAccum, 'u_rectUm'),
      uvRect: gl.getUniformLocation(this.progCovAccum, 'u_uvRect'),
      vb: gl.getUniformLocation(this.progCovAccum, 'u_vb'),
      covTex: gl.getUniformLocation(this.progCovAccum, 'u_covTex'),
      covTexSize: gl.getUniformLocation(this.progCovAccum, 'u_covTexSize'),
      covNearest: gl.getUniformLocation(this.progCovAccum, 'u_covNearest'),
      covTexelStep: gl.getUniformLocation(this.progCovAccum, 'u_covTexelStep'),
      covMaxFootprint: gl.getUniformLocation(this.progCovAccum, 'u_covMaxFootprint'),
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
      for (const tex of this.covTextures.values()) gl.deleteTexture(tex)
      for (const entry of this.compositeCovCache.values()) gl.deleteTexture(entry.tex)
    }
    this.cellBatches.clear()
    this.gpuBatchBytes = 0
    this.covTextures.clear()
    this.compositeCovCache.clear()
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
      if (this.progCellAccum) gl.deleteProgram(this.progCellAccum)
      if (this.progCellDirect) gl.deleteProgram(this.progCellDirect)
      if (this.progCovAccum) gl.deleteProgram(this.progCovAccum)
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

  private syncPack(index: CellPackIndex): void {
    if (this.packId === index.pack_id) return
    this.clearPackResources()
    this.packId = index.pack_id

    // Estimate median/average cell height for crisp 1px border threshold (>= 3px on screen)
    const sizes = index.size_table_dbu
    if (sizes.length > 0) {
      let sumH = 0
      for (const [, h] of sizes) sumH += h
      this.avgCellHeightUm = Math.max(0.05, (sumH / sizes.length) / index.dbu)
    } else {
      this.avgCellHeightUm = 1.5
    }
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

  private evictOldBatches(gl: WebGL2RenderingContext, keepKey: string): void {
    if (this.cellBatches.size <= MAX_GPU_BATCHES && this.gpuBatchBytes <= MAX_GPU_BATCH_BYTES) return
    for (const [k, old] of this.cellBatches) {
      if (k === keepKey) continue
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
    const index = store.index
    const [dx0, dy0] = index.die_bbox_dbu
    const [spanX, spanY] = index.chunk_span_dbu
    const invDbu = 1 / index.dbu
    const curVbSpan = Math.max(vbW, vbH)
    const decodeRev = store.chunkDecodeRev

    const existing = this.cellBatches.get(cacheKey)
    if (
      existing
      && existing.kindMask === kindMask
      && existing.requireAttrs === requireAttrs
      && sameNodeIds(existing, nodeIds)
      && vx0 >= existing.overscanBox[0]
      && vx1 <= existing.overscanBox[2]
      && vy0 >= existing.overscanBox[1]
      && vy1 <= existing.overscanBox[3]
      && (existing.count <= 45_000 || curVbSpan >= existing.builtVbSpan * 0.35)
      && (!existing.hasMissing || existing.chunkDecodeRev === decodeRev)
    ) {
      // Refresh LRU order
      this.cellBatches.delete(cacheKey)
      this.cellBatches.set(cacheKey, existing)
      let vpHasMissing = false
      if (existing.hasMissing && existing.missingChunks.length > 0) {
        if (deferChunkFetch) onDeferred()
        else store.ensureVisibleChunks(existing.missingChunks, onDataReady)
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
      }
      return {
        batch: existing,
        vpHasMissing,
        estimatedCells: existing.builtVpCells,
        estimatedChunks: existing.builtVpChunks,
      }
    }

    // Check exact viewport budget first so overscan never causes false fallback to L0 coverage
    const vpRes = store.visibleChunksForNodesCapped(nodeIds, vx0, vy0, vx1, vy1, maxCells, maxChunks)
    if (!vpRes) return null

    let chosenRes = vpRes
    let ox0 = vx0
    let oy0 = vy0
    let ox1 = vx1
    let oy1 = vy1
    const padFrac = vpRes.totalCells <= 120_000 ? 0.35 : (vpRes.totalCells <= 260_000 ? 0.18 : 0)
    if (padFrac > 0) {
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
        Math.max(maxCells, 360_000),
        Math.max(maxChunks, 8_000),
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
    const decoded: DecodedChunkBlock[] = []
    const missing: ChunkBlockMeta[] = []
    let maxDecodedCells = 0
    for (let i = 0; i < visMetas.length; i++) {
      const m = visMetas[i]
      const dec = store.getChunk(m.key)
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

    // Anchor at viewport origin in Float64 so Float32 offsets stay nanometer-exact
    const anchorX = vx0
    const anchorY = vy1
    this.ensureStagingCapacity(Math.max(1, maxDecodedCells))
    const f32 = this.stagingF32
    const u32 = this.stagingU32
    const sizeTable = index.size_table_dbu
    const qUm = index.pos_quantum_dbu * invDbu
    const hasCellKinds = store.hasCellKinds
    const allKinds = !hasCellKinds || (kindMask & 7) === 7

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
      for (let i = 0; i < n; i++) {
        const rawSid = sids[i]
        let kind = 0
        let sid = rawSid
        if (hasCellKinds) {
          kind = (rawSid >> 14) & 3
          if (!allKinds && ((kindMask >> kind) & 1) === 0) continue
          sid = rawSid & 0x3fff
        }
        const sz = sizeTable[sid]
        if (!sz) continue
        const cx0 = origX + xs[i] * qUm
        const cy0 = origY + ys[i] * qUm
        const cw = sz[0] * invDbu
        const chUm = sz[1] * invDbu
        if (cx0 + cw < ox0 || cx0 > ox1 || cy0 + chUm < oy0 || cy0 > oy1) continue
        f32[wOff] = cx0 - anchorX
        f32[wOff + 1] = cy0 - anchorY
        f32[wOff + 2] = cw
        f32[wOff + 3] = chUm
        u32[wOff + 4] = ((attrs ? attrs[i] : 0) & 0xff) | (kind << 8)
        wOff += BATCH_STRIDE_WORDS
        outCount += 1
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
      builtVpCells: vpRes.totalCells,
      builtVpChunks: vpRes.metas.length,
      anchorX,
      anchorY,
      overscanBox: [ox0, oy0, ox1, oy1],
      builtVbSpan: curVbSpan,
      kindMask,
      requireAttrs,
      nodeIdsRef: nodeIds,
      nodeIdsCopy: existing && sameNodeIds(existing, nodeIds) ? existing.nodeIdsCopy : Int32Array.from(nodeIds),
      chunkDecodeRev: decodeRev,
      missingChunks: missing,
      hasMissing: missing.length > 0,
    }
    this.cellBatches.set(cacheKey, batch)
    this.gpuBatchBytes += byteLen
    this.evictOldBatches(gl, cacheKey)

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
      estimatedCells: vpRes.totalCells,
      estimatedChunks: vpRes.metas.length,
    }
  }

  private getOrUploadCoverage(gl: WebGL2RenderingContext, cov: DecodedCoverageBlock): WebGLTexture {
    const existing = this.covTextures.get(cov.nodeId)
    if (existing) {
      this.covTextures.delete(cov.nodeId)
      this.covTextures.set(cov.nodeId, existing)
      return existing
    }
    if (this.covTextures.size >= MAX_PER_NODE_COV_TEXTURES) {
      const oldestKey = this.covTextures.keys().next().value
      if (oldestKey !== undefined) {
        const oldTex = this.covTextures.get(oldestKey)
        if (oldTex) gl.deleteTexture(oldTex)
        this.covTextures.delete(oldestKey)
      }
    }
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cov.bw, cov.bh, 0, gl.RED, gl.UNSIGNED_BYTE, cov.data)
    gl.bindTexture(gl.TEXTURE_2D, null)
    this.covTextures.set(cov.nodeId, tex)
    return tex
  }

  /**
   * Collapse multi-node L0 coverage blocks (e.g. 500-4,096 nodes for full-chip outline or a top subsystem)
   * into ONE cached GPU `R8` texture so every pan/zoom frame issues 1 draw call instead of thousands.
   */
  private getOrBuildCompositeCoverage(
    gl: WebGL2RenderingContext,
    store: CellPackStore,
    cacheKey: string,
    nodeIds: readonly number[],
  ): CompositeCovEntry | null {
    const covRev = store.coverageRev
    const existing = this.compositeCovCache.get(cacheKey)
    if (existing && existing.covRev === covRev && sameNodeIds(existing, nodeIds)) {
      this.compositeCovCache.delete(cacheKey)
      this.compositeCovCache.set(cacheKey, existing)
      return existing
    }

    let minBx = Infinity
    let minBy = Infinity
    let maxBx = -Infinity
    let maxBy = -Infinity
    let loadedCount = 0
    for (let i = 0; i < nodeIds.length; i++) {
      const cov = store.getCoverage(nodeIds[i])
      if (!cov || cov.bw <= 0 || cov.bh <= 0) continue
      loadedCount += 1
      if (cov.bx < minBx) minBx = cov.bx
      if (cov.by < minBy) minBy = cov.by
      if (cov.bx + cov.bw > maxBx) maxBx = cov.bx + cov.bw
      if (cov.by + cov.bh > maxBy) maxBy = cov.by + cov.bh
    }
    if (loadedCount === 0 || !(maxBx > minBx) || !(maxBy > minBy)) {
      if (existing) {
        gl.deleteTexture(existing.tex)
        this.compositeCovCache.delete(cacheKey)
      }
      return null
    }

    const bw = maxBx - minBx
    const bh = maxBy - minBy
    const buf = new Uint8Array(bw * bh)
    for (let i = 0; i < nodeIds.length; i++) {
      const cov = store.getCoverage(nodeIds[i])
      if (!cov || cov.bw <= 0 || cov.bh <= 0) continue
      const ox = cov.bx - minBx
      const oy = cov.by - minBy
      const cw = cov.bw
      const ch = cov.bh
      const src = cov.data
      for (let py = 0; py < ch; py++) {
        const dstRow = (oy + py) * bw + ox
        const srcRow = py * cw
        for (let px = 0; px < cw; px++) {
          const v = src[srcRow + px]
          if (v) {
            const s = buf[dstRow + px] + v
            buf[dstRow + px] = s > 255 ? 255 : s
          }
        }
      }
    }

    let tex: WebGLTexture
    if (existing) {
      tex = existing.tex
      this.compositeCovCache.delete(cacheKey)
    } else {
      if (this.compositeCovCache.size >= MAX_COMPOSITE_COV_TEXTURES) {
        const oldestKey = this.compositeCovCache.keys().next().value
        if (oldestKey !== undefined) {
          const old = this.compositeCovCache.get(oldestKey)
          if (old) gl.deleteTexture(old.tex)
          this.compositeCovCache.delete(oldestKey)
        }
      }
      tex = gl.createTexture()!
    }

    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, bw, bh, 0, gl.RED, gl.UNSIGNED_BYTE, buf)
    gl.bindTexture(gl.TEXTURE_2D, null)

    const entry: CompositeCovEntry = {
      tex,
      covRev,
      nodeIdsRef: nodeIds,
      nodeIdsCopy: Int32Array.from(nodeIds),
      bx: minBx,
      by: minBy,
      bw,
      bh,
    }
    this.compositeCovCache.set(cacheKey, entry)
    return entry
  }

  render(store: CellPackStore | null, params: CellRenderParams): CellRenderMode {
    this.lastRenderStore = store
    this.lastRenderParams = params
    if (this.contextLost || (this.gl && this.gl.isContextLost())) {
      this.contextLost = true
      return 'idle'
    }
    const { width, height, vbX, vbY, vbW, vbH, k, layers, backgroundOutline, onDataReady } = params
    const onCovReady = params.onCoverageDataReady ?? onDataReady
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
    const [spanX, spanY] = index.chunk_span_dbu
    const [rw, rh] = index.coverage.raster
    const invDbu = 1 / index.dbu
    const dieX0Um = dx0 * invDbu
    const dieY0Um = dy0 * invDbu
    const dieWUm = (dx1 - dx0) * invDbu
    const dieHUm = (dy1 - dy0) * invDbu
    const avgCellHeightCssPx = this.avgCellHeightUm / k
    const l0TexelCssPx = index.coverage.pixel_um / k
    const { blurT, sigmaCssPx, blurMix, softEdge } = computeZoomBlur(
      avgCellHeightCssPx,
      params.zoom ?? 1,
      Math.min(width, height),
      params.blurStrength ?? 1.0,
    )
    const drawBorders = avgCellHeightCssPx >= 2.2 && blurT === 0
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
    let anyCoverageDrawn = false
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
            gl.bindVertexArray(hmBatch.vao)
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hmBatch.count)
            gl.bindVertexArray(null)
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
            gl.bindVertexArray(hmBatch.vao)
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hmBatch.count)
            gl.bindVertexArray(null)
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
            gl.bindVertexArray(hmBatch.vao)
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hmBatch.count)
            gl.bindVertexArray(null)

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
              gl.bindVertexArray(hmBatch.vao)
              gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hmBatch.count)
              gl.bindVertexArray(null)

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
        gl.bindVertexArray(vtBatch.vao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, vtBatch.count)
        gl.bindVertexArray(null)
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
      color: string
      opacity: number
      isOutline: boolean
      userOutline: boolean
      dimBorder: boolean
      selected: boolean
      selectionPreview: boolean
    }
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
      if (!layer.nodeIds.length) continue
      const isSelected = Boolean(layer.selected || layer.selectionPreview)
      const isDim = Boolean(layer.dimmed || (!isSelected && hasFocused && !layer.focused))
      const opacity = isDim
        ? Math.max(0.08, userOpacity * 0.22)
        : (isSelected || layer.focused ? Math.min(0.98, userOpacity * 1.24) : userOpacity)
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

    const hasCellKinds = store.hasCellKinds
    const isKindFiltered = hasCellKinds && (kindMask & 7) !== 7
    const isDeepZoom = avgCellHeightCssPx >= 1.5 || l0TexelCssPx >= 10.0
    let remFrameCells = isKindFiltered ? 2_200_000 : (isDeepZoom ? 2_400_000 : 1_800_000)
    let remFrameChunks = isKindFiltered ? 20_000 : (isDeepZoom ? 24_000 : 16_000)

    type LayerBatchPlan = {
      useCellChunks: boolean
      batch: GpuCellBatch | null
      vpHasMissing: boolean
    }
    const layerPlans: LayerBatchPlan[] = new Array(drawSpecs.length)
    // Allocate GPU cell/chunk budget in priority order: focused/top highlight layers first, background outline last
    for (let pi = drawSpecs.length - 1; pi >= 0; pi--) {
      const spec = drawSpecs[pi]
      const isBgOutline = spec.isOutline && !spec.userOutline
      const allowChunksForLayer = isBgOutline
        ? (isKindFiltered || (wantCells && (avgCellHeightCssPx >= 0.8 || l0TexelCssPx >= 2.2)))
        : (isKindFiltered || (wantCells && (avgCellHeightCssPx >= 0.5 || l0TexelCssPx >= 1.8)))
      const layerMaxCells = isBgOutline
        ? (isKindFiltered ? 500_000 : (isDeepZoom ? 400_000 : 180_000))
        : (isKindFiltered ? 1_800_000 : (isDeepZoom ? 2_000_000 : 1_600_000))
      const layerMaxChunks = isBgOutline
        ? (isKindFiltered ? 3_500 : (isDeepZoom ? 4_000 : 1_800))
        : (isKindFiltered ? 16_000 : (isDeepZoom ? 20_000 : 14_000))
      let batch: GpuCellBatch | null = null
      let vpHasMissing = false
      let useCellChunks = false
      if (allowChunksForLayer && remFrameCells > 0 && remFrameChunks > 0) {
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
          if (!vpHasMissing || batch.count > 0) {
            useCellChunks = true
          }
        }
      }
      layerPlans[pi] = { useCellChunks, batch, vpHasMissing }
    }

    const viewportAreaCssPx = Math.max(1, width * height)
    const l0TexelFbPx = l0TexelCssPx * dpr
    const texelsPerFbPx = l0TexelFbPx > 0 ? 1 / l0TexelFbPx : 1
    const layerCellCounts = drawSpecs.map(spec => sumLayerNodeCells(store, spec.nodeIds))
    let totalVividCells = 0
    for (let pi = 0; pi < drawSpecs.length; pi++) {
      const spec = drawSpecs[pi]
      const isBg = spec.isOutline && !spec.userOutline
      if (!isBg && !spec.dimBorder) totalVividCells += layerCellCounts[pi]
    }

    for (let pi = 0; pi < drawSpecs.length; pi++) {
      const spec = drawSpecs[pi]
      const { useCellChunks, batch, vpHasMissing } = layerPlans[pi]
      const [cr, cg, cb] = hexToRgbTuple(spec.color, [0.18, 0.5, 0.85])
      const opacity = spec.opacity
      const isBgOutline = spec.isOutline && !spec.userOutline
      const isVividPass = !isBgOutline && !spec.dimBorder
      const denseT = isVividPass
        ? computeLayerDenseFactor(layerCellCounts[pi], batch?.count ?? 0, totalVividCells, viewportAreaCssPx)
        : 0
      // Sub-pixel minification capture: strictly stays within +-0.5 framebuffer pixel so dense
      // boundaries on huge chips never bleed outward into macro cutouts or routing channels.
      const covMaxFootprint = !isVividPass || texelsPerFbPx <= 1.08
        ? 0
        : (denseT >= 0.45 ? 1 : (texelsPerFbPx >= 2.8 ? 2 : 1))
      const covStepTexels = covMaxFootprint > 0
        ? Math.min(1.0, Math.max(0.25, ((denseT >= 0.45 ? 0.35 : 0.46) * texelsPerFbPx) / covMaxFootprint))
        : 1.0
      const layerApplyBlur = applyBlur && useCellChunks && !spec.isOutline && !isVividPass
      let rimR = cr * 0.56
      let rimG = cg * 0.56
      let rimB = cb * 0.56
      let rimAlpha = isVividPass ? 0.90 : 0.0
      if (spec.selected) {
        if (spec.selectionPreview) {
          ;[rimR, rimG, rimB] = isDarkTheme ? [0.878, 0.949, 0.996] : [0.118, 0.251, 0.686]
        } else {
          ;[rimR, rimG, rimB] = isDarkTheme ? [1.0, 1.0, 1.0] : [0.059, 0.090, 0.165]
        }
        rimAlpha = 0.96
      }

      // Fast Single-Pass Direct Path: when individual cells are distinguishable (>= 2.2px, no blur,
      // no missing viewport chunks), draw fill + crisp 1px border directly to screen in 1 draw call,
      // bypassing R16F FBO accumulation, fullscreen composite, and Pass 3 border re-submission!
      if (
        useCellChunks
        && batch
        && !vpHasMissing
        && !layerApplyBlur
        && avgCellHeightCssPx >= 2.2
        && this.progCellDirect
      ) {
        if (batch.count > 0) {
          anyCellsDrawn = true
          const fillAlpha = spec.userOutline
            ? opacity * 0.14
            : isBgOutline
              ? opacity * 0.52
              : isVividPass
                ? Math.min(0.96, opacity * 0.94)
                : opacity
          const borderRgbScale = spec.userOutline ? 1.0 : (isBgOutline ? 0.58 : 0.56)
          const bR = spec.selected && !spec.userOutline ? rimR : cr * borderRgbScale
          const bG = spec.selected && !spec.userOutline ? rimG : cg * borderRgbScale
          const bB = spec.selected && !spec.userOutline ? rimB : cb * borderRgbScale
          const borderAlpha = spec.selected
            ? 0.96
            : spec.userOutline
              ? (spec.dimBorder ? Math.max(0.26, opacity * 1.1) : Math.min(0.96, opacity + 0.2))
              : isBgOutline
                ? Math.min(0.60, opacity * 1.50)
                : (spec.dimBorder ? Math.max(0.22, opacity * 1.1) : Math.min(0.94, opacity + 0.18))
          const wantDirectBorders = isVividPass || drawBorders
          const borderPx = spec.selected
            ? Math.max(1.4, dpr * 1.4)
            : spec.userOutline
              ? Math.max(1.25, dpr * 1.25)
              : (wantDirectBorders ? Math.max(1.0, dpr) : 0.0)
          const minBorderSizePx = spec.userOutline ? 0.0 : 1.3 * dpr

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
          gl.bindVertexArray(batch.vao)
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
          gl.bindVertexArray(null)
        }
        continue
      }

      // Skip empty viewport layers without touching FBOs or issuing fullscreen composite passes
      if (useCellChunks && batch && batch.count === 0 && !vpHasMissing) {
        continue
      }

      ensureAccum()

      // Pass 1: Accumulate exact unblurred occupancy into rawFbo
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.rawFbo)
      gl.viewport(0, 0, fbW, fbH)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE)

      if (useCellChunks && batch) {
        if (batch.count > 0 && this.progCellAccum) {
          anyCellsDrawn = true
          gl.useProgram(this.progCellAccum)
          gl.uniform2f(this.uCellAccum.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
          gl.uniform2f(this.uCellAccum.camScale, camScaleX, camScaleY)
          gl.uniform2f(this.uCellAccum.viewportPx, fbW, fbH)
          gl.uniform2f(this.uCellAccum.invViewport2, invFbW2, invFbH2)
          const baseMinPx = spec.selected
            ? Math.max(2.4, 2.7 * dpr)
            : Math.max(2.0, 2.3 * dpr)
          const denseMinPx = Math.max(1.0, 1.0 * dpr)
          const vividMinDrawPx = baseMinPx + (denseMinPx - baseMinPx) * denseT
          gl.uniform1f(
            this.uCellAccum.minDrawPx,
            isVividPass ? vividMinDrawPx : 1.0,
          )
          gl.uniform1f(
            this.uCellAccum.solidMix,
            isVividPass && !spec.userOutline ? 1.0 : 0.0,
          )
          gl.bindVertexArray(batch.vao)
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
          gl.bindVertexArray(null)
        }
        if (!isKindFiltered && vpHasMissing && batch.missingChunks.length > 0) {
          const missingChunks = batch.missingChunks
          if (!store.allCoverageLoaded) {
            const missingNodeSet = new Set<number>()
            for (let i = 0; i < missingChunks.length; i++) missingNodeSet.add(missingChunks[i].nodeId)
            store.ensureCoverage(Array.from(missingNodeSet), onCovReady)
          }
          gl.useProgram(this.progCovAccum)
          gl.uniform4f(this.uCovAccum.vb, vbX, vbY, vbW, vbH)
          gl.uniform1i(this.uCovAccum.covTex, 0)
          gl.uniform1i(this.uCovAccum.covNearest, isVividPass ? 1 : 0)
          gl.uniform1i(this.uCovAccum.covMaxFootprint, covMaxFootprint)
          gl.bindVertexArray(this.emptyVao)
          gl.activeTexture(gl.TEXTURE0)
          for (let i = 0; i < missingChunks.length; i++) {
            const m = missingChunks[i]
            const cov = store.getCoverage(m.nodeId)
            if (!cov) continue
            const rx0 = dieX0Um + (cov.bx / rw) * dieWUm
            const ry0 = dieY0Um + (cov.by / rh) * dieHUm
            const rx1 = dieX0Um + ((cov.bx + cov.bw) / rw) * dieWUm
            const ry1 = dieY0Um + ((cov.by + cov.bh) / rh) * dieHUm
            const rwUm = rx1 - rx0
            const rhUm = ry1 - ry0
            if (!(rwUm > 0) || !(rhUm > 0)) continue
            const cx0 = (dx0 + m.cx * spanX) * invDbu
            const cy0 = (dy0 + m.cy * spanY) * invDbu
            const cx1 = (dx0 + (m.cx + 1) * spanX) * invDbu
            const cy1 = (dy0 + (m.cy + 1) * spanY) * invDbu
            const ix0 = Math.max(rx0, cx0)
            const iy0 = Math.max(ry0, cy0)
            const ix1 = Math.min(rx1, cx1)
            const iy1 = Math.min(ry1, cy1)
            if (ix1 <= ix0 || iy1 <= iy0 || ix1 < vx0 || ix0 > vx1 || iy1 < vy0 || iy0 > vy1) continue
            const u0 = (ix0 - rx0) / rwUm
            const u1 = (ix1 - rx0) / rwUm
            const v0 = (iy0 - ry0) / rhUm
            const v1 = (iy1 - ry0) / rhUm
            const tex = this.getOrUploadCoverage(gl, cov)
            gl.bindTexture(gl.TEXTURE_2D, tex)
            gl.uniform2f(this.uCovAccum.covTexSize, cov.bw, cov.bh)
            gl.uniform2f(this.uCovAccum.covTexelStep, covStepTexels / Math.max(1, cov.bw), covStepTexels / Math.max(1, cov.bh))
            gl.uniform4f(this.uCovAccum.rectUm, ix0, iy0, ix1, iy1)
            gl.uniform4f(this.uCovAccum.uvRect, u0, v0, u1, v1)
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
            anyCoverageDrawn = true
          }
          gl.bindVertexArray(null)
        }
      } else {
        // L0 Coverage raster blocks (pre-composited into 1 GPU texture per multi-node pass -> 1 draw call/frame)
        store.ensureCoverage(spec.nodeIds, onCovReady)
        gl.useProgram(this.progCovAccum)
        gl.uniform4f(this.uCovAccum.vb, vbX, vbY, vbW, vbH)
        gl.uniform4f(this.uCovAccum.uvRect, 0, 0, 1, 1)
        gl.uniform1i(this.uCovAccum.covTex, 0)
        gl.uniform1i(this.uCovAccum.covNearest, isVividPass ? 1 : 0)
        gl.uniform1i(this.uCovAccum.covMaxFootprint, covMaxFootprint)
        gl.bindVertexArray(this.emptyVao)
        gl.activeTexture(gl.TEXTURE0)
        if (spec.nodeIds.length === 1) {
          const cov = store.getCoverage(spec.nodeIds[0])
          if (cov) {
            const rx0 = dieX0Um + (cov.bx / rw) * dieWUm
            const ry0 = dieY0Um + (cov.by / rh) * dieHUm
            const rx1 = dieX0Um + ((cov.bx + cov.bw) / rw) * dieWUm
            const ry1 = dieY0Um + ((cov.by + cov.bh) / rh) * dieHUm
            if (!(rx1 < vx0 || rx0 > vx1 || ry1 < vy0 || ry0 > vy1)) {
              const tex = this.getOrUploadCoverage(gl, cov)
              gl.bindTexture(gl.TEXTURE_2D, tex)
              gl.uniform2f(this.uCovAccum.covTexSize, cov.bw, cov.bh)
              gl.uniform2f(this.uCovAccum.covTexelStep, covStepTexels / Math.max(1, cov.bw), covStepTexels / Math.max(1, cov.bh))
              gl.uniform4f(this.uCovAccum.rectUm, rx0, ry0, rx1, ry1)
              gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
              anyCoverageDrawn = true
            }
          }
        } else {
          const comp = this.getOrBuildCompositeCoverage(gl, store, spec.cacheKey, spec.nodeIds)
          if (comp) {
            const rx0 = dieX0Um + (comp.bx / rw) * dieWUm
            const ry0 = dieY0Um + (comp.by / rh) * dieHUm
            const rx1 = dieX0Um + ((comp.bx + comp.bw) / rw) * dieWUm
            const ry1 = dieY0Um + ((comp.by + comp.bh) / rh) * dieHUm
            if (!(rx1 < vx0 || rx0 > vx1 || ry1 < vy0 || ry0 > vy1)) {
              gl.bindTexture(gl.TEXTURE_2D, comp.tex)
              gl.uniform2f(this.uCovAccum.covTexSize, comp.bw, comp.bh)
              gl.uniform2f(this.uCovAccum.covTexelStep, covStepTexels / Math.max(1, comp.bw), covStepTexels / Math.max(1, comp.bh))
              gl.uniform4f(this.uCovAccum.rectUm, rx0, ry0, rx1, ry1)
              gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
              anyCoverageDrawn = true
            }
          }
        }
        gl.bindVertexArray(null)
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

      // Pass 2: Composite crisp solid high-contrast highlight (zero watercolor bleed or halo)
      const vividMode = isVividPass ? (spec.selected ? 2 : 1) : 0
      const vividFloor = 0.86 - 0.08 * denseT
      const dilatePx = vividMode === 0
        ? 0
        : (denseT >= 0.45
            ? 0
            : (spec.selected
                ? Math.max(1, Math.min(2, Math.round(1.0 * dpr)))
                : (!useCellChunks ? Math.max(1, Math.min(2, Math.round((1.0 - 0.4 * denseT) * dpr))) : 0)))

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

      // Pass 3: Crisp 1px borders around individual cells on hybrid/FBO fallback (1 draw call; vivid modules start at >= 2.2px)
      const wantPassBorders = isVividPass ? avgCellHeightCssPx >= 2.2 : drawBorders
      if (useCellChunks && (wantPassBorders || spec.userOutline) && batch && batch.count > 0 && this.progCellBorder) {
        gl.useProgram(this.progCellBorder)
        gl.uniform2f(this.uCellBorder.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
        gl.uniform2f(this.uCellBorder.camScale, camScaleX, camScaleY)
        gl.uniform2f(this.uCellBorder.viewportPx, fbW, fbH)
        gl.uniform2f(this.uCellBorder.invViewport2, invFbW2, invFbH2)
        if (spec.selected && !spec.userOutline) {
          gl.uniform3f(this.uCellBorder.color, rimR, rimG, rimB)
          gl.uniform1f(this.uCellBorder.colorScale, 1.0)
        } else {
          gl.uniform3f(this.uCellBorder.color, cr, cg, cb)
          gl.uniform1f(this.uCellBorder.colorScale, spec.userOutline ? 1.0 : 0.56)
        }
        gl.uniform1f(
          this.uCellBorder.alpha,
          spec.selected
            ? 0.96
            : spec.userOutline
              ? (spec.dimBorder ? Math.max(0.26, opacity * 1.1) : Math.min(0.96, opacity + 0.2))
              : spec.isOutline
                ? Math.min(0.45, opacity * 1.45)
                : (spec.dimBorder ? Math.max(0.22, opacity * 1.1) : Math.min(0.94, opacity + 0.18)),
        )
        gl.uniform1f(
          this.uCellBorder.borderPx,
          spec.selected
            ? Math.max(1.4, dpr * 1.4)
            : spec.userOutline
              ? Math.max(1.25, dpr * 1.25)
              : Math.max(1.0, dpr),
        )
        gl.bindVertexArray(batch.vao)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
        gl.bindVertexArray(null)
      }
    }

    if (deferredAnyFetch) params.onDeferredChunkFetch?.()
    if (anyCellsDrawn) return 'cells'
    if (anyCoverageDrawn) return 'coverage'
    return wantCells ? 'cells' : 'coverage'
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
    const onCovReady = params.onCoverageDataReady ?? onDataReady
    const deferChunkFetch = Boolean(params.deferChunkFetch)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    const index = store.index
    const [dx0, dy0, dx1, dy1] = index.die_bbox_dbu
    const [spanX, spanY] = index.chunk_span_dbu
    const [rw, rh] = index.coverage.raster
    const invDbu = 1 / index.dbu
    const invK = 1 / k
    const dieX0Um = dx0 * invDbu
    const dieY0Um = dy0 * invDbu
    const dieWUm = (dx1 - dx0) * invDbu
    const dieHUm = (dy1 - dy0) * invDbu
    const qUm = index.pos_quantum_dbu * invDbu
    const avgCellHeightCssPx = this.avgCellHeightUm * invK
    const l0TexelCssPx = index.coverage.pixel_um * invK
    const { blurT, sigmaCssPx } = computeZoomBlur(
      avgCellHeightCssPx,
      params.zoom ?? 1,
      Math.min(width, height),
      params.blurStrength ?? 1.0,
    )
    const drawBorders = avgCellHeightCssPx >= 2.2 && blurT === 0
    const blurFilter = sigmaCssPx >= 0.4 ? `blur(${(sigmaCssPx * 0.7).toFixed(1)}px)` : 'none'

    let drawnCells = false
    let drawnCoverage = false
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
          ctx.strokeStyle = 'rgba(15,23,42,0.38)'
          ctx.lineWidth = 1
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
              if (drawBorders && sh >= 2.2) {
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
    const passes: { nodeIds: number[]; color: string; opacity: number; isOutline: boolean; userOutline: boolean; selected: boolean; selectionPreview: boolean; isDim: boolean }[] = []
    if (backgroundOutline && backgroundOutline.nodeIds.length > 0 && backgroundOutline.opacity > 0.005 && !vtCellsReady2d) {
      passes.push({ nodeIds: backgroundOutline.nodeIds, color: backgroundOutline.color, opacity: backgroundOutline.opacity, isOutline: true, userOutline: false, selected: false, selectionPreview: false, isDim: true })
    }
    for (const layer of orderedLayers) {
      if (!layer.nodeIds.length) continue
      const isSelected = Boolean(layer.selected || layer.selectionPreview)
      const isDim = Boolean(layer.dimmed || (!isSelected && hasFocused && !layer.focused))
      const layerOpacity = isDim
        ? Math.max(0.08, userOpacity * 0.22)
        : (isSelected || layer.focused ? Math.min(0.98, userOpacity * 1.24) : userOpacity)
      passes.push({ nodeIds: layer.nodeIds, color: layer.color, opacity: layerOpacity, isOutline: Boolean(layer.outlineOnly), userOutline: Boolean(layer.outlineOnly), selected: isSelected, selectionPreview: Boolean(layer.selectionPreview), isDim })
    }
    const buildCovCanvas2d = (
      cov: DecodedCoverageBlock,
      r8: number,
      g8: number,
      b8: number,
      baseOp: number,
      vivid: boolean,
      denseT2d: number,
    ) => {
      const off = document.createElement('canvas')
      off.width = cov.bw
      off.height = cov.bh
      const octx = off.getContext('2d')
      if (!octx) return null
      const img = octx.createImageData(cov.bw, cov.bh)
      const floor2d = 0.84 - 0.08 * denseT2d
      const gamma2d = 0.25 + 0.05 * denseT2d
      for (let py = 0; py < cov.bh; py++) {
        // Flip row vertically (cov row 0 = bottom CAD y -> canvas row bh - 1)
        const dstRow = (cov.bh - 1 - py) * cov.bw
        const srcRow = py * cov.bw
        for (let px = 0; px < cov.bw; px++) {
          const v = cov.data[srcRow + px]
          if (!v) continue
          const o = (dstRow + px) * 4
          const vn = v / 255
          const covA = vivid ? Math.min(0.96, floor2d + (0.96 - floor2d) * Math.pow(vn, gamma2d)) : Math.pow(vn, 0.85)
          img.data[o] = r8
          img.data[o + 1] = g8
          img.data[o + 2] = b8
          img.data[o + 3] = Math.min(255, Math.round(covA * 255 * baseOp))
        }
      }
      octx.putImageData(img, 0, 0)
      return off
    }
    const viewportAreaCss2d = Math.max(1, width * height)
    const passCellCounts2d = passes.map(p => sumLayerNodeCells(store, p.nodeIds))
    let totalVividCells2d = 0
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i]
      if (!(p.isOutline && !p.userOutline) && !p.isDim) totalVividCells2d += passCellCounts2d[i]
    }
    const hasCellKinds = store.hasCellKinds
    const kindMask = params.kindMask ?? 7
    const isKindFiltered = hasCellKinds && (kindMask & 7) !== 7
    for (let pi = 0; pi < passes.length; pi++) {
      const pass = passes[pi]
      const [cr, cg, cb] = hexToRgbTuple(pass.color, [0.18, 0.5, 0.85])
      const r8 = Math.round(cr * 255)
      const g8 = Math.round(cg * 255)
      const b8 = Math.round(cb * 255)
      const layerOpacity = pass.opacity

      let useCells = false
      let decodedChunks: DecodedChunkBlock[] = []
      let missingChunks: ChunkBlockMeta[] = []
      const isBgOutline = pass.isOutline && !pass.userOutline
      const passVivid = !isBgOutline && !pass.isDim
      const allowCells = isBgOutline
        ? (isKindFiltered || (wantCells && (avgCellHeightCssPx >= 0.8 || l0TexelCssPx >= 2.2)))
        : (isKindFiltered || (wantCells && (avgCellHeightCssPx >= 0.6 || l0TexelCssPx >= 1.8)))
      if (allowCells) {
        const maxCells = pass.isOutline ? (isKindFiltered ? 60_000 : 30_000) : 50_000
        const res = store.visibleChunksForNodesCapped(pass.nodeIds, vx0, vy0, vx1, vy1, maxCells, 800)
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
          if (missingChunks.length === 0 || decodedChunks.length > 0) {
            useCells = true
          }
        }
      }
      let drawn2dCount = 0
      for (let i = 0; i < decodedChunks.length; i++) drawn2dCount += decodedChunks[i].cellCount
      const denseT2d = passVivid
        ? computeLayerDenseFactor(passCellCounts2d[pi], drawn2dCount, totalVividCells2d, viewportAreaCss2d)
        : 0

      if (useCells) {
        if (decodedChunks.length > 0) {
          drawnCells = true
          const isVivid2d = passVivid
          const baseMin2d = pass.selected ? 2.7 : 2.3
          const denseMin2d = pass.selected ? 1.15 : 1.0
          const minPx2d = isVivid2d ? baseMin2d + (denseMin2d - baseMin2d) * denseT2d : 1.0
          const wantBorders2d = isVivid2d ? avgCellHeightCssPx >= 2.2 : drawBorders
          ctx.filter = wantBorders2d || pass.isOutline || isVivid2d ? 'none' : blurFilter
          ctx.fillStyle = `rgba(${r8},${g8},${b8},${pass.userOutline ? layerOpacity * 0.14 : (isVivid2d ? Math.min(0.94, layerOpacity * 0.92) : layerOpacity)})`
          ctx.strokeStyle = pass.selected && !pass.userOutline
            ? (pass.selectionPreview
                ? (isDarkTheme ? '#e0f2fe' : '#1e40af')
                : (isDarkTheme ? '#ffffff' : '#0f172a'))
            : pass.userOutline
              ? `rgba(${r8},${g8},${b8},${Math.min(0.96, layerOpacity + 0.18)})`
              : `rgba(${Math.round(r8 * 0.56)},${Math.round(g8 * 0.56)},${Math.round(b8 * 0.56)},${pass.isOutline ? Math.min(0.42, layerOpacity * 1.4) : Math.min(0.94, layerOpacity + 0.16)})`
          ctx.lineWidth = pass.selected ? 1.5 : (pass.userOutline ? 1.25 : 1)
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
                if (wantBorders2d || pass.selected) strokeRects.push(sx + 0.5, sy + 0.5, Math.max(0, sw - 1), Math.max(0, sh - 1))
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
        if (!isKindFiltered && missingChunks.length > 0) {
          if (!store.allCoverageLoaded) {
            const missingNodeSet = new Set<number>()
            for (let i = 0; i < missingChunks.length; i++) missingNodeSet.add(missingChunks[i].nodeId)
            store.ensureCoverage(Array.from(missingNodeSet), onCovReady)
          }
          const offByNode = new Map<number, HTMLCanvasElement | null>()
          ctx.filter = 'none'
          ctx.imageSmoothingEnabled = false
          for (let i = 0; i < missingChunks.length; i++) {
            const m = missingChunks[i]
            const cov = store.getCoverage(m.nodeId)
            if (!cov) continue
            const rx0 = dieX0Um + (cov.bx / rw) * dieWUm
            const ry0 = dieY0Um + (cov.by / rh) * dieHUm
            const rx1 = dieX0Um + ((cov.bx + cov.bw) / rw) * dieWUm
            const ry1 = dieY0Um + ((cov.by + cov.bh) / rh) * dieHUm
            const rwUm = rx1 - rx0
            const rhUm = ry1 - ry0
            if (!(rwUm > 0) || !(rhUm > 0)) continue
            const cx0 = (dx0 + m.cx * spanX) * invDbu
            const cy0 = (dy0 + m.cy * spanY) * invDbu
            const cx1 = (dx0 + (m.cx + 1) * spanX) * invDbu
            const cy1 = (dy0 + (m.cy + 1) * spanY) * invDbu
            const ix0 = Math.max(rx0, cx0)
            const iy0 = Math.max(ry0, cy0)
            const ix1 = Math.min(rx1, cx1)
            const iy1 = Math.min(ry1, cy1)
            if (ix1 <= ix0 || iy1 <= iy0 || ix1 < vx0 || ix0 > vx1 || iy1 < vy0 || iy0 > vy1) continue
            let off = offByNode.get(m.nodeId)
            if (off === undefined) {
              off = buildCovCanvas2d(cov, r8, g8, b8, layerOpacity, passVivid, denseT2d)
              offByNode.set(m.nodeId, off)
            }
            if (!off) continue
            const srcX = ((ix0 - rx0) / rwUm) * cov.bw
            const srcY = ((ry1 - iy1) / rhUm) * cov.bh
            const srcW = ((ix1 - ix0) / rwUm) * cov.bw
            const srcH = ((iy1 - iy0) / rhUm) * cov.bh
            const dstX = (ix0 - vbX) * invK
            const dstY = (-iy1 - vbY) * invK
            const dstW = (ix1 - ix0) * invK
            const dstH = (iy1 - iy0) * invK
            ctx.drawImage(off, srcX, srcY, srcW, srcH, dstX, dstY, dstW, dstH)
            drawnCoverage = true
          }
          ctx.imageSmoothingEnabled = true
          ctx.filter = 'none'
        }
      } else {
        ctx.filter = 'none'
        ctx.imageSmoothingEnabled = false
        store.ensureCoverage(pass.nodeIds, onCovReady)
        for (const nid of pass.nodeIds) {
          const cov = store.getCoverage(nid)
          if (!cov) continue
          const off = buildCovCanvas2d(cov, r8, g8, b8, layerOpacity, passVivid, denseT2d)
          if (!off) continue
          const rx0 = dieX0Um + (cov.bx / rw) * dieWUm
          const ry0 = dieY0Um + (cov.by / rh) * dieHUm
          const rx1 = dieX0Um + ((cov.bx + cov.bw) / rw) * dieWUm
          const ry1 = dieY0Um + ((cov.by + cov.bh) / rh) * dieHUm
          const sx = (rx0 - vbX) * invK
          const sy = (-ry1 - vbY) * invK
          ctx.drawImage(off, sx, sy, (rx1 - rx0) * invK, (ry1 - ry0) * invK)
          drawnCoverage = true
        }
        ctx.imageSmoothingEnabled = true
        ctx.filter = 'none'
      }
    }
    if (deferredAnyFetch) params.onDeferredChunkFetch?.()
    if (drawnCells) return 'cells'
    if (drawnCoverage) return 'coverage'
    return wantCells ? 'cells' : 'coverage'
  }
}
