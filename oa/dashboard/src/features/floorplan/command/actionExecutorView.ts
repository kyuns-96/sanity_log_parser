/** Executor for Category A Floorplan Review actions (Camera, View, Heatmap, Pins, Routes, Cells, Modules, CTS, Tabs, Split, Scope, UI, Ruler, PT, Tool, Capture). */
import { computeCellFocusMinZoom, splitCellInstancePath, type CellKindFilter, type ResolvedCellNameEntry } from '../cellNamePack'
import { type CtsViewState } from '../ctsPack'
import { normalizeDensityMapMode } from '../densityMap'
import { type EffectiveMacroBox } from '../floorplanApi'
import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import {
  paintModulePaths,
  selectModulePathsByColor,
  unpaintModulePaths,
} from '../paintHelpers'
import { PRIMARY_PANE_ID } from '../splitLayout'
import type { PaneDbSource } from '../FloorplanSplitPane'
import { type CompareLayoutMode, type FloorplanAction, type MacroHighlightKind } from '../floorplanCommandSchema'
import { type FloorplanCommandHost, SPATIAL_SIDE_KO_LABEL, compileWildcardMatcher, deduplicateAncestorPaths, filterMacrosByCriteria, findMatchingMacros, findMatchingModulePaths, normalizePathPattern, pointInBbox, getEffectiveMacrosForPane, macroBoundsOf, resolveClockId, resolveComparePaneDbSource, resolveRoutingLayerId, resolveTargetPanes, resolveVersionByStepOrId } from './engineTypesAndMatchers'
import { resolveRulerPoint } from './packingAndHotspots'
import { runFloorplanQueryAsync } from './queryRunnerAsync'
import { resolveLegacyCtsSinkNames } from '../ctsLegacySinkNames'
import { rectToPolygon } from '../boundCommands'
import {
  DEFAULT_INSTANCE_UTIL_OPTIONS,
  buildStdUtilContext,
  computeInstanceStdUtilization,
  computeRegionStdUtilization,
  pickUtilProbeColor,
  pointsBbox,
  type UtilProbeRegion,
} from '../stdUtilization'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import {
  carveRoiCornerNotch,
  ensureCcwRoi,
  insertRoiEdgeVertex,
  isPlainRectRoi,
  isRectilinearRoiPolygon,
  moveRoiCornerVertex,
  moveRoiEdge,
  removeRoiVertex,
  resetRoiToRect,
} from '../utilProbePolygon'

export interface ViewExecutionMutableState {
  capturedSnapshotDataUrl?: string
}

export async function executeViewCategoryAction(
  host: FloorplanCommandHost,
  action: FloorplanAction,
  record: (ok: boolean, detail: string) => void,
  state: ViewExecutionMutableState,
): Promise<boolean> {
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
          record(cnt > 0, cnt > 0 ? `${cnt}개 창 화면 맞춤` : '대상 캔버스를 찾지 못했습니다.')
          break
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
          record(cnt > 0, cnt > 0 ? `카메라 조정 (${cnt}개 창)` : '대상 캔버스를 찾지 못했습니다.')
          break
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
          record(cnt > 0, cnt > 0 ? `(${Math.round(action.x)}, ${Math.round(action.y)}) µm 이동` : '대상 캔버스 없음')
          break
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
          record(cnt > 0, cnt > 0 ? `영역 [${action.bbox.map(v => Math.round(v)).join(', ')}] 확대` : '대상 캔버스 없음')
          break
        }

        case 'camera.focus_cell': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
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
              record(true, `매크로 ${m.inst_name} 확대`)
              break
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
            record(true, `${action.name || `(${Math.round(action.x)}, ${Math.round(action.y)})`} 확대`)
            break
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
            record(true, `셀 '${targetName}' 위치 조회 후 확대`)
            break
          }
          record(false, `'${action.name || ''}' 셀을 찾지 못했습니다.`)
          break
        }

        case 'camera.focus_macro': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const macros = getEffectiveMacrosForPane(host, pane)
          const matches = findMatchingMacros(macros, action.query)
          if (!matches.length) {
            record(false, `'${action.query}'와 일치하는 매크로가 없습니다.`)
            break
          }
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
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
          record(true, `${matches[0].inst_name}${matches.length > 1 ? ` 외 ${matches.length - 1}개` : ''} 확대`)
          break
        }

        case 'camera.focus_module': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const hits = findMatchingModulePaths(pane, [action.query])
          if (!hits.length) {
            // Deep depth-3+ submodule fallback via DAFPNAME cell search (`modules` union bbox)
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
                  record(true, `깊은 계층 모듈 '${deepMod.path}' (${deepMod.cellCount.toLocaleString()} cells) 강조·확대`)
                  break
                }
              } catch {
                // Fall through to standard not-found message
              }
            }
            record(false, `'${action.query}'와 일치하는 모듈을 찾지 못했습니다.`)
            break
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
            record(true, `모듈 '${top.path}' 확대`)
          } else {
            record(true, `모듈 '${top.path}' 강조 (좌표 범위 정보 없음)`)
          }
          break
        }

        case 'viewport.set_fullscreen': {
          host.setFullscreen(action.enabled)
          record(true, action.enabled ? '전체화면 모드 전환' : '일반 화면 복귀')
          break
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
          record(cnt > 0, cnt > 0 ? `레이어 업데이트 (${cnt}개 창)` : '대상 캔버스 없음')
          break
        }

        case 'view.set_color_by': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) p.setColorBy(action.colorBy)
          if (action.bistGroup !== undefined) {
            host.setSelectedBistGroup(action.bistGroup)
          }
          record(targets.length > 0, `컬러 모드 '${action.colorBy}'`)
          break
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
          record(cnt > 0, '셀 라벨 모드 변경')
          break
        }

        case 'view.set_ahb_highlight': {
          host.setHighlightAhbOnCanvas(action.enabled)
          record(true, action.enabled ? 'AHB SRAM 강조 활성화' : 'AHB SRAM 강조 해제')
          break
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
                note = 'Routing 팩이 로드되지 않았습니다.'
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
          record(cnt > 0, cnt > 0 ? `히트맵 '${mode}' 적용` : (note || '대상 캔버스 없음'))
          break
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
          record(cnt > 0, cnt > 0 ? '물리 핀 표시 상태 변경' : '물리 핀 팩(DAFPPIN1)이 로드되지 않았습니다.')
          break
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
              ? (action.enabled === false ? 'PMK 오버레이 끄기' : 'PMK 오버레이 설정 적용')
              : '현재 버전에 PMK 셀 팩(DAFPPMK1)이 없습니다.',
          )
          break
        }

        case 'routes.set_state': {
          const targets = resolveTargetPanes(host, action.pane)
          let okAny = false
          let lastMsg = '대상 캔버스 없음'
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
          break
        }

        case 'flyline.set_state': {
          const targets = resolveTargetPanes(host, action.pane)
          let okAny = false
          let lastMsg = '대상 캔버스 없음'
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
          break
        }

        case 'schematic.open_split': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const srcId = pane?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
          if (!host.openSchematicSplit) {
            record(false, 'Schematic Trace 분할 기능이 연결되지 않았습니다.')
            break
          }
          host.openSchematicSplit(srcId, action.axis || 'row', {
            target: action.target,
            direction: action.direction,
            depth: action.depth,
          })
          record(true, `Schematic Trace 분할 창 열기${action.target ? ` (${action.target})` : ''}`)
          break
        }

        case 'schematic.trace': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!host.controlSchematicTrace) {
            record(false, 'Schematic Trace 제어기가 연결되지 않았습니다.')
            break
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
          break
        }

        case 'routes.search': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.searchNetRoutes(action.query, action.kind || 'prefix', action.enable !== false)
          record(res.ok, res.detail)
          break
        }

        case 'routes.focus_pin': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.focusMatchedNetPin({
            pinId: action.pinId,
            index: action.index,
            pinName: action.pinName,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.set_filter': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (p.setCellKindFilter) {
              p.setCellKindFilter(action.kind)
              cnt++
            }
          }
          record(cnt > 0, `셀 종류 필터 → ${action.kind.toUpperCase()}`)
          break
        }

        case 'cells.select': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          if (action.mode === 'clear') {
            pane.setSelectedModules?.([])
            const res = pane.canvasHandle.controlCellsSelection({ mode: 'clear', selectMode: action.selectMode })
            record(res.ok, '셀·모듈 선택 해제')
            break
          }
          const isModuleScope = action.scope === 'module' || Boolean(action.modules?.length || action.allTopModules)
          if (isModuleScope) {
            const matchedPaths: string[] = []
            const bboxes: [number, number, number, number][] = []
            const seen = new Set<string>()
            const pushHit = (path: string, bbox?: [number, number, number, number]) => {
              if (seen.has(path)) return
              seen.add(path)
              matchedPaths.push(path)
              if (bbox) bboxes.push(bbox)
            }
            if (action.allTopModules) {
              if (pane.cellPackStore) {
                const d1 = pane.cellPackStore.treeRoots.filter(r => r.node.depth === 1)
                const roots = d1.length ? d1 : pane.cellPackStore.treeRoots
                for (const r of roots) {
                  const anc = pane.cellPackStore.anchorForPath(r.node.path)
                  pushHit(r.node.path, anc?.bbox)
                }
              } else if (pane.scene?.module_regions?.length) {
                for (const mr of pane.scene.module_regions.slice(0, 16)) {
                  pushHit(mr.hier_path, [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y])
                }
              }
            } else {
              const pats = action.modules?.length
                ? action.modules
                : (action.names?.length ? action.names : (action.pattern ? [action.pattern] : []))
              for (const pat of pats) {
                for (const h of findMatchingModulePaths(pane, [pat])) {
                  pushHit(h.path, h.bbox)
                }
              }
            }
            if (!matchedPaths.length) {
              record(false, '조건과 일치하는 모듈(Instance 계층)을 찾지 못했습니다.')
              break
            }
            const nextSelected = action.mode === 'add'
              ? Array.from(new Set([...(pane.selectedModules || []), ...matchedPaths]))
              : matchedPaths
            pane.canvasHandle.controlCellsSelection({ mode: 'clear' })
            pane.setSelectedModules?.(nextSelected)
            if (action.focus && bboxes.length > 0) {
              let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
              for (const b of bboxes) {
                if (b[0] < x0) x0 = b[0]
                if (b[1] < y0) y0 = b[1]
                if (b[2] > x1) x1 = b[2]
                if (b[3] > y1) y1 = b[3]
              }
              if (Number.isFinite(x0) && x1 > x0 && y1 > y0) {
                pane.canvasHandle.focusBbox([x0, y0, x1, y1], 0.22)
              }
            }
            record(true, `모듈 ${nextSelected.length}개 선택`)
            break
          }
          const entries: ResolvedCellNameEntry[] = []
          const nameStore = pane.cellNamePackStore
          const limit = Math.min(200, Math.max(1, action.limit ?? 50))
          if (nameStore) {
            const kindFilter: CellKindFilter = action.cellType === 'normal'
              ? 'std'
              : (action.cellType === 'ff' || action.cellType === 'lat' || action.cellType === 'seq' ? action.cellType : 'all')
            if (action.names?.length) {
              for (const nm of action.names) {
                const hits = await nameStore.searchCells(nm, { limit: 12, kindFilter })
                const exact = hits.items.find(h => h.fullPath.toLowerCase() === nm.toLowerCase()) || hits.items[0]
                if (exact && !entries.some(e => e.fullPath === exact.fullPath)) entries.push(exact)
                if (entries.length >= limit) break
              }
            } else if (action.pattern || action.bbox || action.cellType) {
              const queryStr = (action.pattern || '').replace(/^\*+|\*+$/g, '')
              const hits = await nameStore.searchCells(queryStr, { limit: Math.min(500, limit * 3), kindFilter })
              const matcher = action.pattern ? compileWildcardMatcher(action.pattern) : null
              for (const h of hits.items) {
                if (matcher && !matcher(h.fullPath)) continue
                if (action.bbox && !pointInBbox(h.x, h.y, action.bbox)) continue
                entries.push(h)
                if (entries.length >= limit) break
              }
            }
          }
          if (!entries.length && (action.names?.length || action.pattern || action.bbox)) {
            record(false, '조건과 일치하는 표준셀을 찾지 못했습니다 (DAFPNAME 필요).')
            break
          }
          pane.setSelectedModules?.([])
          const res = pane.canvasHandle.controlCellsSelection({
            mode: action.mode || 'replace',
            entries,
            focus: action.focus,
            selectMode: action.selectMode,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.clear_highlight': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) {
            p.setHighlightedCell?.(null)
            p.setSelectedModules?.([])
            p.canvasHandle?.controlCellsSelection({ mode: 'clear' })
          }
          record(targets.length > 0, '셀·모듈 강조 및 선택 해제')
          break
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
              record(false, '비교할 이전 스텝/버전이 없습니다.')
              break
            }
            const primary = host.panes.find(p => p.isPrimary)
            if (primary?.ctsView.enabled) primary.setCtsView({ ...primary.ctsView, enabled: false })
            host.setDensityDeltaOn(true)
            record(true, '밀도 Δ 비교 히트맵 활성화')
          } else {
            host.setDensityDeltaOn(false)
            record(true, '밀도 Δ 비교 비활성화')
          }
          break
        }

        /* ── A3. Unified Coloring & Group Management ── */
        case 'color.apply': {
          const fillTag = action.fillStyle === 'fill' ? ' [채우기]' : action.fillStyle === 'outline' ? ' [윤곽선]' : ''
          const fillOverride = action.fillStyle ? { fillStyle: action.fillStyle } : {}

          // 1) Color all top-level modules
          if (action.target === 'all_modules') {
            const targets = resolveTargetPanes(host, action.pane)
            let cnt = 0
            for (const p of targets) {
              if (p.cellPackStore) {
                const depth1 = p.cellPackStore.treeRoots.filter(r => r.node.depth === 1)
                const roots = depth1.length ? depth1 : p.cellPackStore.treeRoots
                if (roots.length) {
                  p.setModuleLayers(roots.map((r, idx) => ({
                    path: r.node.path,
                    color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
                    ...fillOverride,
                  })))
                  p.setSelectedModule('')
                  cnt++
                }
              } else if (p.scene?.module_regions?.length) {
                p.setModuleLayers(p.scene.module_regions.slice(0, 16).map((mr, idx) => ({
                  path: mr.hier_path,
                  color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
                  ...fillOverride,
                })))
                p.setSelectedModule('')
                cnt++
              }
            }
            record(cnt > 0, `최상위 모듈 전체 색칠 (${cnt}개 창)${fillTag}`)
            break
          }

          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }

          // 2) Paint currently selected target(s): unified across Modules, Hard Macros, and Individual STD-cells
          if (action.target === 'selected') {
            const selMods = pane.selectedModules || []
            const selMacros = pane.isPrimary && host.selectedSet.size > 0
              ? Array.from(host.selectedSet)
              : (pane.selectedInst ? [pane.selectedInst] : [])
            const baseLayers = action.clearPrevious ? [] : pane.moduleLayers
            if (selMods.length > 0) {
              const paintColor = action.color || MODULE_PALETTE[0]
              pane.setModuleLayers(
                paintModulePaths(baseLayers, selMods, paintColor, {
                  distinctColors: action.distinctColors,
                  fillStyle: action.fillStyle,
                }),
              )
              if (action.focusFirst && pane.canvasHandle) {
                const firstAnc = pane.cellPackStore?.anchorForPath(selMods[0])
                const firstHt = pane.cellNamePackStore?.hierTree
                const firstHid = !firstAnc && firstHt ? firstHt.findIdByPath(selMods[0]) : -1
                const firstMr = pane.scene?.module_regions.find(r => r.hier_path === selMods[0])
                const b: [number, number, number, number] | undefined =
                  firstAnc?.bbox
                  || (firstHt && firstHid >= 0 ? firstHt.getBboxUm(firstHid) : undefined)
                  || (firstMr ? [firstMr.p10_x, firstMr.p10_y, firstMr.p90_x, firstMr.p90_y] : undefined)
                if (b) pane.canvasHandle.focusBbox(b, 0.22)
              }
              record(true, `선택 모듈 ${selMods.length}개 색칠${action.distinctColors ? ' (개별 색)' : ` (${paintColor})`}${fillTag}`)
              break
            }
            if (!pane.canvasHandle) {
              record(false, '대상 캔버스 없음')
              break
            }
            const aux = pane.canvasHandle.getCanvasAuxState()
            if (aux.selectedCellsCount > 0) {
              if (action.clearPrevious) {
                pane.canvasHandle.controlCellsPaint({ action: 'clear_all' })
              }
              const res = pane.canvasHandle.controlCellsPaint({
                action: 'paint',
                color: action.color,
                fillStyle: action.fillStyle,
                focus: action.focusFirst,
              })
              record(res.ok, res.detail)
              break
            }
            if (selMacros.length > 0) {
              const paintColor = action.color || MODULE_PALETTE[0]
              pane.setModuleLayers(
                paintModulePaths(baseLayers, selMacros, paintColor, {
                  distinctColors: action.distinctColors,
                  fillStyle: action.fillStyle,
                  isMacro: true,
                }),
              )
              record(true, `선택 매크로 ${selMacros.length}개 색칠${action.distinctColors ? ' (개별 색)' : ` (${paintColor})`}${fillTag}`)
              break
            }
            record(false, '색칠할 선택 대상(모듈·매크로·셀)이 없습니다. 먼저 대상을 선택하거나 color.apply에 패턴/조건을 지정하세요.')
            break
          }

          // Helper: resolve and paint individual STD-cells via DAFPNAME + 2D overlay
          const paintIndividualStdCells = async (
            patterns: string[],
            kindFilter: CellKindFilter,
            bbox?: [number, number, number, number],
          ): Promise<{ matched: number; ok: boolean; detail: string }> => {
            if (!pane.canvasHandle) return { matched: 0, ok: false, detail: '대상 캔버스 없음' }
            const nameStore = pane.cellNamePackStore
            if (!nameStore) return { matched: 0, ok: false, detail: '표준셀 이름 팩(DAFPNAME)이 로드되지 않았습니다.' }
            const limit = Math.min(200, Math.max(1, action.limit ?? 50))
            const entries: ResolvedCellNameEntry[] = []
            const seen = new Set<string>()
            const pushEntry = (e: ResolvedCellNameEntry) => {
              if (seen.has(e.fullPath) || entries.length >= limit) return
              seen.add(e.fullPath)
              entries.push(e)
            }
            if (patterns.length > 0) {
              for (const pat of patterns) {
                const cleanQ = pat.replace(/^\*+|\*+$/g, '')
                const hasWildcard = pat.includes('*') || pat.includes('?')
                const hits = await nameStore.searchCells(cleanQ, { limit: hasWildcard ? Math.min(500, limit * 3) : 16, kindFilter })
                const matcher = hasWildcard ? compileWildcardMatcher(pat) : null
                if (!hasWildcard) {
                  const exact = hits.items.find(h => h.fullPath.toLowerCase() === pat.toLowerCase())
                  if (exact && (!bbox || pointInBbox(exact.x, exact.y, bbox))) {
                    pushEntry(exact)
                    continue
                  }
                }
                for (const h of hits.items) {
                  if (matcher && !matcher(h.fullPath)) continue
                  if (bbox && !pointInBbox(h.x, h.y, bbox)) continue
                  pushEntry(h)
                  if (entries.length >= limit) break
                }
                if (entries.length >= limit) break
              }
            } else {
              const hits = await nameStore.searchCells('', { limit: Math.min(500, limit * 3), kindFilter })
              for (const h of hits.items) {
                if (bbox && !pointInBbox(h.x, h.y, bbox)) continue
                pushEntry(h)
                if (entries.length >= limit) break
              }
            }
            if (!entries.length) return { matched: 0, ok: false, detail: '조건과 일치하는 표준셀을 찾지 못했습니다.' }
            if (action.clearPrevious) {
              pane.canvasHandle.controlCellsPaint({ action: 'clear_all' })
            }
            pane.canvasHandle.controlCellsSelection({ mode: 'replace', entries, focus: false })
            const paintColor = action.color || MODULE_PALETTE[0]
            const res = pane.canvasHandle.controlCellsPaint({
              action: 'paint',
              color: paintColor,
              fillStyle: action.fillStyle,
              focus: action.focusFirst,
            })
            return { matched: entries.length, ok: res.ok, detail: res.detail }
          }

          const rawPatterns = action.patterns?.length ? action.patterns : (action.module ? [action.module] : [])

          // 3) Explicit individual STD-cell target (cell / ff / lat / seq / std)
          if (action.target === 'cell' || action.target === 'ff' || action.target === 'lat' || action.target === 'seq' || action.target === 'std') {
            const kf: CellKindFilter = action.target === 'cell' ? 'all' : action.target
            const res = await paintIndividualStdCells(rawPatterns, kf, action.bbox)
            record(res.ok, res.detail)
            break
          }

          const allMacros = getEffectiveMacrosForPane(host, pane)
          const macroKindFilter: MacroHighlightKind | undefined =
            action.target === 'macro' || action.target === 'sram' || action.target === 'non_sram' || action.target === 'all'
              ? action.target
              : undefined
          const isMacroTarget = macroKindFilter !== undefined
          const hasMacroOnlyFilter = Boolean(isMacroTarget || action.master || action.bistGroup)
          const hasSpatialOnlyFilter = Boolean((action.side || action.bbox) && !rawPatterns.length && action.target !== 'module')

          let moduleHits: { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] = []
          const macroHitMap = new Map<string, EffectiveMacroBox>()

          if (hasMacroOnlyFilter || hasSpatialOnlyFilter) {
            for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
              patterns: action.patterns,
              kind: macroKindFilter,
              side: action.side,
              bbox: action.bbox,
              master: action.master,
              bistGroup: action.bistGroup,
              module: action.module,
            }).slice(0, 500)) {
              macroHitMap.set(m.inst_name, m)
            }
          } else if (action.target === 'module') {
            const collectedModules = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
            for (const pat of rawPatterns) {
              for (const h of findMatchingModulePaths(pane, [pat])) {
                collectedModules.set(h.path, h)
              }
            }
            moduleHits = deduplicateAncestorPaths(Array.from(collectedModules.values()))
              .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
              .slice(0, 32)
          } else {
            // target === 'auto' (or omitted): exact macro -> module hierarchy -> macro wildcard -> individual std-cell fallback
            const exactMacroByLower = new Map(allMacros.map(m => [normalizePathPattern(m.inst_name).toLowerCase(), m]))
            const nonExactPatterns: string[] = []
            for (const pat of rawPatterns) {
              const exactM = exactMacroByLower.get(normalizePathPattern(pat).toLowerCase())
              if (exactM) {
                macroHitMap.set(exactM.inst_name, exactM)
              } else {
                nonExactPatterns.push(pat)
              }
            }
            if (nonExactPatterns.length > 0) {
              const unmatchedForMacro: string[] = []
              const collectedModules = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
              for (const pat of nonExactPatterns) {
                const patMods = findMatchingModulePaths(pane, [pat])
                if (patMods.length > 0) {
                  for (const h of patMods) collectedModules.set(h.path, h)
                } else {
                  unmatchedForMacro.push(pat)
                }
              }
              moduleHits = deduplicateAncestorPaths(Array.from(collectedModules.values()))
                .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
                .slice(0, 32)
              if (unmatchedForMacro.length > 0) {
                for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
                  patterns: unmatchedForMacro,
                  side: action.side,
                  bbox: action.bbox,
                }).slice(0, 500)) {
                  macroHitMap.set(m.inst_name, m)
                }
              }
            }
          }

          const macroHits = Array.from(macroHitMap.values())

          // Auto fallback to individual STD-cell paint when no macro/module matched
          if (!moduleHits.length && !macroHits.length && !hasMacroOnlyFilter && action.target !== 'module' && pane.cellNamePackStore && (rawPatterns.length > 0 || action.bbox)) {
            const cellRes = await paintIndividualStdCells(rawPatterns, 'all', action.bbox)
            if (cellRes.matched > 0) {
              record(cellRes.ok, cellRes.detail)
              break
            }
          }

          if (!moduleHits.length && !macroHits.length) {
            const conds = [
              action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
              action.target && action.target !== 'auto' && action.target !== 'all' ? action.target.toUpperCase() : '',
              action.master ? `master=${action.master}` : '',
              rawPatterns.length ? rawPatterns.slice(0, 3).join(', ') : '',
            ].filter(Boolean).join(' · ')
            record(false, `조건(${conds || '전체'})과 일치하는 매크로·모듈 또는 셀이 없습니다.`)
            break
          }

          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const replacePaths = new Set([...moduleHits.map(h => h.path), ...macroHits.map(m => m.inst_name)])
          const nextLayers = base.filter(l => !replacePaths.has(l.path))
          const used = new Set(nextLayers.map(l => l.color))
          const sharedColor = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[nextLayers.length % MODULE_PALETTE.length]
          const explicitGroup = Boolean(action.groupName)
          const gid = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`

          let ci = nextLayers.length
          for (const h of moduleHits) {
            nextLayers.push({
              path: h.path,
              color: explicitGroup ? sharedColor : (action.color || MODULE_PALETTE[ci % MODULE_PALETTE.length]),
              ...(explicitGroup ? { groupId: gid, groupName: action.groupName } : {}),
              ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
              ...fillOverride,
            })
            ci++
          }

          if (macroHits.length > 0) {
            const macColor = explicitGroup
              ? sharedColor
              : (action.color || MODULE_PALETTE.find(c => !new Set(nextLayers.map(l => l.color)).has(c)) || MODULE_PALETTE[ci % MODULE_PALETTE.length])
            const kindLabel = action.target === 'sram'
              ? 'SRAM'
              : action.target === 'non_sram'
                ? '비-SRAM 매크로'
                : '매크로'
            const defaultMacGroup = [
              action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
              kindLabel,
              action.master || action.bistGroup || action.module || (!action.side && rawPatterns.length === 1 ? rawPatterns[0] : ''),
            ].filter(Boolean).join(' ') || '선택 매크로'
            const macGroupName = action.groupName || defaultMacGroup
            const macGid = explicitGroup ? gid : `grp_mac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
            const shouldGroupMacros = !action.distinctColors && (explicitGroup || macroHits.length > 1 || hasMacroOnlyFilter || hasSpatialOnlyFilter)
            macroHits.forEach((m, idx) => {
              nextLayers.push({
                path: m.inst_name,
                color: action.distinctColors ? MODULE_PALETTE[(ci + idx) % MODULE_PALETTE.length] : macColor,
                isMacro: true,
                ...(shouldGroupMacros ? { groupId: macGid, groupName: macGroupName } : {}),
                ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
                ...fillOverride,
              })
            })
          }

          pane.setModuleLayers(nextLayers)

          if (action.focusFirst && pane.canvasHandle) {
            if (moduleHits[0]?.bbox) {
              pane.canvasHandle.focusBbox(moduleHits[0].bbox, 0.25)
            } else if (macroHits.length > 0) {
              let minX = Infinity
              let minY = Infinity
              let maxX = -Infinity
              let maxY = -Infinity
              for (const m of macroHits) {
                const b = macroBoundsOf(m)
                if (b[0] < minX) minX = b[0]
                if (b[1] < minY) minY = b[1]
                if (b[2] > maxX) maxX = b[2]
                if (b[3] > maxY) maxY = b[3]
              }
              if (Number.isFinite(minX)) pane.canvasHandle.focusBbox([minX, minY, maxX, maxY], 0.2)
            }
          }

          const summaryParts: string[] = []
          if (moduleHits.length > 0) summaryParts.push(`모듈 ${moduleHits.length}개`)
          if (macroHits.length > 0) summaryParts.push(`매크로 ${macroHits.length}개`)
          const groupPrefix = action.groupName ? `'${action.groupName}' (` : ''
          const groupSuffix = action.groupName ? ')' : ''
          record(true, `${groupPrefix}${summaryParts.join(' · ')}${groupSuffix} 색칠${fillTag}`)
          break
        }

        case 'color.clear': {
          const scope = action.scope || 'all'
          const targets = resolveTargetPanes(host, action.pane)
          if (scope === 'selected') {
            const pane = targets[0]
            if (!pane) {
              record(false, '대상 창 없음')
              break
            }
            const selMods = pane.selectedModules || []
            if (selMods.length > 0) {
              pane.setModuleLayers(unpaintModulePaths(pane.moduleLayers, selMods))
              record(true, `선택 모듈 ${selMods.length}개 색칠 해제`)
              break
            }
            const aux = pane.canvasHandle?.getCanvasAuxState()
            if (pane.canvasHandle && aux && aux.selectedCellsCount > 0) {
              const res = pane.canvasHandle.controlCellsPaint({ action: 'unpaint' })
              record(res.ok, res.detail)
              break
            }
            const selMacros = pane.isPrimary && host.selectedSet.size > 0
              ? Array.from(host.selectedSet)
              : (pane.selectedInst ? [pane.selectedInst] : [])
            if (selMacros.length > 0) {
              pane.setModuleLayers(unpaintModulePaths(pane.moduleLayers, selMacros))
              record(true, `선택 매크로 ${selMacros.length}개 색칠 해제`)
              break
            }
            record(false, '색칠을 해제할 선택 대상(모듈·매크로·셀)이 없습니다.')
            break
          }
          if (scope === 'color') {
            const targetColor = (action.color || '').trim().toLowerCase()
            if (!targetColor) {
              record(false, '해제할 색상이 필요합니다.')
              break
            }
            for (const p of targets) {
              p.setModuleLayers(p.moduleLayers.filter(l => l.color.trim().toLowerCase() !== targetColor))
              p.canvasHandle?.controlCellsPaint({ action: 'clear_color', color: action.color })
            }
            record(targets.length > 0, `색상(${action.color}) 색칠 해제`)
            break
          }
          for (const p of targets) {
            if (scope === 'all' || scope === 'modules') {
              p.setModuleLayers([])
              p.setSelectedModule('')
            }
            if (scope === 'all' || scope === 'cells') {
              p.canvasHandle?.controlCellsPaint({ action: 'clear_all' })
            }
          }
          const detail = scope === 'modules'
            ? '모듈·매크로 색칠 초기화'
            : scope === 'cells'
              ? '개별 셀 색칠 초기화'
              : '모든 색칠 초기화'
          record(targets.length > 0, detail)
          break
        }

        case 'color.manage': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창 없음')
            break
          }
          if (action.operation === 'select_color' || action.operation === 'focus_selected') {
            if (!pane.canvasHandle) {
              record(false, '대상 캔버스 없음')
              break
            }
            if (action.operation === 'select_color' && action.color) {
              const { modules, macros } = selectModulePathsByColor(pane.moduleLayers, action.color)
              if (modules.length > 0) {
                pane.canvasHandle.controlCellsSelection({ mode: 'clear' })
                pane.setSelectedModules?.(modules)
                if (action.focus) {
                  const firstAnc = pane.cellPackStore?.anchorForPath(modules[0])
                  const firstMr = pane.scene?.module_regions.find(r => r.hier_path === modules[0])
                  const b: [number, number, number, number] | undefined = firstAnc?.bbox || (firstMr ? [firstMr.p10_x, firstMr.p10_y, firstMr.p90_x, firstMr.p90_y] : undefined)
                  if (b) pane.canvasHandle.focusBbox(b, 0.22)
                }
                record(true, `색상(${action.color}) 모듈 ${modules.length}개 선택`)
                break
              }
              if (macros.length > 0) {
                pane.canvasHandle.controlCellsSelection({ mode: 'clear' })
                pane.setSelectedModules?.([])
                if (pane.isPrimary) host.setSelectedSet(new Set(macros))
                pane.setSelectedInst(macros[0])
                record(true, `색상(${action.color}) 매크로 ${macros.length}개 선택`)
                break
              }
            }
            if (action.operation === 'focus_selected') {
              const selMods = pane.selectedModules || []
              if (selMods.length > 0) {
                let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
                for (const p of selMods) {
                  const mr = pane.scene?.module_regions.find(r => r.hier_path === p)
                  const b: [number, number, number, number] | undefined = pane.cellPackStore?.anchorForPath(p)?.bbox || (mr ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y] : undefined)
                  if (!b) continue
                  if (b[0] < x0) x0 = b[0]
                  if (b[1] < y0) y0 = b[1]
                  if (b[2] > x1) x1 = b[2]
                  if (b[3] > y1) y1 = b[3]
                }
                if (Number.isFinite(x0) && x1 > x0 && y1 > y0) {
                  pane.canvasHandle.focusBbox([x0, y0, x1, y1], 0.22)
                  record(true, `선택 모듈 ${selMods.length}개 포커스`)
                  break
                }
              }
            }
            const res = pane.canvasHandle.controlCellsPaint({
              action: action.operation,
              color: action.color,
              focus: action.focus,
            })
            record(res.ok, res.detail)
            break
          }
          if (action.operation === 'reset_offsets') {
            pane.canvasHandle?.resetFlowOffsets()
            record(true, '모듈·그룹 라벨/흐름선 위치 초기화')
            break
          }
          const targetStr = (action.target || '').trim()
          if (action.operation === 'set_style') {
            if (!action.fillStyle) {
              record(false, '적용할 스타일(outline 또는 fill)이 필요합니다.')
              break
            }
            if (!pane.moduleLayers.length) {
              record(false, '스타일을 변경할 색칠 레이어가 없습니다.')
              break
            }
            const applyAll = !targetStr || targetStr === '*' || targetStr.toLowerCase() === 'all' || targetStr === '전체'
            const m = applyAll ? null : compileWildcardMatcher(targetStr)
            const matchesStyle = (l: ModuleLayer) => applyAll
              || l.path.toLowerCase() === targetStr.toLowerCase()
              || (l.groupName && l.groupName.toLowerCase() === targetStr.toLowerCase())
              || (l.groupId && l.groupId === targetStr)
              || Boolean(m && (m(l.path) || (l.groupName && m(l.groupName))))
            const matchedCount = pane.moduleLayers.filter(matchesStyle).length
            if (!matchedCount) {
              record(false, `대상 '${targetStr}'을 찾지 못했습니다.`)
              break
            }
            pane.setModuleLayers(pane.moduleLayers.map(l => (matchesStyle(l) ? { ...l, fillStyle: action.fillStyle } : l)))
            record(true, `${applyAll ? '전체 색칠 레이어' : `'${targetStr}'`} 스타일 → ${action.fillStyle === 'fill' ? '전체 채우기' : '윤곽선만'}`)
            break
          }
          if (!targetStr) {
            record(false, '대상 모듈 또는 그룹 이름이 필요합니다.')
            break
          }
          const m = compileWildcardMatcher(targetStr)
          const matchesLayer = (l: ModuleLayer) =>
            l.path.toLowerCase() === targetStr.toLowerCase()
            || (l.groupName && l.groupName.toLowerCase() === targetStr.toLowerCase())
            || (l.groupId && l.groupId === targetStr)
            || m(l.path)
            || Boolean(l.groupName && m(l.groupName))
          const matchedCount = pane.moduleLayers.filter(matchesLayer).length
          if (!matchedCount) {
            record(false, `모듈 또는 그룹 '${targetStr}'을 찾지 못했습니다.`)
            break
          }
          if (action.operation === 'remove') {
            pane.setModuleLayers(pane.moduleLayers.filter(l => !matchesLayer(l)))
            record(true, `'${targetStr}' (${matchedCount}개 레이어) 제거`)
          } else if (action.operation === 'recolor') {
            const color = action.color || MODULE_PALETTE[0]
            pane.setModuleLayers(pane.moduleLayers.map(l => (matchesLayer(l) ? { ...l, color } : l)))
            record(true, `'${targetStr}' 색상 → ${color}`)
          } else if (action.operation === 'rename') {
            const newName = (action.newName || '').trim()
            if (!newName) {
              record(false, '새 그룹 이름이 필요합니다.')
              break
            }
            const gid = `grp_${Date.now().toString(36)}`
            pane.setModuleLayers(pane.moduleLayers.map(l => (matchesLayer(l) ? { ...l, groupId: l.groupId || gid, groupName: newName } : l)))
            record(true, `'${targetStr}' 이름 → '${newName}'`)
          } else if (action.operation === 'ungroup') {
            pane.setModuleLayers(pane.moduleLayers.map(l => {
              if (!matchesLayer(l)) return l
              const { groupId: _g, groupName: _gn, ...rest } = l
              void _g
              void _gn
              return rest
            }))
            record(true, `'${targetStr}' 그룹 해제`)
          }
          break
        }

        /* ── A4. CTS Analysis ── */
        case 'cts.set_state': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (!p.ctsPackStore && action.enabled !== false) continue
            const next: CtsViewState = { ...p.ctsView }
            const isLongestPathOnlyAction =
              action.enabled === undefined
              && (
                action.longestPathClocks !== undefined
                || action.showLongestPathGenPoints !== undefined
                || action.showLongestPathSinks !== undefined
                || action.fitLongestPaths !== undefined
              )
              && action.clock === undefined
              && action.colorBy === undefined
              && action.routeColorBy === undefined
              && action.showSinks === undefined
              && action.showMacroSinks === undefined
              && action.showBounds === undefined
              && action.showClockCells === undefined
              && action.showTrunkRoutes === undefined
              && action.showLeafRoutes === undefined
              && action.highlightNdrShield === undefined
              && action.selectedDepth === undefined
              && action.selectedNodeId === undefined
              && action.latencyRangePs === undefined
              && action.skewRangePs === undefined
              && action.boundName === undefined
            if (action.enabled !== undefined) next.enabled = action.enabled
            else if (p.ctsPackStore && !isLongestPathOnlyAction) next.enabled = true
            if (action.clock !== undefined) {
              if (action.clock === null) {
                next.clockId = null
                next.clockName = null
              } else {
                const cid = resolveClockId(p.ctsPackStore, action.clock)
                if (cid !== null) {
                  next.clockId = cid
                  next.clockName = p.ctsPackStore?.clockNameById.get(cid) || action.clock
                }
              }
            }
            if (action.includeDerivedClocks !== undefined) next.includeDerivedClocks = action.includeDerivedClocks
            if (action.colorBy !== undefined) next.colorBy = action.colorBy
            if (action.routeColorBy !== undefined) next.routeColorBy = action.routeColorBy
            if (action.subtreeBuckets !== undefined) next.subtreeBuckets = action.subtreeBuckets
            if (action.selectedNodeId !== undefined) next.selectedNodeId = action.selectedNodeId
            if (action.longestPathClocks !== undefined && p.ctsPackStore) {
              const ids: number[] = []
              const names: string[] = []
              for (const clkSpec of action.longestPathClocks) {
                const cid = resolveClockId(p.ctsPackStore, clkSpec)
                if (cid !== null && !ids.includes(cid)) {
                  ids.push(cid)
                  names.push(p.ctsPackStore.clockNameById.get(cid) || clkSpec)
                }
              }
              next.longestPathClockIds = ids
              next.longestPathClockNames = names
            }
            if (action.showLongestPathGenPoints !== undefined) next.showLongestPathGenPoints = action.showLongestPathGenPoints
            if (action.showLongestPathSinks !== undefined) next.showLongestPathSinks = action.showLongestPathSinks
            if (action.showSinks !== undefined) next.showSinks = action.showSinks
            if (action.showMacroSinks !== undefined) next.showMacroSinks = action.showMacroSinks
            if (action.showBounds !== undefined) next.showBounds = action.showBounds
            if (action.showClockCells !== undefined) next.showClockCells = action.showClockCells
            if (action.showTrunkRoutes !== undefined) next.showTrunkRoutes = action.showTrunkRoutes
            if (action.showLeafRoutes !== undefined) next.showLeafRoutes = action.showLeafRoutes
            if (action.highlightNdrShield !== undefined) next.highlightNdrShield = action.highlightNdrShield
            if (action.selectedDepth !== undefined) next.selectedDepth = action.selectedDepth
            if (action.latencyRangePs !== undefined) next.latencyRangePs = action.latencyRangePs
            if (action.skewRangePs !== undefined) next.skewRangePs = action.skewRangePs
            if (action.boundName !== undefined) {
              if (action.boundName === null) {
                next.selectedBoundId = null
                next.boundName = null
              } else if (p.ctsPackStore) {
                const bm = compileWildcardMatcher(action.boundName)
                const bHit = p.ctsPackStore.index.bounds.find(b => bm(b.name))
                if (bHit) {
                  next.selectedBoundId = bHit.id
                  next.boundName = bHit.name
                }
              }
            }
            if (next.enabled && p.activeDensityMap !== 'off') {
              p.setDensityMap('off')
              p.canvasHandle?.applyViewState({ densityMap: 'off' })
            }
            p.setCtsView(next)
            if (next.enabled) p.setInspectorTab('cts')
            if (action.fitLongestPaths && p.canvasHandle) {
              p.canvasHandle.fitCtsLongestPaths()
            }
            cnt++
          }
          record(cnt > 0, cnt > 0 ? 'CTS 오버레이 설정 적용' : 'CTS 팩이 로드되지 않았습니다.')
          break
        }

        case 'cts.focus_sink': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const store = pane?.ctsPackStore
          if (!pane || !store || !pane.canvasHandle) {
            record(false, 'CTS 팩이 로드되지 않았습니다.')
            break
          }
          let sinkIdx: number | null = null
          if (action.mode === 'index' && action.sinkIdx !== undefined) {
            sinkIdx = action.sinkIdx < store.sinks.count ? action.sinkIdx : null
          } else {
            const qRes = await runFloorplanQueryAsync(host, {
              type: 'query.cts_sinks',
              clock: action.clock,
              pattern: action.pattern,
              status: action.mode === 'oob' ? 'oob' : 'all',
              sortBy: action.mode === 'worst_latency' ? 'arrival' : 'skew_abs',
              limit: 1,
              pane: pane.paneId,
            })
            const first = qRes.rows[0]
            if (first && typeof first.sinkIdx === 'number') sinkIdx = first.sinkIdx
          }
          if (sinkIdx === null) {
            record(false, `조건(${action.mode})에 맞는 CTS Sink를 찾지 못했습니다.`)
            break
          }
          if (!store.hasSinkNames && pane.cellNamePackStore && store.needsFallbackSinkName(sinkIdx)) {
            await resolveLegacyCtsSinkNames(store, pane.cellNamePackStore, pane.cellPackStore, [sinkIdx], { maxBatch: 1 })
          }
          const rec = store.getSinkRecord(sinkIdx)
          if (!rec) {
            record(false, `Sink #${sinkIdx} 정보를 읽지 못했습니다.`)
            break
          }
          if (pane.activeDensityMap !== 'off') {
            pane.setDensityMap('off')
            pane.canvasHandle.applyViewState({ densityMap: 'off' })
          }
          pane.setCtsView({
            ...pane.ctsView,
            enabled: true,
            colorBy: action.mode === 'worst_latency' ? 'latency' : action.mode === 'worst_skew' ? 'skew' : pane.ctsView.colorBy,
            selectedSinkIdx: sinkIdx,
            selectedNodeId: null,
          })
          pane.setInspectorTab('cts')
          pane.setCtsPanelTab('sinks')
          pane.canvasHandle.focusPoint(rec.xUm, rec.yUm, action.minZoom ?? 3.2)
          record(true, `${rec.label} (${rec.clockName}, skew=${rec.skewPs ?? '-'}ps, lat=${rec.arrivalPs ?? '-'}ps)`)
          break
        }

        case 'cts.open_tab': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창을 찾지 못했습니다.')
            break
          }
          pane.setInspectorTab('cts')
          pane.setCtsPanelTab(action.tab)
          if (pane.ctsPackStore && !pane.ctsView.enabled) {
            pane.setCtsView({ ...pane.ctsView, enabled: true })
          }
          record(true, `CTS '${action.tab}' 탭 열기`)
          break
        }

        case 'cts.open_tree_split': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const srcId = pane?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
          if (!host.openCtsTreeSplit) {
            record(false, 'CTS 트리 분할 기능이 연결되지 않았습니다.')
            break
          }
          host.openCtsTreeSplit(srcId, action.axis || 'row', action.graphMode || 'latency')
          record(true, `CTS 클럭 트리 분할 창 열기 (${action.axis || 'row'} · ${action.graphMode || 'latency'})`)
          break
        }

        /* ── A4b. Scan / DFT Review ── */
        case 'scan.set_state': {
          const panes = resolveTargetPanes(host, action.pane)
          let applied = 0
          for (const pane of panes) {
            if (!pane.setScanView) continue
            pane.setScanView(prev => ({
              ...prev,
              ...(action.enabled !== undefined ? { enabled: action.enabled } : { enabled: true }),
              ...(action.showOcc !== undefined ? { showOcc: action.showOcc } : {}),
              ...(action.showOccClusters !== undefined ? { showOccClusters: action.showOccClusters } : {}),
              ...(action.showOccCtsLinks !== undefined ? { showOccCtsLinks: action.showOccCtsLinks } : {}),
              ...(action.showChains !== undefined ? { showChains: action.showChains } : {}),
              ...(action.showLongHops !== undefined ? { showLongHops: action.showLongHops } : {}),
              ...(action.showCrossMacroOnly !== undefined ? { showCrossMacroOnly: action.showCrossMacroOnly } : {}),
              ...(action.showDftElements !== undefined ? { showDftElements: action.showDftElements } : {}),
              ...(action.elementKind !== undefined ? { elementKind: action.elementKind } : {}),
              ...(action.partition !== undefined ? { partition: action.partition } : {}),
              ...(action.selectedChainIds !== undefined ? { selectedChainIds: action.selectedChainIds ?? [] } : {}),
              ...(action.occClusterThresholdUm !== undefined ? { occClusterThresholdUm: action.occClusterThresholdUm } : {}),
            }))
            if (action.tab) {
              pane.setInspectorTab('scan')
              pane.setScanPanelTab?.(action.tab)
            }
            applied++
          }
          record(applied > 0, applied > 0 ? 'Scan 오버레이 설정 적용' : '대상 창에 Scan 상태가 연결되지 않았습니다.')
          break
        }

        case 'scan.focus_occ_cluster': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const store = pane?.scanPackStore
          if (!pane || !store || !pane.canvasHandle) {
            record(false, 'Scan 팩이 로드되지 않았습니다.')
            break
          }
          const th = action.thresholdUm ?? pane.scanView?.occClusterThresholdUm ?? null
          const occRes = store.getOccAnalysis(th)
          pane.setInspectorTab('scan')
          pane.setScanPanelTab?.('occ')
          if (action.occName) {
            const matcher = compileWildcardMatcher(action.occName)
            const hit = store.index.occ_elements.find(o => matcher(o.name) || matcher(o.hier_path))
            if (!hit) {
              record(false, `'${action.occName}'와 일치하는 OCC를 찾지 못했습니다.`)
              break
            }
            pane.setScanView?.(prev => ({
              ...prev,
              enabled: true,
              showOcc: true,
              showOccClusters: true,
              ...(action.thresholdUm !== undefined ? { occClusterThresholdUm: action.thresholdUm } : {}),
            }))
            const [x0, y0, x1, y1] = hit.bbox_um
            if (x1 - x0 > 4 || y1 - y0 > 4) pane.canvasHandle.focusBbox(hit.bbox_um, 0.35)
            else pane.canvasHandle.focusPoint(hit.cx_um, hit.cy_um, action.minZoom ?? 6)
            record(true, `OCC '${hit.name}' 포커스 (최근접 OCC ${hit.nearest_peer_um ?? '-'}μm)`)
            break
          }
          if (occRes.summary.clusters.length > 0 && action.clusterId !== -1) {
            const targetCid = action.clusterId !== undefined && action.clusterId >= 0 ? action.clusterId : 0
            const cl = occRes.summary.clusters.find(c => c.cluster_id === targetCid) || occRes.summary.clusters[0]
            pane.setScanView?.(prev => ({
              ...prev,
              enabled: true,
              showOcc: true,
              showOccClusters: true,
              selectedClusterId: cl.cluster_id,
              ...(action.thresholdUm !== undefined ? { occClusterThresholdUm: action.thresholdUm } : {}),
            }))
            pane.canvasHandle.focusBbox(cl.bbox_um, 0.32)
            record(true, `OCC 군집 #${cl.cluster_id + 1} 포커스 (OCC ${cl.size}개, span ${cl.span_um}μm)`)
            break
          }
          if (occRes.summary.hull_bbox_um) {
            pane.setScanView?.(prev => ({
              ...prev,
              enabled: true,
              showOcc: true,
              showOccClusters: true,
              selectedClusterId: null,
              ...(action.thresholdUm !== undefined ? { occClusterThresholdUm: action.thresholdUm } : {}),
            }))
            pane.canvasHandle.focusBbox(occRes.summary.hull_bbox_um, 0.25)
            record(true, `전체 OCC ${occRes.summary.occ_count}개 영역 포커스 (군집 ${occRes.summary.cluster_count}개)`)
            break
          }
          record(false, '표시할 OCC Controller가 없습니다.')
          break
        }

        case 'scan.focus_chain': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const store = pane?.scanPackStore
          if (!pane || !store || !pane.canvasHandle) {
            record(false, 'Scan 팩이 로드되지 않았습니다.')
            break
          }
          pane.setInspectorTab('scan')
          pane.setScanPanelTab?.('chains')
          const mode = action.mode || (action.hopIndex !== undefined ? 'worst_hop' : 'chain')
          if (mode === 'worst_cross_macro' || mode === 'worst_hop') {
            const candHops = store.index.long_hops.filter(h => {
              if (mode === 'worst_cross_macro' && !h.crosses_macro) return false
              if (action.chainId !== undefined && h.chain_id !== action.chainId) return false
              if (action.chainName) {
                const m = compileWildcardMatcher(action.chainName)
                if (!m(h.chain_name)) return false
              }
              if (action.hopIndex !== undefined && h.hop_index !== action.hopIndex) return false
              return true
            })
            const hop = candHops[0] || store.index.long_hops[0]
            if (hop) {
              pane.setScanView?.(prev => ({
                ...prev,
                enabled: true,
                showChains: true,
                showLongHops: true,
                selectedChainIds: prev.selectedChainIds.includes(hop.chain_id)
                  ? prev.selectedChainIds
                  : [...prev.selectedChainIds.slice(-11), hop.chain_id],
                highlightedHop: { chainId: hop.chain_id, hopIndex: hop.hop_index },
              }))
              pane.canvasHandle.focusBbox(
                [Math.min(hop.x0_um, hop.x1_um), Math.min(hop.y0_um, hop.y1_um), Math.max(hop.x0_um, hop.x1_um), Math.max(hop.y0_um, hop.y1_um)],
                0.32,
              )
              record(true, `${hop.chain_name} hop #${hop.hop_index} 포커스 (${hop.manhattan_um}μm${hop.crosses_macro ? `, Macro 횡단 ${hop.crossed_macro_name || ''}` : ''})`)
              break
            }
          }
          let targetChain = action.chainId !== undefined ? store.chainById.get(action.chainId) : undefined
          if (!targetChain && action.chainName) {
            const m = compileWildcardMatcher(action.chainName)
            targetChain = store.index.chains.find(c => m(c.name))
          }
          if (!targetChain && store.index.chains.length > 0) {
            const sorted = store.index.chains.slice().sort((a, b) =>
              mode === 'worst_detour'
                ? b.detour_ratio - a.detour_ratio
                : (b.cross_macro_hop_count - a.cross_macro_hop_count) || (b.total_wl_um - a.total_wl_um),
            )
            targetChain = sorted[0]
          }
          if (!targetChain || !targetChain.bbox_um) {
            record(false, '포커스할 Scan 체인을 찾지 못했습니다.')
            break
          }
          const cid = targetChain.id
          pane.setScanView?.(prev => ({
            ...prev,
            enabled: true,
            showChains: true,
            selectedChainIds: prev.selectedChainIds.includes(cid) ? prev.selectedChainIds : [...prev.selectedChainIds.slice(-11), cid],
          }))
          pane.canvasHandle.focusBbox(targetChain.bbox_um, 0.28)
          record(true, `Scan 체인 '${targetChain.name}' 포커스 (WL ${targetChain.total_wl_um}μm, detour ${targetChain.detour_ratio}x)`)
          break
        }

        case 'scan.open_tab': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창을 찾지 못했습니다.')
            break
          }
          pane.setInspectorTab('scan')
          pane.setScanPanelTab?.(action.tab)
          if (pane.scanPackStore && !pane.scanView?.enabled) {
            pane.setScanView?.({ enabled: true })
          }
          record(true, `Scan '${action.tab}' 탭 열기`)
          break
        }

        /* ── A5. Tabs, Split Panes, Scope, UI, Presets, Tools ── */
        case 'tabs.create': {
          host.createWindowTab(action.title)
          record(true, `새 Window 탭 생성${action.title ? ` ('${action.title}')` : ''}`)
          break
        }

        case 'tabs.select': {
          let hit = action.tabId ? host.tabs.find(t => t.id === action.tabId) : undefined
          if (!hit && action.index !== undefined) hit = host.tabs[action.index]
          if (!hit && action.title) {
            const m = compileWildcardMatcher(action.title)
            hit = host.tabs.find(t => m(t.title))
          }
          if (!hit) {
            record(false, '일치하는 탭을 찾지 못했습니다.')
            break
          }
          host.selectViewerTab(hit.id)
          record(true, `탭 '${hit.title}' 전환`)
          break
        }

        case 'tabs.rename': {
          const active = action.tabId ? host.tabs.find(t => t.id === action.tabId) : host.tabs.find(t => t.active)
          if (!active) {
            record(false, '이름을 변경할 탭을 찾지 못했습니다.')
            break
          }
          host.renameViewerTab(active.id, action.title)
          record(true, `탭 이름 → '${action.title}'`)
          break
        }

        case 'tabs.close': {
          const targetTab = action.tabId ? host.tabs.find(t => t.id === action.tabId) : host.tabs.find(t => t.active)
          if (!targetTab || host.tabs.length <= 1) {
            record(false, '마지막 탭은 닫을 수 없습니다.')
            break
          }
          host.closeViewerTab(targetTab.id)
          record(true, `탭 '${targetTab.title}' 닫기`)
          break
        }

        case 'tabs.reorder': {
          const fromTab = action.tabId
            ? host.tabs.find(t => t.id === action.tabId)
            : (action.fromIndex !== undefined ? host.tabs[action.fromIndex] : host.tabs.find(t => t.active))
          if (!fromTab || !host.reorderViewerTabs) {
            record(false, '순서를 변경할 탭을 찾지 못했습니다.')
            break
          }
          const toIdx = Math.max(0, Math.min(host.tabs.length - 1, action.toIndex))
          host.reorderViewerTabs(fromTab.id, toIdx)
          record(true, `탭 '${fromTab.title}' → 위치 #${toIdx + 1}`)
          break
        }

        case 'split.split': {
          const src = resolveTargetPanes(host, action.sourcePane)[0]
          const srcId = src?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
          let targetFpId: string | undefined
          if (action.targetStep) {
            targetFpId = resolveVersionByStepOrId(host, action.targetStep)?.id
          }
          host.splitPane(srcId, action.axis, targetFpId)
          record(true, `${action.axis === 'row' ? '좌우' : '상하'} 분할${action.targetStep ? ` (${action.targetStep.toUpperCase()})` : ''}`)
          break
        }

        case 'split.compare': {
          const paneSources: PaneDbSource[] = []
          const labels: string[] = []
          let failed = false
          for (let i = 0; i < action.panes.length; i++) {
            const resolved = resolveComparePaneDbSource(host, action.panes[i])
            if (!resolved.ok) {
              record(false, `창 ${i + 1}: ${resolved.error}`)
              failed = true
              break
            }
            paneSources.push(resolved.source)
            labels.push(resolved.label)
          }
          if (failed) break
          const layout: CompareLayoutMode = action.layout || (paneSources.length >= 4 ? 'grid' : 'row')
          const cameraSync = action.cameraSync !== false
          host.applyCompareLayout({ layout, cameraSync, panes: paneSources })
          const layoutLabel = layout === 'col' ? '상하' : layout === 'grid' ? '2×2 그리드' : '좌우'
          const viewHints: string[] = action.panes
            .map((p): string | null => (p.ctsEnabled ? 'CTS' : p.densityMap && p.densityMap !== 'off' ? p.densityMap : null))
            .filter((v): v is string => v !== null)
          const uniqueViews = Array.from(new Set(viewHints))
          record(
            true,
            `${layoutLabel} ${paneSources.length}분할 비교 (${labels.join(' vs ')})`
              + `${uniqueViews.length ? ` · 오버레이 ${uniqueViews.join('/')}` : ''}`
              + `${cameraSync ? ' · 카메라 동기화' : ''}`,
          )
          break
        }

        case 'split.focus': {
          const hit = resolveTargetPanes(host, action.pane)[0]
          if (!hit) {
            record(false, `창 '${String(action.pane)}'을 찾지 못했습니다.`)
            break
          }
          host.focusPane(hit.paneId)
          record(true, `창 ${hit.paneNumber} 포커스`)
          break
        }

        case 'split.close': {
          const hit = resolveTargetPanes(host, action.pane)[0]
          if (!hit || host.panes.length <= 1) {
            record(false, '닫을 분할 창이 없습니다.')
            break
          }
          host.closeSplitPane(hit.paneId)
          record(true, `창 ${hit.paneNumber} 닫기`)
          break
        }

        case 'split.unsplit_all': {
          host.unsplitAll()
          record(true, '모든 분할 해제')
          break
        }

        case 'split.swap': {
          if (host.panes.length !== 2) {
            record(false, '2분할 상태에서만 위치를 바꿀 수 있습니다.')
            break
          }
          host.swapTwoPanes()
          record(true, '분할 창 위치 교체')
          break
        }

        case 'split.set_camera_sync': {
          host.setCameraSync(action.enabled)
          record(true, action.enabled ? '분할 창 카메라 동기화 켜기' : '분할 창 카메라 동기화 끄기')
          break
        }

        case 'split.set_pane_view': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창을 찾지 못했습니다.')
            break
          }
          if (host.setPaneViewMode) host.setPaneViewMode(pane.paneId, action.viewMode)
          else pane.setPaneViewMode?.(action.viewMode)
          record(true, `창 ${pane.paneNumber} 뷰 모드 → ${action.viewMode === 'cts_tree' ? 'CTS 트리' : action.viewMode === 'schematic' ? 'Schematic Trace' : action.viewMode === 'top_bus' ? 'TOP Bus' : '레이아웃'}`)
          break
        }

        case 'split.set_ratio': {
          const dividers = host.splitDividers || []
          const targetBranch = action.branchId
            ? dividers.find(d => d.branchId === action.branchId)?.branchId
            : dividers[0]?.branchId
          if (!targetBranch || !host.setSplitRatio) {
            record(false, '비율을 조정할 분할 경계선이 없습니다.')
            break
          }
          const ratio = Math.max(0.2, Math.min(0.8, action.ratio))
          host.setSplitRatio(targetBranch, ratio)
          record(true, `분할 비율 → ${Math.round(ratio * 100)}% : ${Math.round((1 - ratio) * 100)}%`)
          break
        }

        case 'scope.switch_step': {
          const hit = resolveVersionByStepOrId(host, action.step, action.fpId)
          if (!hit) {
            record(false, `스텝 '${action.step || action.fpId || ''}'을 찾지 못했습니다.`)
            break
          }
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (pane && !pane.isPrimary && pane.switchFpId) {
            pane.switchFpId(hit.id)
          } else {
            host.switchPrimaryStep(hit.id)
          }
          record(true, `스텝 ${hit.label} 전환`)
          break
        }

        case 'scope.set_compare': {
          if (action.step === null || action.fpId === null || (!action.step && !action.fpId)) {
            host.setCompareFpId('')
            host.setDensityDeltaOn(false)
            record(true, '비교 대상 해제')
            break
          }
          const hit = resolveVersionByStepOrId(host, action.step, action.fpId)
          if (!hit) {
            record(false, `비교 스텝 '${action.step || action.fpId}'을 찾지 못했습니다.`)
            break
          }
          host.setCompareFpId(hit.id)
          record(true, `비교 대상 → ${hit.label}`)
          break
        }

        case 'scope.select_workspace': {
          if (!host.selectWorkspaceScope) {
            record(false, '워크스페이스 전환 기능이 연결되지 않았습니다.')
            break
          }
          let targetProjId: string | undefined
          let targetBlkId: string | undefined
          if (action.project) {
            const q = action.project.toLowerCase()
            const pHit = host.projects.find(p => p.id === action.project || p.name.toLowerCase() === q)
              || host.projects.find(p => p.name.toLowerCase().includes(q))
            if (!pHit) {
              record(false, `프로젝트 '${action.project}'를 찾지 못했습니다.`)
              break
            }
            targetProjId = pHit.id
            if (action.block) {
              const bq = action.block.toLowerCase()
              const bHit = pHit.blocks.find(b => b.id === action.block || b.name.toLowerCase() === bq)
                || pHit.blocks.find(b => b.name.toLowerCase().includes(bq))
              if (bHit) targetBlkId = bHit.id
            }
          } else if (action.block) {
            const curProj = host.projects.find(p => p.id === host.projectId)
            const bq = action.block.toLowerCase()
            const bHit = curProj?.blocks.find(b => b.id === action.block || b.name.toLowerCase() === bq)
              || curProj?.blocks.find(b => b.name.toLowerCase().includes(bq))
            if (!bHit) {
              record(false, `블록 '${action.block}'을 찾지 못했습니다.`)
              break
            }
            targetBlkId = bHit.id
          }
          host.selectWorkspaceScope({
            projectId: targetProjId,
            blockId: targetBlkId,
            versionGroupKey: action.version,
          })
          const parts = [action.project, action.block, action.version].filter(Boolean)
          record(true, `워크스페이스 전환: ${parts.join(' / ')}`)
          break
        }

        case 'ui.set_inspector_tab': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창 없음')
            break
          }
          if (!pane.isPrimary && action.tab === 'review') {
            record(false, '분할 창에서는 체크리스트 탭을 열 수 없습니다.')
            break
          }
          pane.setInspectorTab(action.tab)
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          record(true, `우측 패널 '${action.tab}' 탭 전환`)
          break
        }

        case 'ui.set_floating_panel': {
          if (action.panel === 'nav') {
            host.setFloatingNavCollapsed(!action.open)
            record(true, `검토 패널 ${action.open ? '펼치기' : '접기'}`)
            break
          }
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          pane.canvasHandle.setFloatingPanels({
            ...(action.panel === 'mod' ? { modLegendOpen: action.open } : {}),
            ...(action.panel === 'cts' ? { ctsLegendOpen: action.open } : {}),
            ...(action.panel === 'pt' ? { ptPanelOpen: action.open } : {}),
          })
          record(true, `${action.panel.toUpperCase()} 플로팅 패널 ${action.open ? '열기' : '접기'}`)
          break
        }

        case 'ui.set_layout': {
          const notes: string[] = []
          if (action.stepProgression !== undefined) {
            host.setShowStepProgression?.(action.stepProgression)
            notes.push(`스텝 비교 매트릭스 ${action.stepProgression ? 'ON' : 'OFF'}`)
          }
          if (action.inspectorWidth !== undefined) {
            host.setInspectorWidthOverride?.(action.inspectorWidth)
            notes.push(`우측 패널 폭=${action.inspectorWidth}`)
          }
          if (action.reuseDialog !== undefined) {
            if (action.reuseDialog === 'close') {
              host.closeReuseDialog?.()
              notes.push('체크리스트/프리셋 재사용 창 닫기')
            } else {
              host.openReuseDialog?.(action.reuseDialog)
              notes.push(`재사용 창 열기 (${action.reuseDialog})`)
            }
          }
          if (action.topReviewMode !== undefined) {
            host.setTopReviewMode?.(action.topReviewMode)
            notes.push(`TOP 리뷰 모드 → ${action.topReviewMode}`)
          }
          if (action.metricsUploadId !== undefined) {
            host.setSelectedUploadId?.(action.metricsUploadId)
            notes.push(`Area Metrics 업로드 → ${action.metricsUploadId || '자동'}`)
          }
          record(notes.length > 0, notes.join(' · ') || '변경된 UI 레이아웃 옵션 없음')
          break
        }

        case 'preset.apply': {
          const m = compileWildcardMatcher(action.name)
          const hit = host.viewerPresets.find(p => p.name.toLowerCase() === action.name.toLowerCase())
            || host.viewerPresets.find(p => m(p.name))
          if (!hit) {
            record(false, `프리셋 '${action.name}'을 찾지 못했습니다.`)
            break
          }
          host.applyViewerPreset(hit, action.mode || 'current', action.preserveCamera ?? false)
          record(true, `뷰어 프리셋 '${hit.name}' 적용`)
          break
        }

        case 'ruler.measure': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const macros = getEffectiveMacrosForPane(host, pane)
          const p1 = resolveRulerPoint(action.from, macros)
          const p2 = resolveRulerPoint(action.to, macros)
          if (!p1 || !p2) {
            record(false, '룰러 시작/끝 지점 또는 매크로를 찾지 못했습니다.')
            break
          }
          pane.canvasHandle.addRuler(p1.x, p1.y, p2.x, p2.y, { manhattan: action.manhattan })
          const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y)
          record(true, `룰러 추가: ${p1.label} ↔ ${p2.label} (${dist.toFixed(1)} µm)`)
          break
        }

        case 'ruler.clear': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) p.canvasHandle?.clearRulers()
          record(targets.length > 0, '모든 룰러 삭제')
          break
        }

        case 'ruler.set_options': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.setRulerOptions({
            subMode: action.subMode,
            autoChop: action.autoChop,
            channelsOnly: action.channelsOnly,
            snapOn: action.snapOn,
            manhattan: action.manhattan,
            explode: action.explode,
            undo: action.undo,
            removeIndex: action.removeIndex,
          })
          record(res.ok, res.detail)
          break
        }

        case 'pt.control': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.controlPtTiming({
            action: action.action,
            pathId: action.pathId,
            showWaypoints: action.showWaypoints,
            reportText: action.reportText,
            importMode: action.importMode,
            stageIndex: action.stageIndex,
          })
          record(res.ok, res.detail)
          break
        }

        case 'ppa.highlight_findings': {
          if (!host.ppaContext?.triage?.findings?.length) {
            record(false, '연결된 PPA AI 이상치 분석 결과가 없습니다.')
            break
          }
          if (!host.highlightPpaFindings) {
            record(false, 'PPA 이상치 하이라이트 기능이 준비되지 않았습니다.')
            break
          }
          host.highlightPpaFindings(action.verdicts ?? ['unexpected', 'needs_review'])
          record(true, 'PPA 이상치 모듈을 도면에 하이라이트했습니다.')
          break
        }

        case 'ppa.open_compare_split': {
          if (!host.ppaContext?.baseline_fp_version_id) {
            record(false, 'PPA 비교 기준 버전에 대응하는 Floorplan 도면이 없습니다.')
            break
          }
          if (!host.openPpaSplitCompare) {
            record(false, 'PPA 기준 분할 비교 기능이 준비되지 않았습니다.')
            break
          }
          host.openPpaSplitCompare()
          record(true, 'PPA 기준 도면과 현재 도면을 Split View로 열었습니다.')
          break
        }

        case 'util.probe_region': {
          const primary = host.panes.find(p => p.isPrimary)
          const pts: [number, number][] = action.points?.length
            ? action.points
            : action.bbox
              ? rectToPolygon(action.bbox[0], action.bbox[1], action.bbox[2], action.bbox[3])
              : []
          if (pts.length < 3) {
            record(false, '유효한 사각형(bbox) 또는 다각형(points) 좌표가 필요합니다.')
            break
          }
          if (!host.setUtilProbes) {
            record(false, '영역 STD Utilization 측정 기능이 준비되지 않았습니다.')
            break
          }
          const prev = action.clearPrevious ? [] : (host.utilProbes || [])
          const id = `uprobe-ai-${Date.now()}-${prev.length + 1}`
          const shape = action.points?.length ? 'polygon' : 'rect'
          const label = action.label || `ROI #${prev.length + 1}`
          const nextProbe: UtilProbeRegion = {
            id,
            label,
            shape,
            points: pts,
            color: pickUtilProbeColor(prev),
            visible: true,
            source: 'ai',
          }
          host.setUtilProbes([...prev, nextProbe])
          host.setSelectedUtilProbeId?.(id)
          const bbox = pointsBbox(pts)
          if (action.focus !== false) {
            primary?.canvasHandle?.focusBbox(bbox, 0.16)
          }
          let detail = `${label} 영역 등록`
          if (primary?.scene) {
            const ctx = host.stdUtilContext ?? buildStdUtilContext({
              scene: primary.scene,
              cellPackStore: primary.cellPackStore,
              effectiveMacros: getEffectiveMacrosForPane(host, primary),
              effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
            })
            const res = computeRegionStdUtilization(ctx, [pts], { cellPackStore: primary.cellPackStore, topN: 3 })
            const eff = res.effectiveUtilPct !== null ? `${res.effectiveUtilPct.toFixed(1)}%` : '배치불가'
            const grs = res.grossUtilPct !== null ? ` (Gross ${res.grossUtilPct.toFixed(1)}%)` : ''
            detail = `${label}: Effective STD Util ${eff}${grs}`
          }
          record(true, detail)
          break
        }

        case 'util.edit_probe': {
          if (!host.setUtilProbes) {
            record(false, '측정 영역 편집 기능이 준비되지 않았습니다.')
            break
          }
          const cur = host.utilProbes || []
          if (!cur.length) {
            record(false, '편집할 측정 영역이 없습니다.')
            break
          }
          let target: UtilProbeRegion | undefined
          if (action.probeId) {
            const q = action.probeId.toLowerCase()
            target = cur.find(p => p.id.toLowerCase() === q || p.label.toLowerCase() === q)
          } else if (action.index !== undefined) {
            const idx = action.index >= 1 && action.index <= cur.length ? action.index - 1 : action.index
            target = cur[idx]
          } else if (host.selectedUtilProbeId) {
            target = cur.find(p => p.id === host.selectedUtilProbeId)
          }
          if (!target) target = cur[cur.length - 1]
          const basePts = isRectilinearRoiPolygon(target.points) ? ensureCcwRoi(target.points) : target.points
          let nextPts: [number, number][] | null = null
          let failReason = ''
          if (action.op === 'insert_vertex') {
            const ei = action.edgeIndex ?? 0
            const a = basePts[ei]
            const b = basePts[(ei + 1) % basePts.length]
            const cx = action.x ?? (a && b ? (a[0] + b[0]) * 0.5 : 0)
            const cy = action.y ?? (a && b ? (a[1] + b[1]) * 0.5 : 0)
            const res = insertRoiEdgeVertex(basePts, ei, cx, cy)
            nextPts = res ? res.points : null
            if (!nextPts) failReason = '변이 너무 짧아 꼭짓점을 추가할 수 없습니다.'
          } else if (action.op === 'remove_vertex') {
            const res = removeRoiVertex(basePts, action.vertexIndex ?? 0)
            nextPts = res.points
            failReason = res.reason || '꼭짓점을 제거할 수 없습니다.'
          } else if (action.op === 'carve_corner') {
            const res = carveRoiCornerNotch(basePts, action.corner || 'ne', action.fraction ?? 0.36)
            nextPts = res.points
            failReason = res.reason || '코너 L자 깎기를 수행할 수 없습니다.'
          } else if (action.op === 'reset_rect') {
            nextPts = resetRoiToRect(basePts)
          } else if (action.op === 'move_edge') {
            const res = moveRoiEdge(basePts, action.edgeIndex ?? 0, action.coord ?? 0)
            nextPts = res.points
          } else if (action.op === 'move_vertex') {
            const res = moveRoiCornerVertex(basePts, action.vertexIndex ?? 0, action.x ?? 0, action.y ?? 0)
            nextPts = res.points
          }
          if (!nextPts) {
            record(false, failReason || '영역 편집에 실패했습니다.')
            break
          }
          const nextShape: 'rect' | 'polygon' = isPlainRectRoi(nextPts) ? 'rect' : 'polygon'
          const updated = cur.map(p => (p.id === target!.id ? { ...p, shape: nextShape, points: nextPts! } : p))
          host.setUtilProbes(updated)
          host.setSelectedUtilProbeId?.(target.id)
          let detail = `${target.label} 직교 편집 (${action.op})`
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.scene) {
            const ctx = host.stdUtilContext ?? buildStdUtilContext({
              scene: primary.scene,
              cellPackStore: primary.cellPackStore,
              effectiveMacros: getEffectiveMacrosForPane(host, primary),
              effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
            })
            const res = computeRegionStdUtilization(ctx, [nextPts], { topN: 0, computePeak: false })
            const eff = res.effectiveUtilPct !== null ? `${res.effectiveUtilPct.toFixed(1)}%` : '배치불가'
            detail = `${target.label} 편집 (${action.op}): Effective STD ${eff}`
          }
          record(true, detail)
          break
        }

        case 'util.clear_probes': {
          if (!host.setUtilProbes) {
            record(false, '영역 STD Utilization 측정 기능이 준비되지 않았습니다.')
            break
          }
          const cur = host.utilProbes || []
          if (action.probeId) {
            const next = cur.filter(p => p.id !== action.probeId && p.label !== action.probeId)
            host.setUtilProbes(next)
            if (host.selectedUtilProbeId === action.probeId) host.setSelectedUtilProbeId?.(null)
            record(next.length !== cur.length, next.length !== cur.length ? `영역 '${action.probeId}' 삭제` : `영역 '${action.probeId}'을 찾지 못했습니다.`)
            break
          }
          if (action.index !== undefined) {
            if (action.index < 0 || action.index >= cur.length) {
              record(false, `영역 인덱스(${action.index})가 범위를 벗어났습니다.`)
              break
            }
            const removed = cur[action.index]
            host.setUtilProbes(cur.filter((_, i) => i !== action.index))
            if (host.selectedUtilProbeId === removed.id) host.setSelectedUtilProbeId?.(null)
            record(true, `영역 '${removed.label}' 삭제`)
            break
          }
          host.setUtilProbes([])
          host.setSelectedUtilProbeId?.(null)
          record(true, `측정 영역 ${cur.length}개 모두 삭제`)
          break
        }

        case 'util.inspect_instance': {
          if (!host.setInstanceUtilPath) {
            record(false, 'Instance STD Utilization 분석 기능이 준비되지 않았습니다.')
            break
          }
          if (action.enabled === false) {
            host.setInstanceUtilPath(null)
            record(true, 'Instance STD Utilization 분석을 닫았습니다.')
            break
          }
          const optPatch: Partial<typeof DEFAULT_INSTANCE_UTIL_OPTIONS> = {}
          if (action.territoryMode !== undefined) optPatch.territoryMode = action.territoryMode
          if (action.mergeRadiusUm !== undefined) optPatch.mergeRadiusUm = action.mergeRadiusUm
          if (action.outlierMaxSharePct !== undefined) optPatch.outlierMaxSharePct = action.outlierMaxSharePct
          if (action.outlierMaxCells !== undefined) optPatch.outlierMaxCells = action.outlierMaxCells
          if (action.includeOutliers !== undefined) optPatch.includeOutliers = action.includeOutliers
          if (Object.keys(optPatch).length > 0) {
            host.setInstanceUtilOptions?.(optPatch)
          }
          if (action.showTerritory !== undefined) {
            host.setShowInstanceTerritory?.(action.showTerritory)
          }
          if (action.showOutliers !== undefined) {
            host.setShowInstanceOutliers?.(action.showOutliers)
          }
          const primary = host.panes.find(p => p.isPrimary)
          let targetPath = host.instanceUtilPath || null
          if (action.path) {
            const matched = primary
              ? findMatchingModulePaths(primary, [action.path])
              : []
            targetPath = matched[0]?.path || action.path
            host.setInstanceUtilPath(targetPath)
          }
          if (!targetPath) {
            const changedOpt = Object.keys(optPatch).length > 0 || action.showTerritory !== undefined || action.showOutliers !== undefined
            record(changedOpt, changedOpt ? 'Instance STD Util 옵션 변경' : '분석할 Instance 경로(path)를 지정하세요.')
            break
          }
          let detail = `Instance '${targetPath}' STD Utilization 분석`
          if (primary?.scene) {
            const ctx = host.stdUtilContext ?? buildStdUtilContext({
              scene: primary.scene,
              cellPackStore: primary.cellPackStore,
              effectiveMacros: getEffectiveMacrosForPane(host, primary),
              effectiveBlockages: resolveEffectiveBlockages(primary.scene.regions, host.userBlockages || []).active,
            })
            const nextOpts = { ...(host.instanceUtilOptions || DEFAULT_INSTANCE_UTIL_OPTIONS), ...optPatch }
            const res = computeInstanceStdUtilization({
              ctx,
              scene: primary.scene,
              path: targetPath,
              cellPackStore: primary.cellPackStore,
              options: nextOpts,
            })
            if (res && res.clusters.length > 0) {
              const eff = res.summary.effectiveTotalUtilPct !== null ? `${res.summary.effectiveTotalUtilPct.toFixed(1)}%` : '—'
              const slf = res.summary.effectiveSelfUtilPct !== null ? `${res.summary.effectiveSelfUtilPct.toFixed(1)}%` : '—'
              detail = `${res.name}: Effective STD ${eff} (자체 ${slf} · 구역 ${res.clusters.length}개 · 떨어진 셀 ${res.outliers.length}곳)`
              if (action.focusCluster !== undefined) {
                const cl = res.clusters[action.focusCluster - 1]
                if (cl) {
                  host.setSelectedInstanceClusterId?.(cl.clusterId)
                  primary.canvasHandle?.focusBbox(cl.bbox, 0.16)
                }
              } else if (action.path) {
                primary.canvasHandle?.focusBbox(res.summary.bbox, 0.16)
              }
            }
          }
          record(true, detail)
          break
        }

        case 'tool.set': {
          host.setTool(action.tool)
          record(true, `도구 모드 '${action.tool}' 전환`)
          break
        }

        case 'capture.snapshot': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          if (action.copyToClipboard) {
            const res = await pane.canvasHandle.copyCaptureToClipboard({
              cropBboxUm: action.bbox,
              caption: action.caption,
              includeLegend: action.includeLegend,
            })
            if (res.snapshot) state.capturedSnapshotDataUrl = res.snapshot.data_url
            record(res.ok, res.detail)
            break
          }
          const shot = await pane.canvasHandle.capture({
            caption: action.caption,
            cropBboxUm: action.bbox,
            includeLegend: action.includeLegend,
          })
          if (!shot) {
            record(false, action.bbox ? '지정 영역이 현재 화면에 없거나 스냅샷 캡처에 실패했습니다.' : '스냅샷 캡처에 실패했습니다.')
            break
          }
          state.capturedSnapshotDataUrl = shot.data_url
          record(true, `${action.bbox ? '영역 ' : ''}스냅샷 캡처 완료 (${Math.round(shot.byte_length / 1024)} KB)`)
          break
        }
    default:
      return false
  }
  return true
}
