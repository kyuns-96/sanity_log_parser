/**
 * Floorplan Bound Tcl command serializer, live coordinate-sync updater, and sample command builder
 * for Fusion Compiler (ICC2/FC) & Cadence Innovus (Legacy + Stylus CUI).
 */

import {
  FC_FF_ONLY_FILTER,
  allBoundPolygons,
  dedupStrings,
  fmtCoord,
  isAxisAlignedRect,
  rectToPolygon,
  type BoundSourceTool,
  type UserFloorplanBound,
} from './boundGeometry'

function formatFcBoundaryExpr(polys: [number, number][][]): string {
  const fmtOne = (pts: [number, number][]): string => {
    const rect = isAxisAlignedRect(pts)
    if (rect) {
      return `{{${fmtCoord(rect[0])} ${fmtCoord(rect[1])}} {${fmtCoord(rect[2])} ${fmtCoord(rect[3])}}}`
    }
    return `{${pts.map(([x, y]) => `{${fmtCoord(x)} ${fmtCoord(y)}}`).join(' ')}}`
  }
  if (polys.length === 1) return fmtOne(polys[0])
  return `{${polys.map(fmtOne).join(' ')}}`
}

export function formatBoundCommand(
  bound: Pick<UserFloorplanBound, 'name' | 'source_tool' | 'bound_type' | 'points' | 'extra_polygons' | 'member_patterns' | 'ff_only'>,
  overrideTool?: BoundSourceTool,
): string {
  const tool = overrideTool || bound.source_tool
  const polys = allBoundPolygons(bound)
  if (!polys.length) return ''
  const members = dedupStrings(bound.member_patterns || [])
  const ffOnly = Boolean(bound.ff_only)

  if (tool === 'fusion_compiler') {
    const typeFlag =
      bound.bound_type === 'exclusive'
        ? '-exclusive'
        : bound.bound_type === 'soft' || bound.bound_type === 'guide'
          ? '-type soft'
          : '-type hard'
    const boundaryStr = formatFcBoundaryExpr(polys)
    const objStr = ffOnly
      ? members.length
        ? ` [get_cells -hier {${members.join(' ')}} -filter "${FC_FF_ONLY_FILTER}"]`
        : ` [get_cells -hier -filter "${FC_FF_ONLY_FILTER}"]`
      : members.length
        ? ` [get_cells -hier {${members.join(' ')}}]`
        : ''
    return `create_bound -name ${bound.name} ${typeFlag} -boundary ${boundaryStr}${objStr}`
  }

  // Cadence Innovus
  const primary = polys[0]
  const rect = isAxisAlignedRect(primary)
  const extra = polys.slice(1)
  const lines: string[] = []

  if (ffOnly || members.length > 0 || extra.length > 0 || !rect) {
    const typeOpt =
      bound.bound_type === 'guide'
        ? '-guide'
        : bound.bound_type === 'soft'
          ? '-softGuide'
          : bound.bound_type === 'region'
            ? '-region'
            : '-fence'
    if (rect) {
      lines.push(`createInstGroup ${bound.name} ${typeOpt} ${fmtCoord(rect[0])} ${fmtCoord(rect[1])} ${fmtCoord(rect[2])} ${fmtCoord(rect[3])}`)
    } else {
      lines.push(`createInstGroup ${bound.name}`)
      lines.push(`setObjFPlanPolygon Group ${bound.name} ${primary.map(([x, y]) => `${fmtCoord(x)} ${fmtCoord(y)}`).join(' ')}`)
    }
    for (const ep of extra) {
      const er = isAxisAlignedRect(ep)
      if (er) {
        lines.push(`addObjFPlanBox Group ${bound.name} ${fmtCoord(er[0])} ${fmtCoord(er[1])} ${fmtCoord(er[2])} ${fmtCoord(er[3])}`)
      } else {
        lines.push(`addObjFPlanPolygon Group ${bound.name} ${ep.map(([x, y]) => `${fmtCoord(x)} ${fmtCoord(y)}`).join(' ')}`)
      }
    }
    if (ffOnly) {
      const patPart = members.length > 0 ? `{${members.join(' ')}} ` : ''
      lines.push(`addInstToInstGroup ${bound.name} [get_db insts ${patPart}-if {.base_cell.is_flop==true}]`)
    } else if (members.length > 0) {
      lines.push(`addInstToInstGroup ${bound.name} {${members.join(' ')}}`)
    }
    return lines.join('\n')
  }

  const cmdName =
    bound.bound_type === 'guide'
      ? 'createGuide'
      : bound.bound_type === 'soft'
        ? 'createSoftGuide'
        : bound.bound_type === 'region'
          ? 'createRegion'
          : 'createFence'
  return `${cmdName} ${bound.name} ${fmtCoord(rect[0])} ${fmtCoord(rect[1])} ${fmtCoord(rect[2])} ${fmtCoord(rect[3])}`
}

export function setBoundFfOnly(bound: UserFloorplanBound, ffOnly: boolean): UserFloorplanBound {
  const next: UserFloorplanBound = {
    ...bound,
    ff_only: ffOnly,
  }
  return {
    ...next,
    command: formatBoundCommand(next),
  }
}

function replaceBraceOptionValue(src: string, optionName: string, replacement: string): string | null {
  const re = new RegExp(`(${optionName}\\s+)\\{`, 'i')
  const m = re.exec(src)
  if (!m) return null
  const braceStart = m.index + m[1].length
  let depth = 0
  let end = -1
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end < 0) return null
  return src.slice(0, braceStart) + replacement + src.slice(end)
}

/**
 * Update coordinates in `bound.command` after dragging or resizing on the canvas,
 * preserving the user's tool style (including Stylus CUI flags) whenever possible.
 */
export function syncBoundCommandGeometry(bound: UserFloorplanBound): string {
  const polys = allBoundPolygons(bound)
  const rect = polys.length === 1 ? isAxisAlignedRect(polys[0]) : null
  const raw = (bound.command || '').trim()
  if (!raw || !rect) return formatBoundCommand(bound)

  const [x0, y0, x1, y1] = rect
  const rect4 = `${fmtCoord(x0)} ${fmtCoord(y0)} ${fmtCoord(x1)} ${fmtCoord(y1)}`
  const fcBox = `{{${fmtCoord(x0)} ${fmtCoord(y0)}} {${fmtCoord(x1)} ${fmtCoord(y1)}}}`

  // 1) Fusion Compiler `-boundary { ... }`
  if (bound.source_tool === 'fusion_compiler' && /-boundary\s+\{/i.test(raw)) {
    const replaced = replaceBraceOptionValue(raw, '-boundary', fcBox)
    if (replaced) return replaced
  }

  // 2) Innovus Stylus CUI `-area { ... }` or `-rects { ... }`
  if (bound.source_tool === 'innovus') {
    if (/-area\s+\{/i.test(raw)) {
      const replaced = replaceBraceOptionValue(raw, '-area', `{${rect4}}`)
      if (replaced) return replaced
    }
    if (/-rects\s+\{/i.test(raw)) {
      const replaced = replaceBraceOptionValue(raw, '-rects', `{{${rect4}}}`)
      if (replaced) return replaced
    }
    // Innovus Legacy `createFence/createGuide/createRegion/createSoftGuide name x1 y1 x2 y2`
    const legacySingleRe = /^(\s*(?:createFence|createGuide|createRegion|createSoftGuide)\s+\S+\s+)(?:\{[^}]*\}|[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?)(.*)$/im
    if (legacySingleRe.test(raw)) {
      return raw.replace(legacySingleRe, `$1${rect4}$2`)
    }
    // Innovus Legacy `createInstGroup name -fence|-guide|-region|-softGuide x1 y1 x2 y2`
    const instGrpRe = /(\bcreateInstGroup\s+\S+\s+-(?:fence|guide|region|softGuide)\s+)(?:\{[^}]*\}|[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?)/i
    if (instGrpRe.test(raw)) {
      return raw.replace(instGrpRe, `$1${rect4}`)
    }
    // Innovus Legacy `setObjFPlanBox Type name x1 y1 x2 y2`
    const fplanBoxRe = /(\bsetObjFPlanBox\s+\S+\s+\S+\s+)(?:\{[^}]*\}|[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?\s+[+-]?\d+(?:\.\d+)?)/i
    if (fplanBoxRe.test(raw)) {
      return raw.replace(fplanBoxRe, `$1${rect4}`)
    }
  }

  return formatBoundCommand(bound)
}

export function buildSampleBoundCommand(
  tool: BoundSourceTool,
  opts: {
    dieBbox: [number, number, number, number]
    cmuPath?: string | null
    cmuBbox?: [number, number, number, number] | null
    ffOnly?: boolean
  },
): string {
  const [dx0, dy0, dx1, dy1] = opts.dieBbox
  const dw = Math.max(dx1 - dx0, 10)
  const dh = Math.max(dy1 - dy0, 10)

  let bx0: number
  let by0: number
  let bx1: number
  let by1: number
  if (opts.cmuBbox && opts.cmuBbox[2] > opts.cmuBbox[0] && opts.cmuBbox[3] > opts.cmuBbox[1]) {
    const [cx0, cy0, cx1, cy1] = opts.cmuBbox
    const cw = Math.max(cx1 - cx0, 20)
    const ch = Math.max(cy1 - cy0, 20)
    // Trim slightly on right edge so user immediately sees containment & out-of-bound detection if cells exist
    bx0 = Math.max(dx0, cx0 - cw * 0.08)
    by0 = Math.max(dy0, cy0 - ch * 0.08)
    bx1 = Math.min(dx1, cx1 + cw * 0.08)
    by1 = Math.min(dy1, cy1 + ch * 0.08)
  } else {
    bx0 = dx0 + dw * 0.35
    by0 = dy0 + dh * 0.38
    bx1 = dx0 + dw * 0.65
    by1 = dy0 + dh * 0.62
  }

  const cleanRoot = (opts.cmuPath || 'CMU').replace(/^\/+|\/+$/g, '')
  const ffSuffix = opts.ffOnly ? '_FF' : ''
  const boundName = `BND_${cleanRoot.split('/')[0].replace(/[^A-Za-z0-9_]/g, '_') || 'CMU'}${ffSuffix}`
  const pattern = opts.cmuPath ? `${cleanRoot}/*` : '*CMU*'
  return formatBoundCommand({
    name: boundName,
    source_tool: tool,
    bound_type: 'fence',
    points: rectToPolygon(bx0, by0, bx1, by1),
    member_patterns: [pattern],
    ff_only: Boolean(opts.ffOnly),
  })
}
