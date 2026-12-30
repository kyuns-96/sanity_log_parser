/**
 * The Mermaid Data-path as a flowchart under the drawing. Pointing at a block or an arrow shows it on the drawing and
 * the other way round, so the drawing itself only needs the arrows that are being looked at.
 */

import { useEffect, useMemo, useRef } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, GitFork, ListOrdered } from 'lucide-react'
import type { CellLegendItem } from './types'
import { flowchartHighlight, groupColor, isLost, nodeInk, labelY, nodeShapePath, type FlowchartHighlight } from './flowchartDrawing'
import type { FlowchartEdgePath, FlowchartLayout } from '../flowchartLayout'
import { inkOn } from '../mermaidStyle'
import { flowViewsOf, type DataFlowEdge, type DataFlowStepPlan, type FlowStepMode, type FlowView } from '../mermaidDataPath'
import { useTranslation } from 'react-i18next'

const HEAD_H = 34
const MAX_BODY_H = 268
/** Smaller than this the labels are hard to read, so a wider diagram scrolls instead. */
const MIN_SCALE = 0.76

/** Size at which the whole diagram shows, and the room it takes under the drawing. */
export function flowchartFit(layout: FlowchartLayout, stageW: number, open: boolean): { scale: number; dockH: number } {
  const scale = Math.max(MIN_SCALE, Math.min(1, (stageW - 12) / layout.width, MAX_BODY_H / layout.height))
  const scrolls = layout.width * scale > stageW - 12
  const bodyH = Math.min(MAX_BODY_H, Math.ceil(layout.height * scale)) + (scrolls ? 12 : 2)
  return { scale, dockH: HEAD_H + (open ? bodyH : 0) }
}

export interface FlowchartDockProps {
  layout: FlowchartLayout
  flowEdges: readonly DataFlowEdge[]
  legendItems: readonly CellLegendItem[]
  stepPlan: DataFlowStepPlan
  activeStepIndex: number
  stepMode: FlowStepMode
  flowView: FlowView | null
  /** The arrows shown around the block pointed at. */
  scope: readonly DataFlowEdge[] | null
  /** Arrows between subgraphs that the floorplan leaves out. */
  omitted: number
  focusKey: string
  selectedKey: string
  hoveredEdgeId: string
  stageW: number
  open: boolean
  isPaneActive: boolean
  onOpenChange: (open: boolean) => void
  onHoverNode: (key: string) => void
  onHoverEdge: (id: string) => void
  onSelectNode: (key: string) => void
  onStepChange: (step: number) => void
  onStepModeChange: (mode: FlowStepMode) => void
  onFlowViewChange?: (view: FlowView | null) => void
}

const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(el.tagName))

export function FlowchartDock({
  layout, flowEdges, legendItems, stepPlan, activeStepIndex, stepMode, flowView, omitted, scope,
  focusKey, selectedKey, hoveredEdgeId, stageW, open, isPaneActive,
  onOpenChange, onHoverNode, onHoverEdge, onSelectNode, onStepChange, onStepModeChange, onFlowViewChange,
}: FlowchartDockProps) {
  const { t } = useTranslation()
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const { scale, dockH } = flowchartFit(layout, stageW, open)
  const stepCount = stepPlan.steps.length
  const stepping = stepMode !== 'all' && activeStepIndex > 0
  const step = stepping ? stepPlan.steps[activeStepIndex - 1] : null
  const colorByKey = useMemo(() => new Map(legendItems.map(it => [it.key, it.layer.color])), [legendItems])
  const lit: FlowchartHighlight | null = useMemo(
    () => flowchartHighlight(flowEdges, { hoveredEdgeId, focusKey, step, scope }),
    [flowEdges, hoveredEdgeId, focusKey, step, scope],
  )
  const inView = useMemo(() => {
    const view = flowViewsOf(flowEdges).find(v => v.view === flowView)
    return view && view.view === 'key' ? new Set(view.edges.map(e => e.id)) : null
  }, [flowEdges, flowView])
  const showControl = flowView === 'all'

  const go = (delta: 1 | -1) => {
    if (!stepping) onStepModeChange('step')
    onStepChange(stepping ? ((activeStepIndex - 1 + delta + stepCount) % stepCount) + 1 : delta > 0 ? 1 : stepCount)
  }
  const goRef = useRef(go)
  goRef.current = go
  const canStep = stepCount > 1
  useEffect(() => {
    if (!isPaneActive || !canStep) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.ctrlKey || ev.metaKey || isTyping(ev.target)) return
      const delta = ev.altKey ? (ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowRight' ? 1 : 0) : ev.key === '[' ? -1 : ev.key === ']' ? 1 : 0
      if (!delta) return
      ev.preventDefault()
      goRef.current(delta)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isPaneActive, canStep])

  // Bring the current step, or the block picked on the drawing, into view when the diagram is wider than the dock.
  const target = step ? step.nodeGroupIds.map(g => `grp:${g}`).join() : selectedKey
  useEffect(() => {
    const body = bodyRef.current
    if (!body || !target) return
    const keys = target.split(',')
    const boxes = layout.nodes.filter(n => keys.includes(`grp:${n.groupId}`))
    if (!boxes.length) return
    const x0 = Math.min(...boxes.map(n => n.x)) * scale
    const x1 = Math.max(...boxes.map(n => n.x + n.w)) * scale
    const y0 = Math.min(...boxes.map(n => n.y)) * scale
    const y1 = Math.max(...boxes.map(n => n.y + n.h)) * scale
    const seen = x0 >= body.scrollLeft && x1 <= body.scrollLeft + body.clientWidth && y0 >= body.scrollTop && y1 <= body.scrollTop + body.clientHeight
    if (!seen) body.scrollTo({ left: (x0 + x1 - body.clientWidth) / 2, top: (y0 + y1 - body.clientHeight) / 2, behavior: 'smooth' })
  }, [target, layout, scale])

  const nameOf = useMemo(() => new Map(layout.nodes.map(n => [n.groupId, n.label])), [layout])
  const edgeTitle = ({ edge: e }: FlowchartEdgePath) =>
    `${nameOf.get(e.fromGroupId)} ${e.bidirectional ? '↔' : '→'} ${nameOf.get(e.toGroupId)}${e.label ? ` · ${e.label}` : ''}`
  const edgeClass = (p: FlowchartEdgePath) => {
    const on = lit?.edgeIds.has(p.edge.id)
    const faint = lit ? !on : inView ? !inView.has(p.edge.id) : false
    return `fp-fc-edge is-${p.edge.style}${on ? ' is-lit' : ''}${faint ? ' is-faint' : ''}`
  }
  const drawEdge = (p: FlowchartEdgePath) => {
    const on = lit?.edgeIds.has(p.edge.id)
    const marker = `url(#${on ? 'fp-fc-tip-lit' : 'fp-fc-tip'})`
    return (
      <g key={p.edge.id} className={edgeClass(p)} onMouseEnter={() => onHoverEdge(p.edge.id)} onMouseLeave={() => onHoverEdge('')}>
        <title>{edgeTitle(p)}</title>
        <path d={p.d} className="fp-fc-hit" />
        <path d={p.d} className="fp-fc-line" markerEnd={marker} markerStart={p.edge.bidirectional ? marker : undefined} />
      </g>
    )
  }
  const drawText = (p: FlowchartEdgePath) => p.text && (
    <text key={p.edge.id} x={p.textX} y={p.textY - 3.5} className={`fp-fc-width ${edgeClass(p)}`}>{p.text}</text>
  )
  const control = layout.controlEdges.filter(p => showControl || lit?.edgeIds.has(p.edge.id))
  // Lit arrows go on top of the others.
  const data = lit ? [...layout.edges].sort((a, b) => Number(lit.edgeIds.has(a.edge.id)) - Number(lit.edgeIds.has(b.edge.id))) : layout.edges

  return (
    <section className="fp-fc-dock" style={{ height: dockH }} aria-label={t('데이터 흐름도')}>
      <header className="fp-fc-head">
        <GitFork size={13} aria-hidden="true" />
        <b>{t('데이터 흐름')}</b>
        <span className="fp-fc-note">{step ? step.title : omitted > 0 ? t('가장 긴 흐름만 표시 · 숨긴 연결 {{count}}개는 묶음을 누르면 보입니다', { count: omitted }) : t('묶음을 누르면 안쪽 흐름이 펼쳐집니다')}</span>
        {layout.edges.length > 0 && onFlowViewChange && (
          <button type="button" className="fp-fc-btn" aria-pressed={showControl} onClick={() => onFlowViewChange(showControl ? null : 'all')}>
            <svg width="16" height="6" aria-hidden="true"><path d="M0 3H16" className="fp-fc-dash" /></svg>{t('모든 연결')}
          </button>
        )}
        {canStep && (stepping ? (
          <span className="fp-fc-steps" role="group" aria-label={t('흐름 단계')}>
            <button type="button" className="fp-fc-btn is-icon" aria-label={t('이전 단계')} title={t('이전 단계 ([)')} onClick={() => go(-1)}><ChevronLeft size={14} /></button>
            <em>{activeStepIndex} / {stepCount}</em>
            <button type="button" className="fp-fc-btn is-icon" aria-label={t('다음 단계')} title={t('다음 단계 (])')} onClick={() => go(1)}><ChevronRight size={14} /></button>
            <button type="button" className="fp-fc-btn" onClick={() => onStepModeChange('all')}>{t('전체 보기')}</button>
          </span>
        ) : (
          <button type="button" className="fp-fc-btn" title={t('단축키 [ 와 ]')} onClick={() => go(1)}>
            <ListOrdered size={13} aria-hidden="true" />{t('순서대로 보기')}
          </button>
        ))}
        <button type="button" className="fp-fc-btn is-icon" aria-expanded={open} aria-label={open ? t('흐름도 접기') : t('흐름도 펼치기')} onClick={() => onOpenChange(!open)}>
          {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </header>
      {open && (
        <div ref={bodyRef} className="fp-fc-body">
          <svg width={layout.width * scale} height={layout.height * scale} viewBox={`0 0 ${layout.width} ${layout.height}`}>
            <defs>
              {['fp-fc-tip', 'fp-fc-tip-lit'].map(id => (
                <marker key={id} id={id} className={id} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                  <path d="M0 0.6L8 4L0 7.4z" />
                </marker>
              ))}
            </defs>
            {layout.groups.map(g => {
              const { fill, stroke, color, strokeWidth, dash } = g.style || {}
              return (
                <g key={g.id} className="fp-fc-group" style={{ color: groupColor(g, colorByKey) }}>
                  <rect x={g.x} y={g.y} width={g.w} height={g.h} rx={8} style={{ fill, stroke, strokeWidth, strokeDasharray: dash }} />
                  <text x={g.x + 11} y={g.y + 16} style={{ fill: color ?? (fill && inkOn(fill)) }}>{g.title}</text>
                </g>
              )
            })}
            {data.map(drawEdge)}
            {layout.nodes.map(n => {
              const key = `grp:${n.groupId}`
              const color = colorByKey.get(key)
              const faint = lit ? !lit.keys.has(key) : false
              const lost = isLost(n, color)
              const { fill, stroke, strokeWidth, dash } = n.style || {}
              return (
                <g
                  key={n.groupId}
                  role="button"
                  tabIndex={color ? 0 : undefined}
                  aria-pressed={key === selectedKey}
                  className={`fp-fc-node${color ? '' : lost ? ' is-absent is-lost' : ' is-absent'}${faint ? ' is-faint' : ''}${key === selectedKey || key === focusKey ? ' is-on' : ''}`}
                  style={color ? { color } : undefined}
                  onMouseEnter={() => color && onHoverNode(key)}
                  onMouseLeave={() => onHoverNode('')}
                  onClick={() => color && onSelectNode(key === selectedKey ? '' : key)}
                  onKeyDown={e => {
                    if (e.key !== 'Enter' || !color) return
                    e.preventDefault()
                    onSelectNode(key === selectedKey ? '' : key)
                  }}
                >
                  <title>{[n.label, lost ? t('도면에서 찾지 못함') : !color && t('도면에 없는 블록(그림 전용)'), n.undeclared && t('선언 없이 화살표에만 나옴')].filter(Boolean).join(' · ')}</title>
                  <path d={nodeShapePath(n)} className="fp-fc-shape" style={{ fill, stroke, strokeWidth, strokeDasharray: dash }} />
                  {lost && <text x={n.x + n.w - 9} y={n.y + 14} className="fp-fc-lost">?</text>}
                  <text x={n.x + n.w / 2} y={labelY(n) + 4} className="fp-fc-label" style={{ fill: nodeInk(n) }}>{n.label}</text>
                </g>
              )
            })}
            {control.map(drawEdge)}
            {[...data, ...control].map(drawText)}
          </svg>
        </div>
      )}
    </section>
  )
}
