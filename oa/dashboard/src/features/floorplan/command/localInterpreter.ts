/** Phase-1 local Korean/English command interpreter & raw JSON plan decoder. */
import type { CanvasLayerKey } from '../FloorplanCanvas'
import { type BlockageKind } from '../floorplanApi'
import { type SplitAxis } from '../splitLayout'
import { ALL_ACTION_TYPES, ALL_QUERY_TYPES, FLOORPLAN_COMMAND_SCHEMA_VERSION, MAX_QUERY_LIMIT, describeActionShort, validatePlanEnvelope, type CompareLayoutMode, type ComparePaneSpec, type FloorplanAction, type FloorplanAiPlanEnvelope, type FloorplanCellQueryType, type FloorplanClarification, type FloorplanClarificationOption, type FloorplanNetQueryType, type FloorplanPinQueryScope, type FloorplanQuery, type MacroHighlightKind, type SandboxPackCorner, type SandboxPackFlow, type SpatialSide } from '../floorplanCommandSchema'
import {
  type FloorplanCommandHost,
  type QueryResultEntry,
  SPATIAL_SIDE_KO_LABEL,
  formatVersionLabel,
  normalizeStepQuery,
  resolveTargetPanes,
  findMatchingMacros,
  findMatchingModulePaths,
  getEffectiveMacrosForPane,
  resolveVersionByStepOrId,
} from './engineTypesAndMatchers'
import { guardPlanCapabilities } from './capabilityGuards'
import { runFloorplanQuery } from './queryRunnerSync'
import i18n from '@/lib/i18n'

/* -------------------------------------------------------------------------- */
/* Phase-1 Local Natural-Language & JSON/Tcl Command Interpreter              */
/* -------------------------------------------------------------------------- */

export interface LocalInterpretResult {
  envelope: FloorplanAiPlanEnvelope
  preExecutedQueries?: QueryResultEntry[]
  isUndoRequest?: boolean
}

function extractFirstNumber(text: string): number | null {
  const m = text.match(/(-?\d+(?:\.\d+)?)/)
  return m ? Number(m[1]) : null
}

function extractRoutingLayerToken(text: string): string | undefined {
  const metal = text.match(/\b(m(?:et(?:al)?)?\s*_?\d+)\b/i)
  if (metal) return metal[1].replace(/\s+/g, '').toUpperCase()
  if (/수평|가로|\bhorizontal\b/i.test(text)) return 'horizontal'
  if (/수직|세로|\bvertical\b/i.test(text)) return 'vertical'
  return undefined
}

function extractQuotedOrIdentifier(text: string, stopWords: RegExp): string | null {
  const quoted = text.match(/['"`]([^'"`]{1,160})['"`]/)
  if (quoted) return quoted[1].trim()
  const cleaned = text.replace(stopWords, ' ').trim()
  const tokens = cleaned.split(/\s+/).filter(Boolean)
  // Pick first token that looks like a hierarchy/macro/identifier or wildcard
  const ident = tokens.find(t => /[a-zA-Z0-9_*?/-]{2,}/.test(t) && !/^\d+(?:%|um|µm|ps)?$/i.test(t))
  return ident || null
}

function looksLikeBoundTcl(raw: string): boolean {
  return /\b(?:create_bound|create_movebound|create_placement_bound|add_to_bound|createFence|createGuide|createRegion|createSoftGuide|create_fence|create_guide|create_region|createInstGroup|create_inst_group|create_group|addInstToInstGroup|add_to_group|setObjFPlanBox)\b/i.test(raw)
}

function parseClauseToPlan(
  clause: string,
  host: FloorplanCommandHost,
  actions: FloorplanAction[],
  queries: FloorplanQuery[],
  preQueries: QueryResultEntry[],
  notes: string[],
): boolean {
  const t = clause.trim()
  if (!t) return false

  // 0. Checklist Views & Confluence Summary Custom Views (run before CTS/BIST/Confluence so "BIST 체크리스트 뷰" / "요약 추가 뷰" match cleanly)
  if (/(추가\s*뷰|요약\s*(?:추가\s*)?뷰|custom\s*view)/i.test(t)) {
    const quotedCaption = t.match(/['"`]([^'"`]{1,120})['"`]/)?.[1]?.trim()
    const idxMatch = t.match(/(?:추가\s*뷰|custom\s*view)\s*#?(\d+)\s*(?:번|번째)?|(\d+)\s*(?:번|번째)\s*(?:추가\s*뷰|custom\s*view)/i)
    const viewIndex = idxMatch ? Number(idxMatch[1] || idxMatch[2]) : undefined
    if (/(삭제|지워|제거|remove|delete)/i.test(t)) {
      actions.push({
        type: 'checklist.remove_custom_view',
        ...(viewIndex !== undefined ? { viewIndex } : {}),
        ...(quotedCaption ? { caption: quotedCaption } : {}),
      })
      return true
    }
    if (quotedCaption && /(이름|캡션|제목|바꿔|변경|수정|rename)/i.test(t)) {
      actions.push({
        type: 'checklist.rename_custom_view',
        caption: quotedCaption,
        ...(viewIndex !== undefined ? { viewIndex } : {}),
      })
      return true
    }
    if (/(열어|열기|전환|보기|보여|이동|open|select)/i.test(t) && !/(추가|등록|생성|만들|add|create)/i.test(t)) {
      actions.push({
        type: 'checklist.open_custom_view',
        ...(viewIndex !== undefined ? { viewIndex } : {}),
        ...(quotedCaption ? { caption: quotedCaption } : {}),
      })
      return true
    }
    actions.push({
      type: 'checklist.add_custom_view',
      ...(quotedCaption ? { caption: quotedCaption } : {}),
    })
    return true
  }

  if (/(체크리스트|checklist)/i.test(t) && !/(리뷰|체크리스트).*(저장|save)/i.test(t)) {
    const quotedCaption = t.match(/['"`]([^'"`]{1,120})['"`]/)?.[1]?.trim()
    if (/(뷰\s*목록|목록|리스트|조회|현황|list|몇\s*개)/i.test(t) && !/(추가|삭제|열어|초기화|리셋|바꿔|변경)/i.test(t)) {
      queries.push({ type: 'query.checklist_views' })
      return true
    }
    const stepMatch = t.match(/(?:체크리스트|checklist)\s*#?(\d+)\s*(?:번|번째)?|(\d+)\s*(?:번|번째)\s*(?:체크리스트|checklist)/i)
    const stepIndex = stepMatch ? Number(stepMatch[1] || stepMatch[2]) : undefined
    const restForView = stepMatch ? t.replace(stepMatch[0], ' ') : t
    const viewMatch = restForView.match(/(?:뷰|view)\s*#?(\d+)\s*(?:번|번째)?|(\d+)\s*(?:번|번째)\s*(?:뷰|view)/i)
    const viewIndex = viewMatch ? Number(viewMatch[1] || viewMatch[2]) : undefined

    let itemQuery: string | undefined
    if (stepIndex === undefined) {
      if (/\bbist\b/i.test(t)) itemQuery = 'bist'
      else if (/\bahb\b/i.test(t)) itemQuery = 'ahb'
      else if (/(data\s*chain|데이터\s*체인)/i.test(t)) itemQuery = 'data chain'
      else if (/\bcmu\b/i.test(t)) itemQuery = 'cmu'
      else if (/(hard\s*macro|하드\s*매크로|매크로\s*위치)/i.test(t)) itemQuery = 'hard macro'
    }

    const baseTarget = {
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(itemQuery ? { itemQuery } : {}),
    }

    if (/(뷰|view)/i.test(t)) {
      if (/(추가|생성|등록|만들|add|new)/i.test(t)) {
        actions.push({
          type: 'checklist.add_view',
          ...baseTarget,
          ...(quotedCaption ? { caption: quotedCaption } : {}),
        })
        return true
      }
      if (quotedCaption && /(이름|캡션|제목|바꿔|변경|수정|rename)/i.test(t)) {
        actions.push({
          type: 'checklist.rename_view',
          caption: quotedCaption,
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
        })
        return true
      }
      if (/(삭제|지워|제거|remove|delete)/i.test(t)) {
        actions.push({
          type: 'checklist.remove_view',
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
          ...(quotedCaption ? { viewCaption: quotedCaption } : {}),
        })
        return true
      }
      if (/(초기화|리셋|기본값|reset)/i.test(t)) {
        actions.push({
          type: 'checklist.reset_view',
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
        })
        return true
      }
      if (stepIndex !== undefined || itemQuery || viewIndex !== undefined || quotedCaption) {
        actions.push({
          type: 'checklist.open_view',
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
          ...(quotedCaption ? { viewCaption: quotedCaption } : {}),
        })
        return true
      }
    }

    if (/(요약|summary)/i.test(t)) {
      actions.push({ type: 'review.select_step', summary: true })
      return true
    }
    if (stepIndex !== undefined || itemQuery) {
      actions.push({ type: 'review.select_step', ...baseTarget, openView: true })
      return true
    }
    actions.push({ type: 'ui.set_inspector_tab', tab: 'review' })
    return true
  }

  // 1. Hotspot search + zoom ("M4 congestion 제일 심한 곳 확대", "LVT 핫스팟 확대", "밀도 제일 높은 곳 줌인")
  if (/(핫스팟|hotspot|제일\s*(?:심한|높은|밀집|혼잡)|최대\s*(?:혼잡|밀도|lvt)|worst\s*(?:congestion|density))/i.test(t)) {
    const isRouting = /(routing|라우팅|배선|congestion|혼잡|\bm\d+\b)/i.test(t)
    const isVt = /(lvt|vth|vt\b)/i.test(t)
    const isDelta = /(delta|델타|차이|증가|비교)/i.test(t)
    const mode: 'cell_fc' | 'vt_ratio' | 'routing_density' | 'density_delta' =
      isRouting ? 'routing_density' : isVt ? 'vt_ratio' : isDelta ? 'density_delta' : 'cell_fc'
    const routingLayer = isRouting ? extractRoutingLayerToken(t) : undefined
    const qRes = runFloorplanQuery(host, {
      type: 'query.hotspots',
      mode,
      ...(routingLayer ? { routingLayer } : {}),
      topN: 3,
    })
    preQueries.push(qRes)

    if (mode === 'density_delta') {
      actions.push({ type: 'heatmap.set_delta', enabled: true })
    } else {
      actions.push({
        type: 'heatmap.set',
        mode,
        ...(routingLayer ? { routingLayer } : {}),
        ...(mode === 'routing_density' ? { routingMinPct: 70 } : {}),
        ...(mode === 'vt_ratio' ? { vtMinLvtPct: 40 } : {}),
      })
    }
    const topTarget = qRes.focusTargets?.[0]
    if (topTarget?.bbox) {
      actions.push({ type: 'camera.focus_bbox', bbox: topTarget.bbox, paddingRatio: 0.35 })
      notes.push(i18n.t('{{title}} — 1위 영역({{label}})으로 확대합니다.', { title: qRes.title, label: topTarget.label }))
    } else {
      notes.push(qRes.summary)
    }
    return true
  }

  // 2. CTS worst skew / latency / OOB sink jump or query
  if (/(cts|클럭|clock|sink|싱크|skew|스큐|latency|레이턴시|oob)/i.test(t)) {
    if (/(꺼|끄기|해제|off|hide|종료)/i.test(t) && !/(sinks|tree|탭)/i.test(t)) {
      actions.push({ type: 'cts.set_state', enabled: false })
      return true
    }
    if (/(최악|제일|가장|worst|max|1등|top|찾아|조회|리스트|보여)/i.test(t) && /(skew|스큐|latency|레이턴시|oob|이탈|sink|싱크)/i.test(t)) {
      const mode: 'worst_skew' | 'worst_latency' | 'oob' =
        /(oob|이탈)/i.test(t) ? 'oob' : /(latency|레이턴시|지연|arrival)/i.test(t) ? 'worst_latency' : 'worst_skew'
      const limitMatch = t.match(/(\d+)\s*개/)
      const topK = limitMatch ? Math.min(10, Math.max(1, Number(limitMatch[1]))) : 3
      const qRes = runFloorplanQuery(host, {
        type: 'query.cts_sinks',
        status: mode === 'oob' ? 'oob' : 'all',
        sortBy: mode === 'worst_latency' ? 'arrival' : 'skew_abs',
        limit: topK,
      })
      preQueries.push(qRes)
      if (/(줌|확대|이동|점프|focus|zoom|1등|보여)/i.test(t)) {
        actions.push({ type: 'cts.focus_sink', mode })
      } else {
        actions.push({ type: 'cts.open_tab', tab: 'sinks' })
      }
      return true
    }
    if (/(tree|트리|그래프|히스토그램|hist)/i.test(t)) {
      actions.push({ type: 'cts.open_tab', tab: 'tree' })
      return true
    }
    if (/(sinks?|싱크\s*탭|싱크\s*목록)/i.test(t)) {
      actions.push({ type: 'cts.open_tab', tab: 'sinks' })
      return true
    }
    if (/(clock\s*목록|클럭\s*조회|클럭\s*리스트)/i.test(t)) {
      queries.push({ type: 'query.cts_clocks', limit: 20 })
      return true
    }
    const colorBy = /(skew|스큐)/i.test(t)
      ? 'skew'
      : /(latency|레이턴시)/i.test(t)
        ? 'latency'
        : /(slew|슬루)/i.test(t)
          ? 'slew'
          : /(clock|도메인)/i.test(t)
            ? 'clock'
            : /(bound|바운드)/i.test(t)
              ? 'bound'
              : /(depth|레벨|깊이)/i.test(t)
                ? 'depth'
                : undefined
    const showTrunkRoutes = /(trunk|트렁크|배선|route)/i.test(t) ? true : undefined
    const showLeafRoutes = /(leaf|리프)/i.test(t) ? true : undefined
    const showClockCells = /(버퍼|buffer|icg|clock\s*cell|클럭\s*셀)/i.test(t) ? true : undefined
    const highlightNdrShield = /(ndr|shield|쉴드)/i.test(t) ? true : undefined
    actions.push({
      type: 'cts.set_state',
      enabled: true,
      ...(colorBy ? { colorBy } : {}),
      ...(showTrunkRoutes ? { showTrunkRoutes } : {}),
      ...(showLeafRoutes ? { showLeafRoutes } : {}),
      ...(showClockCells ? { showClockCells } : {}),
      ...(highlightNdrShield ? { highlightNdrShield } : {}),
    })
    return true
  }

  // 3. Density Delta / Step Comparison
  if (/(밀도\s*(?:차이|델타|delta|비교)|density\s*delta|이전\s*스텝.*비교|step.*밀도\s*비교)/i.test(t)) {
    const off = /(꺼|끄기|해제|off)/i.test(t)
    const stepMatch = t.match(/\b(syn|init_floorplan|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2})\b/i)
    actions.push({
      type: 'heatmap.set_delta',
      enabled: !off,
      ...(stepMatch ? { compareStep: stepMatch[1] } : {}),
    })
    return true
  }

  // 3b. Combi vs F/F area ratio / composition queries
  if (
    /(f\/?f|flip[\s_-]*flop|플립플롭|combi|콤비|조합\s*논리|seq|순차)/i.test(t)
    && /(비율|비중|차지|구성|면적|area|얼마|share|ratio|composition|분포)/i.test(t)
    && !/(히트맵|heatmap|맵|map|켜|끄|꺼|off)/i.test(t)
  ) {
    queries.push({ type: 'query.cell_composition', limit: 20 })
    return true
  }

  // 4. Heatmaps (Combi/FF Ratio / Vth / Routing / Cell Density / Off)
  if (/(히트맵|heatmap|밀도|density|lvt|vth|routing|라우팅|congestion|혼잡|(?:combi|콤비|f\/?f)\s*(?:비율|비중|맵|map))/i.test(t)) {
    if (/(꺼|끄기|해제|off)/i.test(t)) {
      actions.push({ type: 'heatmap.set', mode: 'off' })
      return true
    }
    if (/(?:combi|콤비|조합).*(?:f\/?f|플립플롭)|(?:f\/?f|플립플롭)\s*(?:비율|비중|ratio)\s*(?:히트맵|heatmap|맵|map)|cell_kind_ratio/i.test(t)) {
      actions.push({ type: 'heatmap.set', mode: 'cell_kind_ratio' })
      return true
    }
    const scopeHint: 'comb' | 'ff' | 'clk' | 'seq' | undefined =
      /(?:combi|콤비|조합)\s*만|only\s*combi/i.test(t) ? 'comb'
        : /(?:f\/?f|플립플롭)\s*만|only\s*f\/?f/i.test(t) ? 'ff'
          : /(?:clock|클럭|clk)\s*만|only\s*(?:clock|clk)/i.test(t) ? 'clk'
            : /(?:seq|순차)\s*만|only\s*seq/i.test(t) ? 'seq'
              : undefined
    const pctMatch = t.match(/(\d{1,3}(?:\.\d+)?)\s*%/)
    const pct = pctMatch ? Number(pctMatch[1]) : undefined
    if (/(routing|라우팅|배선|congestion|혼잡|\bm\d+\b)/i.test(t)) {
      const layer = extractRoutingLayerToken(t)
      actions.push({
        type: 'heatmap.set',
        mode: 'routing_density',
        ...(layer ? { routingLayer: layer } : {}),
        ...(pct !== undefined ? { routingMinPct: Math.round(pct) } : {}),
      })
      return true
    }
    if (/(lvt|vth|vt\b)/i.test(t)) {
      const wantsOverOnly = /(이상|초과|만\s*보|필터|over)/i.test(t)
      const wantsTargetAdjust = /(목표|기준|타겟|target|슬라이더|조절)/i.test(t)
      actions.push({
        type: 'heatmap.set',
        mode: 'vt_ratio',
        ...(scopeHint ? { cellScope: scopeHint } : {}),
        ...(pct !== undefined
          ? (wantsTargetAdjust && !wantsOverOnly
              ? { vtTargetPct: Math.max(0.1, Math.min(100, Math.round(pct * 10) / 10)), vtFilterMode: 'all' as const }
              : { vtMinLvtPct: Math.round(pct) })
          : {}),
      })
      return true
    }
    actions.push({ type: 'heatmap.set', mode: 'cell_fc', ...(scopeHint ? { cellScope: scopeHint } : {}) })
    return true
  }

  // 5. Split panes & Camera sync
  if (/(분할|split|나눠|나누기)/i.test(t)) {
    if (/(해제|닫|끄기|unsplit|단일|원래)/i.test(t)) {
      actions.push({ type: 'split.unsplit_all' })
      return true
    }
    const axis: SplitAxis = /(상하|위아래|가로\s*선|vertical|col|row-?split\s*no)/i.test(t) ? 'col' : 'row'
    const stepMatch = t.match(/\b(syn|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2})\b/i)
    actions.push({ type: 'split.split', axis, ...(stepMatch ? { targetStep: stepMatch[1] } : {}) })
    return true
  }
  if (!/(sram|메모리|매크로|macro|\bip\b)/i.test(t) && /(창\s*(?:위치\s*)?바꾸|swap\s*pane|좌우\s*바꾸)/i.test(t)) {
    actions.push({ type: 'split.swap' })
    return true
  }
  if (/(카메라\s*동기화|줌.*동기화|sync|동기화)/i.test(t)) {
    actions.push({ type: 'split.set_camera_sync', enabled: !/(꺼|끄기|해제|off)/i.test(t) })
    return true
  }
  const focusPaneMatch = t.match(/(?:창|pane)\s*([1-4])\s*(?:포커스|선택|활성|focus)/i)
  if (focusPaneMatch) {
    actions.push({ type: 'split.focus', pane: Number(focusPaneMatch[1]) })
    return true
  }

  // 6. Fullscreen
  if (/(전체\s*화면|fullscreen|풀\s*스크린)/i.test(t)) {
    actions.push({ type: 'viewport.set_fullscreen', enabled: !/(꺼|끄기|해제|종료|나가기|exit|off)/i.test(t) })
    return true
  }

  // 7. Tabs
  if (/(새\s*탭|탭\s*추가|new\s*tab)/i.test(t)) {
    const title = t.match(/['"`]([^'"`]{1,50})['"`]/)?.[1]
    actions.push({ type: 'tabs.create', ...(title ? { title } : {}) })
    return true
  }
  if (/(탭\s*닫|close\s*tab)/i.test(t)) {
    actions.push({ type: 'tabs.close' })
    return true
  }

  // 8. Step switching & compare
  if (/(스텝|step|단계|버전)/i.test(t) && /(목록|조회|추이|list)/i.test(t)) {
    queries.push({ type: 'query.steps' })
    return true
  }
  const stepToken = t.match(/\b(syn|init_floorplan|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2})\b/i)
  if (stepToken && /(비교|compare)/i.test(t)) {
    actions.push({ type: 'scope.set_compare', step: stepToken[1] })
    return true
  }
  if (stepToken && /(이동|전환|열어|보여|switch|go|스텝|step)/i.test(t)) {
    actions.push({ type: 'scope.switch_step', step: stepToken[1] })
    return true
  }

  // 9. Sandbox Macro Placement (Scope B)
  if (
    /(sram|메모리|매크로|macro|\bip\b)/i.test(t)
    && /(서로\s*(?:바꿔|바꾸|교체|교환)|위치(?:를|들)?\s*(?:서로\s*)?(?:바꿔|바꾸|교체|교환)|맞바꿔|맞바꾸|(?:좌우|상하|위아래)\s*(?:서로\s*)?(?:바꿔|바꾸|교체|교환|스왑)|스왑|swap)/i.test(t)
  ) {
    const swapKind: MacroHighlightKind | undefined = /비\s*sram|non[_-]?sram/i.test(t)
      ? 'non_sram'
      : /(sram|메모리)/i.test(t)
        ? 'sram'
        : /\b(?:hard\s*)?ip\b/i.test(t)
          ? 'macro'
          : undefined
    const mirror = /(미러|mirror|대칭|반전)/i.test(t)
    const sideTokens: Array<{ idx: number; side: SpatialSide }> = []
    const sidePatterns: Array<{ re: RegExp; side: SpatialSide }> = [
      { re: /(좌상단|왼쪽\s*위|top[_-]?left|\bnw\b)/i, side: 'top_left' },
      { re: /(우상단|오른쪽\s*위|top[_-]?right|\bne\b)/i, side: 'top_right' },
      { re: /(좌하단|왼쪽\s*아래|bottom[_-]?left|\bsw\b)/i, side: 'bottom_left' },
      { re: /(우하단|오른쪽\s*아래|bottom[_-]?right|\bse\b)/i, side: 'bottom_right' },
    ]
    for (const sp of sidePatterns) {
      const m = t.match(sp.re)
      if (m && m.index !== undefined) sideTokens.push({ idx: m.index, side: sp.side })
    }
    if (sideTokens.length < 2) {
      const cardPatterns: Array<{ re: RegExp; side: SpatialSide }> = [
        { re: /(왼쪽|좌측|\bleft\b)/i, side: 'left' },
        { re: /(오른쪽|우측|\bright\b)/i, side: 'right' },
        { re: /(위쪽|상단|\btop\b)/i, side: 'top' },
        { re: /(아래쪽|하단|\bbottom\b)/i, side: 'bottom' },
      ]
      for (const cp of cardPatterns) {
        const m = t.match(cp.re)
        if (m && m.index !== undefined && !sideTokens.some(x => x.side === cp.side)) {
          sideTokens.push({ idx: m.index, side: cp.side })
        }
      }
    }
    sideTokens.sort((a, b) => a.idx - b.idx)
    let sideA: SpatialSide | undefined = sideTokens[0]?.side
    let sideB: SpatialSide | undefined = sideTokens[1]?.side
    if ((!sideA || !sideB) && /좌우/i.test(t)) {
      sideA = 'left'
      sideB = 'right'
    } else if ((!sideA || !sideB) && /(상하|위아래)/i.test(t)) {
      sideA = 'top'
      sideB = 'bottom'
    }
    if (sideA && sideB && sideA !== sideB) {
      actions.push({
        type: 'sandbox.swap',
        ...(swapKind ? { kind: swapKind } : {}),
        sideA,
        sideB,
        ...(mirror ? { mirror: true } : {}),
      })
      return true
    }
  }
  if (/(배치\s*(?:브리프|분석|진단|평가|qor)|placement\s*brief|핀\s*방향\s*분석)/i.test(t)) {
    queries.push({ type: 'query.placement_brief' })
    return true
  }
  if (/(샌드박스|sandbox).*(drc|점검|검사|체크|겹침)/i.test(t) || /(drc\s*점검|겹침\s*확인)/i.test(t)) {
    queries.push({ type: 'query.sandbox_drc' })
    return true
  }
  if (/(샌드박스|sandbox|배치\s*변경).*(초기화|리셋|reset)/i.test(t)) {
    actions.push({ type: 'sandbox.reset' })
    return true
  }
  if (/(unplace|언플레이스|미배치|배치\s*해제|윤곽선\s*밖|블록\s*밖|다이\s*밖|밖으로\s*(?:빼|치워|정리))/i.test(t)) {
    const kind = /비\s*sram|non[_-]?sram/i.test(t)
      ? 'non_sram'
      : /(sram|메모리)/i.test(t)
        ? 'sram'
        : /\b(?:hard\s*)?ip\b/i.test(t)
          ? 'macro'
          : undefined
    const side = /(오른쪽|우측|\bright\b)/i.test(t)
      ? 'right'
      : /(위쪽|상단|\btop\b)/i.test(t)
        ? 'top'
        : /(왼쪽|좌측|\bleft\b)/i.test(t)
          ? 'left'
          : 'bottom'
    actions.push({
      type: 'sandbox.unplace',
      ...(kind ? { kind } : {}),
      side,
    })
    return true
  }
  if (
    /((?:data\s*-?\s*flow|데이터\s*(?:플로우|흐름)).*(?:추출|뽑|보여|표시|그려)|(?:추출|뽑|보여|표시).*(?:data\s*-?\s*flow|데이터\s*(?:플로우|흐름)))/i.test(t)
    && !/배치/.test(t)
  ) {
    actions.push({ type: 'datapath.import_mermaid', operation: 'extract' })
    return true
  }
  if (
    /((?:flyline|플라이라인|data\s*-?\s*flow|데이터\s*(?:플로우|흐름)).*배치|자동\s*배치|auto[\s_-]*place|알아서\s*배치|깔끔하게\s*배치|센스있게\s*배치|외곽\s*배치|매크로\s*(?:재)?배치|sram\s*(?:재)?배치)/i.test(t)
    && !/(제안|proposal|저장|save|초기화|리셋|reset)/i.test(t)
  ) {
    const kind = /비\s*sram|non[_-]?sram/i.test(t)
      ? 'non_sram'
      : /(sram|메모리|memor(?:y|ies))/i.test(t)
        ? 'sram'
        : /\b(?:hard\s*)?ip\b/i.test(t)
          ? 'macro'
          : undefined
    const wantsIn = /(입력|input|fan[\s-]*in|팬인)/i.test(t)
    const wantsOut = /(출력|output|fan[\s-]*out|팬아웃)/i.test(t)
    const flylineDirection = wantsIn === wantsOut ? 'both' : wantsIn ? 'fanin' : 'fanout'
    const strategy = /(bist|비스트)/i.test(t)
      ? 'bist_grouped'
      : /(코너|구석|corner)/i.test(t)
        ? 'corners'
        : /(모듈|연결|affinity|근접)/i.test(t)
          ? 'affinity'
          : 'perimeter'
    const edges: ('left' | 'right' | 'top' | 'bottom')[] = []
    if (/(왼쪽|좌측|\bleft\b)/i.test(t)) edges.push('left')
    if (/(오른쪽|우측|\bright\b)/i.test(t)) edges.push('right')
    if (/(위쪽|상단|\btop\b)/i.test(t)) edges.push('top')
    if (/(아래쪽|하단|\bbottom\b)/i.test(t)) edges.push('bottom')
    const scope = /(미배치|unplaced)/i.test(t)
      ? 'unplaced'
      : /(전체|전부|모두|\ball\b)/i.test(t)
        ? 'all'
        : 'auto'
    const optimizeFor = /(코어\s*(?:최대|넓|확보)|core[\s_-]*area)/i.test(t)
      ? 'core_area'
      : /(핀\s*방향|pin[\s_-]*facing)/i.test(t)
        ? 'pin_facing'
        : /(배선|와이어|hpwl|wirelength|연결)/i.test(t)
          ? 'wirelength'
          : /(bist|비스트)/i.test(t)
            ? 'bist_compact'
            : 'balanced'
    actions.push({
      type: 'sandbox.auto_place',
      scope,
      strategy,
      optimizeFor,
      ...(/(flyline|플라이라인|data\s*-?\s*flow|데이터\s*(?:플로우|흐름))/i.test(t)
        ? {
            flyline: {
              direction: flylineDirection,
              pins: 'data' as const,
              basis: /(그린|그림|도면의|diagram|mermaid)/i.test(t) ? 'diagram' as const
                : /(미세|조금만|살짝)/i.test(t) ? 'placed' as const : 'netlist' as const,
            },
          }
        : {}),
      ...(/(\d)\s*단/.test(t) ? { maxStack: Math.max(1, Math.min(6, Number(/(\d)\s*단/.exec(t)![1]))) } : {}),
      ...(/((?:hard\s*)?blockage|블로키지).*(?:회피|피해|피하|고려|반영)/i.test(t) ? { respectBlockages: true } : {}),
      ...(kind ? { kind } : {}),
      ...(edges.length ? { edges } : {}),
    })
    return true
  }
  if (/(정렬|align)/i.test(t) && /(왼쪽|오른쪽|위|아래|중앙|수평|수직|left|right|top|bottom|center)/i.test(t)) {
    if (/sram/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'sram' })
    else if (/bist/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'bist' })
    const edge =
      /(왼쪽|left)/i.test(t) ? 'left'
      : /(오른쪽|right)/i.test(t) ? 'right'
      : /(위|상단|top)/i.test(t) ? 'top'
      : /(아래|하단|bottom)/i.test(t) ? 'bottom'
      : /(세로\s*중앙|vcenter)/i.test(t) ? 'vcenter'
      : 'hcenter'
    actions.push({ type: 'sandbox.align', edge })
    return true
  }
  if (/(간격|stack|나열|줄세워)/i.test(t) && /(매크로|sram|선택|x축|y축|가로|세로)/i.test(t)) {
    if (/sram/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'sram' })
    const axis = /(y축|세로|수직|\by\b)/i.test(t) ? 'y' : 'x'
    const gap = extractFirstNumber(t)
    actions.push({ type: 'sandbox.stack', axis, ...(gap !== null ? { gapUm: gap } : {}) })
    return true
  }
  if (/(90도\s*회전|180도\s*회전|회전|rotate|좌우\s*반전|상하\s*반전|flip)/i.test(t)) {
    const op = /(좌우|flip_?x|\bmy\b)/i.test(t)
      ? 'flip_x'
      : /(상하|flip_?y|\bmx\b)/i.test(t)
        ? 'flip_y'
        : /(180도|180|r180)/i.test(t)
          ? 'rotate_180'
          : /(시계\s*방향|시계|\bcw\b|r270)/i.test(t) && !/반시계|ccw/i.test(t)
            ? 'rotate_cw'
            : 'rotate_90'
    actions.push({ type: 'sandbox.orient', op })
    return true
  }
  if (/(매크로|sram).*(선택|select)/i.test(t)) {
    if (/sram/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'sram' })
    else if (/전체|모두|all/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'all' })
    else {
      const q = extractQuotedOrIdentifier(t, /(매크로|선택|select|다|전부|해줘|해)/gi)
      if (q) actions.push({ type: 'sandbox.select_macros', patterns: [q] })
    }
    return true
  }

  // 10. CMU Bounds (Scope B)
  if (/(바운드|bound)/i.test(t)) {
    if (/(이탈\s*(?:확인|조회|현황|분석)|oob)/i.test(t)) {
      queries.push({ type: 'query.bounds_oob' })
      actions.push({ type: 'bound.toggle_violations', enabled: true })
      actions.push({ type: 'view.set_layers', layers: { bounds: true } })
      return true
    }
    if (/(이탈\s*강조|violation)/i.test(t)) {
      actions.push({ type: 'bound.toggle_violations', enabled: !/(꺼|끄기|해제|off)/i.test(t) })
      return true
    }
    const name = extractQuotedOrIdentifier(t, /(바운드|bound|확대|이동|포커스|삭제|지워|색칠|대상|켜|꺼|보여|해줘)/gi)
    if (name && /(확대|이동|포커스|focus|zoom)/i.test(t)) {
      actions.push({ type: 'bound.focus', nameOrId: name })
      return true
    }
    if (name && /(삭제|지워|remove|delete)/i.test(t)) {
      actions.push({ type: 'bound.remove', nameOrId: name })
      return true
    }
    if (name && /(색칠|강조|대상|highlight)/i.test(t)) {
      actions.push({ type: 'bound.highlight_targets', nameOrId: name })
      return true
    }
    actions.push({ type: 'view.set_layers', layers: { bounds: !/(꺼|끄기|숨|off)/i.test(t) } })
    return true
  }

  // 11. Review / Checklist / Proposal / Confluence (Scope B — Tier 2 Guarded!)
  if (/(리뷰|체크리스트).*(저장|save)/i.test(t)) {
    actions.push({ type: 'review.save' })
    return true
  }
  if (/(배치\s*제안|proposal).*(저장|save)/i.test(t)) {
    const title = t.match(/['"`]([^'"`]{1,80})['"`]/)?.[1] || i18n.t('AI 배치 제안 {{value}}', { value: new Date().toLocaleTimeString(i18n.language, { hour12: false }) })
    actions.push({ type: 'proposal.save', title })
    return true
  }
  if (/(confluence|컨플루언스)/i.test(t)) {
    actions.push({ type: 'confluence.open' })
    return true
  }
  if (/(체크리스트|리뷰\s*탭|review\s*tab)/i.test(t)) {
    const stepNum = extractFirstNumber(t)
    if (stepNum !== null && stepNum >= 1 && stepNum <= 20) {
      actions.push({ type: 'review.select_step', stepIndex: Math.trunc(stepNum) })
    } else if (/(요약|summary)/i.test(t)) {
      actions.push({ type: 'review.select_step', summary: true })
    } else {
      actions.push({ type: 'ui.set_inspector_tab', tab: 'review' })
    }
    return true
  }

  // 12. Rulers
  if (/(룰러|ruler|자\b)/i.test(t)) {
    if (/(초기화|지워|삭제|clear)/i.test(t)) {
      actions.push({ type: 'ruler.clear' })
      return true
    }
    if (/(꺼|끄기|해제|off)/i.test(t)) {
      actions.push({ type: 'tool.set', tool: 'inspect' })
      return true
    }
    actions.push({ type: 'tool.set', tool: 'ruler' })
    return true
  }

  // 12b. STD Utilization Region Probe tool
  if (/(영역\s*util|util\s*측정|std\s*util|utilization\s*(측정|도구|프로브|roi))/i.test(t)) {
    if (/(초기화|지워|삭제|clear)/i.test(t)) {
      actions.push({ type: 'util.clear_probes' })
      return true
    }
    if (/(꺼|끄기|해제|닫|off)/i.test(t)) {
      actions.push({ type: 'tool.set', tool: 'inspect' })
      actions.push({ type: 'util.inspect_instance', enabled: false })
      return true
    }
    if (/(사각형.*초기화|사각.*되돌|reset.*rect)/i.test(t)) {
      actions.push({ type: 'util.edit_probe', op: 'reset_rect' })
      return true
    }
    if (/(l자|깎|노치|notch)/i.test(t)) {
      const corner = /(좌상|nw|왼쪽\s*위)/i.test(t)
        ? 'nw'
        : /(우하|se|오른쪽\s*아래)/i.test(t)
          ? 'se'
          : /(좌하|sw|왼쪽\s*아래)/i.test(t)
            ? 'sw'
            : 'ne'
      actions.push({ type: 'util.edit_probe', op: 'carve_corner', corner })
      return true
    }
    if (/(도구|켜|열어|모드|직접|그리|네모|사각|다각형|polygon|폴리곤)/i.test(t)) {
      actions.push({ type: 'tool.set', tool: 'util' })
      return true
    }
    queries.push({ type: 'query.region_utilization' })
    return true
  }

  // 13. BIST / AHB / Color mode
  if (/\bbist\b/i.test(t)) {
    const off = /(꺼|끄기|해제|off|기본|kind)/i.test(t)
    actions.push({ type: 'view.set_color_by', colorBy: off ? 'kind' : 'bist' })
    return true
  }
  if (/\bahb\b/i.test(t)) {
    actions.push({ type: 'view.set_ahb_highlight', enabled: !/(꺼|끄기|해제|off)/i.test(t) })
    return true
  }

  // 13b. Placement Blockages: remove / restore / query
  if (/(블로키지|blockage)/i.test(t)) {
    const blkKind: BlockageKind | undefined =
      /(soft|소프트)/i.test(t) ? 'soft_blockage'
        : /(partial|파셜|부분)/i.test(t) ? 'partial_blockage'
          : /(hard|하드)/i.test(t) ? 'blockage'
            : undefined
    const isAllWord = /(모두|전체|전부|다\s*지|다\s*제거|다\s*삭제|\ball\b|\*)/i.test(t)
    if (/(제거|삭제|지워|없애|clear|remove|delete)/i.test(t)) {
      const q = isAllWord
        ? 'all'
        : (extractQuotedOrIdentifier(t, /(블로키지|blockages?|soft|hard|partial|소프트|하드|파셜|제거|삭제|지워|없애|clear|remove|delete|모두|전체|전부|해줘|해)/gi) || 'all')
      actions.push({ type: 'blockage.remove', target: q, ...(blkKind ? { kind: blkKind } : {}) })
      return true
    }
    if (/(복원|되돌|원복|restore)/i.test(t)) {
      const q = isAllWord
        ? 'all'
        : (extractQuotedOrIdentifier(t, /(블로키지|blockages?|def|soft|hard|partial|소프트|하드|파셜|복원|되돌|원복|restore|모두|전체|전부|해줘|해)/gi) || 'all')
      actions.push({ type: 'blockage.restore', target: q, ...(blkKind ? { kind: blkKind } : {}) })
      return true
    }
    if (/(조회|목록|찾아|검색|list|query)/i.test(t) && !/(켜|끄기|꺼|숨|보여|표시)/i.test(t)) {
      queries.push({ type: 'query.blockages' })
      return true
    }
  }

  // 14. Layer toggles
  const layerMap: [RegExp, CanvasLayerKey][] = [
    [/(핀\s*라벨|포트\s*라벨|pin\s*label)/i, 'pinLabels'],
    [/(io\s*핀|포트|io\s*pin|\bpins?\b)/i, 'pins'],
    [/(헤일로|halo|keepout|블로키지|blockage)/i, 'halo'],
    [/(노치|notch|pin\s*1)/i, 'notches'],
    [/(매크로\s*라벨|라벨|label)/i, 'labels'],
    [/(셀\s*윤곽|cell\s*outline)/i, 'cellOutline'],
    [/(고스트|diff\s*overlay|비교\s*윤곽)/i, 'diffOverlay'],
    [/(리뷰\s*핀|review\s*pin)/i, 'reviewPins'],
  ]
  for (const [re, key] of layerMap) {
    if (re.test(t) && /(켜|끄기|꺼|숨|보여|표시|on|off|show|hide)/i.test(t)) {
      const enabled = !/(꺼|끄기|숨|off|hide)/i.test(t)
      actions.push({ type: 'view.set_layers', layers: { [key]: enabled } })
      return true
    }
  }

  // 15. Unified coloring: all modules / clear / module highlight / search
  const explicitFillStyle: 'outline' | 'fill' | undefined =
    /(윤곽선만|테두리만|외곽선만|윤곽만|outline\s*only|\boutline\b)/i.test(t) ? 'outline'
      : /(안까지|내부까지|속까지|안쪽까지|꽉\s*채워|채워\s*칠|전체\s*채워|내부\s*채우|solid\s*fill|\bfill\b)/i.test(t) ? 'fill'
        : undefined
  if (/(모듈|인스턴스|instance|hier).*(전체\s*색칠|다\s*색칠|color\s*all)/i.test(t)) {
    actions.push({ type: 'color.apply', target: 'all_modules', ...(explicitFillStyle ? { fillStyle: explicitFillStyle } : {}) })
    return true
  }
  if (/(모듈|인스턴스|색칠|페인트|paint).*(초기화|해제|지워|clear|꺼)/i.test(t)) {
    actions.push({ type: 'color.clear', scope: 'all' })
    return true
  }
  if (/(모듈|인스턴스|계층|module|hier)/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(모듈|인스턴스|계층|module|hier|색칠|강조|확대|찾아|조회|검색|보여|그룹|윤곽선만|테두리만|외곽선만|안까지|내부까지|속까지|채워|해줘|해)/gi)
    if (/(조회|찾아|검색|목록|list|query)/i.test(t) && !/(색칠|확대)/i.test(t)) {
      queries.push({ type: 'query.modules', ...(q ? { pattern: q } : {}), limit: 15 })
      return true
    }
    if (q) {
      if (/(확대|줌|이동|focus|zoom)/i.test(t)) {
        actions.push({ type: 'camera.focus_module', query: q, highlight: true })
      } else {
        actions.push({
          type: 'color.apply',
          target: 'auto',
          patterns: [q],
          ...(explicitFillStyle ? { fillStyle: explicitFillStyle } : {}),
          focusFirst: /(포커스|보여)/i.test(t),
        })
      }
      return true
    }
  }

  // 16. Macros / SRAM highlight, query, or focus
  if (/(매크로|macro|sram|메모리|hard\s*ip)/i.test(t)) {
    const sideMatch: SpatialSide | undefined =
      /(좌상단|좌상|왼쪽\s*위|top[\s_-]*left|\bnw\b)/i.test(t) ? 'top_left'
        : /(우상단|우상|오른쪽\s*위|top[\s_-]*right|\bne\b)/i.test(t) ? 'top_right'
          : /(좌하단|좌하|왼쪽\s*아래|bottom[\s_-]*left|\bsw\b)/i.test(t) ? 'bottom_left'
            : /(우하단|우하|오른쪽\s*아래|bottom[\s_-]*right|\bse\b)/i.test(t) ? 'bottom_right'
              : /(왼쪽|좌측|좌반|left)/i.test(t) ? 'left'
                : /(오른쪽|우측|우반|right)/i.test(t) ? 'right'
                  : /(위쪽|상단|상반|\btop\b)/i.test(t) ? 'top'
                    : /(아래쪽|하단|하반|\bbottom\b)/i.test(t) ? 'bottom'
                      : undefined
    const macroKind: MacroHighlightKind | undefined =
      /(sram|메모리)/i.test(t) ? 'sram'
        : /(hard\s*ip)/i.test(t) ? 'macro'
          : undefined
    if (/(색칠|칠해|칠하|강조|하이라이트|highlight|color|paint)/i.test(t)) {
      const colorMap: [RegExp, string][] = [
        [/(빨간|빨강|적색|\bred\b)/i, '#ef4444'],
        [/(파란|파랑|청색|\bblue\b)/i, '#2563eb'],
        [/(초록|녹색|\bgreen\b)/i, '#16a34a'],
        [/(주황|오렌지|\borange\b)/i, '#ea580c'],
        [/(보라|자주|\bpurple\b|\bviolet\b)/i, '#7c3aed'],
        [/(노란|노랑|\byellow\b|\bamber\b)/i, '#d97706'],
        [/(청록|하늘|\bcyan\b|\bteal\b)/i, '#0891b2'],
        [/(분홍|핑크|\bpink\b)/i, '#db2777'],
      ]
      const pickedColor = colorMap.find(([re]) => re.test(t))?.[1]
      const q = extractQuotedOrIdentifier(
        t,
        /(가운데|기준|왼쪽|오른쪽|좌측|우측|위쪽|아래쪽|상단|하단|좌상단|우상단|좌하단|우하단|left|right|top|bottom|매크로|macros?|srams?|메모리|hard|ip|들을|들의|들|을|를|만|전부|전체|모두|색칠|칠해|칠하|강조|하이라이트|highlight|color|paint|빨간|빨강|파란|파랑|초록|녹색|주황|보라|노란|청록|분홍|red|blue|green|orange|purple|violet|yellow|amber|cyan|teal|pink|색으로|색|윤곽선만|윤곽선|테두리만|테두리|외곽선만|안까지|내부까지|속까지|채워|fill|outline|해줘|해)/gi,
      )
      const groupLabel = [
        sideMatch ? SPATIAL_SIDE_KO_LABEL[sideMatch] : '',
        macroKind === 'sram' ? 'SRAM' : i18n.t('매크로'),
        q || '',
      ].filter(Boolean).join(' ')
      actions.push({
        type: 'color.apply',
        target: macroKind || 'macro',
        ...(sideMatch ? { side: sideMatch } : {}),
        ...(q ? { patterns: [q] } : {}),
        ...(pickedColor ? { color: pickedColor } : {}),
        ...(explicitFillStyle ? { fillStyle: explicitFillStyle } : {}),
        ...(groupLabel ? { groupName: groupLabel } : {}),
      })
      return true
    }
    const q = extractQuotedOrIdentifier(t, /(가운데|기준|왼쪽|오른쪽|좌측|우측|위쪽|아래쪽|상단|하단|매크로|macro|sram|메모리|찾아|조회|검색|확대|이동|포커스|보여|목록|해줘|해)/gi)
    if (/(조회|찾아|검색|목록|list|query)/i.test(t) && !/(확대|줌|이동)/i.test(t)) {
      queries.push({
        type: 'query.macros',
        ...(q && q.toLowerCase() !== 'sram' ? { pattern: q } : {}),
        ...(macroKind ? { kind: macroKind } : {}),
        ...(sideMatch ? { side: sideMatch } : {}),
        limit: 40,
      })
      return true
    }
    if (q) {
      actions.push({ type: 'camera.focus_macro', query: q, select: true })
      return true
    }
  }

  // 17. Camera: fit / zoom / coordinate jump
  if (/(화면\s*맞춤|전체\s*보기|원래\s*크기|fit\b|줌\s*초기화|reset\s*zoom)/i.test(t)) {
    actions.push({ type: 'camera.fit' })
    return true
  }
  const coordMatch = t.match(/(?:좌표|coord|point|이동|가줘)?\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*(?:um|µm)?/i)
  if (coordMatch && /(좌표|coord|point|이동|줌|확대|가줘)/i.test(t)) {
    actions.push({ type: 'camera.focus_point', x: Number(coordMatch[1]), y: Number(coordMatch[2]), minZoom: 2.5 })
    return true
  }
  const zoomMatch = t.match(/(?:줌|zoom)\s*(\d+(?:\.\d+)?)\s*(%|배|x)?|(\d+(?:\.\d+)?)\s*(?:배|x)\s*(?:확대|줌)/i)
  if (zoomMatch) {
    const num = Number(zoomMatch[1] || zoomMatch[3])
    const unit = zoomMatch[2] || ''
    const z = unit === '%' || num > 30 ? num / 100 : num
    actions.push({ type: 'camera.pan_zoom', zoom: Math.max(0.5, Math.min(64, z)) })
    return true
  }

  // 18. Inspector tabs (metrics / layout)
  if (/(area|면적|지표|metrics|메트릭)/i.test(t)) {
    if (/(조회|찾아|목록|query)/i.test(t)) queries.push({ type: 'query.metrics', limit: 15 })
    actions.push({ type: 'ui.set_inspector_tab', tab: 'metrics' })
    return true
  }
  if (/(hard\s*macro|레이아웃\s*탭|기본\s*탭)/i.test(t)) {
    actions.push({ type: 'ui.set_inspector_tab', tab: 'layout' })
    return true
  }

  // 19. Region capture tool & Snapshot capture
  if (/(영역\s*캡처|사각형\s*캡처|캡처\s*(도구|모드)|스닙|snip|capture\s*(tool|mode))/i.test(t) && !/(전체|화면\s*복사|클립보드\s*복사)/i.test(t)) {
    actions.push({ type: 'tool.set', tool: 'capture' })
    return true
  }
  if (/(스냅샷|캡처|스크린샷|capture|screenshot)/i.test(t)) {
    const wantsClipboard = /(클립보드|복사|clipboard|copy)/i.test(t)
    actions.push({ type: 'capture.snapshot', ...(wantsClipboard ? { copyToClipboard: true } : {}) })
    return true
  }

  // 19b. Share link copy
  if (/(공유\s*링크|화면\s*링크|링크\s*(복사|공유|생성|만들)|share\s*link|copy\s*link|permalink)/i.test(t)) {
    actions.push({ type: 'view.copy_share_link' })
    return true
  }

  // 20. Preset apply
  if (/(프리셋|preset)/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(프리셋|preset|적용|불러와|열어|해줘)/gi)
    if (q) {
      actions.push({ type: 'preset.apply', name: q })
      return true
    }
  }

  // 21. Direct identifier fallback (e.g. user typed "u_cpu 확대" or "u_sram_0")
  if (/(확대|줌|이동|포커스|색칠|focus|zoom)/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(확대|줌인|줌|이동|포커스|색칠|보여|focus|zoom|해줘|해)/gi)
    if (q) {
      const pane = resolveTargetPanes(host)[0]
      if (pane?.scene) {
        const macroHit = findMatchingMacros(getEffectiveMacrosForPane(host, pane), q)
        if (macroHit.length) {
          actions.push({ type: 'camera.focus_macro', query: q, select: true })
          return true
        }
        const modHit = findMatchingModulePaths(pane, [q])
        if (modHit.length) {
          actions.push({ type: 'camera.focus_module', query: q, highlight: true })
          return true
        }
      }
    }
  }

  return false
}

function detectLocalUnsupportedRequest(text: string): FloorplanAiPlanEnvelope | null {
  if (/(실제\s*(?:라우팅|배치|pnr)|innovus\s*실행|fc\s*실행|fusion\s*compiler\s*실행|auto\s*route|run\s*(?:pnr|route|place))/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: i18n.t('Floorplan Review 뷰어는 읽기·검토·배치 초안 도구이므로 실제 PnR(Innovus/FC) 라우팅이나 배치를 직접 실행할 수 없습니다.'),
      unsupported: {
        reasonCode: 'external_tool_required',
        missingRequirement: i18n.t('실제 배치·라우팅 실행은 VWP의 Innovus / Fusion Compiler에서 수행해야 합니다.'),
        alternatives: [
          { label: i18n.t('Sandbox에서 SRAM 배치 초안 만들기'), prompt: 'SRAM 매크로 선택' },
          { label: i18n.t('Routing 혼잡 핫스팟 확인'), prompt: 'routing congestion 제일 심한 곳 확대' },
        ],
      },
    }
  }
  if (/(버퍼\s*삽입|netlist\s*수정|네트리스트\s*수정|eco\s*실행|타이밍\s*재계산|ir\s*drop|em\s*해석|lvs\s*검사|drc\s*signoff)/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: i18n.t('네트리스트/ECO 수정, Signoff DRC/LVS, IR Drop·EM 해석이나 정적 타이밍 재계산은 이 뷰어에서 수행할 수 없습니다.'),
      unsupported: {
        reasonCode: 'capability_not_supported',
        missingRequirement: i18n.t('외부 Signoff/STA 도구(PrimeTime, RedHawk, Calibre 등) 영역의 작업입니다.'),
        alternatives: [
          { label: i18n.t('Sandbox 매크로 겹침/이탈 점검'), prompt: '샌드박스 DRC 점검해줘' },
          { label: i18n.t('CTS 최악 Skew Sink 확인'), prompt: 'CTS skew 제일 큰 sink 찾아서 줌인해줘' },
        ],
      },
    }
  }
  if (/(원본\s*(?:def|lef)|def\s*(?:파일\s*)?다운로드|lef\s*다운로드|netlist\s*다운로드)/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: i18n.t('보안·저장 경계 정책상 원본 DEF/LEF 파일이나 네트리스트는 OA 웹에서 다운로드하거나 AI에 제공할 수 없습니다.'),
      unsupported: {
        reasonCode: 'out_of_scope',
        missingRequirement: i18n.t('원본 CAD 파일(DEF/LEF)은 VWP 내부에만 보관됩니다.'),
        alternatives: [
          { label: i18n.t('현재 도면 스냅샷 캡처'), prompt: '화면 스냅샷 캡처해줘' },
          { label: i18n.t('컨텍스트 요약 보기'), prompt: '/context' },
        ],
      },
    }
  }
  if (/(confluence|컨플루언스).*(수정|편집|삭제|덮어쓰|update|delete|edit)/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: i18n.t('Confluence 연동은 안전 정책상 신규 페이지 생성(Create-Only)만 지원하며 기존 페이지 수정·삭제는 불가능합니다.'),
      unsupported: {
        reasonCode: 'capability_not_supported',
        missingRequirement: i18n.t('Confluence 기존 페이지 수정/삭제는 정책상 차단되어 있습니다.'),
        alternatives: [
          { label: i18n.t('Confluence 신규 게시 창 열기'), prompt: 'Confluence 열기' },
        ],
      },
    }
  }
  return null
}

function detectLocalClarification(text: string, host: FloorplanCommandHost): FloorplanAiPlanEnvelope | null {
  const t = text.trim()

  // 1. Ambiguous "매크로 이동해줘" without dx/dy/coordinates
  if (/(매크로|sram).*(이동|옮겨|move)/i.test(t) && !/(-?\d+(?:\.\d+)?)/.test(t)) {
    return {
      mode: 'clarify',
      reply: i18n.t('매크로를 어느 방향으로 얼마나 이동할지 알려주세요.'),
      clarification: {
        question: i18n.t('이동 방향과 거리(µm) 또는 정렬 방식을 선택해 주세요.'),
        reason: 'missing_parameter',
        options: [
          { label: i18n.t('선택 매크로 왼쪽 정렬'), value: '선택 매크로 왼쪽 정렬', action: { type: 'sandbox.align', edge: 'left' } },
          { label: i18n.t('선택 매크로 오른쪽 +20µm 이동'), value: '오른쪽으로 20um 이동', action: { type: 'sandbox.move', dx: 20, dy: 0 } },
          { label: i18n.t('선택 매크로 위쪽 +20µm 이동'), value: '위쪽으로 20um 이동', action: { type: 'sandbox.move', dx: 0, dy: 20 } },
          { label: i18n.t('X축 15µm 간격 나열'), value: 'X축 15um 간격 배치', action: { type: 'sandbox.stack', axis: 'x', gapUm: 15 } },
        ],
        allowFreeText: true,
      },
    }
  }

  // 2. Ambiguous step switch / compare without specifying which step
  const hasExplicitStep = /\b(syn|init_floorplan|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2}|prev|이전|직전)\b/i.test(t)
  if (!hasExplicitStep && /(스텝|step|단계).*(바꿔|전환|이동|비교)/i.test(t)) {
    const siblings = (host.detail?.sibling_steps || []).filter(s => s.id !== host.selectedFpId)
    if (siblings.length >= 2) {
      const isCompare = /(비교|compare)/i.test(t)
      const options: FloorplanClarificationOption[] = siblings.slice(0, 5).map(s => {
        const label = (s.step || s.fp_ver).toUpperCase()
        return {
          label: isCompare ? i18n.t('{{label}} 스텝과 비교', { label }) : i18n.t('{{label}} 스텝으로 이동', { label }),
          value: isCompare ? i18n.t('{{label}} 스텝 비교', { label }) : i18n.t('{{label}} 스텝으로 이동', { label }),
          action: isCompare
            ? { type: 'scope.set_compare', fpId: s.id }
            : { type: 'scope.switch_step', fpId: s.id },
        }
      })
      return {
        mode: 'clarify',
        reply: isCompare ? i18n.t('비교할 대상 스텝을 선택해 주세요.') : i18n.t('전환할 대상 스텝을 선택해 주세요.'),
        clarification: {
          question: isCompare ? i18n.t('어느 스텝과 비교할까요?') : i18n.t('어느 스텝으로 전환할까요?'),
          reason: 'missing_parameter',
          options,
          allowFreeText: true,
        },
      }
    }
  }

  // 3. Ambiguous module/macro focus when multiple distinct candidates match a short generic token
  if (/^(?:['"`]?[a-zA-Z0-9_*/-]+['"`]?\s*)?(?:모듈|매크로)?\s*['"`]?[a-zA-Z0-9_*/-]{2,40}['"`]?\s*(?:확대|줌인|줌|포커스|focus|zoom)\s*(?:해줘|해)?$/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(모듈|매크로|확대|줌인|줌|포커스|focus|zoom|해줘|해)/gi)
    const pane = resolveTargetPanes(host)[0]
    if (q && pane?.scene && !/(화면|전체|핫스팟|혼잡|밀도|lvt|skew|sink|cts)/i.test(t)) {
      const macros = findMatchingMacros(getEffectiveMacrosForPane(host, pane), q)
      const mods = findMatchingModulePaths(pane, [q])
      const exactMacro = macros.find(m => m.inst_name.toLowerCase() === q.toLowerCase())
      const exactMod = mods.find(m => m.path.toLowerCase() === q.toLowerCase())
      if (!exactMacro && !exactMod) {
        const candidates: FloorplanClarificationOption[] = []
        for (const m of mods.slice(0, 4)) {
          candidates.push({
            label: i18n.t('모듈 {{path}} ({{cellCount}} cells)', { path: m.path, cellCount: m.cellCount.toLocaleString() }),
            value: `모듈 '${m.path}' 확대`,
            action: { type: 'camera.focus_module', query: m.path, highlight: true },
          })
        }
        for (const m of macros.slice(0, Math.max(0, 5 - candidates.length))) {
          candidates.push({
            label: i18n.t('매크로 {{instName}} ({{kind}})', { instName: m.inst_name, kind: m.kind }),
            value: `매크로 '${m.inst_name}' 확대`,
            action: { type: 'camera.focus_macro', query: m.inst_name, select: true },
          })
        }
        if (candidates.length >= 2) {
          if (mods.length >= 2) {
            candidates.push({
              label: i18n.t('일치 모듈 전체 색칠 ({{count}}개)', { count: Math.min(mods.length, 16) }),
              value: `모듈 '${q}' 색칠`,
              action: { type: 'color.apply', target: 'module', patterns: [q], focusFirst: true },
            })
          }
          return {
            mode: 'clarify',
            reply: i18n.t('\'{{value}}\'와 일치하는 후보가 {{count}}개 있습니다. 어느 대상을 확대할까요?', { value: q, count: mods.length + macros.length }),
            clarification: {
              question: i18n.t('\'{{value}}\' 검색 결과 중 확대할 대상을 선택해 주세요.', { value: q }),
              reason: 'ambiguous_target',
              options: candidates.slice(0, 6),
              allowFreeText: true,
            },
          }
        }
      }
    }
  }

  return null
}

function extractSharedCompareOverlay(t: string): Partial<ComparePaneSpec> {
  const out: Partial<ComparePaneSpec> = {}
  const pctMatch = t.match(/(\d{1,3})\s*%/)
  const pct = pctMatch ? Number(pctMatch[1]) : undefined

  if (/(routing|라우팅|배선|congestion|혼잡|(?<![a-zA-Z0-9_])m\d+(?![a-zA-Z0-9_]))/i.test(t)) {
    out.densityMap = 'routing_density'
    const layer = extractRoutingLayerToken(t)
    if (layer) out.routingLayer = layer
    if (pct !== undefined) out.routingMinPct = pct
  } else if (/(lvt|vth|(?<![a-zA-Z])vt(?![a-zA-Z]))/i.test(t)) {
    out.densityMap = 'vt_ratio'
    if (pct !== undefined) out.vtMinLvtPct = pct
  } else if (/(cell\s*밀도|셀\s*밀도|cell\s*density|밀도|density|cell_fc|히트맵|heatmap)/i.test(t)) {
    out.densityMap = 'cell_fc'
  } else if (/(cts\s*(?:오버레이|뷰|스큐|레이턴시|컬러|비교|서브트리|분기)|스큐|skew|레이턴시|latency|클럭\s*트리|서브트리|subtree)/i.test(t)) {
    out.ctsEnabled = true
    if (/(skew|스큐)/i.test(t)) out.ctsColorBy = 'skew'
    else if (/(latency|레이턴시)/i.test(t)) out.ctsColorBy = 'latency'
    else if (/(subtree|서브트리|branch|분기)/i.test(t)) out.ctsColorBy = 'subtree'
    else if (/(icg|게이팅)/i.test(t)) out.ctsColorBy = 'icg'
    else if (/(depth|레벨|깊이)/i.test(t)) out.ctsColorBy = 'depth'
  }

  if (/\bbist\b/i.test(t)) {
    out.colorBy = 'bist'
  }
  return out
}

function detectLocalSplitCompare(text: string, host: FloorplanCommandHost): FloorplanAiPlanEnvelope | null {
  const t = text.trim()
  const hasSplitKeyword = /(스플릿|분할|나눠|나누어|나란히|split|side\s*by\s*side|4분할|3분할|2분할|그리드|grid)/i.test(t)
  const hasCompareKeyword = /(비교|compare|같이\s*보|함께\s*보|띄워|열어)/i.test(t)
  if (!hasSplitKeyword && !hasCompareKeyword) return null
  if (/(분할\s*해제|스플릿\s*해제|unsplit|단일\s*창)/i.test(t)) return null

  const stepRe = /(?<![a-zA-Z0-9_])(init_floorplan|chip_finish|route_opt|floorplan|place|cts|route|syn|eco[\s_-]?\d{1,3}번?)(?![a-zA-Z0-9_])/gi
  const rawTokens: string[] = []
  const seenKeys = new Set<string>()
  for (const m of t.matchAll(stepRe)) {
    const raw = m[1].trim()
    const key = normalizeStepQuery(raw).alias
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      rawTokens.push(raw)
    }
  }

  // Support "현재와 eco17 좌우 스플릿 비교" (1 explicit token + current)
  if (rawTokens.length === 1 && hasSplitKeyword && /(현재|지금|current)/i.test(t)) {
    rawTokens.unshift('current')
  }

  if (rawTokens.length < 2) return null

  const pickedTokens = rawTokens.slice(0, 4)
  const layout: CompareLayoutMode =
    pickedTokens.length >= 4 || /(4분할|2x2|2×2|그리드|grid)/i.test(t)
      ? 'grid'
      : /(상하|위아래|수직\s*분할|가로\s*선|\bcol\b)/i.test(t)
        ? 'col'
        : 'row'
  const sharedView = extractSharedCompareOverlay(t)

  const resolvedList = pickedTokens.map(tok => ({
    raw: tok,
    hit: resolveVersionByStepOrId(host, tok),
  }))
  const missing = resolvedList.filter(r => !r.hit)

  if (missing.length > 0) {
    // Collect actual available DB versions in this workspace for a helpful clarify card
    const availMap = new Map<string, { id: string; label: string; fpVer: string }>()
    for (const v of host.versions) {
      availMap.set(v.id, { id: v.id, label: formatVersionLabel(v), fpVer: v.fp_ver })
    }
    for (const s of host.detail?.sibling_steps || []) {
      if (!availMap.has(s.id)) {
        availMap.set(s.id, { id: s.id, label: (s.step || s.fp_ver).toUpperCase(), fpVer: s.fp_ver })
      }
    }
    const avail = Array.from(availMap.values())
    const foundFirst = resolvedList.find(r => r.hit)?.hit || null
    const options: FloorplanClarificationOption[] = []

    if (foundFirst && avail.length >= 2) {
      for (const cand of avail) {
        if (cand.id === foundFirst.id) continue
        if (options.length >= 6) break
        const pairSpecs: ComparePaneSpec[] = [
          { fpId: foundFirst.id, ...sharedView },
          { fpId: cand.id, ...sharedView },
        ]
        options.push({
          label: i18n.t('{{label}} vs {{label2}} ({{fpVer}}) 비교', { label: foundFirst.label, label2: cand.label, fpVer: cand.fpVer }),
          value: `좌우 분할해서 ${foundFirst.label}과 ${cand.label} 비교해줘`,
          action: { type: 'split.compare', layout: layout === 'grid' ? 'row' : layout, cameraSync: true, panes: pairSpecs },
        })
      }
    } else if (avail.length >= 2) {
      // Offer adjacent pairs of real versions
      for (let i = 0; i < avail.length - 1 && options.length < 6; i++) {
        const a = avail[i]
        const b = avail[i + 1]
        options.push({
          label: i18n.t('{{label}} vs {{label2}} 비교', { label: a.label, label2: b.label }),
          value: `좌우 분할해서 ${a.label}과 ${b.label} 비교해줘`,
          action: {
            type: 'split.compare',
            layout: 'row',
            cameraSync: true,
            panes: [
              { fpId: a.id, ...sharedView },
              { fpId: b.id, ...sharedView },
            ],
          },
        })
      }
    }

    const availSummary = avail.length
      ? i18n.t('현재 블록 DB 버전: {{avail}}', { avail: avail.slice(0, 10).map(a => `${a.label}(${a.fpVer})`).join(', ') })
      : i18n.t('현재 블록에 비교 가능한 다른 DB 버전이 없습니다.')

    return {
      mode: 'clarify',
      reply: i18n.t('요청하신 \'{{missing}}\' 버전을 현재 블록 DB에서 찾지 못했습니다. {{availSummary}}', { missing: missing.map(m => m.raw).join(', '), availSummary }),
      clarification: {
        question: i18n.t('실제 등록된 버전 중 비교할 대상을 선택해 주세요.'),
        reason: 'ambiguous_target',
        options,
        allowFreeText: true,
      },
    }
  }

  const panes: ComparePaneSpec[] = resolvedList.map(r => ({
    fpId: r.hit!.id,
    ...sharedView,
  }))
  const layoutText = layout === 'col' ? i18n.t('상하') : layout === 'grid' ? i18n.t('2×2 그리드') : i18n.t('좌우')
  const viewText = sharedView.ctsEnabled
    ? i18n.t('CTS 오버레이')
    : sharedView.densityMap === 'cell_fc'
      ? i18n.t('Cell Density 히트맵')
      : sharedView.densityMap === 'vt_ratio'
        ? i18n.t('LVT/Vth 히트맵')
        : sharedView.densityMap === 'routing_density'
          ? i18n.t('Routing({{routingLayer}}) 히트맵', { routingLayer: sharedView.routingLayer || 'All' })
          : ''

  return {
    mode: 'execute',
    reply: i18n.t('{{resolvedList}}를 {{layoutText}} {{count}}분할로 열고{{viewText}} 카메라 동기화로 비교합니다.', { resolvedList: resolvedList.map(r => r.hit!.label).join(' vs '), layoutText, count: panes.length, viewText: viewText ? ` ${i18n.t('양쪽 창에 {{viewText}}를 적용해', { viewText })}` : '' }),
    actions: [
      {
        type: 'split.compare',
        layout,
        cameraSync: true,
        panes,
      },
    ],
  }
}

function detectLocalPackGrid(text: string, host: FloorplanCommandHost): FloorplanAiPlanEnvelope | null {
  const t = text.trim()
  const hasPackVerb = /(쌓아|쌓기|쌓고|배치|정렬|몰아|모아|pack|grid|배열|줄세워)/i.test(t)
  if (!hasPackVerb) return null
  // Dataflow placement picks the walls itself; the tier count is only its upper bound.
  if (/(flyline|플라이라인|data\s*-?\s*flow|데이터\s*(?:플로우|흐름))/i.test(t)) return null

  const hasTierSpec = /(\d+)\s*(?:단|열|행|줄|층|tiers?|cols?|rows?)/i.test(t)
  const hasCornerSpec = /(구석|코너|모서리|좌하단?|좌상단?|우하단?|우상단?|corner|(?:왼쪽|왼쪾|오른쪽|오른쪾)\s*(?:아래|위|끝|벽|가장자리|구석))/i.test(t)
  if (!hasTierSpec && !hasCornerSpec) return null

  // Extract target wildcard or identifier
  let targetPattern: string | undefined
  const wildMatch = t.match(/['"`]?([a-zA-Z0-9_/-]*[*?][a-zA-Z0-9_*?/-]*)['"`]?/)
  if (wildMatch && wildMatch[1].replace(/[*?]/g, '').length > 0) {
    targetPattern = wildMatch[1]
  } else {
    const quoted = t.match(/['"`]([a-zA-Z0-9_*/-]{2,80})['"`]/)
    if (quoted) {
      targetPattern = quoted[1]
    } else {
      const prefixMatch = t.match(/(?<![a-zA-Z0-9_])([a-zA-Z][a-zA-Z0-9_-]{1,32})\s*(?:memory|메모리|sram|스램|매크로|macro)/i)
      const cand = prefixMatch?.[1]
      if (cand && !/^(all|sram|ram|hard|macro|memory|non|std|cell|subblock)$/i.test(cand)) {
        targetPattern = `*${cand}*`
      }
    }
  }

  const kind: 'all' | 'sram' | 'non_sram' | undefined =
    /(non[-_\s]?sram|일반\s*매크로|ip\s*매크로)/i.test(t)
      ? 'non_sram'
      : /(memory|메모리|sram|스램|\bram\b)/i.test(t)
        ? 'sram'
        : undefined

  // Corner (with typo tolerance like "왼쪾", "오른쪾")
  const leftHit = /(왼쪽|왼쪾|좌측|좌변|좌하단?|좌상단?|\bleft\b)/i.test(t)
  const rightHit = /(오른쪽|오른쪾|우측|우변|우하단?|우상단?|\bright\b)/i.test(t)
  const topHit = /(위쪽|위측|상단|윗|좌상단?|우상단?|\btop\b|(?:왼쪽|왼쪾|오른쪽|오른쪾)\s*위)/i.test(t)
  const bottomHit = /(아래쪽|아래|하단|밑|좌하단?|우하단?|\bbottom\b|(?:왼쪽|왼쪾|오른쪽|오른쪾)\s*아래)/i.test(t)

  let corner: SandboxPackCorner = 'bottom_left'
  if (leftHit && topHit) corner = 'top_left'
  else if (leftHit && bottomHit) corner = 'bottom_left'
  else if (rightHit && topHit) corner = 'top_right'
  else if (rightHit && bottomHit) corner = 'bottom_right'
  else if (leftHit) corner = 'bottom_left'
  else if (rightHit) corner = 'bottom_right'
  else if (topHit) corner = 'top'
  else if (bottomHit) corner = 'bottom'

  let flow: SandboxPackFlow | undefined
  if (/(행\s*우선|가로\s*로\s*쌓|가로\s*배열|row_first)/i.test(t)) flow = 'row_first'
  else if (/(열\s*우선|세로\s*로\s*쌓|세로\s*배열|column_first)/i.test(t)) flow = 'column_first'

  const gapMatch =
    t.match(/(\d+(?:\.\d+)?)\s*(?:um|µm|마이크론)?\s*(?:간격|띄워|띄우|spacing|gap)/i)
    || t.match(/(?:간격|spacing|gap)\s*(\d+(?:\.\d+)?)\s*(?:um|µm)?/i)
  const gapUm = gapMatch ? Math.max(0, Math.min(500, Number(gapMatch[1]))) : undefined

  const tierNums = Array.from(t.matchAll(/(\d+)\s*(?:단|열|행|줄|층|tiers?|cols?|rows?)/gi))
    .map(m => Number(m[1]))
    .filter(n => n >= 1 && n <= 12)
  const maxTierMatch =
    t.match(/(?:최대|부족하면|안\s*되면|넘치면|넘으면|필요하면|최고|up\s*to|max)\s*(?:최대\s*)?(\d+)\s*(?:단|열|행|줄|층|tiers?|cols?|rows?)/i)
    || t.match(/(\d+)\s*(?:단|열|행|줄|층|tiers?)\s*(?:까지|가능|허용|이내)/i)

  const tiers = tierNums[0] ?? 1
  const maxTiers = maxTierMatch
    ? Math.max(tiers, Math.min(12, Number(maxTierMatch[1])))
    : tierNums.length >= 2
      ? Math.max(tiers, Math.min(12, tierNums[1]))
      : tierNums.length === 1
        ? tiers
        : 4

  // If an explicit pattern was given and the loaded scene has ZERO matching macros, clarify with actual SRAM prefixes
  const primary = host.panes.find(p => p.isPrimary)
  if (targetPattern && primary?.scene) {
    const eff = getEffectiveMacrosForPane(host, primary)
    const directHits = findMatchingMacros(eff, targetPattern)
    if (directHits.length === 0) {
      const srams = eff.filter(m => m.kind === 'sram')
      const sampleMasters = Array.from(new Set(srams.map(m => m.master).filter(Boolean))).slice(0, 4)
      const options: FloorplanClarificationOption[] = sampleMasters.map(master => ({
        label: i18n.t('{{master}} ({{count}}개) {{tiers}}단 배치', { master, count: srams.filter(m => m.master === master).length, tiers }),
        value: `*${master}* memory들을 ${corner}에 ${gapUm ?? 15}um 간격 ${tiers}단 배치`,
        action: {
          type: 'sandbox.pack_grid',
          targets: [`*${master}*`],
          kind: 'sram',
          corner,
          ...(flow ? { flow } : {}),
          ...(gapUm !== undefined ? { gapUm } : {}),
          tiers,
          maxTiers,
        },
      }))
      if (srams.length > 0) {
        options.push({
          label: i18n.t('전체 SRAM ({{count}}개) {{tiers}}단 배치', { count: srams.length, tiers }),
          value: `전체 SRAM ${corner}에 ${gapUm ?? 15}um 간격 ${tiers}단 배치`,
          action: {
            type: 'sandbox.pack_grid',
            kind: 'sram',
            corner,
            ...(flow ? { flow } : {}),
            ...(gapUm !== undefined ? { gapUm } : {}),
            tiers,
            maxTiers,
          },
        })
      }
      return {
        mode: 'clarify',
        reply: i18n.t('현재 도면에서 \'{{targetPattern}}\' 패턴과 일치하는 매크로를 찾지 못했습니다. (전체 SRAM {{count}}개)', { targetPattern, count: srams.length }),
        clarification: {
          question: i18n.t('현재 도면에 존재하는 매크로 대상으로 배치할까요?'),
          reason: 'ambiguous_target',
          options: options.slice(0, 6),
          allowFreeText: true,
        },
      }
    }
  }

  const action: FloorplanAction = {
    type: 'sandbox.pack_grid',
    ...(targetPattern ? { targets: [targetPattern] } : {}),
    ...(kind ? { kind } : {}),
    corner,
    ...(flow ? { flow } : {}),
    ...(gapUm !== undefined ? { gapUm } : {}),
    tiers,
    maxTiers,
  }

  const targetDesc = targetPattern || (kind === 'sram' ? i18n.t('SRAM 메모리') : i18n.t('선택 매크로'))
  const tierDesc = maxTiers > tiers ? i18n.t('{{tiers}}단(부족 시 최대 {{maxTiers}}단)', { tiers, maxTiers }) : i18n.t('{{tiersUsed}}단', { tiersUsed: tiers })
  return {
    mode: 'execute',
    reply: i18n.t('{{targetDesc}}를 {{corner}} 구석에 {{gapUm}}µm 간격 · {{tierDesc}}으로 자동 배치합니다 (Sandbox 초안 · Undo 가능).', { targetDesc, corner, gapUm: gapUm ?? 15, tierDesc }),
    actions: [action],
  }
}

export function interpretLocalCommand(
  rawText: string,
  host: FloorplanCommandHost,
  prevClarification?: FloorplanClarification | null,
): LocalInterpretResult {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { envelope: { mode: 'reply', reply: i18n.t('명령을 입력하세요. (`/help`로 예시 보기)') } }
  }

  // Follow-up numeric answer to a previous clarification card ("1", "2번", "#3")
  if (prevClarification?.options?.length) {
    const numPick = trimmed.match(/^#?(\d+)\s*(?:번|번째)?$/)
    if (numPick) {
      const idx = Number(numPick[1]) - 1
      const chosen = prevClarification.options[idx]
      if (chosen) {
        if (chosen.action) {
          return {
            envelope: guardPlanCapabilities(
              {
                mode: 'execute',
                reply: i18n.t('\'{{label}}\' 선택지를 실행합니다.', { label: chosen.label }),
                actions: [chosen.action],
              },
              host,
            ),
          }
        }
        return interpretLocalCommand(chosen.value, host, null)
      }
    }
  }

  // Direct EDA CLI commands: get_cells / get_nets / get_pins
  const edaCliMatch = trimmed.match(/^\/?(get_cells|get_nets|get_pins)\b(.*)$/i)
  if (edaCliMatch) {
    const cmd = edaCliMatch[1].toLowerCase() as 'get_cells' | 'get_nets' | 'get_pins'
    const rest = edaCliMatch[2].trim()
    const tokens = rest ? (rest.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(t => t.replace(/^["']|["']$/g, '')) : []
    const flags: Record<string, string> = {}
    const positional: string[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.startsWith('-') && i + 1 < tokens.length) {
        flags[tok.slice(1).toLowerCase()] = tokens[++i]
      } else if (!tok.startsWith('-')) {
        positional.push(tok)
      }
    }
    const pattern = positional[0] || flags.pattern || flags.name
    const limitVal = flags.limit ? Math.max(1, Math.min(MAX_QUERY_LIMIT, Number(flags.limit) || 20)) : 20
    if (cmd === 'get_cells') {
      const rawType = (flags.type || flags.celltype || flags.kind || '').toLowerCase()
      const typeMap: Record<string, FloorplanCellQueryType> = {
        all: 'all', macro: 'macro', sram: 'sram', ip: 'macro', ff: 'ff', flop: 'ff', reg: 'ff',
        lat: 'lat', latch: 'lat', seq: 'seq', normal: 'normal', std: 'normal', comb: 'normal',
      }
      const cellType = typeMap[rawType]
      const module = flags.module || flags.mod || flags.hier
      return {
        envelope: {
          mode: 'query',
          reply: i18n.t('get_cells 조회를 실행합니다.{{pattern}}', { pattern: pattern ? ` (${pattern})` : '' }),
          queries: [{
            type: 'get_cells',
            ...(pattern ? { pattern } : {}),
            ...(cellType ? { cellType } : {}),
            ...(module ? { module } : {}),
            limit: limitVal,
          }],
        },
      }
    }
    if (cmd === 'get_nets') {
      const rawType = (flags.type || flags.nettype || '').toLowerCase()
      const typeMap: Record<string, FloorplanNetQueryType> = { all: 'all', signal: 'signal', data: 'signal', clock: 'clock', clk: 'clock', bus: 'bus' }
      const netType = typeMap[rawType]
      const layer = flags.layer || flags.metal
      return {
        envelope: {
          mode: 'query',
          reply: i18n.t('get_nets 조회를 실행합니다.{{pattern}}', { pattern: pattern ? ` (${pattern})` : '' }),
          queries: [{
            type: 'get_nets',
            ...(pattern ? { pattern } : {}),
            ...(netType ? { netType } : {}),
            ...(layer ? { layer } : {}),
            limit: limitVal,
          }],
        },
      }
    }
    const rawScope = (flags.scope || flags.pinscope || '').toLowerCase()
    const scopeMap: Record<string, FloorplanPinQueryScope> = { all: 'all', port: 'port', io: 'port', macro: 'macro', cell: 'cell' }
    const pinScope = scopeMap[rawScope]
    const rawDir = (flags.dir || flags.direction || '').toUpperCase()
    const direction = (rawDir === 'IN' ? 'INPUT' : rawDir === 'OUT' ? 'OUTPUT' : rawDir) as 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU' | undefined
    const validDir = direction && ['INPUT', 'OUTPUT', 'INOUT', 'FEEDTHRU'].includes(direction) ? direction : undefined
    const rawSide = (flags.side || flags.edge || '').toUpperCase()
    const side = (rawSide === 'LEFT' ? 'L' : rawSide === 'RIGHT' ? 'R' : rawSide === 'BOTTOM' ? 'B' : rawSide === 'TOP' ? 'T' : rawSide) as 'L' | 'R' | 'B' | 'T' | undefined
    const validSide = side && ['L', 'R', 'B', 'T'].includes(side) ? side : undefined
    return {
      envelope: {
        mode: 'query',
        reply: i18n.t('get_pins 조회를 실행합니다.{{pattern}}', { pattern: pattern ? ` (${pattern})` : '' }),
        queries: [{
          type: 'get_pins',
          ...(pattern ? { pattern } : {}),
          ...(flags.cell ? { cell: flags.cell } : {}),
          ...(pinScope ? { pinScope } : {}),
          ...(validDir ? { direction: validDir } : {}),
          ...(validSide ? { side: validSide } : {}),
          ...(flags.layer || flags.metal ? { layer: flags.layer || flags.metal } : {}),
          limit: limitVal,
        }],
      },
    }
  }

  // Slash utility commands
  if (/^\/help\b/i.test(trimmed)) {
    return {
      envelope: {
        mode: 'reply',
        reply: [
          i18n.t('Floorplan AI 커맨드 (OA AI 연결 시 자유 자연어 · 미연결 시 로컬 엔진/JSON/Tcl 지원):'),
          i18n.t('• 다중 DB 분할 비교: "좌우로 스플릿해서 eco12번과 eco17의 cell 밀도를 비교해줘", "place, cts, route, eco12 4분할"'),
          i18n.t('• 다단 매크로 배치(B): "*ELG* memory들을 왼쪽 구석에 40um간격으로 2단으로 쌓아줘 부족하면 3단까지 가능"'),
          i18n.t('• 핫스팟/히트맵: "M4 congestion 제일 심한 곳 확대", "LVT 40% 이상 히트맵", "이전 스텝 밀도 비교", "히트맵 꺼"'),
          i18n.t('• CTS: "CTS 최악 skew sink 줌인", "CTS latency 컬러", "CTS tree 탭 열어", "CTS 꺼"'),
          i18n.t('• 모듈/매크로: "모듈 전체 색칠", "모듈 색칠 초기화", "SRAM 매크로 조회", "화면 맞춤"'),
          i18n.t('• 창 분할/전체화면: "좌우 분할하고 카메라 동기화 켜줘", "분할 해제", "전체화면 켜"'),
          i18n.t('• 체크리스트 뷰: "체크리스트 2번 뷰 열어줘", "BIST 체크리스트 뷰 열어줘", "LVT 40% 켜고 1번 체크리스트에 \'LVT 확인\' 뷰 추가해줘", "현재 화면 추가 뷰로 등록해줘"'),
          i18n.t('• 편집 초안(B): "SRAM 매크로 선택해서 왼쪽 정렬", "바운드 이탈 확인", "create_bound ..." Tcl 붙여넣기, "리뷰 저장해줘"(확인 카드)'),
          i18n.t('• 역질문/불가능 안내: 없는 버전이나 모호한 명령은 선택지 역질문, 뷰어 밖 요청("실제 PnR 라우팅 돌려줘")은 불가 사유+대안 안내'),
          i18n.t('• EDA 조회 명령: `get_cells *alu* -type ff`, `get_cells -type macro`, `get_nets *clk*`, `get_pins -side L -dir INPUT`'),
          i18n.t('• 개발/검증: `/context`, `/schema`, `/undo`, JSON `{"actions":[...]}` 직접 붙여넣기'),
        ].join('\n'),
      },
    }
  }

  if (/^\/undo\b/i.test(trimmed)) {
    return {
      envelope: { mode: 'reply', reply: i18n.t('직전 AI 커맨드 배치를 되돌립니다.') },
      isUndoRequest: true,
    }
  }

  if (/^\/context\b/i.test(trimmed)) {
    return {
      envelope: {
        mode: 'query',
        reply: i18n.t('OA AI 플래너에 전달될 Compact Context Digest를 조회합니다.'),
        queries: [{ type: 'query.context' }],
      },
    }
  }

  if (/^\/schema\b/i.test(trimmed)) {
    return {
      envelope: {
        mode: 'reply',
        reply: i18n.t('지원 스키마 ({{floorplanCommandSchemaVersion}}): Action {{aLLACTIONTYPESCount}}종 (Tier 0/1/2) · Query {{aLLQUERYTYPESCount}}종 · Mode 5종(execute/query/clarify/unsupported/reply).\nAction: {{allActionTypes}}\nQuery: {{allQueryTypes}}', { floorplanCommandSchemaVersion: FLOORPLAN_COMMAND_SCHEMA_VERSION, aLLACTIONTYPESCount: ALL_ACTION_TYPES.length, aLLQUERYTYPESCount: ALL_QUERY_TYPES.length, allActionTypes: ALL_ACTION_TYPES.join(', '), allQueryTypes: ALL_QUERY_TYPES.join(', ') }),
      },
    }
  }

  // Raw JSON Plan Envelope or Action Array
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      const validated = validatePlanEnvelope(parsed)
      if (!validated.value) {
        return {
          envelope: {
            mode: 'reply',
            reply: i18n.t('JSON 스키마 검증 실패:\n• {{errors}}', { errors: validated.errors.join('\n• ') }),
            warnings: validated.errors,
          },
        }
      }
      return {
        envelope: guardPlanCapabilities(
          {
            ...validated.value,
            ...(validated.errors.length ? { warnings: [...(validated.value.warnings || []), ...validated.errors] } : {}),
          },
          host,
        ),
      }
    } catch (err) {
      return {
        envelope: {
          mode: 'reply',
          reply: i18n.t('JSON 파싱 오류: {{message}}', { message: err instanceof Error ? err.message : i18n.t('올바른 JSON 형식이 아닙니다.') }),
        },
      }
    }
  }

  // Raw FC/Innovus Bound Tcl commands pasted directly
  if (looksLikeBoundTcl(trimmed)) {
    return {
      envelope: {
        mode: 'execute',
        reply: i18n.t('입력한 Floorplan Bound Tcl 명령을 파싱해 도면에 추가합니다.'),
        actions: [{ type: 'bound.add_from_tcl', tcl: trimmed, tool: 'auto' }],
      },
    }
  }

  // Explicitly detect impossible / external-tool requests before rule parsing
  const unsupported = detectLocalUnsupportedRequest(trimmed)
  if (unsupported) {
    return { envelope: unsupported }
  }

  // Whole-sentence composite intents (must run BEFORE comma/clause split and generic clarification)
  const splitCompare = detectLocalSplitCompare(trimmed, host)
  if (splitCompare) {
    return { envelope: guardPlanCapabilities(splitCompare, host) }
  }

  const packGrid = detectLocalPackGrid(trimmed, host)
  if (packGrid) {
    return { envelope: guardPlanCapabilities(packGrid, host) }
  }

  // Explicitly detect ambiguous / missing-parameter requests and ask clarifying question
  const clarify = detectLocalClarification(trimmed, host)
  if (clarify) {
    return { envelope: clarify }
  }

  // Multi-clause natural language split (supports Korean verb suffixes like "분할하고 ...")
  const clauses = trimmed
    .split(
      /(?:\n+|;|,|(?:\s+(?:그리고|하고|한\s*다음|한\s*뒤|및|then|and)\s+)|(?<=(?:하고|하고서|한\s*다음|한\s*뒤|한\s*후))\s+|(?<=(?:켜고|끄고|열고|닫고))\s+(?=(?:좌우|상하|분할|카메라|전체\s*화면|cts|모듈|룰러|새\s*탭|리뷰|바운드|히트맵|스텝|체크리스트|추가\s*뷰|요약|\d+\s*번)))/i,
    )
    .map(c => c.trim())
    .filter(Boolean)

  const actions: FloorplanAction[] = []
  const queries: FloorplanQuery[] = []
  const preQueries: QueryResultEntry[] = []
  const notes: string[] = []
  const unmatched: string[] = []

  // First try splitting; if multi-clause yields nothing, retry whole sentence
  for (const c of clauses) {
    const ok = parseClauseToPlan(c, host, actions, queries, preQueries, notes)
    if (!ok) unmatched.push(c)
  }
  if (!actions.length && !queries.length && !preQueries.length && clauses.length > 1) {
    unmatched.length = 0
    if (!parseClauseToPlan(trimmed, host, actions, queries, preQueries, notes)) {
      unmatched.push(trimmed)
    }
  }

  if (!actions.length && !queries.length && !preQueries.length) {
    return {
      envelope: {
        mode: 'clarify',
        reply: i18n.t('로컬 엔진에서 요청 의도를 명확히 파악하지 못했습니다: "{{trimmed}}"', { trimmed }),
        clarification: {
          question: i18n.t('어떤 작업을 원하시는지 선택하거나 조금 더 구체적으로 말씀해 주세요. (OA AI 연결 시 자유 자연어가 지원됩니다.)'),
          reason: 'ambiguous_target',
          options: [
            { label: i18n.t('Routing 혼잡 핫스팟 확대'), value: 'routing congestion 제일 심한 곳 확대' },
            { label: i18n.t('LVT 40%+ 히트맵 보기'), value: 'LVT 히트맵 켜고 40% 이상만 보여줘' },
            { label: i18n.t('모듈 전체 색칠'), value: '모듈 전체 색칠해줘' },
            { label: i18n.t('지원 명령어 도움말 (/help)'), value: '/help' },
          ],
          allowFreeText: true,
        },
      },
    }
  }

  const summaryParts: string[] = []
  if (notes.length) summaryParts.push(notes.join(' '))
  if (actions.length && !notes.length) {
    summaryParts.push(i18n.t('{{actions}} 실행', { actions: actions.map(describeActionShort).join(' → ') }))
  }
  if (queries.length) {
    summaryParts.push(i18n.t('조회 {{count}}건 수행', { count: queries.length }))
  }

  return {
    envelope: guardPlanCapabilities(
      {
        mode: actions.length ? 'execute' : 'query',
        reply: summaryParts.join(' · '),
        ...(actions.length ? { actions } : {}),
        ...(queries.length ? { queries } : {}),
        ...(unmatched.length ? { warnings: [i18n.t('해석 생략 구문: {{unmatched}}', { unmatched: unmatched.join(' / ') })] } : {}),
      },
      host,
    ),
    ...(preQueries.length ? { preExecutedQueries: preQueries } : {}),
  }
}
