/**
 * Dedicated workbench for Checklist Step 3:
 *   "CMU는 Clock Skew가 최소화되게 배치가 잘 되어 있는가"
 *
 * Allows engineers to input Fusion Compiler (ICC2/FC) or Cadence Innovus
 * (Legacy & Stylus CUI) placement bound commands, draw/edit bounds on the canvas
 * with live command synchronization, inspect matched CMU cell/macro containment,
 * and highlight out-of-bound regions on the floorplan.
 */

import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  Paintbrush,
  PencilRuler,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { copyTextToClipboard } from '@/lib/clipboard'
import {
  USER_BOUND_PALETTE,
  USER_BOUND_TYPE_LABELS,
  boundBbox,
  buildSampleBoundCommand,
  formatBoundCommand,
  parseBoundCommands,
  pickUserBoundColor,
  setBoundFfOnly,
  userBoundToolLabel,
  type BoundCommandDiagnostic,
  type BoundContainmentSummary,
  type BoundSourceTool,
  type UserFloorplanBound,
} from './boundCommands'
import { detectTopCmuTargets, type FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import { utilSeverityTone, type RegionStdUtilResult } from './stdUtilization'
import { UtilTermTip } from './UtilTermTip'
import { useTranslation } from 'react-i18next'

export interface CmuBoundWorkbenchProps {
  scene: FloorplanScene | null
  cellPackStore?: CellPackStore | null
  blockName?: string
  userBounds: UserFloorplanBound[]
  onUserBoundsChange: (next: UserFloorplanBound[]) => void
  boundAnalyses: Map<string, BoundContainmentSummary>
  boundStdUtils?: Map<string, RegionStdUtilResult>
  selectedBoundId: string | null
  onSelectBound: (id: string | null) => void
  onFocusBound: (bound: UserFloorplanBound) => void
  showViolations: boolean
  onShowViolationsChange: (show: boolean) => void
  drawMode: boolean
  onDrawModeChange: (active: boolean) => void
  drawFfOnly: boolean
  onDrawFfOnlyChange: (ffOnly: boolean) => void
  preferredTool: BoundSourceTool
  onPreferredToolChange: (tool: BoundSourceTool) => void
  onEnsureBoundsLayerOn?: () => void
  onHighlightBoundTargets?: (nodePaths: string[], boundName: string, color?: string, ffOnly?: boolean) => void
  canWrite: boolean
}

function fmt1(v: number): string {
  const r = Math.round(v * 10) / 10
  return Number.isInteger(r) ? `${r}` : r.toFixed(1)
}

export function CmuBoundWorkbench({
  scene,
  cellPackStore,
  blockName,
  userBounds,
  onUserBoundsChange,
  boundAnalyses,
  boundStdUtils,
  selectedBoundId,
  onSelectBound,
  onFocusBound,
  showViolations,
  onShowViolationsChange,
  drawMode,
  onDrawModeChange,
  drawFfOnly,
  onDrawFfOnlyChange,
  preferredTool,
  onPreferredToolChange,
  onEnsureBoundsLayerOn,
  onHighlightBoundTargets,
  canWrite,
}: CmuBoundWorkbenchProps) {
  const { t } = useTranslation()
  const [toolSelect, setToolSelect] = useState<'auto' | BoundSourceTool>('auto')
  const [commandText, setCommandText] = useState('')
  const [diagnostics, setDiagnostics] = useState<BoundCommandDiagnostic[]>([])
  const [statusBanner, setStatusBanner] = useState<string>('')
  const [editingBoundId, setEditingBoundId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState('')
  const [editingError, setEditingError] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const detectedCmuSample = useMemo(() => {
    if (!scene) return { cmuPath: null as string | null, cmuBbox: null as [number, number, number, number] | null }
    const targets = detectTopCmuTargets({
      treeRoots: cellPackStore?.treeRoots,
      hierSeparator: cellPackStore?.index.hier_separator,
      scene,
      blockName,
      designName: cellPackStore?.index.design_name || scene.design_name,
    })
    const primary = targets[0]
    if (!primary) return { cmuPath: null, cmuBbox: null }
    let bbox: [number, number, number, number] | null = null
    if (!primary.isMacro && cellPackStore) {
      const anchor = cellPackStore.anchorForPath(primary.path)
      if (anchor) bbox = anchor.bbox
    }
    if (!bbox && primary.isMacro) {
      const m = scene.macros.find(mc => mc.inst_name === primary.path)
      if (m) bbox = [m.llx, m.lly, m.llx + m.width, m.lly + m.height]
    }
    if (!bbox && scene.module_regions?.length) {
      const mr = scene.module_regions.find(r => r.hier_path === primary.path || r.hier_path.startsWith(`${primary.path}/`))
      if (mr) bbox = [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
    }
    return { cmuPath: primary.groupName || primary.path, cmuBbox: bbox }
  }, [scene, cellPackStore, blockName])

  const effectiveSampleTool: BoundSourceTool = toolSelect === 'auto' ? preferredTool : toolSelect

  function handleToolChoice(choice: 'auto' | BoundSourceTool) {
    setToolSelect(choice)
    if (choice !== 'auto') onPreferredToolChange(choice)
  }

  function handleInsertSample(tool: BoundSourceTool) {
    if (!scene) return
    const sample = buildSampleBoundCommand(tool, {
      dieBbox: scene.die_bbox,
      cmuPath: detectedCmuSample.cmuPath,
      cmuBbox: detectedCmuSample.cmuBbox,
      ffOnly: drawFfOnly,
    })
    setCommandText(prev => (prev.trim() ? `${prev.trim()}\n${sample}` : sample))
    onPreferredToolChange(tool)
    setDiagnostics([])
    setStatusBanner('')
  }

  function handleApplyCommands() {
    const raw = commandText.trim()
    if (!raw) return
    const parsed = parseBoundCommands(raw, {
      preferredTool: toolSelect,
      existingBounds: userBounds,
      dieBbox: scene?.die_bbox,
      defaultFfOnly: drawFfOnly,
    })
    setDiagnostics(parsed.diagnostics)
    if (!parsed.bounds.length) {
      setStatusBanner('')
      return
    }
    if (parsed.detectedTool) onPreferredToolChange(parsed.detectedTool)

    const next = [...userBounds]
    const usedColors = next.map(b => b.color || '').filter(Boolean)
    let addedCount = 0
    let updatedCount = 0
    let firstAffectedId: string | null = null

    for (const pb of parsed.bounds) {
      const existingIdx = next.findIndex(x => x.id === pb.id || x.name === pb.name)
      if (existingIdx >= 0) {
        const prev = next[existingIdx]
        next[existingIdx] = {
          ...pb,
          id: prev.id,
          color: prev.color || pickUserBoundColor(usedColors, existingIdx),
          visible: true,
        }
        updatedCount++
        if (!firstAffectedId) firstAffectedId = prev.id
      } else {
        const color = pb.color || pickUserBoundColor(usedColors, next.length)
        usedColors.push(color)
        const withColor: UserFloorplanBound = { ...pb, color, visible: true }
        next.push(withColor)
        addedCount++
        if (!firstAffectedId) firstAffectedId = withColor.id
      }
    }

    onUserBoundsChange(next)
    onEnsureBoundsLayerOn?.()
    if (firstAffectedId) {
      onSelectBound(firstAffectedId)
      const hit = next.find(b => b.id === firstAffectedId)
      if (hit) onFocusBound(hit)
    }
    setCommandText('')
    const toolTag = parsed.detectedTool ? ` (${userBoundToolLabel(parsed.detectedTool)})` : ''
    const parts: string[] = []
    if (addedCount) parts.push(t('{{count}}개 추가', { count: addedCount }))
    if (updatedCount) parts.push(t('{{count}}개 갱신', { count: updatedCount }))
    setStatusBanner(`Bound ${parts.join(' · ')}${toolTag}`)
  }

  function handleSaveBoundEdit(bound: UserFloorplanBound) {
    const raw = editingDraft.trim()
    if (!raw) {
      setEditingError(t('Command를 입력해 주세요.'))
      return
    }
    const parsed = parseBoundCommands(raw, {
      preferredTool: 'auto',
      dieBbox: scene?.die_bbox,
    })
    const err = parsed.diagnostics.find(d => d.severity === 'error')
    if (err || !parsed.bounds.length) {
      setEditingError(err?.message || t('유효한 Bound 명령을 해석하지 못했습니다.'))
      return
    }
    const updated = parsed.bounds[0]
    const next = userBounds.map(b =>
      b.id === bound.id
        ? {
            ...updated,
            id: bound.id,
            color: bound.color,
            visible: bound.visible ?? true,
            note: bound.note || '',
          }
        : b,
    )
    onUserBoundsChange(next)
    setEditingBoundId(null)
    setEditingDraft('')
    setEditingError('')
    setDiagnostics(parsed.diagnostics.filter(d => d.severity === 'warning'))
  }

  async function copyText(id: string, text: string) {
    if (await copyTextToClipboard(text)) {
      setCopiedId(id)
      window.setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1400)
    }
  }

  const allCommandsText = useMemo(
    () =>
      userBounds
        .map(b => `# [${userBoundToolLabel(b.source_tool)}] ${b.name}\n${(b.command || formatBoundCommand(b)).trim()}`)
        .join('\n\n'),
    [userBounds],
  )

  const violationCount = useMemo(() => {
    let n = 0
    for (const b of userBounds) {
      if (b.visible === false) continue
      const an = boundAnalyses.get(b.id)
      if (an && (an.status === 'fail' || an.status === 'warn')) n++
    }
    return n
  }, [userBounds, boundAnalyses])

  return (
    <div className="fp-cmu-bound-box" data-testid="cmu-bound-workbench">
      <div className="fp-cmu-bound-head">
        <span className="fp-cmu-bound-title">
          <strong>CMU Bound</strong>
          <span className={`fp-pill ${userBounds.length > 0 ? (violationCount > 0 ? 'is-warn' : 'is-ok') : ''}`}>
            {t('{{count}}개', { count: userBounds.length })}
          </span>
        </span>
        <div className="fp-cmu-bound-head-actions">
          <button
            type="button"
            disabled={userBounds.length === 0}
            className={`fp-chip-toggle${showViolations ? ' is-on' : ''}`}
            aria-pressed={showViolations}
            title={t('Bound 밖으로 이탈한 대상 셀·매크로 영역 강조')}
            onClick={() => onShowViolationsChange(!showViolations)}
          >
            {t('이탈 강조')}
          </button>
          <button
            type="button"
            disabled={userBounds.length < 2}
            className="fp-chk-cap-btn"
            title={t('등록된 전체 Bound Command 복사')}
            onClick={() => void copyText('__all__', allCommandsText)}
          >
            {copiedId === '__all__' ? <Check size={11} /> : <Copy size={11} />}
            <StableLabel reserve={t('복사됨')}>{copiedId === '__all__' ? t('복사됨') : t('전체')}</StableLabel>
          </button>
        </div>
      </div>

      {canWrite && (
        <div className="fp-cmu-cmd-composer">
          <div className="fp-cmu-tool-row">
            <div className="fp-cmu-tool-seg" role="group" aria-label={t('Bound Command 툴 문법')}>
              {([
                ['auto', t('자동')],
                ['fusion_compiler', 'FC'],
                ['innovus', 'Innovus'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={toolSelect === key ? 'is-active' : ''}
                  aria-pressed={toolSelect === key}
                  onClick={() => handleToolChoice(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="fp-cmu-quick-btns">
              <button
                type="button"
                className={`fp-cmu-mini-btn${drawFfOnly ? ' is-ff-active' : ''}`}
                aria-pressed={drawFfOnly}
                data-testid="cmu-bound-ff-only-toggle"
                title={t('FF only (FF + Latch Sequential 셀만 대상 — 조합논리·Hard Macro 제외)')}
                onClick={() => onDrawFfOnlyChange(!drawFfOnly)}
              >
                FF only
              </button>
              <button
                type="button"
                className="fp-cmu-mini-btn"
                title={t('{{effectiveSampleTool}}{{drawFfOnly}} 예시 Command 채우기', { effectiveSampleTool: effectiveSampleTool === 'fusion_compiler' ? 'Fusion Compiler' : 'Innovus', drawFfOnly: drawFfOnly ? ' FF only' : '' })}
                onClick={() => handleInsertSample(effectiveSampleTool)}
              >
                <Sparkles size={11} />
                {effectiveSampleTool === 'fusion_compiler' ? t('FC 예시') : t('INV 예시')}
              </button>
              <button
                type="button"
                className={`fp-cmu-mini-btn${drawMode ? ' is-active' : ''}`}
                aria-pressed={drawMode}
                title={t('도면 위에서 마우스 드래그로 {{drawFfOnly}}Bound 영역 직접 생성 (생성 시 Command 자동 작성)', { drawFfOnly: drawFfOnly ? 'FF only ' : '' })}
                onClick={() => {
                  const next = !drawMode
                  if (next) onEnsureBoundsLayerOn?.()
                  onDrawModeChange(next)
                }}
              >
                <PencilRuler size={11} />
                {drawMode ? t('그리기 취소') : t('도면 그리기')}
              </button>
            </div>
          </div>

          <textarea
            rows={3}
            className="fp-cmu-cmd-input"
            aria-label={t('Fusion Compiler 또는 Innovus Bound Command 입력')}
            placeholder={
              effectiveSampleTool === 'fusion_compiler'
                ? (drawFfOnly
                    ? 'create_bound -name BND_CMU_FF -type hard -boundary {{380 400} {520 500}} [get_cells -hier {CMU/*} -filter "is_sequential==true && is_integrated_clock_gating_cell==false && is_hard_macro==false"]'
                    : 'create_bound -name BND_CMU -type hard -boundary {{380 400} {520 500}} [get_cells -hier {CMU/*}]')
                : (drawFfOnly
                    ? 'createInstGroup BND_CMU_FF -fence 380 400 520 500\naddInstToInstGroup BND_CMU_FF [get_db insts {CMU/*} -if {.base_cell.is_flop==true}]'
                    : 'createInstGroup BND_CMU -fence 380 400 520 500\naddInstToInstGroup BND_CMU {CMU/*}')
            }
            value={commandText}
            onChange={e => setCommandText(e.target.value)}
            onKeyDown={e => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && commandText.trim()) {
                e.preventDefault()
                handleApplyCommands()
              }
            }}
          />

          <div className="fp-cmu-cmd-footer">
            <small className="fp-cmu-cmd-hint">
              FC <code>create_bound</code> · Innovus <code>createFence/Guide/InstGroup/setObjFPlanBox</code>
            </small>
            <div className="fp-cmu-cmd-submit">
              <button
                type="button"
                disabled={!commandText.trim()}
                className="fp-icon-btn"
                aria-label={t('입력 비우기')}
                title={t('입력 비우기')}
                onClick={() => {
                  setCommandText('')
                  setDiagnostics([])
                  setStatusBanner('')
                }}
              >
                <X size={12} />
              </button>
              <Button
                size="sm"
                variant="outline"
                disabled={!commandText.trim()}
                onClick={handleApplyCommands}
              >
                <Plus size={12} />{t('Command 반영')}
              </Button>
            </div>
          </div>

          {statusBanner && (
            <div className="fp-cmu-diag is-ok" role="status">
              <Check size={12} />
              <span>{statusBanner}</span>
            </div>
          )}
          {diagnostics.length > 0 && (
            <div className="fp-cmu-diag-list" role="alert">
              {diagnostics.slice(0, 4).map((d, i) => (
                <div key={i} className={`fp-cmu-diag is-${d.severity}`}>
                  <AlertTriangle size={12} />
                  <span>L{d.line}: {d.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {userBounds.length > 0 && (
        <div className="fp-cmu-bound-list">
          {userBounds.map((bound, idx) => {
            const isSelected = selectedBoundId === bound.id
            const isEditing = editingBoundId === bound.id
            const isVisible = bound.visible !== false
            const color = bound.color || USER_BOUND_PALETTE[idx % USER_BOUND_PALETTE.length]
            const [bx0, by0, bx1, by1] = boundBbox(bound)
            const bw = Math.max(0, bx1 - bx0)
            const bh = Math.max(0, by1 - by0)
            const analysis = boundAnalyses.get(bound.id)
            const stdUtil = boundStdUtils?.get(bound.id)
            const liveCmd = (bound.command || formatBoundCommand(bound)).trim()

            return (
              <div
                key={bound.id}
                className={`fp-cmu-bound-item${isSelected ? ' is-selected' : ''}${!isVisible ? ' is-hidden' : ''}`}
                style={isSelected ? { borderColor: color } : undefined}
              >
                <div className="fp-cmu-bound-row-top">
                  <button
                    type="button"
                    className="fp-icon-btn"
                    aria-label={isVisible ? t('{{name}} 숨기기', { name: bound.name }) : t('{{name}} 표시', { name: bound.name })}
                    title={isVisible ? t('도면에서 숨기기') : t('도면에 표시')}
                    onClick={() => {
                      onUserBoundsChange(userBounds.map(b => (b.id === bound.id ? { ...b, visible: !isVisible } : b)))
                      if (!isVisible) onEnsureBoundsLayerOn?.()
                    }}
                  >
                    {isVisible ? <Eye size={12} /> : <EyeOff size={12} />}
                  </button>
                  <button
                    type="button"
                    className="fp-cmu-swatch-btn"
                    style={{ background: color }}
                    aria-label={t('{{name}} 색상 변경', { name: bound.name })}
                    title={t('클릭하여 Bound 색상 변경')}
                    disabled={!canWrite}
                    onClick={() => {
                      const curIdx = USER_BOUND_PALETTE.findIndex(c => c.toLowerCase() === color.toLowerCase())
                      const nextColor = USER_BOUND_PALETTE[(curIdx + 1) % USER_BOUND_PALETTE.length]
                      onUserBoundsChange(userBounds.map(b => (b.id === bound.id ? { ...b, color: nextColor } : b)))
                    }}
                  />
                  <button
                    type="button"
                    className="fp-cmu-name-btn"
                    title={t('{{name}} — 클릭하여 도면에서 선택·편집', { name: bound.name })}
                    onClick={() => {
                      onSelectBound(isSelected ? null : bound.id)
                      onEnsureBoundsLayerOn?.()
                    }}
                  >
                    <code>{bound.name}</code>
                  </button>
                  <span className={`fp-cmu-tag is-tool-${bound.source_tool}`}>
                    {userBoundToolLabel(bound.source_tool)}
                  </span>
                  <span className="fp-cmu-tag">{USER_BOUND_TYPE_LABELS[bound.bound_type]}</span>
                  {canWrite ? (
                    <button
                      type="button"
                      className={`fp-cmu-tag fp-cmu-tag-btn${bound.ff_only ? ' is-ff-on' : ''}`}
                      aria-pressed={Boolean(bound.ff_only)}
                      data-testid={`bound-ff-toggle-${bound.name}`}
                      title={
                        bound.ff_only
                          ? t('FF only 활성 (FF+Latch Sequential만 대상) — 클릭하여 전체 셀로 전환')
                          : t('전체 셀·매크로 대상 — 클릭하여 FF only(FF+Latch)로 전환')
                      }
                      onClick={() => {
                        onUserBoundsChange(userBounds.map(b => (b.id === bound.id ? setBoundFfOnly(b, !b.ff_only) : b)))
                      }}
                    >
                      FF
                    </button>
                  ) : (
                    bound.ff_only && (
                      <span className="fp-cmu-tag is-ff-on" title={t('FF only (FF+Latch Sequential 전용)')}>
                        FF
                      </span>
                    )
                  )}
                  <div className="fp-cmu-row-actions">
                    <button
                      type="button"
                      className="fp-icon-btn"
                      title={t('Bound 위치로 화면 이동')}
                      aria-label={t('{{name}} 위치 포커스', { name: bound.name })}
                      onClick={() => {
                        onSelectBound(bound.id)
                        onEnsureBoundsLayerOn?.()
                        onFocusBound(bound)
                      }}
                    >
                      <Crosshair size={12} />
                    </button>
                    <button
                      type="button"
                      className={`fp-icon-btn${isEditing ? ' is-active' : ''}`}
                      title={t('Tcl Command 보기 / 수정')}
                      aria-label={t('{{name}} Command 보기 및 수정', { name: bound.name })}
                      onClick={() => {
                        if (isEditing) {
                          setEditingBoundId(null)
                          setEditingError('')
                        } else {
                          setEditingBoundId(bound.id)
                          setEditingDraft(liveCmd)
                          setEditingError('')
                          onSelectBound(bound.id)
                        }
                      }}
                    >
                      <Code2 size={12} />
                    </button>
                    <button
                      type="button"
                      className="fp-icon-btn"
                      title={t('Command 복사')}
                      aria-label={t('{{name}} Command 복사', { name: bound.name })}
                      onClick={() => void copyText(bound.id, liveCmd)}
                    >
                      {copiedId === bound.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    {canWrite && (
                      <button
                        type="button"
                        className="fp-icon-btn"
                        title={t('Bound 삭제')}
                        aria-label={t('{{label}} 삭제', { label: bound.name })}
                        onClick={() => {
                          if (selectedBoundId === bound.id) onSelectBound(null)
                          if (editingBoundId === bound.id) setEditingBoundId(null)
                          onUserBoundsChange(userBounds.filter(b => b.id !== bound.id))
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="fp-cmu-bound-meta">
                  <code className="fp-cmu-coords" title={t('면적 {{boundAreaUm2}} µm²', { boundAreaUm2: Math.round(analysis?.boundAreaUm2 ?? bw * bh).toLocaleString() })}>
                    ({fmt1(bx0)}, {fmt1(by0)})~({fmt1(bx1)}, {fmt1(by1)}) · {fmt1(bw)}×{fmt1(bh)}µm
                  </code>
                  {analysis && analysis.insidePct !== null ? (
                    <span
                      className={`fp-cmu-contain-pill is-${analysis.status}`}
                      title={
                        analysis.ffOnly
                          ? t('Sequential(FF+LAT) {{totalCells}} cells (포함 {{isApproximate}}{{estimatedInsideCells}} / 이탈 {{isApproximate2}}{{estimatedOutsideCells}}) · 조합논리·Hard Macro 제외', { totalCells: analysis.totalCells.toLocaleString(), isApproximate: analysis.isApproximate ? '~' : '', estimatedInsideCells: analysis.estimatedInsideCells.toLocaleString(), isApproximate2: analysis.isApproximate ? '~' : '', estimatedOutsideCells: analysis.estimatedOutsideCells.toLocaleString() })
                          : analysis.totalCells > 0
                            ? t('매칭 {{totalCells}} cells (포함 ~{{estimatedInsideCells}} / 이탈 ~{{estimatedOutsideCells}}){{outsideMacroCount}}', { totalCells: analysis.totalCells.toLocaleString(), estimatedInsideCells: analysis.estimatedInsideCells.toLocaleString(), estimatedOutsideCells: analysis.estimatedOutsideCells.toLocaleString(), outsideMacroCount: analysis.outsideMacros.length ? ` ${t('· Macro 이탈 {{count}}개', { count: analysis.outsideMacros.length })}` : '' })
                            : t('매칭 Macro {{matchedMacroNameCount}}개 · 이탈 {{outsideMacroCount}}개', { matchedMacroNameCount: analysis.matchedMacroNames.length, outsideMacroCount: analysis.outsideMacros.length })
                      }
                    >
                      {t('{{ffOnly}}포함 {{insidePct}}%{{isApproximate}}{{outsideMacroCount}}', { ffOnly: analysis.ffOnly ? 'FF/LAT ' : '', insidePct: analysis.insidePct.toFixed(1), isApproximate: analysis.estimatedOutsideCells > 0 ? ` ${t('· 이탈 {{isApproximate}}{{estimatedOutsideCells}}', { isApproximate: analysis.ffOnly && !analysis.isApproximate ? '' : '~', estimatedOutsideCells: analysis.estimatedOutsideCells.toLocaleString() })}` : '', outsideMacroCount: !analysis.ffOnly && analysis.outsideMacros.length > 0 ? ` ${t('· Macro {{outsideMacroCount}} 이탈', { outsideMacroCount: analysis.outsideMacros.length })}` : '' })}
                    </span>
                  ) : analysis?.ffOnly && analysis.ffDataUnavailable ? (
                    <span
                      className="fp-cmu-contain-pill is-unmatched"
                      title={t('이 버전의 Cell Pack(v1)에는 FF/Latch 분류 정보가 없어 FF only 포함률을 계산할 수 없습니다.')}
                    >
                      {t('FF 정보 없음')}
                    </span>
                  ) : analysis?.ffOnly && analysis.needsChunks.length > 0 ? (
                    <span className="fp-cmu-contain-pill is-unmatched">{t('FF 계산 중…')}</span>
                  ) : analysis?.ffOnly && analysis.matchedNodePaths.length > 0 && analysis.totalCells === 0 ? (
                    <span
                      className="fp-cmu-contain-pill is-unmatched"
                      title={t('매칭된 모듈 내에 FF/Latch 셀이 없습니다.')}
                    >
                      {t('FF/LAT 0개')}
                    </span>
                  ) : (
                    <span className="fp-cmu-contain-pill is-unmatched">
                      {bound.member_patterns.length > 0 ? t('대상 미매칭') : t('대상 미지정')}
                    </span>
                  )}
                  {stdUtil && (
                    <UtilTermTip
                      className={`fp-cmu-util-pill is-${utilSeverityTone(stdUtil.effectiveUtilPct)}`}
                      doc={
                        stdUtil.effectiveUtilPct !== null
                          ? {
                              title: `Effective STD Util ${stdUtil.effectiveUtilPct.toFixed(1)}%${stdUtil.grossUtilPct !== null ? ` · Gross ${stdUtil.grossUtilPct.toFixed(1)}%` : ''}`,
                              formula: `STD ${Math.round(stdUtil.stdCellAreaUm2).toLocaleString()} ÷ Placeable ${Math.round(stdUtil.placeableAreaUm2).toLocaleString()} µm²`,
                              desc: t('Bound 내 Macro·Halo·Hard Blockage{{blockedAreaUm2}}를 제외한 배치 가능 면적 대비 STD 셀 비율입니다.', { blockedAreaUm2: stdUtil.blockedAreaUm2 > 0.5 ? `(${Math.round(stdUtil.blockedAreaUm2).toLocaleString()} µm²)` : '' }),
                            }
                          : {
                              title: t('Effective STD Util (배치 불가)'),
                              desc: t('Bound 내부가 Macro/Hard Blockage로 채워져 배치 가능(Placeable) 면적이 없습니다.'),
                            }
                      }
                    >
                      STD {stdUtil.effectiveUtilPct !== null ? `${stdUtil.effectiveUtilPct.toFixed(1)}%` : t('배치불가')}
                      {stdUtil.grossUtilPct !== null && stdUtil.effectiveUtilPct !== null && Math.abs(stdUtil.effectiveUtilPct - stdUtil.grossUtilPct) >= 0.5
                        ? ` · Gross ${stdUtil.grossUtilPct.toFixed(0)}%`
                        : ''}
                    </UtilTermTip>
                  )}
                </div>

                {(bound.member_patterns.length > 0 || (analysis && analysis.matchedNodePaths.length > 0)) && (
                  <div className="fp-cmu-bound-targets">
                    <span className="fp-cmu-pat-list" title={bound.member_patterns.join(', ')}>
                      {bound.member_patterns.length > 0
                        ? bound.member_patterns.slice(0, 3).map((pat, pi) => <code key={pi}>{pat}</code>)
                        : <small className="text-muted-foreground">{t('이름 자동 매칭: {{matchedNodePaths}}', { matchedNodePaths: analysis?.matchedNodePaths.slice(0, 2).join(', ') })}</small>}
                      {bound.member_patterns.length > 3 && <small className="text-muted-foreground">+{bound.member_patterns.length - 3}</small>}
                    </span>
                    {onHighlightBoundTargets && analysis && analysis.matchedNodePaths.length > 0 && (
                      <button
                        type="button"
                        className="fp-cmu-mini-btn"
                        title={
                          bound.ff_only
                            ? t('매칭된 대상({{matchedNodePaths}})의 FF+Latch(Sequential) 셀만 도면에 색칠', { matchedNodePaths: analysis.matchedNodePaths.join(', ') })
                            : t('매칭된 대상({{matchedNodePaths}})을 도면에 색칠', { matchedNodePaths: analysis.matchedNodePaths.join(', ') })
                        }
                        onClick={() => onHighlightBoundTargets(analysis.matchedNodePaths, bound.name, color, Boolean(bound.ff_only))}
                      >
                        <Paintbrush size={10} />{bound.ff_only ? t('FF+LAT 색칠') : t('대상 색칠')}
                      </button>
                    )}
                  </div>
                )}

                {isSelected && canWrite && !isEditing && (
                  <div className="fp-cmu-live-cmd">
                    <pre title={t('도면에서 테두리 드래그=이동 · 핸들 드래그=크기 조절 시 좌표가 자동 반영됩니다')}><code>{liveCmd}</code></pre>
                    <small className="fp-cmu-drag-tip">{t('도면에서 테두리 드래그=이동 · 꼭짓점/변 핸들=크기 조절')}</small>
                  </div>
                )}

                {isEditing && (
                  <div className="fp-cmu-inline-edit">
                    <textarea
                      rows={3}
                      className="fp-cmu-cmd-input"
                      readOnly={!canWrite}
                      value={editingDraft}
                      onChange={e => setEditingDraft(e.target.value)}
                    />
                    {editingError && <small className="fp-cmu-edit-err">{editingError}</small>}
                    <div className="fp-cmu-edit-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditingBoundId(null)
                          setEditingError('')
                        }}
                      >
                        {t('닫기')}
                      </Button>
                      {canWrite && (
                        <Button size="sm" variant="outline" onClick={() => handleSaveBoundEdit(bound)}>
                          <Check size={12} />{t('수정 반영')}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
