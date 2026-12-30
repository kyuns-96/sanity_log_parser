import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { InspectorTab } from '../FloorplanInspector'
import type {
  FloorplanExternalSelectionSignal,
  SchematicPhysicalOverlayState,
  SchematicTraceHandle,
} from '../schematicTraceApi'
import type { ModuleLayer } from '../moduleContours'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import { AHB_CHECKLIST_ITEM_ID, type FloorplanVersionDetail } from '../floorplanApi'

export function useSchematicAndTopBusState() {
  const [schematicTraceOverlay, setSchematicTraceOverlay] = useState<SchematicPhysicalOverlayState | null>(null)
  const [schematicExternalSelection, setSchematicExternalSelection] = useState<FloorplanExternalSelectionSignal | null>(null)
  const primarySchematicHandleRef = useRef<SchematicTraceHandle | null>(null)
  const schematicSyncOriginRef = useRef<{ names: Set<string>; ts: number } | null>(null)
  const schematicExternalNonceRef = useRef(0)

  const [topBusColorMap, setTopBusColorMap] = useState<Record<string, string>>({})
  const handleTopBusResolvedColors = useCallback((nextMap: Record<string, string>) => {
    setTopBusColorMap(prev => {
      const prevKeys = Object.keys(prev)
      const nextKeys = Object.keys(nextMap)
      if (prevKeys.length === nextKeys.length && nextKeys.every(k => prev[k] === nextMap[k])) {
        return prev
      }
      return nextMap
    })
  }, [])

  return {
    schematicTraceOverlay,
    setSchematicTraceOverlay,
    schematicExternalSelection,
    setSchematicExternalSelection,
    primarySchematicHandleRef,
    schematicSyncOriginRef,
    schematicExternalNonceRef,
    topBusColorMap,
    handleTopBusResolvedColors,
  }
}

export interface UseSchematicAndTopBusSyncParams {
  selectedFpId: string
  selectedInst: string
  highlightedCell: ResolvedCellNameEntry | null
  schematicSyncOriginRef: MutableRefObject<{ names: Set<string>; ts: number } | null>
  schematicExternalNonceRef: MutableRefObject<number>
  setSchematicTraceOverlay: Dispatch<SetStateAction<SchematicPhysicalOverlayState | null>>
  setSchematicExternalSelection: Dispatch<SetStateAction<FloorplanExternalSelectionSignal | null>>
  showTopPlannerWorkspace: boolean
  detail: FloorplanVersionDetail | null
  inspectorTab: InspectorTab
  wizardStep: number | 'summary'
  activeChecklistView: { itemId: string; viewId: string; itemNumber: number; itemTitle: string } | null
  selectedBlockName?: string
  topBusColorMap: Record<string, string>
  setModuleLayers: (action: ModuleLayer[] | ((prev: ModuleLayer[]) => ModuleLayer[])) => void
  handleOpenTopBusSplit: (opts?: {
    targetBlockName?: string
    targetDesignName?: string
    autoManaged?: boolean
  }) => void
  handleCloseAutoTopBusSplit: () => void
}

export function useSchematicAndTopBusSync({
  selectedFpId,
  selectedInst,
  highlightedCell,
  schematicSyncOriginRef,
  schematicExternalNonceRef,
  setSchematicTraceOverlay,
  setSchematicExternalSelection,
  showTopPlannerWorkspace,
  detail,
  inspectorTab,
  wizardStep,
  activeChecklistView,
  selectedBlockName,
  topBusColorMap,
  setModuleLayers,
  handleOpenTopBusSplit,
  handleCloseAutoTopBusSplit,
}: UseSchematicAndTopBusSyncParams) {
  // Floorplan -> Schematic bidirectional selection sync (suppressed when originating from Schematic click)
  useEffect(() => {
    setSchematicTraceOverlay(null)
    setSchematicExternalSelection(null)
  }, [selectedFpId, setSchematicExternalSelection, setSchematicTraceOverlay])

  useEffect(() => {
    if (!selectedInst) return
    const origin = schematicSyncOriginRef.current
    if (origin && origin.names.has(selectedInst) && Date.now() - origin.ts < 600) {
      return
    }
    setSchematicExternalSelection({
      target: selectedInst,
      kind: 'macro',
      nonce: ++schematicExternalNonceRef.current,
    })
  }, [selectedInst, schematicExternalNonceRef, schematicSyncOriginRef, setSchematicExternalSelection])

  useEffect(() => {
    const cellPath = highlightedCell?.fullPath
    if (!cellPath) return
    const origin = schematicSyncOriginRef.current
    if (origin && origin.names.has(cellPath) && Date.now() - origin.ts < 600) {
      return
    }
    setSchematicExternalSelection({
      target: cellPath,
      kind: 'cell',
      nonce: ++schematicExternalNonceRef.current,
    })
  }, [highlightedCell?.fullPath, schematicExternalNonceRef, schematicSyncOriginRef, setSchematicExternalSelection])

  // Auto-open 2-pane split (TOP Bus with current block selected + AHB Memory view) on checklist #4 (chk_async_ahb_sram)
  const isAhbChecklistActive = Boolean(
    !showTopPlannerWorkspace
    && detail?.scene
    && inspectorTab === 'review'
    && wizardStep !== 'summary'
    && activeChecklistView?.itemId === AHB_CHECKLIST_ITEM_ID,
  )
  const prevAhbChecklistActiveRef = useRef(false)

  useEffect(() => {
    const wasActive = prevAhbChecklistActiveRef.current
    prevAhbChecklistActiveRef.current = isAhbChecklistActive
    if (isAhbChecklistActive && !wasActive) {
      handleOpenTopBusSplit({
        targetBlockName: selectedBlockName || '',
        targetDesignName: detail?.fp_version.design_name || '',
        autoManaged: true,
      })
    } else if (!isAhbChecklistActive && wasActive) {
      handleCloseAutoTopBusSplit()
    }
  }, [
    isAhbChecklistActive,
    handleOpenTopBusSplit,
    handleCloseAutoTopBusSplit,
    selectedBlockName,
    detail?.fp_version.design_name,
  ])

  // Sync block bus-instance highlight colors to match resolved TOP Bus wire colors when viewing checklist #4
  useEffect(() => {
    if (!isAhbChecklistActive) return
    const keys = Object.keys(topBusColorMap)
    if (keys.length === 0) return
    setModuleLayers(prev => {
      let changed = false
      const next = prev.map(l => {
        if (!l.groupId?.startsWith('bus:')) return l
        const busName = l.groupId.slice(4)
        const targetColor = topBusColorMap[busName]
        if (!targetColor || l.color === targetColor) return l
        changed = true
        return { ...l, color: targetColor }
      })
      return changed ? next : prev
    })
  }, [isAhbChecklistActive, setModuleLayers, topBusColorMap])
}
