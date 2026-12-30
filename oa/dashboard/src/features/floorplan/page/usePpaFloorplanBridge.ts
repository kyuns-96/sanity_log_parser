import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { CanvasHandle } from '../FloorplanCanvas'
import type { InspectorTab } from '../FloorplanInspector'
import type { PaneDbSource } from '../FloorplanSplitPane'
import type { ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import type { FloorplanPpaContext, FloorplanVersionDetail } from '../floorplanApi'
import type { AuthRequestFn } from './useFloorplanPackLoaders'
import i18n from '@/lib/i18n'

export interface UsePpaFloorplanBridgeParams {
  authRequest: AuthRequestFn
  selectedFpId: string
  areaProjectId: string
  selectedBlockId: string
  detail: FloorplanVersionDetail | null
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  canvasHandleRef: RefObject<CanvasHandle | null>
  handleSelectModule: (path: string) => void
  setSelectedModule: Dispatch<SetStateAction<string>>
  setModuleLayers: (action: ModuleLayer[] | ((prev: ModuleLayer[]) => ModuleLayer[])) => void
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>
  setNotice: Dispatch<SetStateAction<string>>
  setCompareFpId: Dispatch<SetStateAction<string>>
  handleApplyCompareLayout: (cfg: { layout: 'row' | 'col' | 'grid'; cameraSync: boolean; panes: PaneDbSource[] }) => void
}

export function usePpaFloorplanBridge({
  authRequest,
  selectedFpId,
  areaProjectId,
  selectedBlockId,
  detail,
  cellPackStore,
  cellNamePackStore,
  canvasHandleRef,
  handleSelectModule,
  setSelectedModule,
  setModuleLayers,
  setInspectorTab,
  setNotice,
  setCompareFpId,
  handleApplyCompareLayout,
}: UsePpaFloorplanBridgeParams) {
  const [ppaContext, setPpaContext] = useState<FloorplanPpaContext | null>(null)
  const initialUrlComparisonRef = useRef<string>(
    typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get('comparison') || '').trim()
      : '',
  )
  const initialUrlHierRef = useRef<string>(
    typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get('hier') || '').trim()
      : '',
  )

  useEffect(() => {
    if (!selectedFpId) {
      setPpaContext(null)
      return
    }
    const ctrl = new AbortController()
    const compParam = initialUrlComparisonRef.current
      ? `?comparison_id=${encodeURIComponent(initialUrlComparisonRef.current)}`
      : ''
    authRequest<FloorplanPpaContext>(
      `/api/floorplan/versions/${encodeURIComponent(selectedFpId)}/ppa-context${compParam}`,
      undefined,
      false,
      ctrl.signal,
    )
      .then(ctx => {
        if (!ctrl.signal.aborted) setPpaContext(ctx)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPpaContext(null)
      })
    return () => ctrl.abort()
  }, [authRequest, selectedFpId])

  const resolveSpatialHierPath = useCallback((rawPath: string): {
    resolvedPath: string | null
    bbox: [number, number, number, number] | null
    rolledUp: boolean
  } => {
    const rootPrefix = (detail?.metrics?.root_path || ppaContext?.root_delta?.root_path || '')
      .replace(/\\/g, '')
      .replace(/^\/+|\/+$/g, '')
    const parts = rawPath.split(' + ').map(p => p.trim()).filter(Boolean)
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    let firstResolved: string | null = null
    let rolledUp = false
    const includeBox = (b: [number, number, number, number]) => {
      if (b[0] < x0) x0 = b[0]
      if (b[1] < y0) y0 = b[1]
      if (b[2] > x1) x1 = b[2]
      if (b[3] > y1) y1 = b[3]
    }
    for (const part of parts) {
      let clean = part.replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
      if (rootPrefix && clean.startsWith(rootPrefix + '/')) clean = clean.slice(rootPrefix.length + 1)
      let matchedExact = false
      if (cellPackStore) {
        const directHit = cellPackStore.treeByPath.get(clean)
        if (directHit) {
          if (!firstResolved) firstResolved = directHit.node.path
          const anchor = cellPackStore.anchorForPath(directHit.node.path)
          if (anchor?.bbox) includeBox(anchor.bbox)
          matchedExact = true
        }
      }
      if (!matchedExact && cellNamePackStore?.hierTree) {
        const ht = cellNamePackStore.hierTree
        const hid = ht.findIdByPath(clean)
        if (hid >= 0) {
          if (!firstResolved) firstResolved = ht.getPath(hid)
          includeBox(ht.getBboxUm(hid))
          matchedExact = true
        }
      }
      if (!matchedExact && cellPackStore) {
        let probe = clean
        let depthDiff = 0
        while (probe) {
          const hit = cellPackStore.treeByPath.get(probe)
          if (hit) {
            if (!firstResolved) firstResolved = hit.node.path
            if (depthDiff > 0) rolledUp = true
            const anchor = cellPackStore.anchorForPath(hit.node.path)
            if (anchor?.bbox) includeBox(anchor.bbox)
            break
          }
          const slash = probe.lastIndexOf('/')
          if (slash <= 0) break
          probe = probe.slice(0, slash)
          depthDiff += 1
        }
      }
      for (const m of detail?.scene?.macros || []) {
        const inst = m.inst_name.replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
        if (
          inst === clean
          || inst.startsWith(clean + '/')
          || (m.hier_prefix && (m.hier_prefix === clean || m.hier_prefix.startsWith(clean + '/')))
        ) {
          includeBox([m.llx, m.lly, m.llx + m.width, m.lly + m.height])
          if (!firstResolved) firstResolved = clean
        }
      }
    }
    return {
      resolvedPath: firstResolved,
      bbox: Number.isFinite(x0) && Number.isFinite(x1) && x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null,
      rolledUp,
    }
  }, [cellNamePackStore?.hierTree, cellPackStore, detail?.metrics?.root_path, detail?.scene?.macros, ppaContext?.root_delta?.root_path])

  const handleFocusPpaHier = useCallback((rawPath: string) => {
    if (!rawPath) return
    const { resolvedPath, bbox, rolledUp } = resolveSpatialHierPath(rawPath)
    if (resolvedPath) {
      handleSelectModule(resolvedPath)
      if (rolledUp) {
        setNotice(i18n.t('경로 "{{rawPath}}"는 cell_pack 깊이보다 깊어 상위 모듈 "{{resolvedPath}}" 기준으로 표시했습니다.', { rawPath, resolvedPath }))
      }
    } else {
      setSelectedModule(rawPath)
    }
    if (bbox) {
      canvasHandleRef.current?.focusBbox(bbox, 0.25)
    }
  }, [canvasHandleRef, handleSelectModule, resolveSpatialHierPath, setNotice, setSelectedModule])

  const handleHighlightPpaFindings = useCallback((verdicts: string[] = ['unexpected', 'needs_review']) => {
    const findings = (ppaContext?.triage?.findings || []).filter(f => verdicts.includes(f.verdict))
    if (!findings.length) {
      setNotice(i18n.t('하이라이트할 PPA 이상치 항목이 없습니다.'))
      return
    }
    const layersByPath = new Map<string, ModuleLayer>()
    for (const f of findings) {
      const target = f.current_path || f.baseline_path || ''
      if (!target) continue
      const { resolvedPath } = resolveSpatialHierPath(target)
      if (!resolvedPath) continue
      const color = f.verdict === 'unexpected' ? '#dc2626' : '#d97706'
      if (!layersByPath.has(resolvedPath) || f.verdict === 'unexpected') {
        layersByPath.set(resolvedPath, { path: resolvedPath, color })
      }
    }
    const nextLayers = [...layersByPath.values()]
    if (!nextLayers.length) {
      setNotice(i18n.t('이상치 경로를 현재 도면 계층에서 찾지 못했습니다.'))
      return
    }
    setModuleLayers(nextLayers)
    setSelectedModule('')
    setNotice(i18n.t('PPA 이상치 {{count}}개 모듈을 도면에 하이라이트했습니다.', { count: nextLayers.length }))
  }, [ppaContext?.triage?.findings, resolveSpatialHierPath, setModuleLayers, setNotice, setSelectedModule])

  const handleOpenPpaSplitCompare = useCallback(() => {
    const baseFpId = ppaContext?.baseline_fp_version_id
    if (!baseFpId || !selectedFpId) {
      setNotice(i18n.t('기준 버전에 대응하는 Floorplan 도면이 없습니다.'))
      return
    }
    setCompareFpId(baseFpId)
    handleApplyCompareLayout({
      layout: 'row',
      cameraSync: true,
      panes: [
        { projectId: areaProjectId, blockId: selectedBlockId, fpId: selectedFpId },
        { projectId: areaProjectId, blockId: selectedBlockId, fpId: baseFpId },
      ],
    })
  }, [areaProjectId, handleApplyCompareLayout, ppaContext?.baseline_fp_version_id, selectedBlockId, selectedFpId, setCompareFpId, setNotice])

  // Deep-link arrival from Area/Power (?hier=...) -> auto-focus once scene + cellPack settle
  useEffect(() => {
    const pendingHier = initialUrlHierRef.current
    if (!pendingHier || !detail?.scene) return
    if (detail.cell_pack && !cellPackStore) return
    initialUrlHierRef.current = ''
    setInspectorTab('metrics')
    window.setTimeout(() => {
      handleFocusPpaHier(pendingHier)
    }, 80)
  }, [detail, cellPackStore, ppaContext, handleFocusPpaHier, setInspectorTab])

  return {
    ppaContext,
    handleFocusPpaHier,
    handleHighlightPpaFindings,
    handleOpenPpaSplitCompare,
  }
}
