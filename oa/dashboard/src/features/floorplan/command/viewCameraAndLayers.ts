/**
 * Category A1 & A2 View Executor: Camera, Viewport, Layers, Styling, Heatmaps,
 * Physical Pins, PMK, Net Routes, Flylines, and Schematic Trace split/controls.
 */

import { computeCellFocusMinZoom, splitCellInstancePath } from '../cellNamePack'
import { normalizeDensityMapMode } from '../densityMap'
import { MODULE_PALETTE } from '../moduleContours'
import { PRIMARY_PANE_ID } from '../splitLayout'
import type { FloorplanAction } from '../floorplanCommandSchema'
import {
  findMatchingMacros,
  findMatchingModulePaths,
  getEffectiveMacrosForPane,
  macroBoundsOf,
  resolveRoutingLayerId,
  resolveTargetPanes,
  resolveVersionByStepOrId,
  type FloorplanCommandHost,
} from './engineTypesAndMatchers'
import i18n from '@/lib/i18n'

export type ViewCameraAndLayersActionType =
  | 'camera.fit'
  | 'camera.pan_zoom'
  | 'camera.focus_point'
  | 'camera.focus_bbox'
  | 'camera.focus_cell'
  | 'camera.focus_macro'
  | 'camera.focus_module'
  | 'viewport.set_fullscreen'
  | 'view.set_layers'
  | 'view.set_color_by'
  | 'view.set_cell_style'
  | 'view.set_ahb_highlight'
  | 'heatmap.set'
  | 'heatmap.set_delta'
  | 'pins.set_state'
  | 'pmk.set_state'
  | 'routes.set_state'
  | 'routes.search'
  | 'routes.focus_pin'
  | 'flyline.set_state'
  | 'schematic.open_split'
  | 'schematic.trace'

export type ViewCameraAndLayersAction = Extract<FloorplanAction, { type: ViewCameraAndLayersActionType }>

const CAMERA_AND_LAYERS_TYPES: ReadonlySet<FloorplanAction['type']> = new Set<ViewCameraAndLayersActionType>([
  'camera.fit',
  'camera.pan_zoom',
  'camera.focus_point',
  'camera.focus_bbox',
  'camera.focus_cell',
  'camera.focus_macro',
  'camera.focus_module',
  'viewport.set_fullscreen',
  'view.set_layers',
  'view.set_color_by',
  'view.set_cell_style',
  'view.set_ahb_highlight',
  'heatmap.set',
  'heatmap.set_delta',
  'pins.set_state',
  'pmk.set_state',
  'routes.set_state',
  'routes.search',
  'routes.focus_pin',
  'flyline.set_state',
  'schematic.open_split',
  'schematic.trace',
])

export function isViewCameraAndLayersAction(action: FloorplanAction): action is ViewCameraAndLayersAction {
  return CAMERA_AND_LAYERS_TYPES.has(action.type)
}

export async function executeViewCameraAndLayersAction(
  host: FloorplanCommandHost,
  action: ViewCameraAndLayersAction,
  record: (ok: boolean, detail: string) => void,
): Promise<void> {
  switch (action.type) {
    /* ── A1. Camera & Viewport ── */
    case 'camera.fit': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (p.canvasHandle) {
          p.canvasHandle.fitToDie()
          cnt++
        }
      }
      record(cnt > 0, cnt > 0 ? i18n.t('{{count}}개 창 화면 맞춤', { count: cnt }) : i18n.t('대상 캔버스를 찾지 못했습니다.'))
      return
    }

    case 'camera.pan_zoom': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        const cur = p.canvasHandle?.getViewState()
        if (p.canvasHandle && cur) {
          p.canvasHandle.setCamera({
            zoom: action.zoom ?? cur.zoom,
            panX: action.panX ?? cur.panX,
            panY: action.panY ?? cur.panY,
          })
          cnt++
        }
      }
      record(cnt > 0, cnt > 0 ? i18n.t('카메라 조정 ({{count}}개 창)', { count: cnt }) : i18n.t('대상 캔버스를 찾지 못했습니다.'))
      return
    }

    case 'camera.focus_point': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (p.canvasHandle) {
          p.canvasHandle.focusPoint(action.x, action.y, action.minZoom ?? 2.4)
          cnt++
        }
      }
      record(cnt > 0, cnt > 0 ? i18n.t('({{action}}, {{action2}}) µm 이동', { action: Math.round(action.x), action2: Math.round(action.y) }) : i18n.t('대상 캔버스 없음'))
      return
    }

    case 'camera.focus_bbox': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (p.canvasHandle) {
          p.canvasHandle.focusBbox(action.bbox, action.paddingRatio)
          cnt++
        }
      }
      record(cnt > 0, cnt > 0 ? i18n.t('영역 [{{bbox}}] 확대', { bbox: action.bbox.map(v => Math.round(v)).join(', ') }) : i18n.t('대상 캔버스 없음'))
      return
    }

    case 'camera.focus_cell': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.scene || !pane.canvasHandle) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        return
      }
      const minZoom = action.minZoom ?? computeCellFocusMinZoom(pane.scene.die_bbox, pane.cellPackStore?.avgCellHeightUm)
      // 1) Try Hard Macro exact/wildcard match first
      if (action.name) {
        const macros = getEffectiveMacrosForPane(host, pane)
        const exactMacro = macros.find(m => m.inst_name.toLowerCase() === action.name!.toLowerCase())
        const matchedMacros = exactMacro ? [exactMacro] : (action.x === undefined ? findMatchingMacros(macros, action.name) : [])
        if (matchedMacros.length > 0) {
          const m = matchedMacros[0]
          pane.canvasHandle.focusBbox(macroBoundsOf(m), 0.35)
          pane.setSelectedInst(m.inst_name)
          pane.setHighlightedCell?.(null)
          record(true, i18n.t('매크로 {{instName}} 확대', { instName: m.inst_name }))
          return
        }
      }
      // 2) Direct coordinates supplied (e.g. from get_cells result)
      if (action.x !== undefined && action.y !== undefined) {
        pane.canvasHandle.focusPoint(action.x, action.y, minZoom)
        if (action.name && pane.setHighlightedCell) {
          const { parentPath, leafName } = splitCellInstancePath(action.name)
          pane.setHighlightedCell({
            fullPath: action.name,
            parentPath,
            leafName,
            x: action.x,
            y: action.y,
            kind: 'std',
          })
          if (pane.cellNamePackStore) {
            void pane.cellNamePackStore.lookupExactBatch([action.name]).then(map => {
              const exact = map.get(action.name!)
              if (exact) pane.setHighlightedCell?.(exact)
            }).catch(() => undefined)
          }
        }
        record(true, i18n.t('{{name}} 확대', { name: action.name || `(${Math.round(action.x)}, ${Math.round(action.y)})` }))
        return
      }
      // 3) Name-only std-cell lookup via cellNamePackStore
      if (action.name && pane.cellNamePackStore) {
        const targetName = action.name
        void pane.cellNamePackStore.lookupExactBatch([targetName]).then(async map => {
          let entry = map.get(targetName) || [...map.values()][0] || null
          if (!entry) {
            const sr = await pane.cellNamePackStore!.searchCells(targetName, { limit: 1 })
            entry = sr.items[0] || null
          }
          if (entry) {
            pane.setHighlightedCell?.(entry)
            pane.canvasHandle?.focusPoint(entry.x, entry.y, minZoom)
          }
        }).catch(() => undefined)
        record(true, i18n.t('셀 \'{{targetName}}\' 위치 조회 후 확대', { targetName }))
        return
      }
      record(false, i18n.t('\'{{name}}\' 셀을 찾지 못했습니다.', { name: action.name || '' }))
      return
    }

    case 'camera.focus_macro': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.scene || !pane.canvasHandle) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        return
      }
      const macros = getEffectiveMacrosForPane(host, pane)
      const matches = findMatchingMacros(macros, action.query)
      if (!matches.length) {
        record(false, i18n.t('\'{{query}}\'와 일치하는 매크로가 없습니다.', { query: action.query }))
        return
      }
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const m of matches.slice(0, 12)) {
        const [mx0, my0, mx1, my1] = macroBoundsOf(m)
        if (mx0 < x0) x0 = mx0
        if (my0 < y0) y0 = my0
        if (mx1 > x1) x1 = mx1
        if (my1 > y1) y1 = my1
      }
      pane.canvasHandle.focusBbox([x0, y0, x1, y1], 0.35)
      if (action.select !== false) {
        pane.setSelectedInst(matches[0].inst_name)
      }
      record(true, i18n.t('{{instName}}{{matcheCount}} 확대', { instName: matches[0].inst_name, matcheCount: matches.length > 1 ? ` ${i18n.t('외 {{count}}개', { count: matches.length - 1 })}` : '' }))
      return
    }

    case 'camera.focus_module': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.scene || !pane.canvasHandle) {
        record(false, i18n.t('도면이 로드되지 않았습니다.'))
        return
      }
      const hits = findMatchingModulePaths(pane, [action.query])
      if (!hits.length) {
        if (pane.cellNamePackStore) {
          try {
            const deepRes = await pane.cellNamePackStore.searchCells(action.query, {
              limit: 20,
              includeModules: true,
            })
            const deepMod = deepRes.modules?.[0]
            if (deepMod) {
              if (action.highlight !== false) {
                const existing = pane.moduleLayers.some(l => l.path === deepMod.path)
                if (!existing) {
                  const used = new Set(pane.moduleLayers.map(l => l.color))
                  const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[pane.moduleLayers.length % MODULE_PALETTE.length]
                  pane.setModuleLayers([...pane.moduleLayers, { path: deepMod.path, color }])
                }
              }
              pane.setSelectedModule(deepMod.path)
              pane.canvasHandle.focusBbox(deepMod.bbox, 0.25)
              const topCell = deepRes.items[0]
              if (topCell && pane.setHighlightedCell) pane.setHighlightedCell(topCell)
              record(true, i18n.t('깊은 계층 모듈 \'{{path}}\' ({{cellCount}} cells) 강조·확대', { path: deepMod.path, cellCount: deepMod.cellCount.toLocaleString() }))
              return
            }
          } catch {
            // Fall through to standard not-found message
          }
        }
        record(false, i18n.t('\'{{query}}\'와 일치하는 모듈을 찾지 못했습니다.', { query: action.query }))
        return
      }
      const top = hits[0]
      if (action.highlight !== false) {
        const existing = pane.moduleLayers.some(l => l.path === top.path)
        if (!existing) {
          const used = new Set(pane.moduleLayers.map(l => l.color))
          const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[pane.moduleLayers.length % MODULE_PALETTE.length]
          pane.setModuleLayers([...pane.moduleLayers, { path: top.path, color }])
        }
      }
      pane.setSelectedModule(top.path)
      if (top.bbox) {
        pane.canvasHandle.focusBbox(top.bbox, 0.25)
        record(true, i18n.t('모듈 \'{{path}}\' 확대', { path: top.path }))
      } else {
        record(true, i18n.t('모듈 \'{{path}}\' 강조 (좌표 범위 정보 없음)', { path: top.path }))
      }
      return
    }

    case 'viewport.set_fullscreen': {
      host.setFullscreen(action.enabled)
      record(true, action.enabled ? i18n.t('전체화면 모드 전환') : i18n.t('일반 화면 복귀'))
      return
    }

    /* ── A2. Layers, Styling & Heatmaps ── */
    case 'view.set_layers': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        const cur = p.canvasHandle?.getViewState()
        if (p.canvasHandle && cur) {
          const merged = { ...cur.layers, ...action.layers }
          if (action.layers.pinLabels === true) merged.pins = true
          p.canvasHandle.applyViewState({ layers: merged })
          cnt++
        }
      }
      record(cnt > 0, cnt > 0 ? i18n.t('레이어 업데이트 ({{count}}개 창)', { count: cnt }) : i18n.t('대상 캔버스 없음'))
      return
    }

    case 'view.set_color_by': {
      const targets = resolveTargetPanes(host, action.pane)
      for (const p of targets) p.setColorBy(action.colorBy)
      if (action.bistGroup !== undefined) {
        host.setSelectedBistGroup(action.bistGroup)
      }
      record(targets.length > 0, i18n.t('컬러 모드 \'{{colorBy}}\'', { colorBy: action.colorBy }))
      return
    }

    case 'view.set_cell_style': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (p.canvasHandle) {
          p.canvasHandle.applyViewState({
            cellLabelMode: action.labelMode,
          })
          cnt++
        }
      }
      record(cnt > 0, i18n.t('셀 라벨 모드 변경'))
      return
    }

    case 'view.set_ahb_highlight': {
      host.setHighlightAhbOnCanvas(action.enabled)
      record(true, action.enabled ? i18n.t('AHB SRAM 강조 활성화') : i18n.t('AHB SRAM 강조 해제'))
      return
    }

    case 'heatmap.set': {
      const targets = resolveTargetPanes(host, action.pane)
      const mode = normalizeDensityMapMode(action.mode)
      let cnt = 0
      let note = ''
      for (const p of targets) {
        if (mode === 'routing_density' && !p.routingPackStore) {
          if (p.hasRoutingPack && p.requestRoutingPack) {
            p.requestRoutingPack()
          } else {
            note = i18n.t('Routing 팩이 로드되지 않았습니다.')
            continue
          }
        }
        if (mode !== 'off') {
          if (p.isPrimary && host.densityDeltaOn) host.setDensityDeltaOn(false)
          if (p.ctsView.enabled) p.setCtsView({ ...p.ctsView, enabled: false })
        }
        p.setDensityMap(mode)
        if (p.canvasHandle) {
          p.canvasHandle.applyViewState({ densityMap: mode })
          const resolvedLayerId = mode === 'routing_density' && action.routingLayer !== undefined
            ? resolveRoutingLayerId(p.routingPackStore, action.routingLayer)
            : null
          p.canvasHandle.setHeatmapOptions({
            ...(action.cellScope !== undefined ? { cellScope: action.cellScope } : {}),
            ...(action.vtMinLvtPct !== undefined ? { vtMinLvtPct: action.vtMinLvtPct } : {}),
            ...(action.vtSplitLlp !== undefined ? { vtSplitLlp: action.vtSplitLlp } : {}),
            ...(action.vtFocusClass !== undefined ? { vtFocusClass: action.vtFocusClass } : {}),
            ...(action.vtFilterMode !== undefined ? { vtFilterMode: action.vtFilterMode } : {}),
            ...(action.vtTargetPct !== undefined ? { vtTargetPct: action.vtTargetPct } : {}),
            ...(action.driveFocusBucket !== undefined ? { driveFocusBucket: action.driveFocusBucket } : {}),
            ...(action.driveMinPct !== undefined ? { driveMinPct: action.driveMinPct } : {}),
            ...(action.driveRelativeScale !== undefined ? { driveRelativeScale: action.driveRelativeScale } : {}),
            ...(action.driveExcludeClock !== undefined ? { driveExcludeClock: action.driveExcludeClock } : {}),
            ...(action.driveShowHotspots !== undefined ? { driveShowHotspots: action.driveShowHotspots } : {}),
            ...(resolvedLayerId !== null ? { routingLayerId: resolvedLayerId } : {}),
            ...(action.routingMinPct !== undefined ? { routingMinPct: action.routingMinPct } : {}),
          })
        }
        cnt++
      }
      record(cnt > 0, cnt > 0 ? i18n.t('히트맵 \'{{mode}}\' 적용', { mode }) : (note || i18n.t('대상 캔버스 없음')))
      return
    }

    case 'heatmap.set_delta': {
      if (action.enabled) {
        let cmpId = host.compareFpId
        if (action.compareStep || action.compareFpId) {
          const hit = resolveVersionByStepOrId(host, action.compareStep, action.compareFpId)
          if (hit) {
            host.setCompareFpId(hit.id)
            cmpId = hit.id
          }
        } else if (!cmpId) {
          const prev = resolveVersionByStepOrId(host, 'prev')
          if (prev) {
            host.setCompareFpId(prev.id)
            cmpId = prev.id
          }
        }
        if (!cmpId) {
          record(false, i18n.t('비교할 이전 스텝/버전이 없습니다.'))
          return
        }
        const primary = host.panes.find(p => p.isPrimary)
        if (primary?.ctsView.enabled) primary.setCtsView({ ...primary.ctsView, enabled: false })
        host.setDensityDeltaOn(true)
        record(true, i18n.t('밀도 Δ 비교 히트맵 활성화'))
      } else {
        host.setDensityDeltaOn(false)
        record(true, i18n.t('밀도 Δ 비교 비활성화'))
      }
      return
    }

    case 'pins.set_state': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (!p.canvasHandle || (!p.pinPackStore && action.enabled !== false)) continue
        p.canvasHandle.setPhysicalPinsState({
          enabled: action.enabled,
          colorMode: action.colorMode,
        })
        cnt++
      }
      record(cnt > 0, cnt > 0 ? i18n.t('물리 핀 표시 상태 변경') : i18n.t('물리 핀 팩(DAFPPIN1)이 로드되지 않았습니다.'))
      return
    }

    case 'pmk.set_state': {
      const targets = resolveTargetPanes(host, action.pane)
      let cnt = 0
      for (const p of targets) {
        if (!p.setPmkView) continue
        const hasPmk = Boolean(p.hasPmkPack || p.pmkPackSummary || p.pmkPackStore)
        if (!hasPmk && action.enabled !== false) continue
        const cur = p.pmkView ?? { enabled: false, types: [], opacity: 0.9 }
        const nextEnabled = action.enabled !== undefined ? action.enabled : true
        const nextTypes = action.types === 'all'
          ? []
          : Array.isArray(action.types)
            ? action.types
            : cur.types
        const nextOpacity = action.opacity !== undefined ? action.opacity : cur.opacity
        if (nextEnabled) p.requestPmkPack?.()
        p.setPmkView({ enabled: nextEnabled, types: nextTypes, opacity: nextOpacity })
        cnt++
      }
      record(
        cnt > 0,
        cnt > 0
          ? (action.enabled === false ? i18n.t('PMK 오버레이 끄기') : i18n.t('PMK 오버레이 설정 적용'))
          : i18n.t('현재 버전에 PMK 셀 팩(DAFPPMK1)이 없습니다.'),
      )
      return
    }

    case 'routes.set_state': {
      const targets = resolveTargetPanes(host, action.pane)
      let okAny = false
      let lastMsg = i18n.t('대상 캔버스 없음')
      for (const p of targets) {
        if (!p.canvasHandle) continue
        const res = p.canvasHandle.setNetRoutesState({
          enabled: action.enabled,
          mode: action.mode,
          showVias: action.showVias,
          opacity: action.opacity,
          showDiffContext: action.showDiffContext,
          forceViewport: action.forceViewport,
          layers: action.layers,
        })
        lastMsg = res.detail
        if (res.ok) okAny = true
      }
      record(okAny, lastMsg)
      return
    }

    case 'routes.search': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      const res = pane.canvasHandle.searchNetRoutes(action.query, action.kind || 'prefix', action.enable !== false)
      record(res.ok, res.detail)
      return
    }

    case 'routes.focus_pin': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!pane?.canvasHandle) {
        record(false, i18n.t('대상 캔버스 없음'))
        return
      }
      const res = pane.canvasHandle.focusMatchedNetPin({
        pinId: action.pinId,
        index: action.index,
        pinName: action.pinName,
      })
      record(res.ok, res.detail)
      return
    }

    case 'flyline.set_state': {
      const targets = resolveTargetPanes(host, action.pane)
      let okAny = false
      let lastMsg = i18n.t('대상 캔버스 없음')
      for (const p of targets) {
        if (!p.canvasHandle) continue
        const res = p.canvasHandle.setFlylineState({
          enabled: action.enabled,
          mode: action.mode,
          direction: action.direction,
          maxFanout: action.maxFanout,
          maxDepth: action.maxDepth,
          bundleByModule: action.bundleByModule,
          minDistanceUm: action.minDistanceUm,
          targets: action.targets,
          clear: action.clear,
        })
        lastMsg = res.detail
        if (res.ok) okAny = true
      }
      record(okAny, lastMsg)
      return
    }

    case 'schematic.open_split': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      const srcId = pane?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
      if (!host.openSchematicSplit) {
        record(false, i18n.t('Schematic Trace 분할 기능이 연결되지 않았습니다.'))
        return
      }
      host.openSchematicSplit(srcId, action.axis || 'row', {
        target: action.target,
        direction: action.direction,
        depth: action.depth,
      })
      record(true, i18n.t('Schematic Trace 분할 창 열기{{target}}', { target: action.target ? ` (${action.target})` : '' }))
      return
    }

    case 'schematic.trace': {
      const pane = resolveTargetPanes(host, action.pane)[0]
      if (!host.controlSchematicTrace) {
        record(false, i18n.t('Schematic Trace 제어기가 연결되지 않았습니다.'))
        return
      }
      const res = await host.controlSchematicTrace(
        {
          target: action.target,
          direction: action.direction,
          depth: action.depth,
          expandNodeId: action.expandNodeId,
          expandDirection: action.expandDirection,
          pinFilter: action.pinFilter,
          collapseBuffers: action.collapseBuffers,
          foldModules: action.foldModules,
          stopAtSeq: action.stopAtSeq,
          followSelection: action.followSelection,
          autoZoom: action.autoZoom,
          autoLoadRoutes: action.autoLoadRoutes,
          showPhysicalOverlay: action.showPhysicalOverlay,
          selectNode: action.selectNode,
          selectNet: action.selectNet,
          clear: action.clear,
        },
        pane?.paneId,
      )
      record(res.ok, res.detail)
      return
    }

    default: {
      const exhaustive: never = action
      void exhaustive
    }
  }
}
