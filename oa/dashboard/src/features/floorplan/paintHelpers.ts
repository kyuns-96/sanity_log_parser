/**
 * Pure helpers for the unified Floorplan Select-to-Paint workflow across
 * Modules (std-cell hierarchy), Hard Macros, and individual STD-cells.
 */

import type { CellPackStore } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import type { ModuleRegionSummary } from './floorplanApi'
import { MODULE_PALETTE, type ColorFillStyle, type ModuleLayer } from './moduleContours'
import type { PaintedCellItem } from './canvas/cellPaintOverlay'

export interface PaintModulePathsOptions {
  distinctColors?: boolean
  fillStyle?: ColorFillStyle
  isMacro?: boolean
}

let autoModuleColorCursor = 0

function pickDistinctPaletteColor(usedLower: ReadonlySet<string>, startIdx: number): { color: string; nextIdx: number } {
  const n = MODULE_PALETTE.length
  const base = ((startIdx % n) + n) % n
  for (let offset = 0; offset < n; offset++) {
    const idx = (base + offset) % n
    const c = MODULE_PALETTE[idx]
    if (!usedLower.has(c.toLowerCase())) {
      return { color: c, nextIdx: (idx + 1) % n }
    }
  }
  return { color: MODULE_PALETTE[base], nextIdx: (base + 1) % n }
}

export interface ClickModuleOptions {
  /** When true (e.g. Alt+click), isolate ONLY this module (clearing other painted modules while keeping painted macros). Default: false (cumulative multi-color toggle). */
  isolate?: boolean
  /** When true (e.g. expanding from a selected cell breadcrumb), ensure `path` is painted without toggling it off if already painted. */
  ensureOn?: boolean
}

/**
 * Instant click-to-color module selection (cumulative multi-color toggle by default):
 * - Plain click / Ctrl+click / checkbox (`isolate = false`): keeps existing colored modules and
 *   toggles `path` ON (in the next unused distinct rotating palette color) or OFF, so clicking
 *   instances in sequence paints each one in a distinct color without holding Ctrl.
 * - `Alt+click` (`isolate = true`): immediately colors ONLY the clicked module with a fresh
 *   rotating palette color (clicking the sole active module again toggles it off).
 * Always preserves separately painted Hard Macros.
 */
export function clickModuleWithAutoColor(
  prevLayers: readonly ModuleLayer[],
  path: string,
  options: boolean | ClickModuleOptions = false,
): { nextLayers: ModuleLayer[]; nextSelected: string[] } {
  const clean = path.trim()
  if (!clean) return { nextLayers: [...prevLayers], nextSelected: [] }
  const isolate = typeof options === 'boolean' ? options : Boolean(options.isolate)
  const ensureOn = typeof options === 'object' && Boolean(options.ensureOn)
  const macroLayers = prevLayers.filter(l => l.isMacro)
  const modLayers = prevLayers.filter(l => !l.isMacro)

  if (!isolate) {
    if (modLayers.some(l => l.path === clean)) {
      if (ensureOn) {
        return {
          nextLayers: [...prevLayers],
          nextSelected: modLayers.map(l => l.path),
        }
      }
      const nextMods = modLayers.filter(l => l.path !== clean)
      return {
        nextLayers: [...macroLayers, ...nextMods],
        nextSelected: nextMods.map(l => l.path),
      }
    }
    const used = new Set(prevLayers.map(l => l.color.trim().toLowerCase()))
    const { color, nextIdx } = pickDistinctPaletteColor(used, autoModuleColorCursor)
    autoModuleColorCursor = nextIdx
    const nextMods = [...modLayers, { path: clean, color }]
    return {
      nextLayers: [...macroLayers, ...nextMods],
      nextSelected: nextMods.map(l => l.path),
    }
  }

  // Isolate mode (Alt+click): clicking the already-sole colored module toggles it off
  if (modLayers.length === 1 && modLayers[0].path === clean) {
    if (ensureOn) {
      return { nextLayers: [...prevLayers], nextSelected: [clean] }
    }
    return { nextLayers: [...macroLayers], nextSelected: [] }
  }

  // Isolate mode: switch immediately to ONLY this module with a fresh rotating vivid color
  const avoid = new Set<string>()
  const lastModColor = modLayers[modLayers.length - 1]?.color?.trim().toLowerCase()
  if (lastModColor) avoid.add(lastModColor)
  const { color, nextIdx } = pickDistinctPaletteColor(avoid, autoModuleColorCursor)
  autoModuleColorCursor = nextIdx
  return {
    nextLayers: [...macroLayers, { path: clean, color }],
    nextSelected: [clean],
  }
}

/**
 * Paint a batch of module paths immediately in distinct vivid palette colors while preserving
 * separately painted Hard Macro layers.
 */
export function selectModulesDistinctAutoColor(
  prevLayers: readonly ModuleLayer[],
  paths: readonly string[],
): { nextLayers: ModuleLayer[]; nextSelected: string[] } {
  const macroLayers = prevLayers.filter(l => l.isMacro)
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    const p = raw.trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    unique.push(p)
  }
  if (!unique.length) return { nextLayers: [...macroLayers], nextSelected: [] }
  const nextLayers = paintModulePaths(macroLayers, unique, MODULE_PALETTE[0], { distinctColors: true })
  return { nextLayers, nextSelected: unique }
}

/**
 * Paint or recolor a list of module hierarchy paths (or Hard Macro names) in `moduleLayers`.
 * Preserves existing group membership (`groupId`, `groupName`, `matchPattern`) when recoloring.
 */
export function paintModulePaths(
  prev: readonly ModuleLayer[],
  paths: readonly string[],
  color: string,
  opts?: PaintModulePathsOptions,
): ModuleLayer[] {
  const uniquePaths: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    const p = raw.trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    uniquePaths.push(p)
  }
  if (!uniquePaths.length) return [...prev]

  const distinct = Boolean(opts?.distinctColors && uniquePaths.length > 1)
  const usedColors = new Set(
    prev.filter(l => !seen.has(l.path)).map(l => l.color.trim().toLowerCase()),
  )
  const colorForIdx = (idx: number): string => {
    if (!distinct) return color
    const unused = MODULE_PALETTE.find(c => !usedColors.has(c.toLowerCase()))
    const chosen = unused || MODULE_PALETTE[idx % MODULE_PALETTE.length]
    usedColors.add(chosen.toLowerCase())
    return chosen
  }

  const assigned = new Map<string, string>()
  uniquePaths.forEach((p, idx) => assigned.set(p, colorForIdx(idx)))

  const existingPaths = new Set<string>()
  const next: ModuleLayer[] = prev.map(l => {
    const nextColor = assigned.get(l.path)
    if (!nextColor) return l
    existingPaths.add(l.path)
    return {
      ...l,
      color: nextColor,
      ...(opts?.fillStyle !== undefined ? { fillStyle: opts.fillStyle } : {}),
    }
  })

  for (const p of uniquePaths) {
    if (existingPaths.has(p)) continue
    next.push({
      path: p,
      color: assigned.get(p)!,
      ...(opts?.isMacro ? { isMacro: true } : {}),
      ...(opts?.fillStyle !== undefined ? { fillStyle: opts.fillStyle } : {}),
    })
  }
  return next
}

/** Remove paint layers matching any of the given module/macro paths. */
export function unpaintModulePaths(
  prev: readonly ModuleLayer[],
  paths: readonly string[],
): ModuleLayer[] {
  if (!prev.length || !paths.length) return [...prev]
  const removeSet = new Set(paths)
  const next = prev.filter(l => !removeSet.has(l.path))
  return next.length === prev.length ? [...prev] : next
}

/** Update `fillStyle` on existing painted layers matching the given paths. */
export function setModulePathsFillStyle(
  prev: readonly ModuleLayer[],
  paths: readonly string[],
  fillStyle: ColorFillStyle,
): ModuleLayer[] {
  if (!prev.length || !paths.length) return [...prev]
  const targetSet = new Set(paths)
  let changed = false
  const next = prev.map(l => {
    if (!targetSet.has(l.path) || l.fillStyle === fillStyle) return l
    changed = true
    return { ...l, fillStyle }
  })
  return changed ? next : [...prev]
}

/** Remove all module/macro paint layers matching a color (case-insensitive). */
export function clearModuleLayersByColor(
  prev: readonly ModuleLayer[],
  color: string,
): ModuleLayer[] {
  const target = color.trim().toLowerCase()
  if (!target || !prev.length) return [...prev]
  const next = prev.filter(l => l.color.trim().toLowerCase() !== target)
  return next.length === prev.length ? [...prev] : next
}

/** Partition painted moduleLayers of a given color into module paths and Hard Macro names. */
export function selectModulePathsByColor(
  layers: readonly ModuleLayer[],
  color: string,
): { modules: string[]; macros: string[] } {
  const target = color.trim().toLowerCase()
  const modules: string[] = []
  const macros: string[] = []
  const seenMod = new Set<string>()
  const seenMac = new Set<string>()
  for (const l of layers) {
    if (l.color.trim().toLowerCase() !== target) continue
    if (l.isMacro) {
      if (!seenMac.has(l.path)) {
        seenMac.add(l.path)
        macros.push(l.path)
      }
    } else if (!seenMod.has(l.path)) {
      seenMod.add(l.path)
      modules.push(l.path)
    }
  }
  return { modules, macros }
}

/**
 * Resolve valid hierarchy ancestor module paths from a cell's parentPath/nodePath
 * (ordered from shallowest root to deepest matching module).
 */
export function getAncestorModulePaths(
  rawPath: string | null | undefined,
  cellPackStore: CellPackStore | null,
  moduleRegions?: readonly ModuleRegionSummary[],
  cellNamePackStore?: CellNamePackStore | null,
): string[] {
  const clean = (rawPath || '').trim().replace(/^\/+|\/+$/g, '')
  if (!clean || clean === '(top)') return []
  const sep = cellNamePackStore?.sep || cellPackStore?.index.hier_separator || '/'
  const parts = clean.split(sep).filter(Boolean)
  if (!parts.length) return []

  const ht = cellNamePackStore?.hierTree ?? null
  const regionSet = !cellPackStore && !ht && moduleRegions?.length
    ? new Set(moduleRegions.map(r => r.hier_path))
    : null

  const out: string[] = []
  let acc = ''
  for (let i = 0; i < parts.length; i++) {
    acc = i === 0 ? parts[0] : `${acc}${sep}${parts[i]}`
    if (ht) {
      if (ht.findIdByPath(acc) >= 0 || cellPackStore?.treeByPath.has(acc)) out.push(acc)
    } else if (cellPackStore) {
      if (cellPackStore.treeByPath.has(acc)) out.push(acc)
    } else if (regionSet) {
      if (regionSet.has(acc)) out.push(acc)
    }
  }
  return out
}

export interface UnifiedPaintedColorGroup {
  color: string
  modulePaths: string[]
  macroPaths: string[]
  cellCount: number
  totalCount: number
}

/**
 * Aggregate all painted items (Modules + Hard Macros from `moduleLayers` and individual cells
 * from `paintedCells`) by color for the unified Paint Bar chips.
 */
export function buildUnifiedPaintedColorGroups(
  moduleLayers: readonly ModuleLayer[],
  paintedCells: ReadonlyMap<string, PaintedCellItem>,
): UnifiedPaintedColorGroup[] {
  const map = new Map<string, UnifiedPaintedColorGroup>()
  const ensure = (rawColor: string): UnifiedPaintedColorGroup => {
    const key = rawColor.trim().toLowerCase()
    let grp = map.get(key)
    if (!grp) {
      grp = { color: key, modulePaths: [], macroPaths: [], cellCount: 0, totalCount: 0 }
      map.set(key, grp)
    }
    return grp
  }

  for (const l of moduleLayers) {
    if (!l.color) continue
    const grp = ensure(l.color)
    if (l.isMacro) {
      if (!grp.macroPaths.includes(l.path)) {
        grp.macroPaths.push(l.path)
        grp.totalCount++
      }
    } else if (!grp.modulePaths.includes(l.path)) {
      grp.modulePaths.push(l.path)
      grp.totalCount++
    }
  }

  for (const c of paintedCells.values()) {
    if (!c.color) continue
    const grp = ensure(c.color)
    grp.cellCount++
    grp.totalCount++
  }

  return Array.from(map.values())
}
