/**
 * Slim bottom floating stepper bar for sequential Mermaid Data-path inspection.
 * Keeps the floorplan clean by stepping through pipeline stages (or individual edges)
 * with prev/next, autoplay, jump menu, focus-to-step, and mode/unit switches.
 */

import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Crosshair,
  GitFork,
  Pause,
  Play,
} from 'lucide-react'
import {
  FLOW_STEP_MODE_LABEL,
  FLOW_STEP_UNIT_LABEL,
  type DataFlowStepPlan,
  type FlowStepMode,
  type FlowStepUnit,
} from '../mermaidDataPath'

export interface DataFlowStepBarProps {
  stepPlan: DataFlowStepPlan
  activeStepIndex: number
  flowStepMode: FlowStepMode
  flowStepUnit: FlowStepUnit
  totalEdgeCount: number
  isPaneActive?: boolean
  onStepChange: (step: number) => void
  onStepModeChange: (mode: FlowStepMode) => void
  onStepUnitChange: (unit: FlowStepUnit) => void
  onFocusCurrentStep?: () => void
  canFocusCurrentStep?: boolean
}

const STEP_MODES: readonly FlowStepMode[] = ['step', 'trail', 'all']
const MODE_HINTS: Record<FlowStepMode, string> = {
  step: '현재 Step의 블록·화살표·라벨만 표시 (Floorplan 최대 확보)',
  trail: 'Step 1부터 현재 Step까지 누적 표시 (지나온 경로는 옅은 궤적·번호만)',
  all: '전체 흐름 개요 보기 (노드가 많으면 번호 배지로 축약)',
}

const AUTOPLAY_MS = 1800

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

export function DataFlowStepBar({
  stepPlan,
  activeStepIndex,
  flowStepMode,
  flowStepUnit,
  totalEdgeCount,
  isPaneActive = true,
  onStepChange,
  onStepModeChange,
  onStepUnitChange,
  onFocusCurrentStep,
  canFocusCurrentStep = false,
}: DataFlowStepBarProps) {
  const [playing, setPlaying] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const barRef = useRef<HTMLDivElement | null>(null)
  const stepCount = stepPlan.steps.length
  const currentStep = activeStepIndex > 0 && activeStepIndex <= stepCount
    ? stepPlan.steps[activeStepIndex - 1]
    : null

  // Stop autoplay when mode leaves step/trail or step count drops to <= 1.
  useEffect(() => {
    if (flowStepMode === 'all' || stepCount <= 1) setPlaying(false)
  }, [flowStepMode, stepCount])

  useEffect(() => {
    if (!playing || stepCount <= 1) return
    const timer = window.setInterval(() => {
      onStepChange(activeStepIndex >= stepCount ? 1 : activeStepIndex + 1)
    }, AUTOPLAY_MS)
    return () => window.clearInterval(timer)
  }, [playing, activeStepIndex, stepCount, onStepChange])

  // Close jump menu on outside click.
  useEffect(() => {
    if (!menuOpen) return
    const onDocDown = (ev: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(ev.target as Node)) {
        setMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onDocDown)
    return () => window.removeEventListener('mousedown', onDocDown)
  }, [menuOpen])

  // Non-conflicting global step shortcuts: `[` / `]` and `Alt+ArrowLeft` / `Alt+ArrowRight`.
  useEffect(() => {
    if (!isPaneActive || stepCount <= 1) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.ctrlKey || ev.metaKey || isEditableTarget(ev.target)) return
      const isPrev = (!ev.altKey && ev.key === '[') || (ev.altKey && ev.key === 'ArrowLeft')
      const isNext = (!ev.altKey && ev.key === ']') || (ev.altKey && ev.key === 'ArrowRight')
      if (!isPrev && !isNext) return
      ev.preventDefault()
      setPlaying(false)
      if (flowStepMode === 'all') onStepModeChange('step')
      const next = isPrev
        ? (activeStepIndex <= 1 ? stepCount : activeStepIndex - 1)
        : (activeStepIndex >= stepCount ? 1 : activeStepIndex + 1)
      onStepChange(next)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isPaneActive, stepCount, activeStepIndex, flowStepMode, onStepChange, onStepModeChange])

  if (stepCount === 0) return null

  const goStep = (delta: -1 | 1) => {
    setPlaying(false)
    if (flowStepMode === 'all') {
      onStepModeChange('step')
      onStepChange(delta > 0 ? 1 : stepCount)
      return
    }
    const next = delta < 0
      ? (activeStepIndex <= 1 ? stepCount : activeStepIndex - 1)
      : (activeStepIndex >= stepCount ? 1 : activeStepIndex + 1)
    onStepChange(next)
  }

  const togglePlay = () => {
    if (stepCount <= 1) return
    if (!playing && flowStepMode === 'all') {
      onStepModeChange('step')
      onStepChange(1)
    }
    setPlaying(v => !v)
  }

  const showUnitToggle = totalEdgeCount > stepCount || flowStepUnit === 'edge'

  if (collapsed) {
    return (
      <div ref={barRef} className="fp-flow-step-bar is-collapsed" role="region" aria-label="Data-path 단계 컨트롤">
        <button
          type="button"
          className="fp-fsb-pill-expand"
          title="Data-path 단계 바 펼치기"
          onClick={() => setCollapsed(false)}
        >
          <GitFork size={12} aria-hidden="true" />
          <span>
            {flowStepMode === 'all' ? `전체 (${totalEdgeCount})` : `Step ${activeStepIndex}/${stepCount}`}
          </span>
          <ChevronUp size={12} aria-hidden="true" />
        </button>
      </div>
    )
  }

  return (
    <div
      ref={barRef}
      className="fp-flow-step-bar"
      role="region"
      aria-label="Data-path 단계 컨트롤"
      tabIndex={-1}
      onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          e.stopPropagation()
          goStep(-1)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          e.stopPropagation()
          goStep(1)
        } else if (e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          togglePlay()
        } else if (e.key === 'Escape' && menuOpen) {
          e.stopPropagation()
          setMenuOpen(false)
        }
      }}
    >
      {menuOpen && (
        <div className="fp-fsb-popover" role="listbox" aria-label="Data-path 단계 선택">
          {stepPlan.steps.map(st => {
            const isActive = flowStepMode !== 'all' && st.index === activeStepIndex
            return (
              <button
                key={st.index}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`fp-fsb-pop-row${isActive ? ' is-active' : ''}${st.hasDetour ? ' is-detour' : ''}`}
                onClick={() => {
                  setPlaying(false)
                  if (flowStepMode === 'all') onStepModeChange('step')
                  onStepChange(st.index)
                  setMenuOpen(false)
                }}
              >
                <em className="fp-fsb-pop-num">{st.index}</em>
                <span className="fp-fsb-pop-title">{st.title}</span>
                {st.edges.length > 1 && <small className="fp-fsb-pop-cnt">{st.edges.length}선</small>}
                {st.maxBitWidth && <small className="fp-fsb-pop-bw">{st.maxBitWidth}b</small>}
                {st.totalManhattanUm !== null && (
                  <small className="fp-fsb-pop-um">{st.totalManhattanUm.toLocaleString()}µm</small>
                )}
                {st.hasDetour && <AlertTriangle size={11} className="fp-fsb-detour-ic" aria-label="역행 경고" />}
              </button>
            )
          })}
        </div>
      )}

      <div className="fp-fsb-nav" role="group" aria-label="단계 이동">
        <button
          type="button"
          className="fp-fsb-ic-btn"
          disabled={stepCount <= 1}
          aria-label="이전 Step"
          title="이전 Step ([ 또는 Alt+←)"
          onClick={() => goStep(-1)}
        >
          <ChevronLeft size={14} />
        </button>
        <button
          type="button"
          className={`fp-fsb-ic-btn${playing ? ' is-on' : ''}`}
          disabled={stepCount <= 1}
          aria-label={playing ? '자동 재생 일시정지' : '단계 순차 자동 재생'}
          title={playing ? '일시정지' : 'Step 1→N 순차 자동 재생'}
          onClick={togglePlay}
        >
          {playing ? <Pause size={12} /> : <Play size={12} />}
        </button>
        <button
          type="button"
          className="fp-fsb-ic-btn"
          disabled={stepCount <= 1}
          aria-label="다음 Step"
          title="다음 Step (] 또는 Alt+→)"
          onClick={() => goStep(1)}
        >
          <ChevronRight size={14} />
        </button>
      </div>

      <button
        type="button"
        className={`fp-fsb-summary${menuOpen ? ' is-open' : ''}`}
        aria-expanded={menuOpen}
        title="클릭하여 원하는 Step으로 바로 이동 (단축키: [ / ] 또는 Alt+←/→)"
        onClick={() => setMenuOpen(v => !v)}
      >
        <span className="fp-fsb-step-badge">
          {flowStepMode === 'all' ? `전체 ${stepCount}` : `${activeStepIndex} / ${stepCount}`}
        </span>
        <span className="fp-fsb-title">
          {flowStepMode === 'all'
            ? `전체 흐름 · ${totalEdgeCount}개 연결`
            : (currentStep?.title || '')}
        </span>
        {flowStepMode !== 'all' && currentStep && (
          <span className="fp-fsb-meta">
            {currentStep.edges.length > 1 && <em>{currentStep.edges.length}선</em>}
            {currentStep.maxBitWidth && <em>{currentStep.maxBitWidth}b</em>}
            {currentStep.totalManhattanUm !== null && <em>{currentStep.totalManhattanUm.toLocaleString()}µm</em>}
            {currentStep.hasDetour && <AlertTriangle size={11} className="fp-fsb-detour-ic" aria-label="역행 의심" />}
          </span>
        )}
        <ChevronUp size={12} className="fp-fsb-caret" aria-hidden="true" />
      </button>

      {flowStepMode !== 'all' && canFocusCurrentStep && onFocusCurrentStep && (
        <button
          type="button"
          className="fp-fsb-ic-btn"
          aria-label="현재 Step 블록에 화면 맞춤"
          title="현재 Step 블록 영역으로 확대/맞춤"
          onClick={onFocusCurrentStep}
        >
          <Crosshair size={13} />
        </button>
      )}

      <i className="fp-fsb-sep" aria-hidden="true" />

      <div className="fp-fsb-seg" role="group" aria-label="Data-path 표시 방식">
        {STEP_MODES.map(m => (
          <button
            key={m}
            type="button"
            className={flowStepMode === m ? 'is-on' : undefined}
            aria-pressed={flowStepMode === m}
            title={MODE_HINTS[m]}
            onClick={() => {
              if (m === 'all') setPlaying(false)
              onStepModeChange(m)
            }}
          >
            {FLOW_STEP_MODE_LABEL[m]}
          </button>
        ))}
      </div>

      {showUnitToggle && flowStepMode !== 'all' && (
        <button
          type="button"
          className={`fp-fsb-unit-btn${flowStepUnit === 'edge' ? ' is-on' : ''}`}
          title={flowStepUnit === 'stage' ? '연결 1개씩 순차 보기로 전환' : '파이프라인 스테이지 묶음 보기로 전환'}
          onClick={() => onStepUnitChange(flowStepUnit === 'stage' ? 'edge' : 'stage')}
        >
          {FLOW_STEP_UNIT_LABEL[flowStepUnit]}
        </button>
      )}

      <button
        type="button"
        className="fp-fsb-ic-btn"
        aria-label="Data-path 단계 바 접기"
        title="단계 바 접기"
        onClick={() => {
          setMenuOpen(false)
          setCollapsed(true)
        }}
      >
        <ChevronDown size={13} />
      </button>
    </div>
  )
}
