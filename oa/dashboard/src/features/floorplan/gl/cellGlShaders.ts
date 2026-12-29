/**
 * GLSL ES 3.00 vertex/fragment shaders and WebGL2 program/uniform compilation helpers
 * for `CellPlacementRenderer` (`../cellGl.ts`).
 *
 * Instance layout (20 bytes/cell, stride 20):
 *   location 0: vec4 a_rect = (rx0, ry0, rw, rh) in CAD µm relative to batch (anchorX, anchorY)
 *   location 1: uint a_meta = (u8 attr) | ((kind & 3u) << 8u)
 */

import { linkProgram } from '../glUtils'

export const CELL_ACCUM_VS = `#version 300 es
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

export const CELL_ACCUM_FS = `#version 300 es
precision highp float;
in float v_weight;
out vec4 o_cov;
void main() {
  o_cov = vec4(v_weight, 0.0, 0.0, 1.0);
}
`

export const COMPOSITE_VS = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

export const BLUR_FS = `#version 300 es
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

export const COMPOSITE_FS = `#version 300 es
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

export const CELL_DIRECT_VS = `#version 300 es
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

export const CELL_DIRECT_FS = `#version 300 es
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

export const CELL_BORDER_VS = CELL_DIRECT_VS

export const CELL_BORDER_FS = `#version 300 es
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

export const CELL_VT_VS = `#version 300 es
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

export const CELL_VT_FS = `#version 300 es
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

export const CELL_ATTR_ACCUM_VS = `#version 300 es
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

export const CELL_ATTR_ACCUM_FS = `#version 300 es
precision highp float;
in vec4 v_weights;
out vec4 o_acc;
void main() {
  o_acc = v_weights;
}
`

export const BLUR_RGBA_FS = `#version 300 es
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

export const HEATMAP_SHADE_FS = `#version 300 es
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

export const CELL_DRIVE_VS = `#version 300 es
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

export interface CellGlPrograms {
  progCellAccum: WebGLProgram
  progCellDirect: WebGLProgram
  progBlur: WebGLProgram
  progComposite: WebGLProgram
  progCellBorder: WebGLProgram
  progCellVt: WebGLProgram
  progCellDrive: WebGLProgram
  progCellAttrAccum: WebGLProgram
  progBlurRgba: WebGLProgram
  progHeatmapShade: WebGLProgram

  uCellAccum: Record<
    'anchorOffset' | 'camScale' | 'viewportPx' | 'invViewport2' | 'minDrawPx' | 'solidMix',
    WebGLUniformLocation | null
  >
  uCellDirect: Record<
    | 'anchorOffset'
    | 'camScale'
    | 'viewportPx'
    | 'invViewport2'
    | 'color'
    | 'fillAlpha'
    | 'borderColor'
    | 'borderAlpha'
    | 'borderPx'
    | 'minBorderSizePx',
    WebGLUniformLocation | null
  >
  uBlur: Record<'srcTex' | 'dir' | 'halfTaps' | 'inv2Sig2' | 'maxCoord', WebGLUniformLocation | null>
  uComposite: Record<
    | 'rawTex'
    | 'blurTex'
    | 'color'
    | 'opacity'
    | 'blurMix'
    | 'softEdge'
    | 'outlineEdge'
    | 'rawGamma'
    | 'visBoost'
    | 'vividHighlight'
    | 'vividFloor'
    | 'dilatePx'
    | 'rimColor'
    | 'rimAlpha'
    | 'maxCoord',
    WebGLUniformLocation | null
  >
  uCellBorder: Record<
    'anchorOffset' | 'camScale' | 'viewportPx' | 'invViewport2' | 'color' | 'alpha' | 'borderPx' | 'colorScale',
    WebGLUniformLocation | null
  >
  uCellVt: Record<
    | 'anchorOffset'
    | 'camScale'
    | 'viewportPx'
    | 'invViewport2'
    | 'splitLlp'
    | 'focusCode'
    | 'filterMode'
    | 'opacity'
    | 'borderPx',
    WebGLUniformLocation | null
  >
  uCellDrive: Record<
    | 'anchorOffset'
    | 'camScale'
    | 'viewportPx'
    | 'invViewport2'
    | 'driveBucket'
    | 'excludeClock'
    | 'opacity'
    | 'borderPx',
    WebGLUniformLocation | null
  >
  uCellAttrAccum: Record<
    | 'anchorOffset'
    | 'camScale'
    | 'viewportPx'
    | 'invViewport2'
    | 'attrMode'
    | 'splitLlp'
    | 'focusCode'
    | 'excludeClock',
    WebGLUniformLocation | null
  >
  uBlurRgba: Record<'srcTex' | 'dir' | 'halfTaps' | 'inv2Sig2' | 'maxCoord', WebGLUniformLocation | null>
  uHeatmapShade: Record<
    | 'rawTex'
    | 'occBlurTex'
    | 'attrBlurTex'
    | 'mode'
    | 'opacity'
    | 'vtFocusCode'
    | 'vtFilterMode'
    | 'vtTargetFrac'
    | 'vtNearFrac'
    | 'vtHiFrac'
    | 'driveBucket'
    | 'driveMinFrac'
    | 'driveScaleLo'
    | 'driveScaleHi'
    | 'driveLvtCut'
    | 'driveDriveCut',
    WebGLUniformLocation | null
  >
}

export function compileCellGlPrograms(gl: WebGL2RenderingContext): CellGlPrograms {
  const progCellAccum = linkProgram(gl, CELL_ACCUM_VS, CELL_ACCUM_FS)
  const progCellDirect = linkProgram(gl, CELL_DIRECT_VS, CELL_DIRECT_FS)
  const progBlur = linkProgram(gl, COMPOSITE_VS, BLUR_FS)
  const progComposite = linkProgram(gl, COMPOSITE_VS, COMPOSITE_FS)
  const progCellBorder = linkProgram(gl, CELL_BORDER_VS, CELL_BORDER_FS)
  const progCellVt = linkProgram(gl, CELL_VT_VS, CELL_VT_FS)
  const progCellDrive = linkProgram(gl, CELL_DRIVE_VS, CELL_VT_FS)
  const progCellAttrAccum = linkProgram(gl, CELL_ATTR_ACCUM_VS, CELL_ATTR_ACCUM_FS)
  const progBlurRgba = linkProgram(gl, COMPOSITE_VS, BLUR_RGBA_FS)
  const progHeatmapShade = linkProgram(gl, COMPOSITE_VS, HEATMAP_SHADE_FS)

  return {
    progCellAccum,
    progCellDirect,
    progBlur,
    progComposite,
    progCellBorder,
    progCellVt,
    progCellDrive,
    progCellAttrAccum,
    progBlurRgba,
    progHeatmapShade,
    uCellAccum: {
      anchorOffset: gl.getUniformLocation(progCellAccum, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(progCellAccum, 'u_camScale'),
      viewportPx: gl.getUniformLocation(progCellAccum, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(progCellAccum, 'u_invViewport2'),
      minDrawPx: gl.getUniformLocation(progCellAccum, 'u_minDrawPx'),
      solidMix: gl.getUniformLocation(progCellAccum, 'u_solidMix'),
    },
    uCellDirect: {
      anchorOffset: gl.getUniformLocation(progCellDirect, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(progCellDirect, 'u_camScale'),
      viewportPx: gl.getUniformLocation(progCellDirect, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(progCellDirect, 'u_invViewport2'),
      color: gl.getUniformLocation(progCellDirect, 'u_color'),
      fillAlpha: gl.getUniformLocation(progCellDirect, 'u_fillAlpha'),
      borderColor: gl.getUniformLocation(progCellDirect, 'u_borderColor'),
      borderAlpha: gl.getUniformLocation(progCellDirect, 'u_borderAlpha'),
      borderPx: gl.getUniformLocation(progCellDirect, 'u_borderPx'),
      minBorderSizePx: gl.getUniformLocation(progCellDirect, 'u_minBorderSizePx'),
    },
    uBlur: {
      srcTex: gl.getUniformLocation(progBlur, 'u_srcTex'),
      dir: gl.getUniformLocation(progBlur, 'u_dir'),
      halfTaps: gl.getUniformLocation(progBlur, 'u_halfTaps'),
      inv2Sig2: gl.getUniformLocation(progBlur, 'u_inv2Sig2'),
      maxCoord: gl.getUniformLocation(progBlur, 'u_maxCoord'),
    },
    uComposite: {
      rawTex: gl.getUniformLocation(progComposite, 'u_rawTex'),
      blurTex: gl.getUniformLocation(progComposite, 'u_blurTex'),
      color: gl.getUniformLocation(progComposite, 'u_color'),
      opacity: gl.getUniformLocation(progComposite, 'u_opacity'),
      blurMix: gl.getUniformLocation(progComposite, 'u_blurMix'),
      softEdge: gl.getUniformLocation(progComposite, 'u_softEdge'),
      outlineEdge: gl.getUniformLocation(progComposite, 'u_outlineEdge'),
      rawGamma: gl.getUniformLocation(progComposite, 'u_rawGamma'),
      visBoost: gl.getUniformLocation(progComposite, 'u_visBoost'),
      vividHighlight: gl.getUniformLocation(progComposite, 'u_vividHighlight'),
      vividFloor: gl.getUniformLocation(progComposite, 'u_vividFloor'),
      dilatePx: gl.getUniformLocation(progComposite, 'u_dilatePx'),
      rimColor: gl.getUniformLocation(progComposite, 'u_rimColor'),
      rimAlpha: gl.getUniformLocation(progComposite, 'u_rimAlpha'),
      maxCoord: gl.getUniformLocation(progComposite, 'u_maxCoord'),
    },
    uCellBorder: {
      anchorOffset: gl.getUniformLocation(progCellBorder, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(progCellBorder, 'u_camScale'),
      viewportPx: gl.getUniformLocation(progCellBorder, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(progCellBorder, 'u_invViewport2'),
      color: gl.getUniformLocation(progCellBorder, 'u_color'),
      alpha: gl.getUniformLocation(progCellBorder, 'u_alpha'),
      borderPx: gl.getUniformLocation(progCellBorder, 'u_borderPx'),
      colorScale: gl.getUniformLocation(progCellBorder, 'u_colorScale'),
    },
    uCellVt: {
      anchorOffset: gl.getUniformLocation(progCellVt, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(progCellVt, 'u_camScale'),
      viewportPx: gl.getUniformLocation(progCellVt, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(progCellVt, 'u_invViewport2'),
      splitLlp: gl.getUniformLocation(progCellVt, 'u_splitLlp'),
      focusCode: gl.getUniformLocation(progCellVt, 'u_focusCode'),
      filterMode: gl.getUniformLocation(progCellVt, 'u_filterMode'),
      opacity: gl.getUniformLocation(progCellVt, 'u_opacity'),
      borderPx: gl.getUniformLocation(progCellVt, 'u_borderPx'),
    },
    uCellDrive: {
      anchorOffset: gl.getUniformLocation(progCellDrive, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(progCellDrive, 'u_camScale'),
      viewportPx: gl.getUniformLocation(progCellDrive, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(progCellDrive, 'u_invViewport2'),
      driveBucket: gl.getUniformLocation(progCellDrive, 'u_driveBucket'),
      excludeClock: gl.getUniformLocation(progCellDrive, 'u_excludeClock'),
      opacity: gl.getUniformLocation(progCellDrive, 'u_opacity'),
      borderPx: gl.getUniformLocation(progCellDrive, 'u_borderPx'),
    },
    uCellAttrAccum: {
      anchorOffset: gl.getUniformLocation(progCellAttrAccum, 'u_anchorOffset'),
      camScale: gl.getUniformLocation(progCellAttrAccum, 'u_camScale'),
      viewportPx: gl.getUniformLocation(progCellAttrAccum, 'u_viewportPx'),
      invViewport2: gl.getUniformLocation(progCellAttrAccum, 'u_invViewport2'),
      attrMode: gl.getUniformLocation(progCellAttrAccum, 'u_attrMode'),
      splitLlp: gl.getUniformLocation(progCellAttrAccum, 'u_splitLlp'),
      focusCode: gl.getUniformLocation(progCellAttrAccum, 'u_focusCode'),
      excludeClock: gl.getUniformLocation(progCellAttrAccum, 'u_excludeClock'),
    },
    uBlurRgba: {
      srcTex: gl.getUniformLocation(progBlurRgba, 'u_srcTex'),
      dir: gl.getUniformLocation(progBlurRgba, 'u_dir'),
      halfTaps: gl.getUniformLocation(progBlurRgba, 'u_halfTaps'),
      inv2Sig2: gl.getUniformLocation(progBlurRgba, 'u_inv2Sig2'),
      maxCoord: gl.getUniformLocation(progBlurRgba, 'u_maxCoord'),
    },
    uHeatmapShade: {
      rawTex: gl.getUniformLocation(progHeatmapShade, 'u_rawTex'),
      occBlurTex: gl.getUniformLocation(progHeatmapShade, 'u_occBlurTex'),
      attrBlurTex: gl.getUniformLocation(progHeatmapShade, 'u_attrBlurTex'),
      mode: gl.getUniformLocation(progHeatmapShade, 'u_mode'),
      opacity: gl.getUniformLocation(progHeatmapShade, 'u_opacity'),
      vtFocusCode: gl.getUniformLocation(progHeatmapShade, 'u_vtFocusCode'),
      vtFilterMode: gl.getUniformLocation(progHeatmapShade, 'u_vtFilterMode'),
      vtTargetFrac: gl.getUniformLocation(progHeatmapShade, 'u_vtTargetFrac'),
      vtNearFrac: gl.getUniformLocation(progHeatmapShade, 'u_vtNearFrac'),
      vtHiFrac: gl.getUniformLocation(progHeatmapShade, 'u_vtHiFrac'),
      driveBucket: gl.getUniformLocation(progHeatmapShade, 'u_driveBucket'),
      driveMinFrac: gl.getUniformLocation(progHeatmapShade, 'u_driveMinFrac'),
      driveScaleLo: gl.getUniformLocation(progHeatmapShade, 'u_driveScaleLo'),
      driveScaleHi: gl.getUniformLocation(progHeatmapShade, 'u_driveScaleHi'),
      driveLvtCut: gl.getUniformLocation(progHeatmapShade, 'u_driveLvtCut'),
      driveDriveCut: gl.getUniformLocation(progHeatmapShade, 'u_driveDriveCut'),
    },
  }
}

export function disposeCellGlPrograms(gl: WebGL2RenderingContext, progs: CellGlPrograms | null): void {
  if (!progs) return
  gl.deleteProgram(progs.progCellAccum)
  gl.deleteProgram(progs.progCellDirect)
  gl.deleteProgram(progs.progBlur)
  gl.deleteProgram(progs.progComposite)
  gl.deleteProgram(progs.progCellBorder)
  gl.deleteProgram(progs.progCellVt)
  gl.deleteProgram(progs.progCellDrive)
  gl.deleteProgram(progs.progCellAttrAccum)
  gl.deleteProgram(progs.progBlurRgba)
  gl.deleteProgram(progs.progHeatmapShade)
}
