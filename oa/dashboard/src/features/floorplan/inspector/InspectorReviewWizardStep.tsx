import { useMemo } from 'react'
import { ChevronLeft, ChevronRight, Crosshair, Diamond, Plus, RotateCcw, Route, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { computeClockLongestPaths } from '../canvas/ctsLongestPath'
import { CtsTargetClockPickerBody } from '../canvas/CtsTargetClockMenu'
import { CmuBoundWorkbench } from '../CmuBoundWorkbench'
import { DataChainStepWorkbench } from '../DataChainStepWorkbench'
import {
  AHB_CHECKLIST_ITEM_ID,
  BIST_CHECKLIST_ITEM_ID,
  CMU_CHECKLIST_ITEM_ID,
  detectAhbSramsFromScene,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
} from '../floorplanApi'
import { KIND_LABELS } from './InspectorPrimitives'
import type { FloorplanInspectorProps, SandboxEvaluation } from './inspectorTypes'

export function InspectorReviewWizardStep({
  inspectorProps,
  stepIndex,
  activeItems,
  verdictMap,
  onUpdateChecklistItem,
  onGoToStep,
  liveSandbox,
  isDarkTheme,
  selectMacroFromInspector,
  ahbPasteOpen,
  onAhbPasteOpenChange,
  ahbPasteText,
  onAhbPasteTextChange,
}: {
  inspectorProps: FloorplanInspectorProps
  stepIndex: number
  activeItems: ChecklistTemplateItem[]
  verdictMap: Map<string, ChecklistVerdict>
  onUpdateChecklistItem: (item: ChecklistTemplateItem, patch: Partial<ChecklistVerdict>) => void
  onGoToStep: (target: number | 'summary', opts?: { skipHardMacroSnapshot?: boolean; immediate?: boolean }) => void
  liveSandbox: SandboxEvaluation | null
  isDarkTheme: boolean
  selectMacroFromInspector: (instName: string, toggle?: boolean) => void
  ahbPasteOpen: boolean
  onAhbPasteOpenChange: (updater: boolean | ((prev: boolean) => boolean)) => void
  ahbPasteText: string
  onAhbPasteTextChange: (next: string) => void
}) {
  const {
    scene,
    cellPackStore = null,
    cellNamePackStore = null,
    isTop,
    canWrite,
    selectedModule,
    onSelectModule,
    onFocusModule,
    selectedInst,
    selectedSet,
    moduleLayers,
    onModuleLayersChange,
    onToggleAllInstances,
    mermaidSource = '',
    flowEdges = [],
    flowView = null,
    flowStepMode = 'step',
    flowStepUnit = 'stage',
    flowStep = 1,
    onApplyMermaidDataPath,
    onClearMermaidDataPath,
    onFlowViewChange,
    onFlowStepModeChange,
    onFlowStepUnitChange,
    onFlowStepChange,
    blockName,
    userBounds = [],
    onUserBoundsChange,
    boundAnalyses,
    boundStdUtils,
    selectedUserBoundId = null,
    onSelectUserBound,
    onFocusUserBound,
    showUserBoundViolations = false,
    onShowUserBoundViolationsChange,
    boundDrawMode = false,
    onBoundDrawModeChange,
    boundDrawFfOnly = false,
    onBoundDrawFfOnlyChange,
    boundPreferredTool = 'fusion_compiler',
    onBoundPreferredToolChange,
    onEnsureBoundsLayerOn,
    onHighlightBoundTargets,
    ctsPackStore = null,
    ctsView,
    onCtsViewChange,
    onFocusCtsPoint,
    ahbSramList = [],
    onAhbSramListChange,
    highlightAhbOnCanvas = false,
    onHighlightAhbOnCanvasChange,
    checklistViews = {},
    activeChecklistView = null,
    onSelectChecklistView,
    onAddChecklistView,
    onRemoveChecklistView,
    onUpdateChecklistViewCaption,
    onResetChecklistView,
    onScheduleViewTransition,
  } = inspectorProps

  const item = activeItems[stepIndex]
  const isCmuItem = Boolean(item && item.id === CMU_CHECKLIST_ITEM_ID)

  const ctsLongestPaths = useMemo(
    () => (isCmuItem ? computeClockLongestPaths(ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme) : []),
    [isCmuItem, ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme],
  )

  if (!item) return null

  const cur = verdictMap.get(item.id)
  const v = cur?.verdict || 'PENDING'
  const included = cur?.include_in_export !== false
  const isDataChainItem = item.id === 'chk_data_chain_mem'
  const isBistItem = item.id === BIST_CHECKLIST_ITEM_ID
  const isAhbItem = item.id === AHB_CHECKLIST_ITEM_ID
  const maxViewsForItem = isBistItem ? 1 : 6
  const rawItemViews = checklistViews[item.id] || []
  const itemViews = isBistItem ? rawItemViews.slice(0, 1) : rawItemViews
  const isActiveCard = activeChecklistView?.itemId === item.id
  const activeViewObj = (isActiveCard ? itemViews.find(vw => vw.id === activeChecklistView?.viewId) : null) || itemViews[0]
  const allMacros = liveSandbox?.effectiveMacros || []
  const macroByInst = new Map(allMacros.map(m => [m.inst_name, m]))
  const macroByShort = new Map(allMacros.map(m => [m.inst_name.split('/').pop() || m.inst_name, m]))
  const existingAhbSet = new Set(ahbSramList.map(e => e.inst_name))
  const candidateMacros = [
    ...allMacros.filter(m => m.kind === 'sram' && !existingAhbSet.has(m.inst_name)),
    ...allMacros.filter(m => m.kind !== 'sram' && !existingAhbSet.has(m.inst_name)),
  ]
  const attrDetectedAhb = isAhbItem ? detectAhbSramsFromScene(scene).filter(e => !existingAhbSet.has(e.inst_name)) : []
  const isLast = stepIndex === activeItems.length - 1

  return (
    <section className="fp-card fp-wiz-step-card">
      <div className="fp-wiz-step-head">
        <span className="fp-wiz-step-kicker">STEP {stepIndex + 1} / {activeItems.length}</span>
        <h4>{item.title}</h4>
      </div>

      <div className="fp-wiz-verdict-bar" role="group" aria-label="항목 판정">
        {(['PASS', 'WARN', 'ACTION', 'N/A'] as const).map(opt => (
          <button
            key={opt}
            type="button"
            disabled={!canWrite}
            className={`fp-verdict-btn is-${opt.toLowerCase().replace('/', '')}${v === opt ? ' is-active' : ''}`}
            onClick={() => onUpdateChecklistItem(item, { verdict: v === opt ? 'PENDING' : opt })}
          >
            {opt}
          </button>
        ))}
      </div>

      {isDataChainItem && onModuleLayersChange && (
        <DataChainStepWorkbench
          scene={scene}
          cellPackStore={cellPackStore}
          cellNamePackStore={cellNamePackStore}
          macros={allMacros}
          moduleLayers={moduleLayers}
          onModuleLayersChange={onModuleLayersChange}
          onToggleAllInstances={onToggleAllInstances}
          selectedModule={selectedModule}
          onFocusModule={key => (onFocusModule ? onFocusModule(key) : onSelectModule(key))}
          selectedInst={selectedInst}
          selectedSet={selectedSet}
          canWrite={canWrite}
          isTop={isTop}
          mermaidSource={mermaidSource}
          flowEdges={flowEdges}
          flowView={flowView}
          flowStepMode={flowStepMode}
          flowStepUnit={flowStepUnit}
          flowStep={flowStep}
          onApplyMermaidDataPath={onApplyMermaidDataPath}
          onClearMermaidDataPath={onClearMermaidDataPath}
          onFlowViewChange={onFlowViewChange}
          onFlowStepModeChange={onFlowStepModeChange}
          onFlowStepUnitChange={onFlowStepUnitChange}
          onFlowStepChange={onFlowStepChange}
        />
      )}

      {isCmuItem && onUserBoundsChange && (
        <CmuBoundWorkbench
          scene={scene}
          cellPackStore={cellPackStore}
          blockName={blockName}
          userBounds={userBounds}
          onUserBoundsChange={onUserBoundsChange}
          boundAnalyses={boundAnalyses || new Map()}
          boundStdUtils={boundStdUtils}
          selectedBoundId={selectedUserBoundId}
          onSelectBound={id => onSelectUserBound?.(id)}
          onFocusBound={b => onFocusUserBound?.(b)}
          showViolations={showUserBoundViolations}
          onShowViolationsChange={val => onShowUserBoundViolationsChange?.(val)}
          drawMode={boundDrawMode}
          onDrawModeChange={val => onBoundDrawModeChange?.(val)}
          drawFfOnly={boundDrawFfOnly}
          onDrawFfOnlyChange={val => onBoundDrawFfOnlyChange?.(val)}
          preferredTool={boundPreferredTool}
          onPreferredToolChange={t => onBoundPreferredToolChange?.(t)}
          onEnsureBoundsLayerOn={onEnsureBoundsLayerOn}
          onHighlightBoundTargets={onHighlightBoundTargets}
          canWrite={canWrite}
        />
      )}

      {isCmuItem && ctsPackStore && ctsView && onCtsViewChange && (
        <div className="fp-cts-chk-workbench">
          <div className="fp-cts-chk-wb-head">
            <span>
              <Route size={12} aria-hidden="true" />
              <strong>Target Clock Longest Path · Generated Point</strong>
            </span>
            <span className={`fp-pill ${ctsLongestPaths.length > 0 ? 'is-ok' : ''}`}>
              {ctsLongestPaths.length}개 표시 중
            </span>
          </div>
          <CtsTargetClockPickerBody
            store={ctsPackStore}
            view={ctsView}
            onViewChange={onCtsViewChange}
            isDarkTheme={isDarkTheme}
            longestPaths={ctsLongestPaths}
            onFocusClockPath={cid => {
              const target = ctsLongestPaths.find(p => p.clockId === cid)
              if (target) {
                const midX = (target.bbox[0] + target.bbox[2]) * 0.5
                const midY = (target.bbox[1] + target.bbox[3]) * 0.5
                onFocusCtsPoint?.(midX, midY)
              }
            }}
            compact
          />
          {ctsLongestPaths.length > 0 && (
            <div className="fp-cts-chk-lp-summary">
              {ctsLongestPaths.map(lp => (
                <div key={lp.clockId} className="fp-cts-chk-lp-card">
                  <div className="fp-cts-chk-lp-row">
                    <span className="fp-cts-chk-lp-name">
                      <i className="fp-cts-dot" style={{ background: lp.color }} aria-hidden="true" />
                      <em className={`fp-cts-mg-badge ${lp.isGenerated ? 'is-g' : 'is-m'}`}>{lp.isGenerated ? 'G' : 'M'}</em>
                      <strong>{lp.clockName}</strong>
                      {lp.genRule && <span className="fp-cts-rule-tag">{lp.genRule}</span>}
                    </span>
                    <span className="fp-cts-chk-lp-stat">
                      {lp.arrivalPs !== null ? `${lp.arrivalPs.toFixed(1)}ps` : `L${lp.depth}`}
                      {' · '}
                      {Math.round(lp.totalManhattanUm).toLocaleString()}µm
                      {lp.sinkCount > 0 && (
                        <>
                          {' · '}
                          Sink {lp.sinkCount.toLocaleString()}
                          {lp.macroSinkCount > 0 ? ` (M${lp.macroSinkCount})` : ''}
                        </>
                      )}
                    </span>
                  </div>
                  {lp.generatedPoints.length > 0 && (
                    <div className="fp-cts-chk-gp-list">
                      {lp.generatedPoints.map(gp => (
                        <button
                          key={`${lp.clockId}-${gp.clockId}`}
                          type="button"
                          className="fp-cts-chk-gp-btn"
                          title={`Generated Point ${gp.clockName} (${gp.xUm.toFixed(1)}, ${gp.yUm.toFixed(1)}) µm 로 이동`}
                          onClick={() => onFocusCtsPoint?.(gp.xUm, gp.yUm)}
                        >
                          <Diamond size={10} aria-hidden="true" />
                          <span>{gp.clockName}{gp.genRule ? ` (${gp.genRule})` : ''}</span>
                          {gp.rootPin && <code>{gp.rootPin}</code>}
                          <Crosshair size={10} aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {isAhbItem && onAhbSramListChange && (
        <div className="fp-ahb-box">
          <div className="fp-ahb-head">
            <span>
              <strong>AHB Access SRAM</strong>{' '}
              <span className={`fp-pill ${ahbSramList.length > 0 ? 'is-ok' : 'is-warn'}`}>
                {ahbSramList.length}개
              </span>
            </span>
            {onHighlightAhbOnCanvasChange && (
              <button
                type="button"
                className={`fp-chip-toggle${highlightAhbOnCanvas ? ' is-on' : ''}`}
                aria-pressed={highlightAhbOnCanvas}
                disabled={ahbSramList.length === 0}
                onClick={() => onHighlightAhbOnCanvasChange(!highlightAhbOnCanvas)}
              >
                외곽선 강조
              </button>
            )}
          </div>
          {canWrite && (
            <div className="fp-dp-row">
              <select
                value=""
                aria-label="AHB Access 필요 SRAM 선택 추가"
                onChange={e => {
                  const inst = e.target.value
                  if (!inst) return
                  const m = macroByInst.get(inst)
                  onAhbSramListChange([...ahbSramList, { inst_name: inst, master: m?.master || '', note: '' }])
                }}
              >
                <option value="">+ SRAM / Macro 추가…</option>
                {candidateMacros.map(m => (
                  <option key={m.inst_name} value={m.inst_name}>
                    [{KIND_LABELS[m.kind]}] {m.inst_name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="fp-chk-cap-btn"
                onClick={() => onAhbPasteOpenChange(open => !open)}
              >
                {ahbPasteOpen ? '닫기' : '붙여넣기'}
              </button>
            </div>
          )}
          {canWrite && attrDetectedAhb.length > 0 && (
            <button
              type="button"
              className="fp-link-btn"
              onClick={() => onAhbSramListChange([...ahbSramList, ...attrDetectedAhb])}
            >
              + 감지된 AHB SRAM {attrDetectedAhb.length}개 불러오기
            </button>
          )}
          {canWrite && ahbPasteOpen && (
            <div className="fp-ahb-paste">
              <textarea
                rows={2}
                placeholder="SRAM 인스턴스명 (줄바꿈/쉼표 구분)"
                value={ahbPasteText}
                onChange={e => onAhbPasteTextChange(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!ahbPasteText.trim()}
                onClick={() => {
                  const tokens = ahbPasteText.split(/[\r\n,\t;]+/).map(s => s.trim()).filter(Boolean)
                  const next = [...ahbSramList]
                  const seen = new Set(next.map(x => x.inst_name))
                  for (const raw of tokens) {
                    const hit = macroByInst.get(raw) || macroByShort.get(raw.split('/').pop() || raw)
                    const key = hit ? hit.inst_name : raw
                    if (seen.has(key)) continue
                    seen.add(key)
                    next.push({ inst_name: key, master: hit?.master || '', note: '' })
                  }
                  onAhbSramListChange(next)
                  onAhbPasteTextChange('')
                  onAhbPasteOpenChange(false)
                }}
              >
                <Plus size={12} />반영
              </Button>
            </div>
          )}
          {ahbSramList.length > 0 && (
            <div className="fp-ahb-list">
              {ahbSramList.map((entry, eIdx) => {
                const hit = macroByInst.get(entry.inst_name) || macroByShort.get(entry.inst_name.split('/').pop() || entry.inst_name)
                return (
                  <div key={`${entry.inst_name}-${eIdx}`} className="fp-ahb-row">
                    <div className="fp-ahb-row-top">
                      <button
                        type="button"
                        className="fp-ahb-inst-btn"
                        disabled={!hit}
                        title={entry.inst_name}
                        onClick={e => hit && selectMacroFromInspector(hit.inst_name, e.shiftKey || e.ctrlKey || e.metaKey)}
                      >
                        <code>{entry.inst_name}</code>
                      </button>
                      {!hit && <span className="fp-pill is-warn">미매칭</span>}
                      {canWrite && (
                        <button
                          type="button"
                          className="fp-icon-btn"
                          aria-label={`${entry.inst_name} 삭제`}
                          onClick={() => onAhbSramListChange(ahbSramList.filter((_, i) => i !== eIdx))}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {itemViews.length > 0 && activeViewObj && (
        <div className="fp-wiz-view-box">
          <div className="fp-view-tabs">
            {itemViews.map((vw, vIdx) => {
              const selected = isActiveCard && activeChecklistView?.viewId === vw.id
              return (
                <span key={vw.id} className={`fp-view-chip${selected ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    className="fp-view-chip-btn"
                    onClick={() => {
                      if (!onSelectChecklistView || selected) return
                      if (onScheduleViewTransition) {
                        onScheduleViewTransition(`체크리스트 #${stepIndex + 1} 뷰 ${vIdx + 1} 불러오는 중…`, () => onSelectChecklistView(item.id, vw.id, stepIndex + 1, item.title))
                      } else {
                        onSelectChecklistView(item.id, vw.id, stepIndex + 1, item.title)
                      }
                    }}
                  >
                    뷰 {vIdx + 1}
                  </button>
                  {itemViews.length > 1 && canWrite && onRemoveChecklistView && (
                    <button
                      type="button"
                      className="fp-view-chip-x"
                      aria-label={`뷰 ${vIdx + 1} 삭제`}
                      onClick={() => onRemoveChecklistView(item.id, vw.id)}
                    >
                      <X size={10} />
                    </button>
                  )}
                </span>
              )
            })}
            {canWrite && onAddChecklistView && itemViews.length < maxViewsForItem && (
              <button
                type="button"
                className="fp-view-add-btn"
                onClick={() => onAddChecklistView(item.id, stepIndex + 1, item.title)}
              >
                <Plus size={11} />뷰
              </button>
            )}
            {onResetChecklistView && (
              <button
                type="button"
                className="fp-icon-btn"
                title="뷰 초기화"
                aria-label="뷰 초기화"
                onClick={() => onResetChecklistView(item.id, activeViewObj.id, stepIndex + 1, item.title)}
              >
                <RotateCcw size={11} />
              </button>
            )}
            <label className="fp-tpl-check fp-wiz-inc-chk">
              <input
                type="checkbox"
                disabled={!canWrite}
                checked={included}
                onChange={e => onUpdateChecklistItem(item, { include_in_export: e.target.checked })}
              />
              <span>포함</span>
            </label>
          </div>
          <input
            type="text"
            className="fp-wiz-caption-in"
            disabled={!canWrite}
            aria-label="스크린샷 제목"
            placeholder="스크린샷 제목"
            value={activeViewObj.caption}
            onChange={e => onUpdateChecklistViewCaption?.(item.id, activeViewObj.id, e.target.value)}
          />
        </div>
      )}

      <textarea
        rows={2}
        className="fp-wiz-memo"
        disabled={!canWrite}
        placeholder="검토 메모 · 요청 사항"
        value={cur?.comment || ''}
        onChange={e => onUpdateChecklistItem(item, { comment: e.target.value })}
      />

      <div className="fp-wiz-nav-bar">
        <Button
          size="sm"
          variant="outline"
          disabled={stepIndex === 0}
          onClick={() => onGoToStep(Math.max(0, stepIndex - 1))}
        >
          <ChevronLeft size={13} />이전
        </Button>
        <Button
          size="sm"
          onClick={() => onGoToStep(isLast ? 'summary' : stepIndex + 1)}
        >
          {isLast ? '요약 · 내보내기' : `다음 (${stepIndex + 2}번)`}
          <ChevronRight size={13} />
        </Button>
      </div>
    </section>
  )
}
