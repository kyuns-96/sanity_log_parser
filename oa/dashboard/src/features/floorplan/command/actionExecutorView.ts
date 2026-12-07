/** Executor for Category A Floorplan Review actions (Camera, View, Heatmap, Pins, Routes, Cells, Modules, CTS, Tabs, Split, Scope, UI, Ruler, PT, Tool, Capture). */
import { splitCellInstancePath, type CellKindFilter, type ResolvedCellNameEntry } from '../cellNamePack'
import { type CtsViewState } from '../ctsPack'
import { normalizeDensityMapMode } from '../densityMap'
import { type EffectiveMacroBox } from '../floorplanApi'
import { MODULE_PALETTE, type ModuleLayer } from '../moduleContours'
import { PRIMARY_PANE_ID } from '../splitLayout'
import type { PaneDbSource } from '../FloorplanSplitPane'
import { type CompareLayoutMode, type FloorplanAction } from '../floorplanCommandSchema'
import { type FloorplanCommandHost, SPATIAL_SIDE_KO_LABEL, compileWildcardMatcher, deduplicateAncestorPaths, filterMacrosByCriteria, findMatchingMacros, findMatchingModulePaths, normalizePathPattern, pointInBbox, getEffectiveMacrosForPane, macroBoundsOf, resolveClockId, resolveComparePaneDbSource, resolveRoutingLayerId, resolveTargetPanes, resolveVersionByStepOrId } from './engineTypesAndMatchers'
import { resolveRulerPoint } from './packingAndHotspots'
import { runFloorplanQuery } from './queryRunnerSync'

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
          const minZoom = action.minZoom ?? 8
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
                const sr = await pane.cellNamePackStore!.searchCells(targetName, { limit: 1, maxBlocks: 16 })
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
            const res = pane.canvasHandle.controlCellsSelection({ mode: 'clear', selectMode: action.selectMode })
            record(res.ok, res.detail)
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
          const res = pane.canvasHandle.controlCellsSelection({
            mode: action.mode || 'replace',
            entries,
            focus: action.focus,
            selectMode: action.selectMode,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.paint': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.controlCellsPaint({
            action: action.action,
            color: action.color,
            focus: action.focus,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.clear_highlight': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) {
            p.setHighlightedCell?.(null)
            p.canvasHandle?.controlCellsSelection({ mode: 'clear' })
          }
          record(targets.length > 0, '셀 강조 및 선택 해제')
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

        /* ── A3. Macro & Module Coloring / Groups ── */
        case 'macros.highlight': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allMacros = getEffectiveMacrosForPane(host, pane)
          const matched = filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
            patterns: action.patterns,
            kind: action.kind,
            side: action.side,
            bbox: action.bbox,
            master: action.master,
            bistGroup: action.bistGroup,
            module: action.module,
          }).slice(0, 500)
          if (!matched.length) {
            const conds = [
              action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
              action.kind && action.kind !== 'all' ? action.kind.toUpperCase() : '',
              action.master ? `master=${action.master}` : '',
              action.patterns?.length ? action.patterns.slice(0, 3).join(', ') : '',
            ].filter(Boolean).join(' · ')
            record(false, `조건(${conds || '전체'})과 일치하는 매크로가 없습니다. (전체 매크로 ${allMacros.length}개)`)
            break
          }
          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const used = new Set(base.map(l => l.color))
          const color = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[base.length % MODULE_PALETTE.length]
          const kindLabel = action.kind === 'sram'
            ? 'SRAM'
            : action.kind === 'ip'
              ? 'Hard IP'
              : action.kind === 'non_sram'
                ? '비-SRAM 매크로'
                : '매크로'
          const defaultGroup = [
            action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
            kindLabel,
            action.master || action.bistGroup || action.module || (!action.side && action.patterns?.length === 1 ? action.patterns[0] : ''),
          ].filter(Boolean).join(' ')
          const groupName = action.groupName || defaultGroup || '선택 매크로'
          const gid = `grp_mac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
          const matchedNames = new Set(matched.map(m => m.inst_name))
          const nextLayers = base.filter(l => !matchedNames.has(l.path))
          let minX = Infinity
          let minY = Infinity
          let maxX = -Infinity
          let maxY = -Infinity
          matched.forEach((m, idx) => {
            const b = macroBoundsOf(m)
            if (b[0] < minX) minX = b[0]
            if (b[1] < minY) minY = b[1]
            if (b[2] > maxX) maxX = b[2]
            if (b[3] > maxY) maxY = b[3]
            nextLayers.push({
              path: m.inst_name,
              color: action.distinctColors ? MODULE_PALETTE[(base.length + idx) % MODULE_PALETTE.length] : color,
              isMacro: true,
              ...(action.distinctColors ? {} : { groupId: gid, groupName }),
              ...(action.patterns?.[0] ? { matchPattern: action.patterns[0] } : {}),
            })
          })
          pane.setModuleLayers(nextLayers)
          if (action.focusFirst && Number.isFinite(minX) && pane.canvasHandle) {
            pane.canvasHandle.focusBbox([minX, minY, maxX, maxY], 0.2)
          }
          record(true, `${groupName} ${matched.length}개 색칠`)
          break
        }

        case 'modules.highlight': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allMacros = getEffectiveMacrosForPane(host, pane)
          const hasMacroFilter = Boolean(action.kind || action.side || action.bbox || action.master || action.bistGroup)
          const rawPatterns = action.patterns?.length ? action.patterns : (action.module ? [action.module] : [])

          let moduleHits: { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] = []
          const macroHitMap = new Map<string, EffectiveMacroBox>()

          if (hasMacroFilter) {
            for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
              patterns: action.patterns,
              kind: action.kind,
              side: action.side,
              bbox: action.bbox,
              master: action.master,
              bistGroup: action.bistGroup,
              module: action.module,
            }).slice(0, 500)) {
              macroHitMap.set(m.inst_name, m)
            }
          } else {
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
                for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, { patterns: unmatchedForMacro }).slice(0, 500)) {
                  macroHitMap.set(m.inst_name, m)
                }
              }
            }
          }

          const macroHits = Array.from(macroHitMap.values())
          if (!moduleHits.length && !macroHits.length) {
            record(false, `패턴(${rawPatterns.join(', ') || '필터'})과 일치하는 모듈 또는 매크로가 없습니다.`)
            break
          }
          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const replacePaths = new Set([...moduleHits.map(h => h.path), ...macroHits.map(m => m.inst_name)])
          const nextLayers = base.filter(l => !replacePaths.has(l.path))
          let ci = nextLayers.length
          for (const h of moduleHits) {
            nextLayers.push({
              path: h.path,
              color: action.color || MODULE_PALETTE[ci % MODULE_PALETTE.length],
            })
            ci++
          }
          if (macroHits.length > 0) {
            const used = new Set(nextLayers.map(l => l.color))
            const macColor = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[ci % MODULE_PALETTE.length]
            const macGid = `grp_mac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
            const macGroupName = [
              action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
              action.kind === 'sram' ? 'SRAM' : action.kind === 'ip' ? 'Hard IP' : '매크로',
              action.master || (!action.side && rawPatterns.length === 1 ? rawPatterns[0] : ''),
            ].filter(Boolean).join(' ') || '매크로'
            for (const m of macroHits) {
              nextLayers.push({
                path: m.inst_name,
                color: macColor,
                isMacro: true,
                ...(macroHits.length > 1 || hasMacroFilter ? { groupId: macGid, groupName: macGroupName } : {}),
              })
            }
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
          record(true, `${summaryParts.join(' · ')} 색칠`)
          break
        }

        case 'modules.color_all': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (action.enabled === false) {
              p.setModuleLayers([])
              p.setSelectedModule('')
              cnt++
              continue
            }
            if (p.cellPackStore) {
              const depth1 = p.cellPackStore.treeRoots.filter(r => r.node.depth === 1)
              const roots = depth1.length ? depth1 : p.cellPackStore.treeRoots
              if (roots.length) {
                p.setModuleLayers(roots.map((r, idx) => ({ path: r.node.path, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })))
                p.setSelectedModule('')
                cnt++
              }
            } else if (p.scene?.module_regions?.length) {
              p.setModuleLayers(p.scene.module_regions.slice(0, 16).map((mr, idx) => ({
                path: mr.hier_path,
                color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
              })))
              p.setSelectedModule('')
              cnt++
            }
          }
          record(cnt > 0, action.enabled === false ? '모듈 색칠 해제' : `최상위 모듈 전체 색칠 (${cnt}개 창)`)
          break
        }

        case 'modules.clear': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) {
            p.setModuleLayers([])
            p.setSelectedModule('')
          }
          record(targets.length > 0, '모듈 색칠 초기화')
          break
        }

        case 'modules.create_group': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allMacros = getEffectiveMacrosForPane(host, pane)
          const hasMacroFilter = Boolean(action.kind || action.side || action.bbox || action.master || action.bistGroup)
          const rawPatterns = action.patterns?.length ? action.patterns : (action.module ? [action.module] : [])

          let moduleHits: { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] = []
          const macroHitMap = new Map<string, EffectiveMacroBox>()

          if (hasMacroFilter) {
            for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
              patterns: action.patterns,
              kind: action.kind,
              side: action.side,
              bbox: action.bbox,
              master: action.master,
              bistGroup: action.bistGroup,
              module: action.module,
            }).slice(0, 500)) {
              macroHitMap.set(m.inst_name, m)
            }
          } else {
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
                for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, { patterns: unmatchedForMacro }).slice(0, 500)) {
                  macroHitMap.set(m.inst_name, m)
                }
              }
            }
          }

          const macroHits = Array.from(macroHitMap.values())
          if (!moduleHits.length && !macroHits.length) {
            record(false, `그룹 '${action.groupName}'에 일치하는 모듈 또는 매크로가 없습니다.`)
            break
          }
          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const used = new Set(base.map(l => l.color))
          const color = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[base.length % MODULE_PALETTE.length]
          const gid = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
          const replacePaths = new Set([...moduleHits.map(h => h.path), ...macroHits.map(m => m.inst_name)])
          const nextLayers = base.filter(l => !replacePaths.has(l.path))
          for (const h of moduleHits) {
            nextLayers.push({
              path: h.path,
              color,
              groupId: gid,
              groupName: action.groupName,
              ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
            })
          }
          for (const m of macroHits) {
            nextLayers.push({
              path: m.inst_name,
              color,
              isMacro: true,
              groupId: gid,
              groupName: action.groupName,
              ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
            })
          }
          pane.setModuleLayers(nextLayers)
          const cntParts: string[] = []
          if (moduleHits.length > 0) cntParts.push(`모듈 ${moduleHits.length}개`)
          if (macroHits.length > 0) cntParts.push(`매크로 ${macroHits.length}개`)
          record(true, `그룹 '${action.groupName}' (${cntParts.join(' · ')}) 생성`)
          break
        }

        case 'modules.manage': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창 없음')
            break
          }
          if (action.operation === 'reset_offsets') {
            pane.canvasHandle?.resetFlowOffsets()
            record(true, '모듈·그룹 라벨/흐름선 위치 초기화')
            break
          }
          const targetStr = (action.target || '').trim()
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
            if (action.enabled !== undefined) next.enabled = action.enabled
            else if (p.ctsPackStore) next.enabled = true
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
            const qRes = runFloorplanQuery(host, {
              type: 'query.cts_sinks',
              clock: action.clock,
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
          record(true, `창 ${pane.paneNumber} 뷰 모드 → ${action.viewMode === 'cts_tree' ? 'CTS 트리' : '레이아웃'}`)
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
          const shot = await pane.canvasHandle.capture({ caption: action.caption })
          if (!shot) {
            record(false, '스냅샷 캡처에 실패했습니다.')
            break
          }
          state.capturedSnapshotDataUrl = shot.data_url
          record(true, `스냅샷 캡처 완료 (${Math.round(shot.byte_length / 1024)} KB)`)
          break
        }
    default:
      return false
  }
  return true
}
