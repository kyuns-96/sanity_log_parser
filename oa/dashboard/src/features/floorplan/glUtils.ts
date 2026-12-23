/**
 * Shared WebGL2 shader compilation, program linking, color conversion,
 * Float32Array staging buffer growth, and canvas clear/teardown helpers
 * across Floorplan GPU overlay renderers (`cellGl`, `pinGl`, `ctsGl`, `netRouteGl`).
 */

export function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)
  if (!sh) throw new Error('Failed to create WebGL shader.')
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'unknown'
    gl.deleteShader(sh)
    throw new Error(`Shader compile error: ${log}`)
  }
  return sh
}

export function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    throw new Error('Failed to create WebGL program.')
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'unknown'
    gl.deleteProgram(prog)
    throw new Error(`Program link error: ${log}`)
  }
  return prog
}

export function hexToRgbTuple(
  hex: string,
  fallback: [number, number, number] = [0.22, 0.56, 0.92],
): [number, number, number] {
  const clean = hex.replace('#', '')
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16) / 255,
      parseInt(clean[1] + clean[1], 16) / 255,
      parseInt(clean[2] + clean[2], 16) / 255,
    ]
  }
  if (clean.length >= 6) {
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255,
    ]
  }
  return fallback
}

export function growFloat32Staging(
  buf: Float32Array<ArrayBuffer>,
  floatsNeeded: number,
  minInitial = 1024,
): Float32Array<ArrayBuffer> {
  if (buf.length >= floatsNeeded) return buf
  let next = Math.max(buf.length, minInitial)
  while (next < floatsNeeded) next *= 2
  const expanded = new Float32Array(next)
  if (buf.length > 0) expanded.set(buf)
  return expanded
}

export function clearGlOr2dCanvas(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext | null | undefined,
  ctx2d?: CanvasRenderingContext2D | null,
): void {
  if (gl) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    return
  }
  const ctx = ctx2d ?? canvas.getContext('2d')
  if (ctx) {
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
  }
}

export function loseGlContextSafely(gl: WebGL2RenderingContext | null | undefined): void {
  if (!gl) return
  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    // Ignore context-loss extension errors during teardown
  }
}

export type WebGlAccelStatus = 'hardware' | 'software' | 'unavailable'

let cachedAccelStatus: WebGlAccelStatus | null = null

/** Probe once per page whether WebGL2 runs on a real GPU, a CPU rasterizer (SwiftShader/WARP/llvmpipe), or not at all. */
export function getWebGlAccelStatus(): WebGlAccelStatus {
  if (cachedAccelStatus) return cachedAccelStatus
  let status: WebGlAccelStatus = 'unavailable'
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (gl) {
      const info = gl.getExtension('WEBGL_debug_renderer_info')
      const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '')
      status = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer) ? 'software' : 'hardware'
      loseGlContextSafely(gl)
    }
  } catch {
    // Treated as unavailable
  }
  cachedAccelStatus = status
  return status
}
