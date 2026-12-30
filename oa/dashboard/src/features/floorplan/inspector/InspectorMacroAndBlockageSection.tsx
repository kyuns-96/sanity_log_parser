import { useDeferredValue, useMemo } from 'react'
import { ChevronDown, ChevronRight, Plus, RotateCcw, ShieldBan, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { clamp, round2 } from '@/lib/math'
import {
  BLOCKAGE_KIND_META,
  blockageBbox,
  deleteUserBlockage,
  resolveEffectiveBlockages,
  restoreDefBlockage,
} from '../canvas/blockageModel'
import {
  DEF_TO_ICC2,
  orientedSize,
  type EffectiveMacroBox,
  type MacroBox,
  type MacroOverride,
} from '../floorplanApi'
import type { ModuleLayer } from '../moduleContours'
import { HierPathText, KIND_LABELS } from './InspectorPrimitives'
import type { FloorplanInspectorProps, MacroKindFilter, OpenCopyMenuFn, SandboxEvaluation } from './inspectorTypes'
import { useTranslation } from 'react-i18next'

function applyMacroHaloOverride(
  macro: EffectiveMacroBox,
  nextHalo: [number, number, number, number],
  canWrite: boolean,
  overrides: Map<string, MacroOverride>,
  onOverridesChange?: (next: Map<string, MacroOverride>) => void,
  onEnsureHaloLayerOn?: () => void,
) {
  if (!canWrite || !onOverridesChange) return
  const clamped = nextHalo.map(v => clamp(round2(Number.isFinite(v) ? v : 0), 0, 500)) as [number, number, number, number]
  const next = new Map(overrides)
  next.set(macro.inst_name, {
    inst_name: macro.inst_name,
    llx: macro.llx,
    lly: macro.lly,
    orient: macro.orient,
    halo_um: clamped,
    locked: macro.locked,
  })
  onOverridesChange(next)
  if (clamped.some(v => v > 0)) onEnsureHaloLayerOn?.()
}

export function InspectorSelectedMacroCard({
  inspectorProps,
  liveSandbox,
}: {
  inspectorProps: FloorplanInspectorProps
  liveSandbox: SandboxEvaluation | null
}) {
  const { t } = useTranslation()
  const {
    scene,
    selectedInst,
    canWrite,
    overrides,
    onOverridesChange,
    onEnsureHaloLayerOn,
  } = inspectorProps

  const selectedMacro: EffectiveMacroBox | null = useMemo(
    () => liveSandbox?.effectiveMacros.find(m => m.inst_name === selectedInst) || null,
    [liveSandbox, selectedInst],
  )
  if (!selectedMacro) return null

  const origMacro = scene?.macros.find(m => m.inst_name === selectedMacro.inst_name)
  const hasHalo = selectedMacro.halo_um.some(v => v > 0)
  const haloChanged = Boolean(origMacro && selectedMacro.halo_um.some((v, idx) => Math.abs(v - origMacro.halo_um[idx]) > 1e-3))
  const sideLabels = ['L', 'B', 'R', 'T'] as const

  return (
    <section className="fp-card fp-selected-macro" aria-label={t('선택 Hard Macro 정보')}>
      <div className="fp-selected-macro-head">
        <div className="fp-row-btns fp-selected-macro-badges">
          <Badge variant="outline">{KIND_LABELS[selectedMacro.kind]} · {selectedMacro.orient} ({DEF_TO_ICC2[selectedMacro.orient]})</Badge>
          {selectedMacro.locked && <Badge variant="outline">{t('잠금')}</Badge>}
          {selectedMacro.changed && <Badge variant="secondary">{t('수정됨 Δ')}</Badge>}
          {selectedMacro.polygon && selectedMacro.polygon.length >= 3 && (
            <Badge variant="outline">{t('다각형 {{polygonCount}}꼭짓점', { polygonCount: selectedMacro.polygon.length })}</Badge>
          )}
          {selectedMacro.bist_group && <Badge variant="outline">BIST {selectedMacro.bist_group}</Badge>}
        </div>
        <strong className="fp-selected-macro-name" title={selectedMacro.inst_name}>{selectedMacro.inst_name}</strong>
      </div>
      <div className="fp-selected-macro-master">
        <span>Master</span>
        <code title={selectedMacro.master}>{selectedMacro.master}</code>
      </div>
      <div className="fp-selected-macro-kv">
        <span>
          <em>{t('좌표')}</em>
          <code className="fp-coord-val">({selectedMacro.llx}, {selectedMacro.lly}) µm</code>
        </span>
        <span>
          <em>{t('크기')}</em>
          <code className="fp-coord-val">{orientedSize(selectedMacro.width, selectedMacro.height, selectedMacro.orient).join(' × ')} µm</code>
        </span>
        <span>
          <em>Halo</em>
          <code className="fp-coord-val">{selectedMacro.halo_um.join('/')} µm</code>
        </span>
      </div>
      {canWrite && onOverridesChange && (
        <div className="fp-halo-editor" aria-label={t('선택 Macro Halo 편집')}>
          <div className="fp-halo-editor-head">
            <span>{t('Halo 편집 (µm)')}</span>
            <div className="fp-halo-editor-btns">
              {!hasHalo ? (
                <button
                  type="button"
                  className="fp-link-btn"
                  onClick={() => applyMacroHaloOverride(selectedMacro, [10, 10, 10, 10], canWrite, overrides, onOverridesChange, onEnsureHaloLayerOn)}
                >
                  {t('+ Halo 추가 (10µm)')}
                </button>
              ) : (
                <button
                  type="button"
                  className="fp-link-btn is-danger"
                  onClick={() => applyMacroHaloOverride(selectedMacro, [0, 0, 0, 0], canWrite, overrides, onOverridesChange, onEnsureHaloLayerOn)}
                >
                  {t('삭제 (0)')}
                </button>
              )}
              {haloChanged && origMacro && (
                <button
                  type="button"
                  className="fp-link-btn"
                  onClick={() => applyMacroHaloOverride(selectedMacro, [...origMacro.halo_um] as [number, number, number, number], canWrite, overrides, onOverridesChange, onEnsureHaloLayerOn)}
                >
                  {t('원복')}
                </button>
              )}
            </div>
          </div>
          <div className="fp-halo-editor-grid">
            {sideLabels.map((lbl, idx) => (
              <label key={lbl} className="fp-halo-side-field">
                <span>{lbl}</span>
                <input
                  type="number"
                  min={0}
                  max={500}
                  step={1}
                  aria-label={`Halo ${lbl} (µm)`}
                  value={selectedMacro.halo_um[idx]}
                  onChange={e => {
                    const nextH: [number, number, number, number] = [...selectedMacro.halo_um]
                    nextH[idx] = Math.max(0, Number(e.target.value) || 0)
                    applyMacroHaloOverride(selectedMacro, nextH, canWrite, overrides, onOverridesChange, onEnsureHaloLayerOn)
                  }}
                />
              </label>
            ))}
          </div>
        </div>
      )}
      {selectedMacro.attributes && Object.keys(selectedMacro.attributes).length > 0 && (
        <div className="fp-layer-chips">
          {Object.entries(selectedMacro.attributes).map(([k, v]) => (
            <Badge key={k} variant="outline">{k}: {String(v)}</Badge>
          ))}
        </div>
      )}
    </section>
  )
}

export function InspectorMacroAndBlockageSection({
  inspectorProps,
  liveSandbox,
  hierSep,
  moduleLayerByPath,
  macroKindFilter,
  onMacroKindFilterChange,
  macroQuery,
  onMacroQueryChange,
  macroListLimit,
  onMacroListLimitChange,
  macroListOpen,
  onMacroListOpenChange,
  blkCardOpen,
  onBlkCardOpenChange,
  focusMacroOnCanvas,
  openCopyMenu,
}: {
  inspectorProps: FloorplanInspectorProps
  liveSandbox: SandboxEvaluation | null
  hierSep: string
  moduleLayerByPath: Map<string, ModuleLayer>
  macroKindFilter: MacroKindFilter
  onMacroKindFilterChange: (next: MacroKindFilter) => void
  macroQuery: string
  onMacroQueryChange: (next: string) => void
  macroListLimit: number
  onMacroListLimitChange: (updater: (prev: number) => number) => void
  macroListOpen: boolean
  onMacroListOpenChange: (updater: (prev: boolean) => boolean) => void
  blkCardOpen: boolean
  onBlkCardOpenChange: (updater: (prev: boolean) => boolean) => void
  focusMacroOnCanvas: (m: EffectiveMacroBox, toggle?: boolean) => void
  openCopyMenu: OpenCopyMenuFn
}) {
  const { t } = useTranslation()
  const {
    scene,
    selectedInst,
    selectedSet,
    overrides,
    userBlockages = [],
    onUserBlockagesChange,
    selectedBlockageId = null,
    onSelectBlockage,
    onFocusBlockage,
    blockageDrawKind = null,
    onBlockageDrawKindChange,
    onEnsureHaloLayerOn,
    canWrite,
  } = inspectorProps

  const deferredMacroQuery = useDeferredValue(macroQuery)

  const presentKinds = useMemo(() => {
    const s = new Set<MacroBox['kind']>()
    for (const m of scene?.macros || []) s.add(m.kind)
    return (['subblock', 'sram', 'macro'] as const).filter(k => s.has(k))
  }, [scene?.macros])

  const filteredMacros = useMemo(() => {
    const list = liveSandbox?.effectiveMacros || []
    const q = deferredMacroQuery.trim().toLowerCase()
    return list.filter(m => {
      if (macroKindFilter === 'changed' && !m.changed) return false
      if (macroKindFilter !== 'all' && macroKindFilter !== 'changed' && m.kind !== macroKindFilter) return false
      if (q && !m.inst_name.toLowerCase().includes(q) && !m.master.toLowerCase().includes(q)) return false
      return true
    })
  }, [liveSandbox?.effectiveMacros, macroKindFilter, deferredMacroQuery])

  const effectiveBlockagesRes = useMemo(
    () => resolveEffectiveBlockages(scene?.regions, userBlockages),
    [scene?.regions, userBlockages],
  )

  const modifiedHaloCount = useMemo(() => {
    if (!scene) return 0
    let cnt = 0
    for (const m of scene.macros) {
      const ov = overrides.get(m.inst_name)
      if (ov?.halo_um && ov.halo_um.some((v, idx) => Math.abs(v - m.halo_um[idx]) > 1e-3)) cnt++
    }
    return cnt
  }, [scene, overrides])

  const isBlkExpanded = blkCardOpen || Boolean(blockageDrawKind)

  return (
    <>
      <section className="fp-card fp-blk-card is-collapsible" aria-label={t('전체 Hard Macro 목록')}>
        <button
          type="button"
          className="fp-blk-collapse-toggle"
          aria-expanded={macroListOpen}
          onClick={() => onMacroListOpenChange(prev => !prev)}
        >
          <span className="fp-blk-collapse-title">
            {macroListOpen
              ? <ChevronDown size={13} aria-hidden="true" />
              : <ChevronRight size={13} aria-hidden="true" />}
            <span>{t('전체 Hard Macro 목록 ({{filteredMacroCount}}/{{effectiveMacroCount}})', { filteredMacroCount: filteredMacros.length, effectiveMacroCount: liveSandbox?.effectiveMacros.length || 0 })}</span>
          </span>
          {liveSandbox && liveSandbox.changedCount > 0 && (
            <span className="fp-pill is-ok">{t('변경 {{count}}개', { count: liveSandbox.changedCount })}</span>
          )}
        </button>

        {macroListOpen && (
          <div className="fp-blk-collapse-body">
            <div className="fp-macro-filter-bar">
              <div className="fp-layer-chips">
                <button
                  type="button"
                  className={`fp-chip-toggle${macroKindFilter === 'all' ? ' is-on' : ''}`}
                  onClick={() => onMacroKindFilterChange('all')}
                >
                  {t('전체')}
                </button>
                {presentKinds.map(k => (
                  <button
                    key={k}
                    type="button"
                    className={`fp-chip-toggle${macroKindFilter === k ? ' is-on' : ''}`}
                    onClick={() => onMacroKindFilterChange(k)}
                  >
                    {KIND_LABELS[k]}
                  </button>
                ))}
                {(liveSandbox?.changedCount || 0) > 0 && (
                  <button
                    type="button"
                    className={`fp-chip-toggle${macroKindFilter === 'changed' ? ' is-on' : ''}`}
                    onClick={() => onMacroKindFilterChange('changed')}
                  >
                    {t('변경됨 Δ')}
                  </button>
                )}
              </div>
              <input
                type="text"
                className="fp-macro-search"
                placeholder={t('Hard Macro 이름 / 마스터 검색…')}
                value={macroQuery}
                onChange={e => onMacroQueryChange(e.target.value)}
              />
            </div>

            <div className="fp-compact-list">
              {filteredMacros.slice(0, macroListLimit).map(m => {
                const macLayer = moduleLayerByPath.get(m.inst_name)
                return (
                  <button
                    key={m.inst_name}
                    type="button"
                    className={`fp-list-row fp-macro-list-row${(selectedInst === m.inst_name || selectedSet.has(m.inst_name)) ? ' is-selected' : ''}`}
                    style={macLayer ? { borderLeftColor: macLayer.color, borderLeftWidth: 3 } : undefined}
                    title={t('{{instName}}\nMaster: {{master}}\n좌표: ({{llx}}, {{lly}}) µm · {{orient}}\n클릭: 선택·확대 · Shift/Ctrl+클릭: 다중 선택 · 우클릭: 경로·이름 복사', { instName: m.inst_name, master: m.master, llx: m.llx, lly: m.lly, orient: m.orient })}
                    onClick={e => focusMacroOnCanvas(m, e.shiftKey || e.ctrlKey || e.metaKey)}
                    onContextMenu={e =>
                      openCopyMenu(e, {
                        fullPath: m.inst_name,
                        separator: hierSep,
                        badge: KIND_LABELS[m.kind],
                      })
                    }
                  >
                    <span className="fp-macro-row-top">
                      {macLayer && (
                        <i className="fp-mod-swatch is-vivid" style={{ background: macLayer.color, borderColor: macLayer.color }} aria-hidden="true" />
                      )}
                      <span className={`fp-kind-tag kind-${m.kind}`}>{KIND_LABELS[m.kind]}</span>
                      <HierPathText path={m.inst_name} />
                      {(m.locked || m.changed) && (
                        <span className="fp-macro-row-flags">
                          {m.locked && <small title={t('잠금')}>🔒</small>}
                          {m.changed && <span className="fp-delta-mark">Δ</span>}
                        </span>
                      )}
                    </span>
                    <span className="fp-macro-row-sub">
                      <small className="fp-macro-row-master">{m.master}</small>
                      <code className="fp-coord-val">({m.llx}, {m.lly}) · {m.orient}</code>
                    </span>
                  </button>
                )
              })}
              {filteredMacros.length > macroListLimit && (
                <button
                  type="button"
                  className="fp-link-btn"
                  style={{ padding: '4px 6px', justifyContent: 'center' }}
                  onClick={() => onMacroListLimitChange(n => n + 100)}
                >
                  {t('+ {{count}}개 더 보기 ({{searchRowLimit}}/{{matchedInstanceCount}})', { count: Math.min(100, filteredMacros.length - macroListLimit), searchRowLimit: macroListLimit, matchedInstanceCount: filteredMacros.length.toLocaleString() })}
                </button>
              )}
              {!filteredMacros.length && <small className="text-muted-foreground">{t('조건에 맞는 Hard Macro가 없습니다.')}</small>}
            </div>
          </div>
        )}
      </section>

      {scene && (
        <section className="fp-card fp-blk-card is-collapsible" aria-label={t('Halo 및 Blockage 편집')}>
          <button
            type="button"
            className="fp-blk-collapse-toggle"
            aria-expanded={isBlkExpanded}
            onClick={() => onBlkCardOpenChange(prev => !prev)}
          >
            <span className="fp-blk-collapse-title">
              {isBlkExpanded
                ? <ChevronDown size={13} aria-hidden="true" />
                : <ChevronRight size={13} aria-hidden="true" />}
              <ShieldBan size={12} aria-hidden="true" />
              <span>{t('Halo · Blockage 편집 ({{activeCount}})', { activeCount: effectiveBlockagesRes.active.length })}</span>
            </span>
            <span className="fp-row-btns">
              {modifiedHaloCount > 0 && (
                <span className="fp-pill is-ok">Halo Δ {modifiedHaloCount}</span>
              )}
              {effectiveBlockagesRes.modifiedCount > 0 && (
                <span className="fp-pill is-ok">Δ {effectiveBlockagesRes.modifiedCount}</span>
              )}
            </span>
          </button>

          {isBlkExpanded && (
            <div className="fp-blk-collapse-body">
              {canWrite && onUserBlockagesChange && onBlockageDrawKindChange && (
                <div className="fp-blk-add-bar" role="group" aria-label={t('Blockage 추가 그리기')}>
                  {(['soft_blockage', 'blockage', 'partial_blockage'] as const).map(bk => {
                    const active = blockageDrawKind === bk
                    return (
                      <button
                        key={bk}
                        type="button"
                        className={`fp-chip-toggle${active ? ' is-on' : ''}`}
                        aria-pressed={active}
                        title={BLOCKAGE_KIND_META[bk].description}
                        onClick={() => {
                          if (active) {
                            onBlockageDrawKindChange(null)
                          } else {
                            onEnsureHaloLayerOn?.()
                            onSelectBlockage?.(null)
                            onBlockageDrawKindChange(bk)
                          }
                        }}
                      >
                        <Plus size={11} aria-hidden="true" />
                        <span>{bk === 'soft_blockage' ? 'Soft' : bk === 'blockage' ? 'Hard' : 'Partial'}</span>
                      </button>
                    )
                  })}
                </div>
              )}

              {effectiveBlockagesRes.active.length === 0 ? (
                <div className="fp-blk-empty">
                  {t('등록된 Blockage가 없습니다. 위 버튼으로 도면에 드래그해 추가하거나, Hard Macro를 선택해 Halo를 편집하세요.')}
                </div>
              ) : (
                <div className="fp-compact-list fp-blk-list">
                  {effectiveBlockagesRes.active.map(blk => {
                    const [x0, y0, x1, y1] = blockageBbox(blk.points)
                    const isSel = selectedBlockageId === blk.id
                    const kindTag = blk.kind === 'partial_blockage'
                      ? `PARTIAL ${Math.round(blk.max_density_pct ?? 50)}%`
                      : BLOCKAGE_KIND_META[blk.kind].shortLabel
                    return (
                      <div key={blk.id} className={`fp-blk-list-row${isSel ? ' is-selected' : ''}`}>
                        <button
                          type="button"
                          className="fp-blk-list-main"
                          title={`${blk.name} (${BLOCKAGE_KIND_META[blk.kind].label}) · (${x0}, ${y0})~(${x1}, ${y1}) µm`}
                          onClick={() => {
                            onEnsureHaloLayerOn?.()
                            onSelectBlockage?.(blk.id)
                            onFocusBlockage?.(blk)
                          }}
                        >
                          <span className={`fp-blk-kind-pill is-${blk.kind}`}>{kindTag}</span>
                          <strong className="fp-blk-list-name">{blk.name}{blk.modified ? ' Δ' : ''}</strong>
                          <span className="fp-blk-list-dim">{Math.round(x1 - x0)}×{Math.round(y1 - y0)}µm</span>
                        </button>
                        {canWrite && onUserBlockagesChange && (
                          <button
                            type="button"
                            className="fp-blk-list-del"
                            aria-label={t('{{label}} 삭제', { label: blk.name })}
                            title={t('Blockage 삭제')}
                            onClick={() => {
                              onUserBlockagesChange(deleteUserBlockage(userBlockages, blk))
                              if (selectedBlockageId === blk.id) onSelectBlockage?.(null)
                            }}
                          >
                            <Trash2 size={11} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {effectiveBlockagesRes.deletedDef.length > 0 && canWrite && onUserBlockagesChange && (
                <div className="fp-blk-deleted-strip">
                  <span>{t('삭제된 DEF Blockage ({{deletedDefCount}})', { deletedDefCount: effectiveBlockagesRes.deletedDef.length })}</span>
                  <div className="fp-blk-deleted-chips">
                    {effectiveBlockagesRes.deletedDef.map(del => (
                      <button
                        key={del.source_key || del.id}
                        type="button"
                        className="fp-link-btn"
                        title={t('{{name}} 복원', { name: del.name })}
                        onClick={() => onUserBlockagesChange(restoreDefBlockage(userBlockages, del.source_key || del.id))}
                      >
                        <RotateCcw size={10} aria-hidden="true" />
                        <span>{t('{{name}} 복원', { name: del.name })}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </>
  )
}
