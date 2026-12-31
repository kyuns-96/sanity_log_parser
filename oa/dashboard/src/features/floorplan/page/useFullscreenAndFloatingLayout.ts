import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import { clamp } from '@/lib/math'
import type { InspectorTab } from '../FloorplanInspector'
import type { SplitPaneInspectorBinding, SplitPaneViewMode } from '../FloorplanSplitPane'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import type { CatalogVersionGroup, DesignStep } from '../designSteps'
import type { CtsPackStore } from '../ctsPack'
import type { FloorplanVersionDetail, FloorplanVersionSummary } from '../floorplanApi'
import { useMeasuredStageBounds } from './pageHelpers'
import { useInspectorResize } from './useInspectorResize'
import { useTranslation } from 'react-i18next'

export interface UseFullscreenAndFloatingLayoutParams {
  detail: FloorplanVersionDetail | null
  workspacePending: boolean
  detailPending: boolean
  showTopPlannerWorkspace: boolean
  showStepProgression: boolean
  selectedBlockName?: string
  activeVersionGroup: CatalogVersionGroup<FloorplanVersionSummary> | undefined
  activeStep: DesignStep | null
  primaryContextText: string
  inspectorTab: InspectorTab
  ctsPanelTab: CtsPanelTab
  ctsPackStore: CtsPackStore | null
  inspectorWidthOverride: 'auto' | 'narrow' | 'wide'
  setInspectorWidthOverride: Dispatch<SetStateAction<'auto' | 'narrow' | 'wide'>>
  isSplit: boolean
  paneCount: number
  focusedPaneId: string
  paneOrderById: Map<string, number>
  primaryPaneMode: SplitPaneViewMode
  isSecondaryFocused: boolean
  focusedSecondaryBinding: SplitPaneInspectorBinding | null
  splitHostRef: RefObject<HTMLDivElement | null>
  splitWorkspaceRef: RefObject<HTMLDivElement | null>
}

export function useFullscreenAndFloatingLayout({
  detail,
  workspacePending,
  detailPending,
  showTopPlannerWorkspace,
  showStepProgression,
  selectedBlockName,
  activeVersionGroup,
  activeStep,
  primaryContextText,
  inspectorTab,
  ctsPanelTab,
  ctsPackStore,
  inspectorWidthOverride,
  setInspectorWidthOverride,
  isSplit,
  paneCount,
  focusedPaneId,
  paneOrderById,
  primaryPaneMode,
  isSecondaryFocused,
  focusedSecondaryBinding,
  splitHostRef,
  splitWorkspaceRef,
}: UseFullscreenAndFloatingLayoutParams) {
  const { t } = useTranslation()
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [floatingNavCollapsed, setFloatingNavCollapsed] = useState(false)
  const [floatingNavRightSpan, setFloatingNavRightSpan] = useState(0)
  const [floatingNavInteracting, setFloatingNavInteracting] = useState(false)
  const [floatingZOrder, setFloatingZOrder] = useState<readonly ('cts' | 'pt' | 'mod' | 'nav' | 'ai')[]>(['cts', 'pt', 'mod', 'nav', 'ai'])
  const [aiCommandCollapsed, setAiCommandCollapsed] = useState(true)
  const [aiFocusSignal, setAiFocusSignal] = useState(0)
  const [aiInteracting, setAiInteracting] = useState(false)
  const [splitWorkspaceHeight, setSplitWorkspaceHeight] = useState(720)
  const workspaceGridRef = useRef<HTMLDivElement>(null)

  const bringFloatingPanelToFront = useCallback((panel: 'cts' | 'pt' | 'mod' | 'nav' | 'ai') => {
    setFloatingZOrder(prev => (prev[prev.length - 1] === panel ? prev : [...prev.filter(p => p !== panel), panel]))
  }, [])

  const handleToggleAiCommandBar = useCallback(() => {
    setAiCommandCollapsed(prev => {
      const next = !prev
      if (!next) {
        bringFloatingPanelToFront('ai')
        setAiFocusSignal(s => s + 1)
      }
      return next
    })
  }, [bringFloatingPanelToFront])

  const handleOpenAndFocusAiCommandBar = useCallback(() => {
    setAiCommandCollapsed(false)
    bringFloatingPanelToFront('ai')
    setAiFocusSignal(s => s + 1)
  }, [bringFloatingPanelToFront])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        if (!detail?.scene || showTopPlannerWorkspace) return
        e.preventDefault()
        handleOpenAndFocusAiCommandBar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [detail?.scene, showTopPlannerWorkspace, handleOpenAndFocusAiCommandBar])

  const handleToggleFullscreen = useCallback(() => {
    setIsFullscreen(v => {
      const next = !v
      if (next) bringFloatingPanelToFront('nav')
      return next
    })
  }, [bringFloatingPanelToFront])

  const handleToggleFloatingNav = useCallback(() => {
    setFloatingNavCollapsed(v => {
      const next = !v
      if (!next) bringFloatingPanelToFront('nav')
      return next
    })
  }, [bringFloatingPanelToFront])

  useLayoutEffect(() => {
    if (!isFullscreen) {
      setFloatingNavRightSpan(0)
      setFloatingNavInteracting(false)
      return
    }
    document.documentElement.classList.add('fp-fullscreen-open')
    return () => {
      document.documentElement.classList.remove('fp-fullscreen-open')
    }
  }, [isFullscreen])

  useEffect(() => {
    if (isFullscreen && (!detail || !detail.scene)) {
      setIsFullscreen(false)
    }
  }, [isFullscreen, detail])

  useLayoutEffect(() => {
    if (!isSplit || isFullscreen) return
    const measure = () => {
      const el = splitWorkspaceRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const topDoc = rect.top + window.scrollY
      const nextH = Math.max(580, Math.round(window.innerHeight - topDoc - 24))
      setSplitWorkspaceHeight(prev => (prev === nextH ? prev : nextH))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [isSplit, isFullscreen, detail?.scene, showStepProgression, splitWorkspaceRef])

  const activeFocusedInspectorTab: InspectorTab = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.inspectorTab
    : inspectorTab
  const activeFocusedCtsPanelTab: CtsPanelTab = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.ctsPanelTab
    : ctsPanelTab
  const activeFocusedCtsPackStore = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.ctsPackStore
    : ctsPackStore
  const isCtsPanelActive = activeFocusedInspectorTab === 'cts' && Boolean(activeFocusedCtsPackStore)
  const isAutoWideInspector = isCtsPanelActive && (activeFocusedCtsPanelTab === 'sinks' || activeFocusedCtsPanelTab === 'tree')

  const inspectorResize = useInspectorResize({
    isCtsPanelActive,
    isAutoWideInspector,
    inspectorWidthOverride,
    setInspectorWidthOverride,
  })

  const fullscreenBounds = useMeasuredStageBounds(
    workspaceGridRef,
    splitHostRef,
    isSplit,
    { w: 1280, h: 800, topInset: 85, bottomInset: 32 },
    isFullscreen,
    [showTopPlannerWorkspace, workspacePending, detailPending, primaryPaneMode, detail?.scene],
  )

  const aiStageBounds = useMeasuredStageBounds(
    splitWorkspaceRef,
    splitHostRef,
    isSplit,
    { w: 1000, h: 680, topInset: 85, bottomInset: 32 },
    true,
    [isFullscreen, showTopPlannerWorkspace, workspacePending, detailPending, primaryPaneMode, detail?.scene, inspectorResize.effectiveInspectorWidth],
  )

  const focusedPaneNumber = paneOrderById.get(focusedPaneId) || 1
  const focusedContextText = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.contextText
    : primaryContextText

  const fullscreenContextLabel = useMemo(() => {
    if (isSplit) {
      return t('{{count}}분할 · 포커스 창 {{focusedPaneNumber}}{{focusedContextText}}', { count: paneCount, focusedPaneNumber, focusedContextText: focusedContextText ? ` (${focusedContextText})` : '' })
    }
    const parts: string[] = []
    if (selectedBlockName) parts.push(selectedBlockName)
    const verLabel = activeVersionGroup?.label || detail?.fp_version?.fp_ver
    if (verLabel) parts.push(verLabel)
    if (activeStep) parts.push(activeStep.toUpperCase())
    return parts.join(' · ')
  }, [isSplit, paneCount, focusedPaneNumber, focusedContextText, selectedBlockName, activeVersionGroup?.label, detail?.fp_version?.fp_ver, activeStep, t])

  const activeInspectorTabLabel: string =
    activeFocusedInspectorTab === 'cts'
      ? 'CTS · Clock'
      : activeFocusedInspectorTab === 'metrics'
        ? 'Area · LVT'
        : activeFocusedInspectorTab === 'review'
          ? t('체크리스트')
          : 'Hard Macro'

  const floatingPanelZIndex = useMemo(() => ({
    mod: 13 + floatingZOrder.indexOf('mod'),
    cts: 13 + floatingZOrder.indexOf('cts'),
    pt: 13 + floatingZOrder.indexOf('pt'),
    nav: 13 + floatingZOrder.indexOf('nav'),
    ai: 13 + floatingZOrder.indexOf('ai'),
  }), [floatingZOrder])

  const fsStageH = Math.max(360, fullscreenBounds.h - fullscreenBounds.topInset - fullscreenBounds.bottomInset)
  const floatingNavDefaultWidth = clamp(
    inspectorResize.effectiveInspectorWidth || (fullscreenBounds.w >= 2560 ? 520 : 430),
    360,
    680,
  )
  const floatingNavDefaultHeight = Math.max(
    340,
    Math.min(Math.max(340, fsStageH - 124), Math.max(840, Math.round(fsStageH * 0.68))),
  )

  return {
    isFullscreen,
    setIsFullscreen,
    floatingNavCollapsed,
    setFloatingNavCollapsed,
    floatingNavRightSpan,
    setFloatingNavRightSpan,
    floatingNavInteracting,
    setFloatingNavInteracting,
    floatingZOrder,
    aiCommandCollapsed,
    aiFocusSignal,
    aiInteracting,
    setAiInteracting,
    splitWorkspaceHeight,
    workspaceGridRef,
    bringFloatingPanelToFront,
    handleToggleAiCommandBar,
    handleToggleFullscreen,
    handleToggleFloatingNav,
    isCtsPanelActive,
    fullscreenBounds,
    aiStageBounds,
    focusedPaneNumber,
    focusedContextText,
    fullscreenContextLabel,
    activeInspectorTabLabel,
    floatingPanelZIndex,
    floatingNavDefaultWidth,
    floatingNavDefaultHeight,
    ...inspectorResize,
  }
}
