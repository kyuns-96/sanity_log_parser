import type { InspectorTab } from '../inspector/inspectorTypes'
import { DEFAULT_CANVAS_LAYERS, type CanvasLayerKey, type CanvasViewState } from '../canvas/types'

/**
 * The last display settings of the Floorplan viewer, kept in this browser so a reload does not reset them.
 * Written in the shape of a view preset entry, reduced to what fits any design: no camera, selection or paths.
 */
type ViewMemory = {
  inspector_tab?: InspectorTab
  config?: { layers?: Partial<Record<CanvasLayerKey, boolean>> }
}

const memoryKey = (userId: string) => `design-atlas:floorplan-view:${userId}`
// The checklist tab opens together with a checklist view, so it is not reopened alone.
const INSPECTOR_TABS: readonly InspectorTab[] = ['layout', 'cts', 'scan', 'metrics']
// Belong to one review or one heatmap, not to the user.
const NOT_REMEMBERED: readonly CanvasLayerKey[] = ['datapaths', 'reviewPins', 'density']

function read(userId: string): ViewMemory {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(memoryKey(userId)) || '{}')
    return value && typeof value === 'object' ? value as ViewMemory : {}
  } catch {
    return {}
  }
}

function write(userId: string, change: ViewMemory) {
  try {
    const before = localStorage.getItem(memoryKey(userId))
    const next = JSON.stringify({ ...read(userId), ...change })
    if (next !== before) localStorage.setItem(memoryKey(userId), next)
  } catch {
    // Storage can be disabled.
  }
}

export function rememberedInspectorTab(userId: string): InspectorTab {
  const tab = read(userId).inspector_tab
  return INSPECTOR_TABS.find(t => t === tab) ?? 'layout'
}

export function rememberedLayers(userId: string): Partial<Record<CanvasLayerKey, boolean>> {
  const stored = read(userId).config?.layers ?? {}
  const out: Partial<Record<CanvasLayerKey, boolean>> = {}
  for (const key of Object.keys(DEFAULT_CANVAS_LAYERS) as CanvasLayerKey[]) {
    if (!NOT_REMEMBERED.includes(key) && typeof stored[key] === 'boolean') out[key] = stored[key]
  }
  return out
}

export function rememberInspectorTab(userId: string, inspectorTab: InspectorTab) {
  if (INSPECTOR_TABS.includes(inspectorTab)) write(userId, { inspector_tab: inspectorTab })
}

export function rememberLayers(userId: string, view: CanvasViewState) {
  const layers: Partial<Record<CanvasLayerKey, boolean>> = { ...view.layers }
  for (const key of NOT_REMEMBERED) delete layers[key]
  write(userId, { config: { layers } })
}
