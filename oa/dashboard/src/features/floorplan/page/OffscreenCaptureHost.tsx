import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import {
  FloorplanCanvas,
  type CanvasHandle,
  type CanvasViewState,
} from '../FloorplanCanvas'
import type { RulerItem } from '../rulerGeometry'
import type { ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type { DataFlowEdge, FlowStepMode, FlowStepUnit, FlowView } from '../mermaidDataPath'
import type { RoutingPackStore } from '../routingPack'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import type {
  AhbSramEntry,
  ColorBy,
  DatapathFlow,
  EditableBlockage,
  FloorplanMetricsData,
  FloorplanScene,
  MacroOverride,
  ReviewPin,
} from '../floorplanApi'
import type { BoundContainmentSummary, UserFloorplanBound } from '../boundCommands'
import { EMPTY_SELECTED_SET, NOOP, NOOP_ASYNC } from './pageHelpers'

export interface OffscreenCaptureJob {
  stageSize: { w: number; h: number }
  rulers: RulerItem[]
  colorBy: ColorBy
  highlightAhbOnCanvas: boolean
  moduleLayers: ModuleLayer[]
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  selectedModule: string
  selectedInst: string
  selectedBistGroup: string
  ctsView: CtsViewState
  viewState: CanvasViewState
}

export interface OffscreenCaptureHostHandle {
  setJob: (job: OffscreenCaptureJob | null) => void
  getCanvasHandle: () => CanvasHandle | null
}

export function OffscreenFloorplanCaptureHost({
  hostRef,
  scene,
  compareScene,
  metrics,
  cellPackStore,
  ctsPackStore,
  routingPackStore,
  targetLvtPct,
  vtSplitLlp,
  ahbSramList,
  userBounds,
  userBlockages,
  boundAnalyses,
  showUserBoundViolations,
  overrides,
  datapaths,
  reviewPins,
}: {
  hostRef: MutableRefObject<OffscreenCaptureHostHandle | null>
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  metrics: FloorplanMetricsData | null
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  routingPackStore: RoutingPackStore | null
  targetLvtPct: number | null
  vtSplitLlp: boolean
  ahbSramList: AhbSramEntry[]
  userBounds: UserFloorplanBound[]
  userBlockages?: EditableBlockage[]
  boundAnalyses: Map<string, BoundContainmentSummary>
  showUserBoundViolations: boolean
  overrides: Map<string, MacroOverride>
  datapaths: DatapathFlow[]
  reviewPins: ReviewPin[]
}) {
  const [job, setJob] = useState<OffscreenCaptureJob | null>(null)
  const canvasRef = useRef<CanvasHandle | null>(null)

  useEffect(() => {
    hostRef.current = {
      setJob,
      getCanvasHandle: () => canvasRef.current,
    }
    return () => {
      hostRef.current = null
    }
  }, [hostRef])

  const ahbHighlightInsts = useMemo(
    () => (job?.highlightAhbOnCanvas ? new Set(ahbSramList.map(e => e.inst_name).filter(Boolean)) : undefined),
    [job?.highlightAhbOnCanvas, ahbSramList],
  )

  if (!job) return null

  return (
    <div className="fp-offscreen-capture-host" aria-hidden="true">
      <FloorplanCanvas
        scene={scene}
        compareScene={compareScene}
        metrics={metrics}
        cellPackStore={cellPackStore}
        ctsPackStore={ctsPackStore}
        routingPackStore={routingPackStore}
        targetLvtPct={targetLvtPct}
        vtSplitLlp={vtSplitLlp}
        ctsView={job.ctsView}
        canvasHandleRef={canvasRef}
        captureStageSize={job.stageSize}
        captureViewState={job.viewState}
        initialRulers={job.rulers}
        tool="inspect"
        onToolChange={NOOP}
        selectedInst={job.selectedInst}
        onSelectInst={NOOP}
        selectedModule={job.selectedModule}
        moduleLayers={job.moduleLayers}
        onToggleModuleLayer={NOOP}
        onFocusModule={NOOP}
        selectedBistGroup={job.selectedBistGroup}
        selectedSet={EMPTY_SELECTED_SET}
        onSelectedSetChange={NOOP}
        colorBy={job.colorBy}
        onColorByChange={NOOP}
        ahbHighlightInsts={ahbHighlightInsts}
        userBounds={userBounds}
        userBlockages={userBlockages}
        boundAnalyses={boundAnalyses}
        showUserBoundViolations={showUserBoundViolations}
        overrides={overrides}
        onOverridesChange={NOOP}
        datapaths={datapaths}
        mermaidSource={job.mermaidSource}
        flowEdges={job.flowEdges}
        flowView={job.flowView}
        flowStepMode={job.flowStepMode}
        flowStepUnit={job.flowStepUnit}
        flowStep={job.flowStep}
        reviewPins={reviewPins}
        onAddPinAt={NOOP}
        canWrite={false}
        onlyChangedTcl={false}
        onOnlyChangedTclChange={NOOP}
        onSaveProposal={NOOP_ASYNC}
      />
    </div>
  )
}
